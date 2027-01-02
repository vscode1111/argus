// Swap the Argus daemon to a target build from outside its own process tree,
// optionally after a delay. Needed when the restart is requested from INSIDE an
// Argus conversation: the CLI serving that conversation is a child of the
// daemon, and its stdout pipe breaks the moment the daemon dies; an immediate
// daemon-stop kills the very turn that asked for it. Scheduling this script
// detached with --delay lets the turn finish first.
//
// Usage: node restart-daemon-detached.js [--delay <ms>] [--daemon-js <path>] [--print-env] [--force]
//        node restart-daemon-detached.js --stop-only --expected-pid <pid> [--require-drained]
//   --delay      ms to wait before acting (default 0)
//   --daemon-js  daemon build to start; default: newest
//                ~/.vscode/extensions/local.argus-*/out/backend/daemon.js
//   --print-env  print which caller-scoped variables would be stripped, then exit
//   --force      replace the daemon even if it already runs the target version
//                (to clear an inherited environment without a version bump)
//
// The replacement daemon never inherits the caller's conversation environment
// (CODEX_*, CLAUDECODE, CLAUDE_CODE_*, ANTHROPIC_*, *_PROXY, VSCODE_*, ...): those
// are stripped, and only values persisted in the Windows user/machine environment
// are kept. See buildDaemonEnv().
//
// Spawn it detached so it survives the caller (and the caller's CLI):
//   node -e "const{spawn}=require('child_process');spawn(process.execPath,
//     ['<this file>','--delay','15000'],
//     {detached:true,stdio:'ignore',windowsHide:true}).unref()"
//
// Sequence (target-first, to win the respawn race): any still-open VS Code
// window running an OLD extension install respawns its own build via
// ensureDaemon within the same second the daemon dies (observed 2026-08-06:
// a 0.0.80 window respawned 0.0.80 while 0.0.82 was installed). A
// kill-then-start script loses that race. So instead:
//   1. Spawn the TARGET build with ARGUS_DAEMON_FORCE_START=1. It skips the
//      single-instance guard and retries EADDRINUSE every 200ms for ~5s,
//      camping on the port the old daemon still holds.
//   2. ~1.2s later, kill the discovery-file pid. The port frees; the camping
//      target binds within 200ms and writes the discovery file. An old-install
//      daemon spawned by a racing ensureDaemon boots slower than that, then
//      exits via its own single-instance guard or non-force EADDRINUSE.
//   3. ~6s later, verify the discovery file shows the target version; retry
//      the whole sequence once if not.
// A daemon registered at the target version is never killed (pre-check per
// attempt), so racing against a window that runs the TARGET install is fine.
// Appends what it did to restart-daemon-detached.log next to it.

const { spawn } = require('child_process');
const { ordinaryQueueGate, ordinaryQueueRefusal } = require('./ordinary-queue-gate');
const fs = require('fs');
const os = require('os');
const path = require('path');
const system32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

const CURRENT_FILE = path.join(os.homedir(), '.argus', 'daemon.json');
const LEGACY_FILE = path.join(os.homedir(), '.claude', 'argus-daemon.json');
const LOG = path.join(__dirname, 'restart-daemon-detached.log');
const MAX_ATTEMPTS = 2;

