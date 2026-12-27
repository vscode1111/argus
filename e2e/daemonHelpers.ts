import { spawn, execSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';

// Helpers for the daemon integration specs. They spawn the real compiled daemon
// (out/backend/daemon.js) the extension auto-starts, but pointed at a throwaway
// discovery file and a private port via env, so they never touch the user's real
// ~/.argus/daemon.json or collide with a running daemon.

const ROOT = path.resolve(__dirname, '..');
const DAEMON_JS = path.join(ROOT, 'out', 'backend', 'daemon.js');
const WEBVIEW_JS = path.join(ROOT, 'media', 'webview.js');
const WS_BRIDGE_JS = path.join(ROOT, 'media', 'ws-bridge.js');
const createOwnedHome = require('./fixtures/owned-home.cjs') as (parent: string, prefix: string) =>
  { root: string; verify(): void; remove(): Promise<void> };
type Reservation = Readonly<{ file: string; home: ReturnType<typeof createOwnedHome> }>;
type Fixture = Reservation & Readonly<{
  proc: ChildProcess;
  children: Set<ChildProcess>;
  state: { stop?: Promise<void> };
}>;
const fixtures = new Map<string, Reservation | Fixture>();
const stoppedFixtures = new WeakMap<ChildProcess, string>();

// The daemon runs as compiled JS, so it must be built. Compile on demand (only when
// missing) so a fresh checkout still works without a manual step.
export function ensureCompiled(): void {
  if (!fs.existsSync(DAEMON_JS)) execSync('yarn compile', { cwd: ROOT, stdio: 'ignore' });
}

// The daemon-served browser UI needs the webview bundle + the shared ws-bridge.
export function ensureBuilt(): void {
  if (!fs.existsSync(WEBVIEW_JS) || !fs.existsSync(WS_BRIDGE_JS)) {
    execSync('yarn build', { cwd: ROOT, stdio: 'ignore' });
  }
}

export interface DaemonHandle {
  proc: ChildProcess;
  port: number;
  file: string;
}

export function uniqueDaemonFile(tag: string): string {
  const home = createOwnedHome(os.tmpdir(), `argus-daemon-${tag}-`);
  const file = path.join(home.root, 'daemon.json');
  fixtures.set(file, Object.freeze({ file, home }));
  return file;
}

export async function releaseDaemonReservation(file: string): Promise<void> {
  const reserved = fixtures.get(file);
  if (!reserved || 'proc' in reserved) return;
  await reserved.home.remove();
  fixtures.delete(file);
}

function daemonRuntimeEnv(home: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const redirect = require('./fixtures/runtime-home.cjs');
  const prepared: NodeJS.ProcessEnv = redirect.env(home, env);
  const preload = path.resolve(__dirname, 'fixtures/private-runtime-home.cjs');
  const tokens = prepared.NODE_OPTIONS?.match(/(?:[^\s"]+|"(?:[^"\\]|\\.)*")+/g) ?? [];
  const fold = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
  let seen = false;
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const option = tokens[i];
    const separate = option === '--require' || option === '-r';
    const argument = separate ? tokens[++i] : /^(?:--require|-r)=(.*)$/.exec(option)?.[1];
    const file = argument?.replace(/^"|"$/g, '');
    const samePreload = file && path.isAbsolute(file) && fold(path.normalize(file)) === fold(preload);
    if (!samePreload || !seen) kept.push(option, ...(separate && argument ? [argument] : []));
    if (samePreload) seen = true;
  }
  return { ...prepared, NODE_OPTIONS: kept.join(' ') };
}

// Base environment for every daemon this suite spawns. The only thing it does beyond
// inheriting is strip ARGUS_DAEMON_FORCE_START, which must never be ambient: the daemon
// serving this machine is itself often force-started (the documented restart procedure
// does exactly that), and the Claude CLI answering an Argus conversation is a child of
// that daemon - so a suite run from inside Argus inherits the flag all the way down into
// the daemons these specs spawn. daemon.ts skips its single-instance guard when the flag
// is set, which is what the guard spec exists to measure, and the spawn there uses
// stdio 'ignore' so the real reason (EADDRINUSE) is discarded and it reads as a code
// regression. Same isolation global-setup.ts enforces for ARGUS_CONFIG. A test that
// wants a force-start sets it explicitly on top of this.
export function daemonEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.ARGUS_DAEMON_FORCE_START;
  const home = extra.ARGUS_DAEMON_FILE ? path.dirname(extra.ARGUS_DAEMON_FILE) : fs.mkdtempSync(path.join(os.tmpdir(), 'argus-daemon-'));
  env.ARGUS_GRAPH_DB = extra.ARGUS_GRAPH_DB ?? path.join(home, 'graph.sqlite');
  return daemonRuntimeEnv(home, env);
}

export interface StartOpts {
  // Sets ARGUS_DAEMON_PORT (an env override). Omit when configPath is given so the
  // daemon takes its port from the config's daemonPort (lets a restart move the port).
  port?: number;
  idleMs?: number;
  file?: string;
  // Sets ARGUS_CONFIG to an isolated argus.json - the daemon reads daemonPort/idle
  // from it. Rewriting this file then restarting moves the daemon to the new port.
  configPath?: string;
  // Opt back in to the usage poller, which is off for test daemons by default (it
  // calls the live usage API on a timer). Only the spec that asserts the daemon
  // polls on its own sets this, and it skips when the API is unavailable.
  usagePoll?: boolean;
  // Sets ARGUS_DAEMON_HEAL_MS - how often the daemon re-asserts a missing discovery
  // file. The 10s default is far too slow to wait out in a test.
  healMs?: number;
}

export function uniqueConfigFile(tag: string): string {
  return path.join(os.tmpdir(), `argus-cfg-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
}

export function writeDaemonConfig(configPath: string, cfg: { daemonPort?: number; daemonIdleMs?: number }): void {
  fs.writeFileSync(configPath, JSON.stringify(cfg));
}

export function isPortUp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`http://localhost:${port}/nonce`, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(900, () => { req.destroy(); resolve(false); });
  });
}

// Spawn the daemon and resolve once it has written its discovery file (i.e. it is
// listening). Throws if the file never appears.
export async function startDaemon(opts: StartOpts, entry = DAEMON_JS, startupMs = 10_000): Promise<DaemonHandle> {
  const file = opts.file ?? uniqueDaemonFile('test');
  const env: NodeJS.ProcessEnv = daemonEnv({
    ARGUS_DAEMON_FILE: file,
    // The daemon records daemonLastStartAt (and would run the daily model-data
    // refresh, spawning a real CLI turn) against its config on startup - keep test
    // daemons off the user's real ~/.argus/config.json and skip the refresh.
    ARGUS_CONFIG: opts.configPath ?? uniqueConfigFile('default'),
    ARGUS_MODEL_REFRESH: '0',
    // Same reasoning for the usage poller: a test daemon must not call the live
    // usage API on a timer with the user's OAuth token.
    ARGUS_USAGE_POLL: opts.usagePoll ? '1' : '0',
  });
  if (opts.port != null) env.ARGUS_DAEMON_PORT = String(opts.port);
  else delete env.ARGUS_DAEMON_PORT; // let config drive the port
  if (opts.idleMs != null) env.ARGUS_DAEMON_IDLE_MS = String(opts.idleMs);
  else delete env.ARGUS_DAEMON_IDLE_MS;
  // Deleted rather than merely left unset, for the same reason as FORCE_START above:
  // a suite run from inside an Argus session inherits the serving daemon's environment.
  if (opts.healMs != null) env.ARGUS_DAEMON_HEAL_MS = String(opts.healMs);
  else delete env.ARGUS_DAEMON_HEAL_MS;
  const handle = launchFixtureDaemon(file, [entry], env);
  let port = 0;
  try {
    const ready = await waitFor(() => {
      try {
        const info = readInfo(file);
        if (info.pid !== handle.proc.pid || !Number.isSafeInteger(info.port) || info.port <= 0) return false;
        port = info.port;
        return true;
      } catch { return false; }
    }, startupMs);
    if (!ready) throw Error('daemon did not write a valid discovery file');
    return Object.freeze({ ...handle, port });
  } catch (error) {
    await stopDaemon(handle);
    throw error;
  }
}

export function launchFixtureDaemon(file: string, args: string[], env: NodeJS.ProcessEnv): DaemonHandle {
  const reserved = fixtures.get(file);
  if (!reserved) throw Error('Missing fixture home ownership');
  if ('proc' in reserved) throw Error('Fixture home already claimed');
  reserved.home.verify();
  const children = new Set<ChildProcess>();
  const state: Fixture['state'] = {};
  const home = reserved.home.root;
  const absentAgy = path.join(home, 'absent-agy.exe');
  const isolated = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
    ARGUS_DAEMON_FILE: file, ARGUS_GRAPH_DB: env.ARGUS_GRAPH_DB, ARGUS_AGY_BIN: absentAgy, ARGUS_TEST_RUNTIME_HOME: home,
  };
  const launch = (requested: NodeJS.ProcessEnv) => {
    if (fs.existsSync(absentAgy)) throw Error('Fixture Antigravity executable must be absent');
    const forwarded = Object.fromEntries(Object.entries(requested)
      .filter(([key]) => !Object.prototype.hasOwnProperty.call(isolated, key.toUpperCase())));
    const childEnv = daemonRuntimeEnv(home, { ...forwarded, ...isolated });
    const proc = spawn(process.execPath, ['--require', path.join(__dirname, 'fixtures/daemon-handoff.cjs'), ...args],
      { cwd: ROOT, env: childEnv,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    children.add(proc);
    proc.on('error', () => {}); // Failed launch still emits close; readiness and reaping verify the outcome.
    proc.once('close', () => children.delete(proc));
    proc.on('message', message => {
      const request = message as { type?: string; env?: NodeJS.ProcessEnv } | null;
      if (!state.stop && request?.type === 'fixture-daemon-handoff' && request.env) launch(request.env);
    });
    return proc;
  };
  const proc = launch(env);
  fixtures.set(file, Object.freeze({ ...reserved, proc, children, state }));
  return Object.freeze({ file, proc, port: 0 });
}

export function readInfo(file: string): { port: number; nonce: string; pid: number; version: string; startedAt: number } {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

export async function stopDaemon(h: DaemonHandle | undefined): Promise<void> {
  if (!h) return;
  if (stoppedFixtures.get(h.proc) === h.file) return;
  const fixture = fixtures.get(h.file);
  if (!fixture || !('proc' in fixture) || fixture.proc !== h.proc) throw Error('Fixture ownership mismatch');
  fixture.state.stop ??= Promise.resolve().then(async () => {
    for (const child of fixture.children) if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    if (!await waitFor(() => fixture.children.size === 0, 5000)) throw Error('Fixture daemon exit could not be verified');
    await fixture.home.remove();
    stoppedFixtures.set(fixture.proc, fixture.file);
    fixtures.delete(fixture.file);
  });
  await fixture.state.stop;
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, intervalMs = 100): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return await cond();
}
