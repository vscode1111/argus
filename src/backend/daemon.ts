import './daemonOutput';
import { spawn } from 'child_process';
import { createPublicKey } from 'crypto';
import { readFileSync } from 'fs';
import { isAbsolute } from 'path';
import { startServer } from './index';
import { verifyPasswordAsync } from './auth';
import type { TransferOperatorOptions } from './agentTransferHttp';
import { broadcastToAllChannels } from './channel';
import { DEFAULT_CONFIG, readStartupConfig, readVerifiedConfig, selectHubData, selectHubVaultLib, startHubVaultProbe, type ArgusConfig } from './config';
import { stopHubVaultProbes } from './hubVaultProbe';
import { hubInterlock, HubStartRefused, initializeHubInterlock, recoverHubWhenVerified } from './hubInterlock';
import { loadTlsSettings } from './tls';
import { scheduleModelDataRefresh } from './modelData';
import { readServerVersion } from './version';
import {
  DEFAULT_DAEMON_PORT,
  readDaemonInfo,
  writeDaemonInfo,
  writeDaemonStartupRefusal,
  clearDaemonInfo,
  isDaemonUp,
  probeDaemon,
  type DaemonInfo,
} from './daemonInfo';

// Always-on daemon: a single shared server on a fixed port that stays alive while
// at least one webview is connected and self-exits after 10 minutes of zero
// clients. Started on demand by the launcher (cmd/start-argus-daemon.bat /
// `yarn daemon`); the extension is connect-only and never spawns its own server.

// Listener, idle timeout and graph lease options are fixed for the running server.
function daemonSettings(config: ArgusConfig) {
  const detached = config.detachedMode === true ? '1' : '0';
  return {
    detachedOwner: (process.env.ARGUS_DETACHED_OWNER ?? detached) === '1',
    exclusiveGraphLease: (process.env.ARGUS_TRANSFER_EXCLUSIVE ?? detached) === '1',
    idleTimeoutMs: Number(process.env.ARGUS_DAEMON_IDLE_MS) || config.daemonIdleMs || 10 * 60 * 1000,
    port: process.env.ARGUS_DAEMON_PORT ? parseInt(process.env.ARGUS_DAEMON_PORT, 10) : (config.daemonPort || DEFAULT_DAEMON_PORT),
  };
}
function selectHubSettings(config: ArgusConfig): void {
  selectHubData(config);
  selectHubVaultLib(config);
}