function log(msg) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`); } catch { /* best-effort */ }
}

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function newestInstalledDaemon() {
  const extDir = path.join(os.homedir(), '.vscode', 'extensions');
  let names;
  try { names = fs.readdirSync(extDir); } catch { return undefined; }
  const installs = names
    .filter((n) => /^local\.argus-\d+\.\d+\.\d+$/.test(n))
    .sort((a, b) => {
      const va = a.split('-').pop().split('.').map(Number);
      const vb = b.split('-').pop().split('.').map(Number);
      return (va[0] - vb[0]) || (va[1] - vb[1]) || (va[2] - vb[2]);
    });
  if (!installs.length) return undefined;
  return path.join(extDir, installs[installs.length - 1], 'out', 'backend', 'daemon.js');
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}

// {pid, version, port, alive} from the discovery file, or undefined.
function readOwner() {
  try {
    // Re-resolve on every read: the replacement may migrate a legacy registration.
    const file = process.env.ARGUS_DAEMON_FILE
      || (fs.existsSync(CURRENT_FILE) ? CURRENT_FILE : LEGACY_FILE);
    const info = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (info && typeof info.pid === 'number') return { ...info, alive: isAlive(info.pid) };
  } catch { /* no file */ }
  return undefined;
}

// The daemon is long-lived and every CLI it spawns inherits its environment, so it
// must not inherit the transient environment of whoever ran this script. Observed
// 2026-11-13: an update run from a Codex turn left that turn's variables in the
// daemon, and every Claude CLI it spawned afterwards failed with
// "401 token expired or incorrect" while the same CLI worked from a clean shell.
// Variables of these families describe the CALLING conversation (its session,
// message socket, sandbox, proxy, API override), never the user's machine.
const CALLER_SCOPED = [
  /^CODEX_/i,
  /^CLAUDECODE$/i,
  /^CLAUDE_CODE_/i,
  /^CLAUDE_AGENT_SDK/i,
  /^CLAUDE_PID$/i,
  /^ANTHROPIC_/i,
  /^API_TIMEOUT_MS$/i,
  /^OPENAI_/i,
  /^(HTTP|HTTPS|ALL|NO|FTP)_PROXY$/i,
  /^ELECTRON_RUN_AS_NODE$/i,
  /^VSCODE_/i,
  /^ARGUS_DAEMON_FORCE_START$/i,
];
const NODE_LOADER = /^NODE_(?:OPTIONS|PATH|COMPILE_CACHE|PRESERVE_SYMLINKS|ICU_DATA|V8_COVERAGE|REDIRECT_WARNINGS|REPL_EXTERNAL_MODULE)$/i;

// Persistent Windows environment (machine, then user, which wins), so a variable the
// user deliberately configured - a corporate HTTPS_PROXY, an ANTHROPIC_BASE_URL -
// survives the strip with its persistent value. Names are lowercased for lookup.
function persistentEnv() {
  const out = new Map();
  if (process.platform !== 'win32') return out;
  const { execFileSync } = require('child_process');
  const keys = [
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    'HKCU\\Environment',
  ];
  for (const key of keys) {
    let text = '';
    const reg = path.win32.join(system32, 'reg.exe');
    try { text = execFileSync(reg, ['query', key], { encoding: 'utf8', windowsHide: true }); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s{4}(\S(?:.*?\S)?)\s{4}(REG_SZ|REG_EXPAND_SZ)\s{4}(.*)$/);
      if (!m) continue;
      const value = m[2] === 'REG_EXPAND_SZ'
        ? m[3].replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all)
        : m[3];
      out.set(m[1].toLowerCase(), { name: m[1], value });
    }
  }
  return out;
}

function buildDaemonEnv(base = process.env) {
  const persistent = persistentEnv();
  const env = {};
  const stripped = [];
  const restored = [];
  for (const [name, value] of Object.entries(base)) {
    if (NODE_LOADER.test(name)) { stripped.push(name); continue; }
    if (!CALLER_SCOPED.some((re) => re.test(name))) { env[name] = value; continue; }
    const p = persistent.get(name.toLowerCase());
    if (p) { env[name] = p.value; restored.push(name); } else stripped.push(name);
  }
  // A persistent variable the caller had unset is put back as well.
  for (const p of persistent.values()) {
    if (CALLER_SCOPED.some((re) => re.test(p.name)) && !(p.name in env)
      && !/^ARGUS_DAEMON_FORCE_START$/i.test(p.name)) {
      env[p.name] = p.value;
      restored.push(p.name);
    }
  }
  return { env, stripped, restored };
}

// --print-env: report what the daemon environment would be (names only) and exit,
// so the sanitising can be checked without touching a live daemon.
if (process.argv.includes('--print-env')) {
  const { stripped, restored } = buildDaemonEnv();
  console.log(`stripped: ${stripped.sort().join(', ') || '(none)'}`);
  console.log(`persistent kept: ${restored.sort().join(', ') || '(none)'}`);
  process.exit(0);
}

// A graph swap needs a stopped writer before any replacement opens the path.
// Require the operator's recorded PID, the current registration, and loopback health to agree.
async function stopRecordedOwner() {
  const pid = Number(arg('--expected-pid', ''));
  const owner = readOwner();
  if (!Number.isInteger(pid) || pid < 1 || owner?.pid !== pid || !owner.alive
    || !Number.isInteger(owner.port) || owner.port < 1 || owner.port > 65535) throw Error('Recorded daemon identity changed');
  const reply = await fetch(`http://127.0.0.1:${owner.port}/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  const health = await reply.json();
  const current = readOwner();
  if (!reply.ok || health.pid !== pid || current?.pid !== pid || current.port !== owner.port) throw Error('Serving daemon identity changed');
  // Always, not only with --require-drained: a replacement that predates the ordinary proof would arm and dispatch these rows.
  const refusal = ordinaryQueueRefusal(health);
  if (refusal) throw Error(refusal);
  if (process.argv.includes('--require-drained') && (health.graphDrain?.ready !== true || health.graphDrain?.fenced !== true)) {
    throw Error('Graph window drain has not cleared. Keep the daemon running.');
  }
  process.kill(pid);
  const end = Date.now() + 5000;
  while (isAlive(pid) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
  if (isAlive(pid)) throw Error('Recorded daemon did not stop');
  log(`stopped recorded daemon pid ${pid}; no replacement started`);
  console.log(`Stopped recorded daemon PID ${pid}`);
}

