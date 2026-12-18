// Hub-local interlock wiring in session.ts, over a real server with a scripted Codex transport:
// Stop ordering against queued sends, the Stop rule for every handler that ends work, and
// sessions the Hub has not committed staying out of every listing, attach and replay path.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-interlock-session-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_ORCHESTRATOR_RUNS = path.join(dir, 'runs');
process.env.ARGUS_USAGE_POLL = '0';
process.env.ARGUS_MODEL_REFRESH = '0';
// listAllSessions scans the home folder's transcripts: point it at an empty one.
process.env.USERPROFILE = process.env.HOME = path.join(dir, 'home');
fs.mkdirSync(process.env.HOME);

const { startServer } = require(path.join(out, 'backend/index'));
const { providers } = require(path.join(out, 'backend/providers/registry'));
const { CodexSession } = require(path.join(out, 'backend/providers/codex'));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock, HubUnavailable, installHubInterlockForTest } = require(path.join(out, 'backend/hubInterlock'));
const agentDelivery = require(path.join(out, 'backend/agentDelivery'));
const { listAgentStates } = require(path.join(out, 'backend/channel'));
const sessionHistory = require(path.join(out, 'backend/sessionHistory'));

// Process-wide, installed before any test: a termination aimed at a fake process never reaches the OS, even from a
// timer that outlives the test that armed it. after() asserts none was attempted and none is still armed.
const FAKE_PIDS = new Set([4343, 998001]);
const escapedKills = [];
const osExecFileSync = cp.execFileSync;
cp.execFileSync = function guardedExecFileSync(binary, args, options) {
  if (binary === 'taskkill' && FAKE_PIDS.has(Number(args?.[args.indexOf('/PID') + 1]))) { escapedKills.push(args.join(' ')); return ''; }
  return osExecFileSync.call(this, binary, args, options);
};

const UI_ORIGIN = 'http://localhost:5173';
const sockets = [], runtimes = [], calls = [];
const native = providers().find(p => p.descriptor.id === 'codex');
const previous = { create: native.createSession, validate: native.validate };
let server, store, interlock, turn = 0, validateGate, startGate;
const admits = [];
let holding = false, held = [];
const hubDouble = {
  admit(request) {
    admits.push(request);
    const reply = { result: 'authorized', operationKey: request.operationKey, windowMs: 30000, bindingGeneration: request.bindingGeneration };
    return holding ? new Promise(resolve => held.push(() => resolve(reply))) : Promise.resolve(reply);
  },
  decide: () => Promise.reject(new HubUnavailable()),
  report: async () => {},
};
const holdHub = () => { holding = true; };
const releaseHub = () => { holding = false; for (const next of held.splice(0)) next(); };

before(async () => {
  const rpc = {
    pid: 4343, start: async () => { const gate = startGate; startGate = undefined; if (gate) await gate.promise; }, dispose: () => {}, respond() {}, reject() {},
    request: async (method, input, beforeWrite, afterWrite, onResult) => {
      beforeWrite?.();
      calls.push({ method, input });
      afterWrite?.();
      const result = method === 'thread/start' ? { thread: { id: randomUUID() } } : method === 'thread/resume' ? { thread: { id: input.threadId } }
        : method === 'turn/start' ? { turn: { id: `hub-session-turn-${++turn}` } } : {};
      onResult?.(result);
      if (method === 'turn/interrupt') {
        const target = runtimes.find(r => r.threadId === input.threadId);
        setImmediate(() => target?.receive('turn/completed', { threadId: input.threadId, turn: { id: target.activeTurnId, status: 'interrupted' } }));
      }
      return result;
    },
  };
  // A held validation keeps configureSession awaiting inside the ordered queue.
  native.validate = async () => { const gate = validateGate; validateGate = undefined; if (gate) await gate.promise; };
  native.createSession = state => { const r = new CodexSession(state, rpc, native.validate); runtimes.push(r); return r; };
  store = new HubInterlockStore(path.join(dir, 'interlock.sqlite'));
  interlock = new HubInterlock({ store, hub: hubDouble, evidenceOf: () => ({ kind: 'none' }) });
  installHubInterlockForTest(interlock);
  server = await startServer({ port: 0 });
});
after(async () => {
  const states = listAgentStates();
  const armed = states.filter(state => state.stopKillTimer).length;
  native.createSession = previous.create; native.validate = previous.validate;
  installHubInterlockForTest(undefined);
  for (const ws of sockets) ws.terminate();
  for (const runtime of runtimes) { try { runtime.dispose(); } catch { /* scripted transport */ } }
  server?.close();
  require(path.join(out, 'backend/sessionStats')).closeStatsDatabase();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  // The guard stays until no timer can fire through the restored OS call: each one still armed is cleared first.
  let late = 0;
  for (const state of states) if (state.stopKillTimer) { clearTimeout(state.stopKillTimer); state.stopKillTimer = null; late++; }
  cp.execFileSync = osExecFileSync;
  assert.deepEqual([escapedKills, armed, late], [[], 0, 0], 'a termination of a fake process escaped its test, or a Stop kill timer outlived the suite');
});

