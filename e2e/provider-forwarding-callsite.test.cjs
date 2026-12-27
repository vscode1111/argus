const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ChildProcess, execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

// SP-F2a: the same trust decision as hub-provider-trust.test.cjs, but taken at the production call site.
// AppServerRpc launches the forwarding fixture through a real supervisor with no trustedProviderBinaries entry and
// no override, and the end proof offered to the Hub gate must stay false even after the exact job-empty frame.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await sleep(40); }
  assert.fail(what + ' not reached within ' + ms + ' ms');
}
// A liveness probe (signal 0) for assertions only; nothing in this file signals a process by number.
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
const FRAME = 'ARGUS_JOB_EMPTY_V1\n';
const STOP_WAIT_MS = 15000;
const skip = process.platform !== 'win32' && 'Requires the Windows supervisor';
const forwardingScript = path.join(__dirname, 'fixtures/forwarding-provider.cjs');
const refusingScript = path.join(__dirname, 'fixtures/initialize-refusing-provider.cjs');

// Teardown stops only the supervisor this test spawned, through its ChildProcess handle. Until 'exit' fires Node
// holds the process handle, so the PID cannot be reused and TerminateProcess acts on that handle, never on a number.
// The supervisor's job is kill-on-close (argus-supervisor.c), so its end takes the launcher and the worker with it.
const running = proc => proc.exitCode === null && proc.signalCode === null;
const handleKill = proc => running(proc) && ChildProcess.prototype.kill.call(proc);

// Own settings file under the guarded home, chosen before the backend is imported (config.ts captures it at import).
const guardedHome = fs.realpathSync.native(os.userInfo().homedir);
const ownConfig = path.join(guardedHome, 'forwarding-callsite-config-' + randomUUID() + '.json');
if (!skip) {
  assert.equal(guardedHome, fs.realpathSync.native(os.tmpdir()), 'guarded HOME and TEMP');
  assert.equal(guardedHome, fs.realpathSync.native(process.env.ARGUS_TEST_RUNTIME_HOME), 'guarded runtime home');
  fs.writeFileSync(ownConfig, '{}'); // no trustedProviderBinaries, no override
  process.env.ARGUS_CONFIG = ownConfig;
}
const { AppServerRpc } = skip ? {} : require('../out/backend/providers/rpc');
const { resolveCodexBinary } = skip ? {} : require('../out/backend/providers/executable');
const { readConfigFile } = skip ? {} : require('../out/backend/config');

async function closedWithin(state, ms) {
  try { await until(() => state.exited.done, ms, 'owned supervisor close'); return true; } catch { return false; }
}