if (process.argv.includes('--stop-only')) {
  stopRecordedOwner().catch(error => { console.error(error.message); process.exitCode = 1; });
  return;
}

const delay = Number(arg('--delay', '0'));
const daemonJs = arg('--daemon-js', '') || newestInstalledDaemon();
// Known only for installed-extension paths; a repo out/ build has no version
// in its path, so verification degrades to logging the final owner.
const targetVersion = daemonJs ? (daemonJs.match(/local\.argus-(\d+\.\d+\.\d+)/) || [])[1] : undefined;
// --force replaces the daemon even when it already runs the target version - the
// only way to clear an inherited environment without a version bump. The pid
// registered at launch is the one being replaced; a different pid at the target
// version (our replacement, or one that won the race) counts as done.
const force = process.argv.includes('--force');
const requireReplacement = process.argv.includes('--require-replacement');
const expectedPid = Number(arg('--expected-pid', ''));
const startedPids = new Set();
let replacedPid;

function reportReplacement(owner) {
  if (!requireReplacement) return true;
  if (owner.pid === expectedPid || !startedPids.has(owner.pid)) return false;
  console.log(JSON.stringify({ restarted: true, pid: owner.pid }));
  return true;
}

// True when this owner is the one we were asked to replace, not merely an older build.
function mustReplace(owner) {
  if (!owner || !owner.alive) return false;
  if (!targetVersion || owner.version !== targetVersion) return true;
  return force && owner.pid === replacedPid;
}