async function until(predicate, label, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${typeof label === 'function' ? label() : label}`);
    await new Promise(r => setTimeout(r, 10));
  }
}
const settle = (ms = 150) => new Promise(r => setTimeout(r, ms));
function deferred() { let resolve; const promise = new Promise(ok => { resolve = ok; }); return { promise, resolve }; }
function socketUrl(params) {
  const url = new URL(`ws://127.0.0.1:${server.port}/agent`);
  url.searchParams.set('nonce', server.nonce); url.searchParams.set('dir', dir);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url;
}
async function open(params, origin) {
  const ws = new WebSocket(socketUrl(params), origin ? { headers: { Origin: origin } } : undefined);
  ws.seen = []; ws.on('message', raw => ws.seen.push(JSON.parse(raw.toString())));
  sockets.push(ws);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return ws;
}
const panel = (name, origin = UI_ORIGIN) => open({ panel: `${name}-${randomUUID()}` }, origin);
const send = (ws, message) => ws.send(JSON.stringify(message));
const turnStarts = () => calls.filter(call => call.method === 'turn/start').length;
const interrupts = () => calls.filter(call => call.method === 'turn/interrupt').length;
async function reply(ws, predicate, label) {
  await until(() => ws.seen.some(predicate), label);
  return ws.seen.find(predicate);
}
// The first frame after this request that is its reply: the named type (echoing the request ID
// when the reply carries one) or a notice for it. Not every handler echoes the request ID.
// The close code of a connection the server refuses right after the upgrade, or 'open' when it stays up.
async function closeCodeOf(params, origin) {
  const ws = await open(params, origin);
  return new Promise(resolve => { ws.once('close', code => resolve(code)); setTimeout(() => resolve('open'), 1000); });
}
async function request(ws, message, type) {
  const requestId = randomUUID(), mark = ws.seen.length;
  send(ws, { ...message, requestId });
  const answers = m => m.type === type && (m.requestId === undefined || m.requestId === requestId)
    || m.type === 'providerNotice' && (m.requestId === requestId || m.requestId === undefined && m.code);
  await until(() => ws.seen.slice(mark).some(answers), type);
  return ws.seen.slice(mark).find(answers);
}
async function configure(ws) {
  const mark = ws.seen.length;
  send(ws, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await until(() => ws.seen.slice(mark).some(m => m.type === 'sessionConfigured' || m.type === 'providerError'), 'configureSession');
}
async function firstTurn(ws, text, configured = false) {
  if (!configured) await configure(ws);
  const startsBefore = turnStarts();
  send(ws, { type: 'send', text, mode: 'plan' });
  await until(() => turnStarts() === startsBefore + 1, 'first turn/start');
  const runtime = runtimes[runtimes.length - 1];
  await until(() => runtime.state.sessionId, 'session id');
  return runtime;
}
const complete = async runtime => {
  runtime.receive('turn/completed', { threadId: runtime.threadId, turn: { id: runtime.activeTurnId, status: 'completed' } });
  await until(() => !runtime.busy, 'turn end');
};
function makeManaged(sessionId, selection) {
  if (!store.identity(sessionId)) store.recordFirst(sessionId, 'plain');
  store.beginTransition(sessionId, 'adopt', `T-${sessionId}`, 'acme');
  store.resolveTransition(sessionId, `T-${sessionId}`, 'commit', { bindingGeneration: 1, selection: { ...selection }, mode: 'plan' });
}
async function managedOwner(name) {
  const owner = await panel(name);
  const runtime = await firstTurn(owner, `${name} first plain turn`);
  await complete(runtime);
  makeManaged(runtime.state.sessionId, runtime.state.selection);
  return { owner, runtime, sessionId: runtime.state.sessionId, state: runtime.state };
}
const runtimeOf = state => state.runtime;

// --- Finding 1: Stop ordering ---------------------------------------------------------------

test('an owner Stop queued after a send fences that send, and is accepted before the Hub answers', async () => {
  const { owner, sessionId, state } = await managedOwner('ordered-stop');
  const startsBefore = turnStarts(), admitsBefore = admits.length;
  // configureSession waits on validation inside the ordered queue, so the send and the Stop
  // behind it are handled back to back once it resolves.
  const validation = validateGate = deferred();
  send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  holdHub();
  const stopId = randomUUID();
  send(owner, { type: 'send', text: 'managed start, then stopped', mode: 'plan' });
  send(owner, { type: 'stop', requestId: stopId });
  validation.resolve();
  await reply(owner, m => m.type === 'sessionStopAccepted' && m.requestId === stopId, 'Stop accepted');
  assert.ok(held.length <= 1, 'the Stop waited for the Hub');
  releaseHub();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'the send queued before the Stop was written after it');
  const asked = admits.slice(admitsBefore);
  for (const admission of asked) assert.equal(store.journal(admission.operationKey).state, 'abandoned');
  assert.equal(runtimeOf(state)?.busy ?? false, false);
  // Control: without the Stop the same managed send is written.
  send(owner, { type: 'send', text: 'managed start', mode: 'plan' });
  await until(() => turnStarts() === startsBefore + 1, () => 'managed turn/start ' + JSON.stringify(owner.seen.filter(m => /notice|error|done/i.test(m.type)).slice(-4)));
  assert.equal(store.identity(sessionId).state, 'managed');
  await complete(runtimeOf(state));
});