const startupConfig = readStartupConfig();
const runningSettings = daemonSettings(startupConfig ?? DEFAULT_CONFIG);
const { detachedOwner, exclusiveGraphLease, idleTimeoutMs: IDLE_TIMEOUT_MS, port: PORT } = runningSettings;
if (startupConfig) selectHubSettings(startupConfig);
const recoverHub = initializeHubInterlock(startupConfig, () => {
  const config = readVerifiedConfig();
  if (!config) throw Error('hub_identity_unavailable');
  const recovered = daemonSettings(config);
  if ((Object.keys(recovered) as (keyof typeof recovered)[]).some(key => recovered[key] !== runningSettings[key]))
    throw new HubStartRefused('hub_startup_restart_required', 'Restart the daemon to apply the recovered startup settings.');
  selectHubSettings(config);
  startHubVaultProbe();
  return config;
});
const MODEL = process.env.ARGUS_MODEL ?? '';
// Explicit maintenance mode retains Hub intake while disabling super dispatch.
const QUEUE_ONLY_SUPER = process.env.ARGUS_SUPER_NOTIFY_MODE === 'queue-only';
function transferOperatorOptions(): TransferOperatorOptions | undefined {
  const configFile = process.env.ARGUS_TRANSFER_OPERATOR_CONFIG;
  if (configFile === undefined) return;
  if (!isAbsolute(configFile)) throw Error('Transfer operator configuration path must be absolute');
  const config = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  if (typeof config.origin !== 'string' || typeof config.credentialId !== 'string' ||
    typeof config.publicKeyFile !== 'string' || !isAbsolute(config.publicKeyFile) || typeof config.enrollmentSignature !== 'string' ||
    !config.roots || typeof config.roots !== 'object') throw Error('Invalid transfer operator configuration');
  return { origin: config.origin, credential: { id: config.credentialId, publicKey: createPublicKey(readFileSync(config.publicKeyFile)) },
    enrollmentSignature: config.enrollmentSignature, roots: config.roots as TransferOperatorOptions['roots'], verifyOperator: verifyPasswordAsync };
}
// A force-start replacement (spawned by an in-browser "restart daemon" request) must
// skip the single-instance guard - the old daemon is still alive while it hands off.
const FORCE_START = process.env.ARGUS_DAEMON_FORCE_START === '1';
// ...and that is the whole of its job, so it must not outlive this line. It is a
// launch-time instruction, not state: left in the environment it is inherited by every
// child for the daemon's entire life, and the daemon's children are the Claude CLIs
// serving conversations - so anything a CLI spawns (a `yarn test:e2e` run, above all)
// comes up believing it too. Measured 2026-09-12: a suite driven from inside an Argus
// session failed `daemon-lifecycle-integration.spec.ts` "a second launch exits without
// taking over the running daemon", because that second launch inherited the flag and
// skipped the guard the test exists to measure, exiting 1 on EADDRINUSE instead of 0.
// The e2e helpers strip it as well (`daemonEnv` in e2e/daemonHelpers.ts), but that only
// covers spawns this repo owns; deleting it here covers every descendant. Safe because
// the value is already captured above, and respawn() sets it explicitly on its child
// rather than relying on inheritance.
delete process.env.ARGUS_DAEMON_FORCE_START;
const startupAttempt = process.env.ARGUS_DAEMON_STARTUP_ATTEMPT;
delete process.env.ARGUS_DAEMON_STARTUP_ATTEMPT;
const startupLauncher = Number(process.env.ARGUS_DAEMON_STARTUP_LAUNCHER);
delete process.env.ARGUS_DAEMON_STARTUP_LAUNCHER;


// One client's bad message must not take the whole machine's Argus down with it. This
// process serves every VS Code panel and browser tab at once, so an uncaught throw in a
// WS handler ends *all* of them: measured, one AskUserQuestion Submit click dropped two
// unrelated clients and exited with code 1
// (!notes/tasks/ask-submit-kills-daemon/notes.md). server/index.ts has made the same
// trade since it was written; the daemon simply never got it.
//
// Node leaves the process in an undefined state after this, which is the accepted cost:
// a wedged turn is recoverable by the user, a dead daemon takes every other panel's
// conversation with it. It is a net, not a licence - anything it catches is a bug to fix
// at its cause, which is why it is made loud rather than silent.
//
// Loud takes some care here: the launcher spawns this process with stdio 'ignore'
// (ensureDaemon in extension.ts), so console.error reaches nobody in the deployment that
// matters, and a bare handler would convert a visible crash into an invisible one. The
// Debug Log of every open panel is where a user would actually look, so send it there
// too - re-entrancy guarded, since the broadcast is itself capable of being the thing
// that threw.
let reportingCrash = false;
function reportCrash(kind: string, err: unknown): void {
  if (reportingCrash) return;
  reportingCrash = true;
  try {
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    try { process.stderr.write(`[argus-daemon] ${kind}: ${detail}\n`); } catch { /* The launcher may have gone away. */ }
    broadcastToAllChannels(JSON.stringify({
      type: 'log',
      level: 'error',
      text: `Daemon ${kind} (survived, but this is a bug): ${detail.slice(0, 2000)}`,
      timestamp: new Date().toISOString(),
    }));
  } catch { /* The report is best effort. */ }
  finally { reportingCrash = false; }
}
process.on('uncaughtException', (err) => reportCrash('uncaughtException', err));
process.on('unhandledRejection', (reason) => reportCrash('unhandledRejection', reason));