// Launch through AppServerRpc and a freshly built supervisor. Cleanup is registered before anything is built; the
// owned child and its close observer are captured as soon as start() spawns it, before initialization settles.
async function launch(t, { discover, script = forwardingScript, awaitStart = true }) {
  const saved = { supervisor: process.env.ARGUS_CODEX_SUPERVISOR, bin: process.env.ARGUS_CODEX_BIN, path: process.env.PATH };
  const state = { helper: path.join(guardedHome, 'forwarding-callsite-supervisor-' + randomUUID() + '.exe'),
    trace: path.join(guardedHome, 'forwarding-callsite-' + randomUUID()), stopWaitMs: STOP_WAIT_MS, stop: handleKill };
  // Bounded at every step; files go in `finally`, so a failed stop still finishes cleanup and reports afterwards.
  state.teardown = () => state.finished ??= (async () => {
    const problems = [];
    try {
      if (saved.supervisor === undefined) delete process.env.ARGUS_CODEX_SUPERVISOR; else process.env.ARGUS_CODEX_SUPERVISOR = saved.supervisor;
      if (saved.bin === undefined) delete process.env.ARGUS_CODEX_BIN; else process.env.ARGUS_CODEX_BIN = saved.bin;
      process.env.PATH = saved.path;
      if (state.proc) {
        if (!state.exited.done) {
          state.stop(state.proc);
          if (!await closedWithin(state, state.stopWaitMs)) {
            problems.push(`the owned supervisor did not close within ${state.stopWaitMs} ms of the stop`);
            handleKill(state.proc);
            if (!await closedWithin(state, STOP_WAIT_MS)) problems.push('the owned supervisor did not close after the forced stop');
          }
        }
        // The real disposal path settles the connection; the process is already gone, so it signals nothing.
        if (state.exited.done) state.rpc.dispose();
      } else if (state.rpc?.proc) {
        problems.push('the spawned supervisor was never captured');
        handleKill(state.rpc.proc);
      }
    } finally {
      for (const file of [state.helper, ...['.ready', '.pids', '.finished', ''].map(suffix => state.trace + suffix)]) {
        try { fs.rmSync(file, { force: true }); } catch { /* reported below */ }
      }
      if (state.fixtureDir) fs.rmSync(state.fixtureDir, { recursive: true, force: true });
      if (fs.existsSync(state.helper)) problems.push('the supervisor helper is still present');
    }
    return problems;
  })();
  t.after(async () => {
    const problems = await state.teardown();
    if (!state.acceptProblems) assert.deepEqual(problems, [], 'teardown finished cleanly');
  });
  execFileSync('gcc', ['-O2', '-municode', path.join(__dirname, '../src/backend/native/argus-supervisor.c'), '-o', state.helper],
    { windowsHide: true, timeout: 120000 });
  process.env.ARGUS_CODEX_SUPERVISOR = state.helper;
  assert.equal((readConfigFile().trustedProviderBinaries ?? []).length, 0, 'settings carry no trusted binaries');
  if (discover) {
    // The production default: the constructor resolves the executable itself from PATH, with no override.
    state.fixtureDir = path.join(guardedHome, 'forwarding-callsite-bin-' + randomUUID());
    fs.mkdirSync(state.fixtureDir);
    state.found = path.join(state.fixtureDir, 'codex.exe');
    fs.copyFileSync(process.execPath, state.found);
    delete process.env.ARGUS_CODEX_BIN;
    process.env.PATH = state.fixtureDir + ';' + saved.path;
    assert.equal(resolveCodexBinary(), state.found, 'the resolver picks the forwarding executable first on PATH');
    state.rpc = new AppServerRpc(undefined, [script, state.trace]);
  } else {
    state.found = process.execPath;
    state.rpc = new AppServerRpc(process.execPath, [script, state.trace]);
  }
  if (script === forwardingScript) fs.writeFileSync(state.trace + '.ready', '');
  // The gate's end check, plus a tee of the evidence pipe so the test can wait for the exact frame and its completion.
  state.frame = { bytes: '', ended: false };
  state.gate = { observeProviderEnd: (proc, check) => {
    if (state.proc !== proc) {
      state.proc = proc;
      state.exited = { done: false };
      proc.once('close', () => { state.exited.done = true; });
      const pipe = proc.stdio[3];
      pipe.on('data', chunk => { state.frame.bytes += chunk.toString('latin1'); });
      pipe.once('end', () => { state.frame.ended = true; });
    }
    state.proven = check;
  } };
  state.rpc.observeProviderEnd(state.gate);
  assert.equal(state.proven, undefined, 'no process before start');
  state.starting = state.rpc.start();
  state.starting.catch(() => { /* awaited by the caller */ });
  // initialize() spawns before its first await, so the owned child exists now even if initialization later fails.
  state.rpc.observeProviderEnd(state.gate);
  if (!awaitStart) return state;
  await state.starting;
  assert.equal(typeof state.proven, 'function');
  assert.equal(path.resolve(state.proc.spawnargs[1]), path.resolve(state.found), 'the supervisor launched the expected executable');
  assert.equal(path.resolve(state.proc.spawnfile), path.resolve(state.helper));
  return state;
}

async function forwardTurn(state) {
  await state.rpc.request('thread/start', { cwd: guardedHome, sandbox: 'workspace-write' });
  await state.rpc.request('turn/start', { threadId: 'forwarded', input: [{ type: 'text', text: 'Hold inventory' }] });
  state.pids = JSON.parse(fs.readFileSync(state.trace + '.pids', 'utf8'));
}

test.after(() => { try { fs.rmSync(ownConfig, { force: true }); } catch { /* best effort */ } });