// The reviewer's held-switch order: the send is held at the Hub first, then a model switch waits on validation, then
// Stop arrives behind it. The Hub answers while the switch still waits: the arrival fence keeps the start out.
test('an owner Stop behind a held model switch fences the send the Hub is still admitting', async () => {
  const { owner, sessionId, state } = await managedOwner('arrival-fence');
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(sessionId);
  holdHub();
  send(owner, { type: 'send', text: 'managed start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const validation = validateGate = deferred();
  send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  const stopId = randomUUID();
  send(owner, { type: 'stop', requestId: stopId });
  await settle(30);
  releaseHub();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'no start went out while the Stop waited behind the switch');
  validation.resolve();
  await reply(owner, m => m.type === 'sessionStopAccepted' && m.requestId === stopId, 'Stop accepted');
  assert.equal(store.cancellation(sessionId), generation + 1);
  assert.equal(store.journal(admits[admitsBefore].operationKey).state, 'abandoned');
  assert.equal(runtimeOf(state)?.busy ?? false, false);
});

// An expanded worker without an approval host cannot be stopped by a tokenless UI: the Stop is refused, so arriving
// it must not fence the start that is being admitted.
test('a Stop refused for an expanded worker without an approval host fences nothing', async t => {
  const { owner, sessionId, state } = await managedOwner('expanded-exclusion');
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(sessionId);
  holdHub();
  send(owner, { type: 'send', text: 'managed start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  // The session becomes an expanded worker while its start is being admitted.
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService();
  const original = graph.isExpandedWorker;
  graph.isExpandedWorker = id => id === sessionId || original.call(graph, id);
  t.after(() => { graph.isExpandedWorker = original; });
  const answer = await request(owner, { type: 'stop' }, 'sessionStopAccepted');
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
  releaseHub();
  await until(() => turnStarts() === startsBefore + 1, 'the held start went out');
  assert.equal(store.cancellation(sessionId), generation);
  graph.isExpandedWorker = original;
  await complete(runtimeOf(state));
});

// The arrival fence only runs for a Stop that will certainly target the pending work. Each exclusion keeps the
// held start alive: it goes out once the Hub answers.
async function heldStartThen(name, act) {
  const ctx = await managedOwner(name);
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(ctx.sessionId);
  holdHub();
  send(ctx.owner, { type: 'send', text: `${name}: managed start, held at the Hub`, mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const answer = await act(ctx);
  releaseHub();
  await until(() => turnStarts() === startsBefore + 1, 'the held start went out');
  assert.equal(store.cancellation(ctx.sessionId), generation, 'nothing advanced the cancellation');
  await complete(runtimeOf(ctx.state));
  return answer;
}

test('a Stop queued behind a new-session request does not fence the old session\'s held start', async () => {
  await heldStartThen('retarget-exclusion', async ({ owner }) => {
    const validation = validateGate = deferred();
    send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
    await settle(30);
    send(owner, { type: 'newSession' });
    const stopId = randomUUID();
    send(owner, { type: 'stop', requestId: stopId });
    await settle(30);
    return () => validation.resolve();
  }).then(resolve => resolve());
});

test('a Stop whose expected target is rejected fences nothing', async () => {
  const answer = await heldStartThen('expected-exclusion', ({ owner, sessionId }) =>
    request(owner, { type: 'stop', expectedSessionId: sessionId, expectedWorkspace: path.join(dir, 'elsewhere') }, 'sessionStopAccepted'));
  assert.equal(answer.code, 'agent_forbidden');
});

// R4-7: each field that makes the ordered handler check the target excludes the arrival fence on its own. Removing
// any one exclusion fences a start this rejected Stop never owned.
test('a UI Stop carrying an invalid agent token is refused and fences nothing', async () => {
  const answer = await heldStartThen('token-exclusion', ({ owner }) =>
    request(owner, { type: 'stop', agentToken: 'not-a-token' }, 'sessionStopAccepted'));
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a Stop naming only a wrong expected session is refused and fences nothing', async () => {
  const answer = await heldStartThen('expected-session-exclusion', ({ owner }) =>
    request(owner, { type: 'stop', expectedSessionId: `codex:${randomUUID()}` }, 'sessionStopAccepted'));
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a Stop naming only a wrong expected workspace is refused and fences nothing', async () => {
  const answer = await heldStartThen('expected-workspace-exclusion', ({ owner }) =>
    request(owner, { type: 'stop', expectedWorkspace: path.join(dir, 'elsewhere') }, 'sessionStopAccepted'));
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a strict-link Stop that names no expected target is refused and fences nothing', async () => {
  const answer = await heldStartThen('strict-exclusion', async ({ sessionId }) => {
    const strict = await open({ purpose: 'dashboard-target', session: sessionId, provider: 'codex' }, UI_ORIGIN);
    return request(strict, { type: 'stop' }, 'sessionStopAccepted');
  });
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a Stop from a client whose session selection was refused fences nothing', async () => {
  const answer = await heldStartThen('blocked-exclusion', async ({ owner }) => {
    const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
    const viewer = await open({ panel: panelId }, UI_ORIGIN);
    send(viewer, { type: 'resumeSession', id: `codex:${randomUUID()}` });
    await reply(viewer, m => m.type === 'providerNotice' || m.type === 'sessionLoaded', 'resume answered');
    return request(viewer, { type: 'stop' }, 'sessionStopAccepted');
  });
  assert.equal(answer.type, 'providerNotice');
});

test('a tokenless non-UI Stop is refused and fences nothing', async () => {
  const answer = await heldStartThen('script-exclusion', ({ owner }) => {
    const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
    return open({ panel: panelId }).then(script => request(script, { type: 'stop' }, 'sessionStopAccepted'));
  });
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'hub_stop_forbidden']);
});

// A browsing client's queued send moves it to the browsed session's entry, so its Stop behind that send targets the
// browsed session. Arriving, that Stop must not fence the owner's held start in the entry it is leaving. The browsed
// session is a Claude transcript in the test's own home folder, and its CLI is a fake: nothing reaches the OS.
function browsedClaudeTranscript() {
  const uuid = randomUUID();
  const folder = path.join(process.env.HOME, '.claude', 'projects', path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(folder, `${uuid}.jsonl`), [
    { type: 'user', uuid: randomUUID(), sessionId: uuid, cwd: dir, timestamp: at, message: { role: 'user', content: 'browsed question' } },
    { type: 'assistant', uuid: randomUUID(), sessionId: uuid, cwd: dir, timestamp: at,
      message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'browsed answer' }] } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
  return `claude:${uuid}`;
}
function fakeClaudeSpawn(t) {
  const writes = [], kills = [];
  const proc = new EventEmitter();
  proc.pid = 998001; proc.killed = false; proc.kill = () => true;
  proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
  // Like the real CLI, an interrupt is acknowledged with the interrupted turn's result, which retires the Stop's
  // fallback kill; the double never leaves that timer armed behind the test.
  proc.stdin = Object.assign(new EventEmitter(), { writable: true, end() {}, write: data => {
    writes.push(String(data));
    if (String(data).includes('"subtype":"interrupt"')) setImmediate(() => proc.stdout.emit('data', Buffer.from(JSON.stringify(
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: '' }) + '\n')));
    return true;
  } });
  const realSpawn = cp.spawn, realExec = cp.execFileSync;
  cp.spawn = () => proc;
  cp.execFileSync = (binary, args, options) => {
    if (binary === 'where') return process.execPath + '\r\n';
    if (binary !== 'taskkill') return realExec(binary, args, options);
    if (Number(args[args.indexOf('/PID') + 1]) === proc.pid) { kills.push(proc.pid); return ''; }
    throw Error('test double refuses to terminate a process it did not create');
  };
  t.after(() => { cp.spawn = realSpawn; cp.execFileSync = realExec; });
  return { writes, kills };
}
test('a Stop from a client browsing another session does not fence the held start of the entry it is leaving', async t => {
  const claude = fakeClaudeSpawn(t);
  const browsedId = browsedClaudeTranscript();
  const { owner, sessionId, state } = await managedOwner('browsing-exclusion');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, 'managed turn active');
  const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
  const viewer = await open({ panel: panelId }, UI_ORIGIN);
  send(viewer, { type: 'resumeSession', id: browsedId });
  await reply(viewer, m => m.type === 'sessionLoaded', () => 'browsed session loaded ' + JSON.stringify(viewer.seen.slice(-2)));
  await complete(runtimeOf(state));
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(sessionId);
  holdHub();
  send(owner, { type: 'send', text: 'managed start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const validation = validateGate = deferred();
  send(viewer, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  send(viewer, { type: 'send', text: 'a send into the browsed session', mode: 'edit' });
  send(viewer, { type: 'stop' });
  await settle(30);
  releaseHub();
  await settle(30);
  // The authorized start waits for the configuration queued on the same runtime; once that resolves, it goes out.
  validation.resolve();
  const journal = () => JSON.stringify(store.journal(admits[admitsBefore].operationKey));
  await until(() => turnStarts() === startsBefore + 1, () => 'the owner\'s held start went out ' + journal());
  await until(() => claude.writes.some(line => line.includes('a send into the browsed session')), 'the browsed send reached its own CLI');
  assert.equal(store.cancellation(sessionId), generation, 'the Stop did not fence the entry the viewer left');
  await settle();
  await complete(runtimeOf(state));
});

test('a Stop rejected by its target checks advances nothing and interrupts nothing', async () => {
  const { owner, sessionId, state } = await managedOwner('rejected-stop');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, () => 'managed turn active ' + JSON.stringify(owner.seen.filter(m => /notice|error/i.test(m.type))));
  const generation = store.cancellation(sessionId), interruptsBefore = interrupts();
  const denied = await request(owner, { type: 'stop', expectedSessionId: sessionId, expectedWorkspace: path.join(dir, 'elsewhere') }, 'sessionStopAccepted');
  assert.equal(denied.code, 'agent_forbidden');
  assert.equal(store.cancellation(sessionId), generation);
  assert.equal(interrupts(), interruptsBefore);
  assert.ok(runtimeOf(state).busy);
  const allowed = await request(owner, { type: 'stop', expectedSessionId: sessionId, expectedWorkspace: dir }, 'sessionStopAccepted');
  assert.equal(allowed.type, 'sessionStopAccepted');
  assert.equal(store.cancellation(sessionId), generation + 1);
  await until(() => interrupts() === interruptsBefore + 1, 'owner interrupt');
  await until(() => !runtimeOf(state).busy, 'interrupted');
});

// --- Finding 2: the Stop rule on every handler that ends work -------------------------------

test('a tokenless script cannot end managed work through Stop, /clear or the force-error kill; the owner can', async () => {
  const { owner, sessionId, state } = await managedOwner('stop-rule');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, () => 'managed turn active ' + JSON.stringify(owner.seen.filter(m => /notice|error/i.test(m.type))));
  const live = runtimeOf(state), interruptsBefore = interrupts();
  const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
  const script = await open({ panel: panelId });
  for (const message of [{ type: 'stop' }, { type: 'send', text: '/clear' }, { type: 'forceError' }]) {
    const answer = await request(script, message, 'sessionStopAccepted');
    assert.deepEqual([answer.type, answer.code], ['providerNotice', 'hub_stop_forbidden'], JSON.stringify(message));
  }
  assert.equal(interrupts(), interruptsBefore);
  assert.equal(runtimeOf(state), live, '/clear replaced the runtime');
  assert.ok(live.busy && !live.closed, 'the managed turn did not survive');
  assert.equal(state.sessionId, sessionId);
  assert.ok(!owner.seen.some(m => m.type === 'clear' || m.type === 'error'));
  send(owner, { type: 'send', text: '/clear' });
  await reply(owner, m => m.type === 'clear', 'owner /clear');
  assert.equal(state.sessionId, undefined);
});

test('an owner Stop still interrupts when agent delivery bookkeeping throws', async t => {
  const { owner, state } = await managedOwner('stop-delivery-fails');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, () => 'managed turn active ' + JSON.stringify(owner.seen.filter(m => /notice|error/i.test(m.type))));
  const original = agentDelivery.stopAgentDelivery;
  agentDelivery.stopAgentDelivery = () => { throw Error('graph database is locked'); };
  t.after(() => { agentDelivery.stopAgentDelivery = original; });
  const interruptsBefore = interrupts();
  const accepted = await request(owner, { type: 'stop' }, 'sessionStopAccepted');
  assert.equal(accepted.type, 'sessionStopAccepted');
  await until(() => interrupts() === interruptsBefore + 1, 'owner interrupt');
});

// With a host worker authority configured (HTTPS with a client authentication leaf), a socket without that
// certificate is a denied host: it may not end managed work through any of the three handlers. An enrolled host may.
test('a denied host cannot end managed work through Stop, /clear or force-error; the enrolled host can', async t => {
  const { makeCerts, withEnv } = require('./remote-test-helpers.cjs');
  const serverDir = path.join(dir, 'host-certs'), clientDir = path.join(dir, 'host-client-certs');
  const workspace = path.join(dir, 'host-workspace');
  for (const folder of [serverDir, clientDir, workspace]) fs.mkdirSync(folder, { recursive: true });
  const certs = makeCerts(serverDir), client = makeCerts(clientDir, { client: true });
  if (!certs || !client) return t.skip('openssl is not available');
  const reserve = require('node:net').createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => reserve.once('listening', resolve));
  const tlsPort = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const restore = withEnv({ ARGUS_HOST_WORKER_CERT_FILE: client.certFile });
  let host;
  try { host = await startServer({ port: 0, tls: { cert: certs.cert, key: certs.key, port: tlsPort } }); } finally { restore(); }
  t.after(() => host.close());
  const panelId = `host-${randomUUID()}`;
  const openTls = async identity => {
    const url = new URL(`wss://127.0.0.1:${tlsPort}/agent`);
    url.searchParams.set('nonce', host.nonce); url.searchParams.set('dir', workspace); url.searchParams.set('panel', panelId);
    for (let attempt = 0; ; attempt++) {
      const ws = new WebSocket(url, { ca: certs.ca, cert: identity?.cert, key: identity?.key, headers: { Origin: UI_ORIGIN } });
      ws.seen = []; ws.on('message', raw => ws.seen.push(JSON.parse(raw.toString())));
      const opened = await new Promise(resolve => { ws.once('open', () => resolve(true)); ws.once('error', () => resolve(false)); });
      if (opened) { sockets.push(ws); return ws; }
      assert.ok(attempt < 50, 'the HTTPS listener did not start');
      await settle(50);
    }
  };
  const owner = await openTls(client);
  const ownerRuntime = await firstTurn(owner, 'host owner first plain turn');
  await complete(ownerRuntime);
  const { sessionId } = ownerRuntime.state, state = ownerRuntime.state;
  makeManaged(sessionId, state.selection);
  const denied = await openTls();
  // Arriving while the owner's start is held at the Hub, the denied Stop fences nothing: the start goes out.
  const generation = store.cancellation(sessionId), admitsBefore = admits.length;
  holdHub();
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const early = await request(denied, { type: 'stop' }, 'sessionStopAccepted');
  assert.equal(early.code, 'agent_forbidden');
  releaseHub();
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, 'managed turn active');
  const live = runtimeOf(state), interruptsBefore = interrupts();
  for (const message of [{ type: 'stop' }, { type: 'send', text: '/clear' }, { type: 'forceError' }]) {
    const answer = await request(denied, message, 'sessionStopAccepted');
    assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden'], JSON.stringify(message));
  }
  assert.deepEqual([store.cancellation(sessionId), interrupts(), runtimeOf(state), state.sessionId],
    [generation, interruptsBefore, live, sessionId]);
  assert.ok(live.busy && !owner.seen.some(m => m.type === 'clear' || m.type === 'error'));
  // R4-7 positive controls: the session as an expanded worker, controlled by the enrolled host over TLS.
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService();
  const original = graph.isExpandedWorker;
  graph.isExpandedWorker = id => id === sessionId || original.call(graph, id);
  t.after(() => { graph.isExpandedWorker = original; });
  // Force-error is allowed: it advances the cancellation and broadcasts the error, but it interrupts nothing; the
  // Codex turn keeps running. An error event is not evidence of a native termination.
  const beforeForce = owner.seen.length;
  send(owner, { type: 'forceError' });
  await until(() => owner.seen.slice(beforeForce).some(m => m.type === 'error'), 'the enrolled force-error');
  assert.deepEqual([store.cancellation(sessionId), interrupts(), runtimeOf(state), live.busy], [generation + 1, interruptsBefore, live, true]);
  // Stop is the one that interrupts the native turn.
  const accepted = await request(owner, { type: 'stop' }, 'sessionStopAccepted');
  assert.equal(accepted.type, 'sessionStopAccepted');
  assert.equal(store.cancellation(sessionId), generation + 2);
  await until(() => !runtimeOf(state).busy, 'interrupted');
  assert.equal(interrupts(), interruptsBefore + 1);
  // The enrolled host's Stop fences on arrival a start the Hub is still admitting, behind a queued configuration.
  const startsBefore = turnStarts(), admitsHeld = admits.length;
  holdHub();
  send(owner, { type: 'send', text: 'expanded worker start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsHeld + 1, 'expanded worker admission asked');
  const validation = validateGate = deferred();
  send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  send(owner, { type: 'stop' });
  await settle(30);
  releaseHub();
  await settle(30);
  validation.resolve();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'the expanded worker\'s held start was written past the enrolled Stop');
  assert.equal(store.journal(admits[admitsHeld].operationKey).state, 'abandoned');
  send(owner, { type: 'send', text: '/clear' });
  await reply(owner, m => m.type === 'clear', 'enrolled /clear');
});