// Idempotent launch: if a discovery file points at a daemon that is really there, do
// not start a second one. A crashed daemon leaves a stale file, so we fall through and
// start fresh. A force-start replacement skips this entirely.
//
// "Really there" is decided by probing the recorded port, not by the pid. A dead
// daemon's pid gets recycled - on Windows quickly, and onto `Code.exe` often enough
// to matter, which isProcessAlive has to accept because the extension launches the
// daemon as Electron-as-node. Trusting the pid meant a stale file made this exit 0
// forever: every manual `yarn daemon` and every launcher .bat run silently declined
// to start, so the user could not even work around a stranded extension by hand.
// The port answering /health cannot be faked by an unrelated process.
async function guardSingleInstance(): Promise<void> {
  if (FORCE_START) return;
  const existing = readDaemonInfo();
  if (!existing || existing.pid === process.pid) return;
  if (!(await isDaemonUp(existing))) {
    console.log(`[argus-daemon] discovery file is stale (pid ${existing.pid}, port ${existing.port} unreachable); starting fresh`);
    return;
  }
  console.log(`[argus-daemon] already running (pid ${existing.pid}, port ${existing.port}); exiting`);
  process.exit(0);
}

// Skip clearing the discovery file when handing off to a replacement (the new daemon
// owns it), so a same-pid handoff doesn't leave the extension without a file.
let handingOff = false;
let shuttingDown = false;
function cleanup(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  stopHubVaultProbes();
  // Only clear our own registration: a daemon that failed to bind (port owned by a
  // live daemon) must not delete the owner's file on its way out.
  if (!handingOff) clearDaemonInfo(process.pid);
}

// The discovery file is the only way anything finds this daemon, and it used to be
// written exactly once, at startup. That made losing it permanent rather than awkward:
// the file can go while this process is alive and still holding the port (every caller
// of clearDaemonInfo can do it, and so can a hand deletion or a virus scanner), and
// from that moment the extension reads no file, spawns a replacement, and the
// replacement dies on EADDRINUSE against *us* - forever, because the nonce it would
// need to reach us exists only in this process's memory. Observed 2026-09-27: a
// healthy daemon (pid 17368, port 37071, answering /health) sat beside a panel stuck
// on "Starting Argus daemon..." that could never connect, across VS Code restarts.
//
// So the registration is re-asserted on a timer. This process is the only one that
// can do it, being the only one that knows the nonce.
const REGISTRATION_HEAL_MS = Number(process.env.ARGUS_DAEMON_HEAL_MS) || 10_000;
let registration: DaemonInfo | undefined;

// Deliberately only when the file is MISSING (or unreadable, which is as useless as
// missing). A file naming a different pid means some other daemon registered itself,
// and overwriting that would strand *it* in exactly the way described above - in that
// case we are the redundant process, not the authority. A handoff is excluded for the
// same reason: respawn()'s replacement owns the file from the moment it writes one.
function healRegistration(): void {
  if (!registration || handingOff || shuttingDown) return;
  if (readDaemonInfo()) return;
  writeDaemonInfo(registration);
  console.log(`[argus-daemon] discovery file was missing; re-registered (pid ${registration.pid}, port ${registration.port})`);
}

// Spawn a replacement daemon that takes over (used to apply a new port/idle from the
// browser-served UI, where there is no extension to respawn us). The replacement
// force-starts and retries binding until we release the port, then writes the
// discovery file; we exit shortly after.
function respawn(): void {
  handingOff = true;
  // Reconstruct the exact launch: process.execArgv carries any node flags - critically
  // the tsx loader (--require/--import) when running `yarn daemon` (tsx src/...ts).
  // Spawning bare `node src/backend/daemon.ts` would crash on the TypeScript syntax;
  // for the compiled out/backend/daemon.js, execArgv is empty so it is just `node daemon.js`.
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, ARGUS_DAEMON_FORCE_START: '1' },
  });
  child.unref();
}