function attempt(n) {
  const owner = readOwner();
  if (n === 1 && force) replacedPid = owner && owner.alive ? owner.pid : undefined;
  if (requireReplacement && n === 1 && (!force || !targetVersion || !Number.isInteger(expectedPid) || expectedPid < 1 || replacedPid !== expectedPid)) {
    console.error('Strict restart requires an installed target and the recorded serving PID');
    process.exitCode = 1;
    return;
  }
  if (owner && owner.alive && targetVersion && !mustReplace(owner)) {
    if (!reportReplacement(owner)) process.exitCode = 1;
    log(`daemon already v${targetVersion} (pid ${owner.pid}); nothing to do`);
    return;
  }
  // The same downgrade gate as --stop-only: the old daemon is asked once more before anything starts, so a replacement that
  // might not know the ordinary queue never opens the ledger while rows are queued or their state is unknown.
  if (owner && owner.alive && Number.isInteger(owner.port)) {
    ordinaryQueueGate(owner.port).then(refusal => {
      if (refusal) { log(`refused: ${refusal}`); console.error(refusal); process.exitCode = 1; return; }
      launch(n, owner);
    });
    return;
  }
  launch(n, owner);
}

function launch(n, owner) {
  const { env, stripped, restored } = buildDaemonEnv();
  if (process.platform === 'win32') {
    for (const name of Object.keys(env)) {
      if (/^(comspec|NoDefaultCurrentDirectoryInExePath)$/i.test(name)) delete env[name];
    }
    env.ComSpec = path.win32.join(system32, 'cmd.exe');
    env.NoDefaultCurrentDirectoryInExePath = '1';
  }
  const child = spawn(process.execPath, [daemonJs], {
    cwd: os.homedir(),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...env, ARGUS_DAEMON_FORCE_START: '1' },
  });
  if (requireReplacement) {
    if (child.pid) startedPids.add(child.pid);
    child.once('error', () => log('replacement process could not start'));
  }
  child.unref();
  log(`attempt ${n}: started ${daemonJs} (pid ${child.pid}, force-start, camping on the port)`);
  log(`  env: stripped caller-scoped [${stripped.sort().join(', ')}]; persistent kept [${restored.sort().join(', ')}]`);

  setTimeout(async () => {
    const cur = readOwner();
    if (mustReplace(cur) && (!requireReplacement || (cur.pid === expectedPid && child.pid && child.exitCode === null))) {
      // A last read just before the stop, so rows queued since the first one are not left to the replacement.
      const refusal = Number.isInteger(cur.port) ? await ordinaryQueueGate(cur.port) : undefined;
      if (refusal) {
        log(`refused before the stop: ${refusal}`);
        console.error(refusal);
        // The replacement was started first and retries for the port for several seconds: stop it, or it takes over once the
        // old daemon goes, which is the outcome the gate refused.
        try { process.kill(child.pid); log(`stopped the replacement pid ${child.pid}`); } catch { /* already gone */ }
        process.exitCode = 1;
        return;
      }
      try {
        process.kill(cur.pid);
        log(`killed old daemon pid ${cur.pid} (v${cur.version}, port ${cur.port})`);
      } catch (err) {
        log(`failed to kill pid ${cur.pid}: ${err.message}`);
      }
    }

    setTimeout(() => {
      const fin = readOwner();
      if (fin && fin.alive && targetVersion && !mustReplace(fin) && reportReplacement(fin)) {
        log(`success: daemon now pid ${fin.pid} v${fin.version} on port ${fin.port}${force ? ` (forced, replaced pid ${replacedPid})` : ''}`);
        return;
      }
      if (fin && fin.alive && !targetVersion) {
        log(`final owner: pid ${fin.pid} v${fin.version} on port ${fin.port} (target version unknown, verify manually)`);
        return;
      }
      const state = fin && fin.alive ? `still v${fin.version} (pid ${fin.pid}${force && fin.pid === replacedPid ? ', the pid being replaced' : ''})` : 'no live daemon registered';
      if (n < MAX_ATTEMPTS) {
        log(`${state}; retrying`);
        return attempt(n + 1);
      }
      log(`gave up: ${state}`);
      if (requireReplacement) process.exitCode = 1;
    }, 6000);
  }, 1200);
}

if (!daemonJs || !fs.existsSync(daemonJs)) {
  log(`no daemon build found (looked for: ${daemonJs}); aborting`);
  process.exit(1);
}
setTimeout(() => attempt(1), delay);