// --- Finding 9: hidden sessions -----------------------------------------------------------

test('a session the Hub has not committed is absent from every listing, attach and replay path until it commits', async t => {
  const owner = await panel('hidden-owner');
  const ownerRuntime = await firstTurn(owner, 'owner turn');
  await complete(ownerRuntime);
  // A fresh launch: pending before its first send, which is its one write (rows 5, 7, 9).
  const statesBefore = new Set(listAgentStates());
  const worker = await panel('hidden-worker');
  await configure(worker);
  const workerState = listAgentStates().find(state => !statesBefore.has(state));
  const launchKey = interlock.beginLaunch(workerState, 'acme');
  const workerRuntime = await firstTurn(worker, 'launched worker turn', true);
  const hidden = workerRuntime.state.sessionId;
  const ownerId = ownerRuntime.state.sessionId;
  const bare = hidden.slice('codex:'.length);
  const listed = async (ws, type, replyType) => (await request(ws, { type }, replyType));
  const ids = answer => (answer.sessions ?? []).map(s => s.id);
  const found = async query => (await request(owner, { type: 'findSession', id: query }, 'sessionFound')).session;
  const strictClose = async (session = hidden) => {
    const ws = new WebSocket(socketUrl({ purpose: 'dashboard-target', session, provider: 'codex' }), { headers: { Origin: UI_ORIGIN } });
    sockets.push(ws);
    return new Promise(resolve => { ws.once('close', code => resolve(code)); ws.once('open', () => setTimeout(() => resolve('open'), 300)); });
  };

  // Controls: the owner's committed-free plain session is listed, found and addressable.
  assert.ok(ids(await listed(owner, 'listAllSessions', 'allSessionList')).includes(ownerId));
  assert.ok(ids(await listed(owner, 'listSessions', 'sessionList')).includes(ownerId));
  assert.equal((await found(ownerId))?.id, ownerId);
  assert.equal(await strictClose(ownerId), 'open');
  assert.equal(store.identity(hidden).launchId, launchKey);

  const all = await listed(worker, 'listAllSessions', 'allSessionList');
  assert.ok(!ids(all).includes(hidden)); assert.equal(all.currentId, null);
  const local = await listed(worker, 'listSessions', 'sessionList');
  assert.ok(!ids(local).includes(hidden)); assert.equal(local.currentId, null);
  assert.equal(await found(hidden), null);
  assert.equal(await found(bare), null);
  assert.ok(workerRuntime.busy, 'the launched turn is live');
  assert.ok(!(await listed(owner, 'getActiveSessions', 'activeSessions')).sessions.some(s => s.id === hidden));
  // The pushed set, raised by another session's turn, leaves it out too.
  owner.seen.length = 0;
  send(owner, { type: 'send', text: 'owner second turn', mode: 'plan' });
  const pushed = await reply(owner, m => m.type === 'activeSessions' && m.sessions.some(s => s.id === ownerId), 'activeSessions push');
  assert.ok(!pushed.sessions.some(s => s.id === hidden));
  await complete(ownerRuntime);

  const watch = await request(owner, { type: 'watchSession', sessionId: hidden }, 'sessionEvents');
  assert.deepEqual([watch.ok, watch.error.code], [false, 'session_hidden']);
  const refreshed = await request(worker, { type: 'refreshSession', id: hidden }, 'sessionRefreshRejected');
  assert.equal(refreshed.type, 'sessionRefreshRejected');
  assert.equal(refreshed.currentId, null, 'the rejection named the hidden current session');
  assert.equal(await strictClose(), 4404);

  // A panel rejoin, a deep link and a client that names no session neither attach to it nor
  // load it for replay. The rejoin goes first: joining makes the hidden entry the most recently
  // active one, which is the entry a client naming no session would otherwise join. The
  // fixture has no stored transcript, so the replay attempt itself is what is observed.
  const loads = [];
  const loadHistory = sessionHistory.loadSessionHistory;
  sessionHistory.loadSessionHistory = async id => { loads.push(id); return { messages: [] }; };
  t.after(() => { sessionHistory.loadSessionHistory = loadHistory; });
  // The connection list leaves a hidden session unnamed, so attachment to the hidden entry
  // shows as its live turn: every other entry here is idle.
  const ownRow = async ws => (await request(ws, { type: 'listClients' }, 'clientList')).clients.find(row => row.current);
  const attachedToHidden = async ws => { const row = await ownRow(ws); return row.running || row.sessionId === hidden; };
  const workerPanel = new URL(worker.url).searchParams.get('panel');
  const rejoined = await open({ panel: workerPanel }, UI_ORIGIN);
  send(rejoined, { type: 'webviewReady' });
  await settle(300);
  const linkedClose = await closeCodeOf({ session: hidden }, UI_ORIGIN);
  // The hidden turn is the latest activity, so its entry is the one a client naming no session would join.
  workerRuntime.state.broadcast(JSON.stringify({ type: 'log', text: 'hidden worker activity' }));
  const unnamed = await open({}, UI_ORIGIN);
  send(unnamed, { type: 'webviewReady' });
  await settle(300);
  assert.deepEqual(loads.filter(id => id === hidden), [], 'a hidden session was loaded for replay');
  assert.equal(await attachedToHidden(rejoined), false, 'the launching panel rejoined its hidden entry');
  assert.equal(linkedClose, 4404, 'a link to a hidden session was not refused before channel selection');
  assert.equal(await attachedToHidden(unnamed), false, 'a client naming no session joined the hidden entry');
  assert.ok(!(await request(owner, { type: 'listClients' }, 'clientList')).clients.some(row => row.sessionId === hidden || row.viewingSessionId === hidden),
    'the connection list named a hidden session');
  assert.ok(!JSON.stringify(rejoined.seen).includes(bare) && !JSON.stringify(unnamed.seen).includes(bare), 'a hidden session was named to a client');
  // Control: a deep link to the visible session attaches and loads it.
  const control = await open({ session: ownerId }, UI_ORIGIN);
  send(control, { type: 'webviewReady' });
  await until(() => loads.includes(ownerId), 'control deep link load');
  assert.equal((await ownRow(control)).sessionId, ownerId);

  // Selecting it is refused and blocks input until a selection succeeds.
  const startsBefore = turnStarts(), admitsBefore = admits.length;
  const resumed = await request(owner, { type: 'resumeSession', id: hidden }, 'sessionLoaded');
  assert.equal(resumed.code, 'hub_session_hidden');
  const blocked = await request(owner, { type: 'send', text: 'after refused resume', mode: 'plan' }, 'never');
  assert.equal(blocked.message, 'Select a conversation before continuing.');
  await settle();
  assert.deepEqual([turnStarts(), admits.length], [startsBefore, admitsBefore]);

  // Visibility that cannot be established fails closed.
  const hiddenKeys = store.hiddenKeys;
  store.hiddenKeys = () => { throw Error('database is locked'); };
  try {
    const locked = await listed(owner, 'listAllSessions', 'allSessionList');
    assert.deepEqual(ids(locked), []); assert.ok(locked.error);
    assert.deepEqual(ids(await listed(owner, 'listSessions', 'sessionList')), []);
  } finally { store.hiddenKeys = hiddenKeys; }

  // Committed by the Hub, it is an ordinary managed session again.
  store.resolveTransition(hidden, launchKey.slice('launch:'.length), 'commit', { bindingGeneration: 1, selection: { ...workerRuntime.state.selection }, mode: 'plan' });
  assert.ok(ids(await listed(owner, 'listAllSessions', 'allSessionList')).includes(hidden));
  assert.equal((await found(bare))?.id, hidden);
  // Once committed, selecting it succeeds and input is no longer blocked.
  const selected = await request(owner, { type: 'resumeSession', id: hidden }, 'sessionLoaded');
  assert.deepEqual([selected.type, selected.code], ['sessionLoaded', undefined], 'selection after commit failed');
});