// TLS settings plus, when they fail to load, the reason - kept for /health, since this
// process usually runs with its output discarded.
function tlsOptions(): { tls?: ReturnType<typeof loadTlsSettings>; tlsProblem?: string } {
  const problems: string[] = [];
  const tls = loadTlsSettings((msg) => { problems.push(msg); console.log(`[argus-daemon] ${msg}`); });
  return tls ? { tls } : problems.length ? { tlsProblem: problems.join('; ') } : {};
}

// Bind, retrying on EADDRINUSE for a short window so a force-start replacement can
// wait for the outgoing daemon to release the (possibly same) port.
async function listen(attempt = 0): Promise<void> {
  try {
    const server = await startServer({
      port: PORT,
      workdayHubMcpConfig: process.env.ARGUS_WORKDAY_HUB_MCP_CONFIG,
      detachedOwner,
      exclusiveGraphLease,
      transferOperator: transferOperatorOptions(),
      dispatchSuper: !QUEUE_ONLY_SUPER,
      intakeSuper: QUEUE_ONLY_SUPER,
      model: MODEL,
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      onIdleShutdown: () => { cleanup(); process.exit(0); },
      onRespawn: respawn,
      // Read on each launch, so a renewed certificate applies on the next restart.
      ...tlsOptions(),
    });
    registration = {
      port: server.port,
      nonce: server.nonce,
      pid: process.pid,
      version: readServerVersion(),
      startedAt: Date.now(),
    };
    writeDaemonInfo(registration);
    if (recoverHub) {
      recoverHubWhenVerified(async () => {
        try { await hubInterlock().recoverPilotAtStartup(); }
        catch (error) { console.warn('[argus-daemon] Pilot recovery pending:', (error as Error).message); }
      });
    }
    // unref: re-asserting our registration is housekeeping, never a reason to keep the
    // process alive past its idle shutdown.
    setInterval(healRegistration, REGISTRATION_HEAL_MS).unref();
    console.log(`[argus-daemon] listening on ws://localhost:${server.port}/agent (pid ${process.pid}); idle-exit in ${IDLE_TIMEOUT_MS / 60000}m with no clients`);
    // Record this launch in the global config and refresh the model data (default
    // model, family descriptions, model list cache) when it is older than a day.
    scheduleModelDataRefresh((msg) => console.log(`[argus-daemon] ${msg}`));
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if ((e.code === 'EADDRINUSE' || e.message === 'graph_runtime_busy') && FORCE_START && attempt < 25) {
      // Outgoing daemon hasn't released the port yet - wait and retry.
      await new Promise((r) => setTimeout(r, 200));
      return listen(attempt + 1);
    }
    if (e.code === 'EADDRINUSE') {
      const owner = readDaemonInfo();
      let hint: string;
      if (owner) {
        hint = `pid ${owner.pid} owns it (discovery file intact).`;
      } else {
        // No file, yet something holds the port. Whether that is recoverable turns on
        // who the holder is, and the old message assumed the worst for both: it told
        // the user to kill the process, which for one of our own daemons means killing
        // a healthy server whose registration merely went missing and which now
        // re-writes it within REGISTRATION_HEAL_MS. Ask the port which case this is.
        const held = await probeDaemon(PORT);
        hint = held === 'down'
          ? 'no discovery file registers it and nothing of ours answers there - another program holds this port; change daemonPort.'
          : 'an Argus daemon holds it with no discovery file; it re-registers within '
            + `${Math.round(REGISTRATION_HEAL_MS / 1000)}s, so retry shortly rather than killing it.`;
      }
      console.error(`[argus-daemon] port ${PORT} already in use; ${hint} Exiting.`);
    } else {
      writeDaemonStartupRefusal(startupAttempt, e.message, startupLauncher);
      console.error('[argus-daemon] failed to start:', e);
    }
    process.exit(1);
  }
}

void guardSingleInstance().then(() => listen());

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { cleanup(); process.exit(0); });
}
process.on('exit', cleanup);