for (const [name, discover] of [['an explicit executable', false], ['the constructor default discovered on PATH', true]]) {
  test(`SP-F2a a forwarded turn launched through AppServerRpc with ${name} is never proven ended`, { skip }, async t => {
    const state = await launch(t, { discover });
    await forwardTurn(state);
    await until(() => !alive(state.pids.launcher), 15000, 'launcher exit');
    assert.equal(state.proven(), false, 'launcher exit alone proves nothing');
    // The supervisor ends the forwarded worker with its job, then writes exactly one frame and closes the pipe.
    await until(() => state.frame.ended, 15000, 'evidence pipe completion');
    assert.equal(state.frame.bytes, FRAME, 'exactly the job-empty frame');
    assert.equal(alive(state.pids.worker), false, 'job empty means the forwarded worker is gone');
    await sleep(100);
    assert.equal(state.proven(), false, 'valid supervisor evidence does not trust an unlisted binary');
  });
}

test('SP-F2a teardown stops the owned supervisor when the test fails before the launcher exits', { skip }, async t => {
  const state = await launch(t, { discover: true });
  await state.rpc.request('thread/start', { cwd: guardedHome, sandbox: 'workspace-write' });
  const pids = JSON.parse(fs.readFileSync(state.trace + '.pids', 'utf8'));
  assert.ok(running(state.proc), 'supervisor running while the launcher is still up');
  assert.deepEqual(await state.teardown(), []);
  assert.equal(state.exited.done, true, 'the owned supervisor closed');
  assert.equal(running(state.proc), false);
  assert.equal(fs.existsSync(state.helper), false, 'helper removed after the supervisor exit');
  await until(() => !alive(pids.launcher) && !alive(pids.worker), 5000, 'job descendants gone with the supervisor');
});

test('SP-F2a teardown captures and stops the supervisor when initialization fails after the spawn', { skip }, async t => {
  const state = await launch(t, { discover: false, script: refusingScript, awaitStart: false });
  assert.ok(state.proc, 'the owned supervisor was captured at spawn');
  await assert.rejects(state.starting, /initialization refused/);
  assert.ok(running(state.proc), 'the supervisor outlives the refused initialization');
  assert.deepEqual(await state.teardown(), []);
  assert.equal(state.exited.done, true, 'the owned supervisor closed');
  assert.equal(fs.existsSync(state.helper), false);
});

test('SP-F2a a stalled stop is bounded, forced through the handle, awaited and cleaned up before it is reported', { skip }, async t => {
  const state = await launch(t, { discover: false });
  t.after(() => { if (state.proc) handleKill(state.proc); }); // safety net for a mutant; a no-op when teardown worked
  await state.rpc.request('thread/start', { cwd: guardedHome, sandbox: 'workspace-write' });
  state.stopWaitMs = 1000;
  state.stop = () => false; // the first stop has no effect
  const problems = await state.teardown();
  state.acceptProblems = true;
  assert.deepEqual(problems, ['the owned supervisor did not close within 1000 ms of the stop']);
  assert.equal(state.exited.done, true, 'the forced stop was awaited');
  assert.equal(fs.existsSync(state.helper), false, 'cleanup ran before the failure was reported');
});

test('SP-F2a teardown signals no process by number, so a reused fixture PID is left alone', { skip }, async t => {
  const state = await launch(t, { discover: false });
  await forwardTurn(state);
  await until(() => state.frame.ended && state.exited.done, 15000, 'fixture and supervisor gone');
  // The recorded launcher and worker PIDs now name a live process the fixture did not start: a decoy this test owns.
  const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => handleKill(decoy));
  await until(() => decoy.pid && alive(decoy.pid), 5000, 'decoy running');
  state.pids = { launcher: decoy.pid, worker: decoy.pid };
  fs.writeFileSync(state.trace + '.pids', JSON.stringify(state.pids));
  const signalled = [], realKill = process.kill;
  process.kill = (pid, signal) => (signal === 0 ? realKill.call(process, pid, 0) : (signalled.push([pid, signal ?? 'SIGTERM']), true));
  let problems;
  try { problems = await state.teardown(); } finally { process.kill = realKill; }
  assert.deepEqual(problems, []);
  assert.deepEqual(signalled, [], 'teardown sent no signal by PID');
  assert.ok(running(decoy), 'the process now holding the recorded PID is untouched');
});