// Finding 9, the paths without a live session ID or without a live entry.
test('a launch that has no session ID yet is not joined by its panel\'s rejoin; the rejoined send is not the launch\'s write', async () => {
  const name = `pre-id-${randomUUID()}`;
  const statesBefore = new Set(listAgentStates());
  const worker = await open({ panel: name }, UI_ORIGIN);
  await configure(worker);
  const workerState = listAgentStates().find(state => !statesBefore.has(state));
  const launchKey = interlock.beginLaunch(workerState, 'acme');
  const rejoined = await open({ panel: name }, UI_ORIGIN);
  await configure(rejoined);
  const startsBefore = turnStarts();
  send(rejoined, { type: 'send', text: 'rejoined panel send', mode: 'plan' });
  await until(() => turnStarts() === startsBefore + 1, 'the rejoined panel turn');
  assert.ok(!admits.some(request => request.launchId === launchKey), 'the rejoined panel spent the launch\'s first write');
  assert.equal(workerState.sessionId, undefined, 'the launch entry took the rejoined send');
  // Control: the launching socket itself still makes the launch's one write.
  await firstTurn(worker, 'launch first send', true);
  assert.ok(admits.some(request => request.launchId === launchKey));
});

test('a link to a hidden session that has no live entry is refused before channel selection', async () => {
  store.beginTransition('launch:cold-link', 'launch', 'cold-link-t', 'acme');
  store.bindLaunchSession('launch:cold-link', 'codex:cold-hidden-link');
  assert.equal(await closeCodeOf({ session: 'codex:cold-hidden-link' }, UI_ORIGIN), 4404);
});

test('cold restore: a panel whose hidden launch was evicted reconnects to a fresh entry, not to the hidden session', async t => {
  const grace = process.env.ARGUS_ENTRY_GRACE_MS;
  process.env.ARGUS_ENTRY_GRACE_MS = '20';
  t.after(() => { if (grace === undefined) delete process.env.ARGUS_ENTRY_GRACE_MS; else process.env.ARGUS_ENTRY_GRACE_MS = grace; });
  const name = `cold-${randomUUID()}`;
  const statesBefore = new Set(listAgentStates());
  const worker = await open({ panel: name }, UI_ORIGIN);
  await configure(worker);
  const workerState = listAgentStates().find(state => !statesBefore.has(state));
  interlock.beginLaunch(workerState, 'acme');
  const runtime = await firstTurn(worker, 'cold launch turn', true);
  const hidden = runtime.state.sessionId;
  await complete(runtime);
  worker.close();
  await until(() => !listAgentStates().includes(workerState), 'eviction of the launch entry');
  const back = await open({ panel: name }, UI_ORIGIN);
  send(back, { type: 'webviewReady' });
  await settle(200);
  assert.ok(!listAgentStates().some(state => state.sessionId === hidden), 'the reconnected panel was seeded with the hidden session');
  assert.ok(!JSON.stringify(back.seen).includes(hidden.slice('codex:'.length)), 'the hidden session was named to the panel');
});

// --- Round 4 -----------------------------------------------------------------------------

// R4-1: a frame veto on a plain conversation's continuation must not strand it. Adoption begins while the
// continuation waits for the provider, the veto writes nothing, adoption is aborted, and the next two manual
// messages each start a turn.
test('a plain continuation vetoed at the frame does not strand the conversation: the next two manual sends start', async () => {
  const owner = await panel('plain-veto');
  const runtime = await firstTurn(owner, 'plain turn before a configuration');
  const sessionId = runtime.state.sessionId;
  assert.equal(store.identity(sessionId)?.state, 'plain');
  const queued = await request(owner, { type: 'queueSessionConfiguration', operationId: `op-${randomUUID()}`, expectedTurnId: runtime.activeTurnId,
    model: 'scub-model-next', effort: 'low', continuation: 'continue after the switch' }, 'sessionConfigurationQueued');
  assert.equal(queued.type, 'sessionConfigurationQueued', JSON.stringify(queued));
  const startsBefore = turnStarts();
  const gate = startGate = deferred();
  runtime.receive('turn/completed', { threadId: runtime.threadId, turn: { id: runtime.activeTurnId, status: 'completed' } });
  await until(() => startGate === undefined, 'the continuation waiting on the provider start');
  store.beginTransition(sessionId, 'adopt', `T-veto-${sessionId}`, 'acme');
  gate.resolve();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'the vetoed continuation was written');
  store.resolveTransition(sessionId, `T-veto-${sessionId}`, 'abort');
  assert.equal(store.identity(sessionId).state, 'plain');
  for (const text of ['first manual message after the veto', 'second manual message after the veto']) {
    const before = turnStarts();
    send(owner, { type: 'send', text, mode: 'plan' });
    await until(() => turnStarts() === before + 1, () => `turn/start for "${text}" ` + JSON.stringify(owner.seen.filter(m => /notice|error|done/i.test(m.type)).slice(-3)));
    await complete(runtimeOf(listAgentStates().find(state => state.sessionId === sessionId)));
  }
  const statuses = owner.seen.filter(m => m.type === 'sessionConfiguration' && m.configuration.operationId === queued.configuration.operationId)
    .map(m => m.configuration.status);
  assert.notEqual(statuses.at(-1), 'applied', 'the vetoed continuation still reads as applied');
});
