// Hub-local interlock, driven on the compiled bundle with a test double for the Hub: identity
// records, the cancellation generation, the dispatch journal, launch visibility and the
// correlated evidence each provider reports. Session wiring is in hub-interlock-session.test.cjs.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { EventEmitter } = require('node:events');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-interlock-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'switch-off.sqlite');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const hub = require(path.join(out, 'backend/hubInterlock'));
const { HubInterlock, HubUnavailable, HubStartRefused, HubWriteRefused, installHubInterlockForTest, cancelHubStart, hubInterlockEnabled } = hub;
const { CodexSession } = require(path.join(out, 'backend/providers/codex'));
const { createClaudeSession } = require(path.join(out, 'backend/providers/claude'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));

const live = [];
after(() => {
  installHubInterlockForTest(undefined);
  for (const runtime of live) { try { runtime.dispose(); } catch { /* fake transport */ } }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

let files = 0;
const storeFile = () => path.join(dir, `interlock-${++files}.sqlite`);
const SELECTION = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
const CLAUDE_SELECTION = { providerId: 'claude', model: 'claude-test', effort: 'high', thinking: true };
const NO_MEMBERSHIP = () => ({ kind: 'none' });
async function until(predicate, ms = 3000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) assert.fail('condition timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function authorized(request) {
  return { result: 'authorized', operationKey: request.operationKey, windowMs: 30000, bindingGeneration: request.bindingGeneration };
}
/** A Hub double. `hold()` makes the next authorizations wait for `release()`. */
function hubDouble() {
  const admits = [], facts = [], held = [];
  let holding = false;
  return {
    admits, facts,
    hold() { holding = true; },
    release() { holding = false; for (const next of held.splice(0)) next(); },
    client: {
      admit(request) {
        admits.push(request);
        if (!holding) return Promise.resolve(authorized(request));
        return new Promise(resolve => held.push(() => resolve(authorized(request))));
      },
      decide: () => Promise.reject(new HubUnavailable()),
      report: async fact => { facts.push(fact); },
    },
  };
}
const silentHub = admits => ({ admit: request => { admits.push(request); return new Promise(() => {}); }, decide: () => Promise.reject(new HubUnavailable()), report: async () => {} });
function makeManaged(store, identityKey, selection, mode = 'edit', generation = 7) {
  store.recordFirst(identityKey, 'plain');
  store.beginTransition(identityKey, 'adopt', `adopt-${identityKey}`, 'acme');
  return store.resolveTransition(identityKey, `adopt-${identityKey}`, 'commit', { bindingGeneration: generation, selection, mode });
}
function interlock(store, client, options = {}) {
  const value = new HubInterlock({ store, hub: client, evidenceOf: NO_MEMBERSHIP, ...options });
  installHubInterlockForTest(value);
  return value;
}
function ownerSend(text, mode = 'edit') {
  const input = { text, mode };
  hub.tagHubPrincipal(input, 'owner-ui');
  return input;
}
const journalOf = (store, admits, index = 0) => store.journal(admits[index].operationKey);

// Codex over a scripted transport. Like the real AppServerRpc, request() runs beforeWrite
// synchronously right before the frame and onResult synchronously with the reply.
let conversation = 0;
function codexSession({ sessionId, validate = async () => {} } = {}) {
  const state = createSessionState(dir);
  state.selection = { ...SELECTION };
  const events = [], calls = [], atFrame = {};
  const threadId = sessionId ? sessionId.slice('codex:'.length) : `hub-thread-${++conversation}`;
  let turn = 0, startGate, startCalls = 0;
  const rpc = {
    pid: 4242, disposed: false,
    start: () => { startCalls++; return startGate?.promise ?? Promise.resolve(); },
    async request(method, params, beforeWrite, afterWrite, onResult) {
      atFrame[method]?.();
      beforeWrite?.();
      calls.push({ method, params });
      afterWrite?.();
      const result = method === 'thread/start' || method === 'thread/resume' ? { thread: { id: threadId } }
        : method === 'turn/start' ? { turn: { id: `hub-turn-${++turn}` } } : {};
      onResult?.(result);
      return result;
    },
    dispose() { this.disposed = true; }, respond() {}, reject() {},
  };
  const runtime = new CodexSession(state, rpc, validate);
  state.runtime = runtime; live.push(runtime);
  // As session.ts wires every channel entry: the interlock observes the session broadcast.
  state.broadcast = text => { if (hubInterlockEnabled()) hub.observeHubBroadcast(state, text); events.push(JSON.parse(text)); };
  if (sessionId) { state.sessionId = sessionId; runtime.threadId = threadId; }
  const complete = (id = runtime.activeTurnId, status = 'completed') => rpc.onMessage('turn/completed', { threadId, turn: { id, status } });
  return {
    state, runtime, events, calls, atFrame, complete,
    holdStart() { startGate = deferred(); return startGate; },
    startCalls: () => startCalls,
    turnStarts: () => calls.filter(call => call.method === 'turn/start').length,
  };
}

// Claude: a fake CLI process in place of spawn, so the test sees every stdin frame.
const realSpawn = cp.spawn, realExec = cp.execFileSync;
function fakeClaude() {
  const writes = [];
  const proc = new EventEmitter();
  proc.pid = 999001; proc.killed = false;
  proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
  proc.stdin = Object.assign(new EventEmitter(), { writable: true, write: data => { writes.push(String(data)); return true; }, end() {} });
  return { proc, writes, emit: event => proc.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n')) };
}
function useFakeSpawn(t, fake) {
  cp.spawn = () => fake.proc;
  cp.execFileSync = (binary, args, options) => binary === 'where' ? process.execPath + '\r\n' : realExec(binary, args, options);
  t.after(() => { cp.spawn = realSpawn; cp.execFileSync = realExec; });
}
function claudeSession(sessionId) {
  const state = createSessionState(dir), events = [];
  state.selection = { ...CLAUDE_SELECTION };
  state.sessionId = sessionId; state.sendLog = () => {}; state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
  state.broadcast = raw => { if (hubInterlockEnabled()) hub.observeHubBroadcast(state, raw); events.push(JSON.parse(raw)); };
  return { state, events, session: createClaudeSession(state) };
}
const CLAUDE_A = 'claude:22222222-2222-4222-8222-222222222222';
const CLAUDE_B = 'claude:33333333-3333-4333-8333-333333333333';
const CLAUDE_C = 'claude:44444444-4444-4444-8444-444444444444';

// --- switch off -------------------------------------------------------------------------

test('switch off: no store is created and a plain Codex send writes once', async () => {
  installHubInterlockForTest(undefined);
  assert.equal(hubInterlockEnabled(), false);
  assert.throws(() => hub.hubInterlock(), /hub_interlock_disabled/);
  const { runtime, turnStarts } = codexSession();
  await runtime.send({ text: 'plain send with the switch off', mode: 'edit' });
  assert.equal(turnStarts(), 1);
  assert.equal(fs.existsSync(process.env.ARGUS_HUB_INTERLOCK_DB), false);
});

// Finding 11. The continuation producer checks its handoff synchronously after emitting the
// synthetic send; reading it after the interlock's asynchronous admission reported a
// continuation as failed even though its turn was written.
for (const enabled of [false, true]) {
  test(`switch ${enabled ? 'on' : 'off'}: a plain Codex continuation reports started and writes its turn once`, async () => {
    if (enabled) interlock(new HubInterlockStore(storeFile()), undefined); else installHubInterlockForTest(undefined);
    const { state, runtime, events, complete, turnStarts, calls } = codexSession();
    state.emitSyntheticSend = raw => { void runtime.send(JSON.parse(raw)).catch(() => {}); };
    await runtime.send({ text: 'first turn', mode: 'edit' });
    await runtime.queueConfiguration({ operationId: `cfg-${enabled}`, expectedTurnId: runtime.activeTurnId,
      selection: { ...SELECTION, model: 'm-2' }, continuation: 'continue with m-2' }, () => true);
    complete();
    await until(() => turnStarts() === 2);
    await until(() => events.some(event => event.type === 'sessionConfiguration' && event.configuration.status === 'started'));
    const statuses = events.filter(event => event.type === 'sessionConfiguration').map(event => event.configuration.status);
    assert.deepEqual(statuses.filter(status => status === 'failed'), []);
    assert.equal(calls.filter(call => call.method === 'turn/start')[1].params.input[0].text, 'continue with m-2');
  });
}

// --- journal ----------------------------------------------------------------------------

test('journal: two processes racing for one operation key get exactly one dispatch right', async () => {
  const file = storeFile();
  const store = new HubInterlockStore(file);
  store.reserve('op-race', 'codex:race', 'digest', { pid: process.pid, instance: 'test' });
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const source = `
    const { workerData, parentPort } = require('node:worker_threads');
    const { HubInterlockStore } = require(workerData.module);
    const store = new HubInterlockStore(workerData.file);
    const gate = new Int32Array(workerData.barrier);
    Atomics.wait(gate, 0, 0);
    parentPort.postMessage(store.claimIntent('op-race', () => undefined).won);`;
  const workers = [0, 1].map(() => new Worker(source, { eval: true,
    workerData: { module: path.join(out, 'backend/hubInterlockStore'), file, barrier: barrier.buffer } }));
  const results = workers.map(worker => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); }));
  await new Promise(resolve => setTimeout(resolve, 100));
  Atomics.store(barrier, 0, 1); Atomics.notify(barrier, 0);
  assert.deepEqual((await Promise.all(results)).sort(), [false, true]);
  await Promise.all(workers.map(worker => worker.terminate()));
  assert.equal(store.journal('op-race').state, 'intent');
  assert.throws(() => store.markAbandoned('op-race', 'late'), /hub_journal_intent_exists/);
  assert.throws(() => store.reserve('op-race', 'codex:race', 'other', { pid: 1, instance: 'x' }), /hub_idempotency_conflict/);
});

test('journal: capacity is reserved before admission and returned only by acknowledgement', () => {
  const store = new HubInterlockStore(storeFile(), 6);
  const owner = { pid: process.pid, instance: 'test' };
  store.reserve('op-a', 'k', 'd', owner); store.reserve('op-b', 'k', 'd', owner);
  assert.throws(() => store.reserve('op-c', 'k', 'd', owner), /hub_journal_pressure/);
  store.claimIntent('op-a', () => undefined);
  store.markTerminal('op-a', 'success');
  assert.throws(() => store.reserve('op-c', 'k', 'd', owner), /hub_journal_pressure/, 'a terminal fact still owes its acknowledgement');
  store.acknowledge('op-a');
  store.reserve('op-c', 'k', 'd', owner);
  assert.equal(store.usedUnits(), 6);
});

// Finding 12. Opening a second interlock is not evidence that a reservation's owner died.
test('recovery: only a reservation whose process exited becomes unknown; a live peer and this process keep theirs', async t => {
  const file = storeFile();
  const store = new HubInterlockStore(file);
  const module = path.join(out, 'backend/hubInterlockStore');
  const reserveIn = (op, wait) => `
    const { HubInterlockStore } = require(${JSON.stringify(module)});
    new HubInterlockStore(${JSON.stringify(file)}).reserve('${op}', 'codex:peer', 'd', { pid: process.pid, instance: 'child-${op}' });
    ${wait ? "process.stdout.write('ready'); process.stdin.resume();" : ''}`;
  cp.execFileSync(process.execPath, ['-e', reserveIn('op-exited', false)]);
  const peer = cp.spawn(process.execPath, ['-e', reserveIn('op-peer', true)], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => peer.kill());
  await new Promise(resolve => peer.stdout.once('data', resolve));
  store.reserve('op-here', 'codex:peer', 'd', { pid: process.pid, instance: 'another-interlock' });

  new HubInterlock({ store: new HubInterlockStore(file), evidenceOf: NO_MEMBERSHIP });
  assert.equal(store.journal('op-exited').state, 'unknown');
  assert.equal(store.journal('op-peer').state, 'reserved');
  assert.equal(store.journal('op-here').state, 'reserved');

  const exited = new Promise(resolve => peer.once('exit', resolve));
  peer.kill(); await exited;
  new HubInterlock({ store: new HubInterlockStore(file), evidenceOf: NO_MEMBERSHIP });
  assert.equal(store.journal('op-peer').state, 'unknown');
  assert.equal(store.journal('op-here').state, 'reserved');
});

// Finding 7, at the interlock: a caller's operation ID names one right on every attempt.
test('journal: an operation ID whose admission came back unknown is refused on retry without asking the Hub again', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-lost', SELECTION);
  const admits = [];
  interlock(store, silentHub(admits), { admitTimeoutMs: 30 });
  const { runtime, turnStarts } = codexSession({ sessionId: 'codex:managed-lost' });
  const admission = { operationKey: 'scheduler-op-1', automatic: true, valid: () => true, admitted() {} };
  await assert.rejects(runtime.send({ text: 'managed', mode: 'edit' }, admission), error => error.code === 'hub_admission_unknown');
  await assert.rejects(runtime.send({ text: 'managed', mode: 'edit' }, admission),
    error => error instanceof HubStartRefused && error.code === 'hub_admission_unknown' && error.disposition.state === 'unknown');
  assert.equal(admits.length, 1);
  assert.equal(turnStarts(), 0);
});

test('journal: a request that never reached a Hub may ask for the same right again', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-down', SELECTION);
  let up = false;
  const admits = [];
  interlock(store, { admit: async request => { admits.push(request); if (!up) throw new HubUnavailable(); return authorized(request); },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} });
  const { runtime, turnStarts } = codexSession({ sessionId: 'codex:managed-down' });
  const admission = { operationKey: 'scheduler-op-2', automatic: true, valid: () => true, admitted() {} };
  await assert.rejects(runtime.send({ text: 'managed', mode: 'edit' }, admission), error => error.code === 'hub_unavailable');
  up = true;
  await runtime.send({ text: 'managed', mode: 'edit' }, admission);
  assert.equal(admits.length, 2);
  assert.equal(admits[0].operationKey, admits[1].operationKey);
  assert.equal(turnStarts(), 1);
});

// Finding 7, through the scheduler: the parent report is retried after its interval and must
// reuse the operation key, so the unknown disposition refuses it without a second Hub call.
test('scheduler: a parent report whose admission came back unknown is not resubmitted after the retry interval', async t => {
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery'));
  const store = new HubInterlockStore(storeFile());
  const parentId = 'codex:scheduler-parent', childId = 'codex:scheduler-child';
  makeManaged(store, parentId, SELECTION, 'edit');
  const admits = [];
  interlock(store, silentHub(admits), { admitTimeoutMs: 30 });
  const node = id => ({ id, providerId: 'codex', role: 'work', workspace: dir, company: 'acme', goal: 'g', title: id, createdAt: 1, updatedAt: 1 });
  const graph = new AgentGraph(path.join(dir, `graph-${files}.sqlite`));
  graph.link(parentId, childId, 'delegates', [node(parentId), node(childId)]);
  const parent = codexSession({ sessionId: parentId });
  parent.state.lastInputMode = 'edit';
  const child = createSessionState(dir); child.sessionId = childId; child.cliDone = true; child.selection = { ...SELECTION };
  const states = [parent.state, child];
  let now = 0;
  const delivery = new AgentDelivery(graph, { states: () => states, now: () => now,
    acquire: n => ({ state: states.find(s => s.sessionId === n.id), release() {} }),
    send: (state, input, admission) => state.runtime.send(input, admission) }, { coalesce: 0, interval: 5000 });
  t.after(() => delivery.dispose());
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.equal(admits.length, 1);
  assert.equal(journalOf(store, admits).state, 'unknown');
  now += 6000;
  await delivery.flush();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(admits.length, 1, 'the retry asked the Hub for a second right');
  assert.equal(parent.turnStarts(), 0);
});

// --- identity ---------------------------------------------------------------------------

// Finding 10: plain is durable authority, so it needs positive evidence.
test('identity: plain needs positive graph evidence; uncertain evidence records unknown and an unreadable graph records nothing', async () => {
  const store = new HubInterlockStore(storeFile());
  let evidence = () => ({ kind: 'none' });
  const value = interlock(store, undefined, { evidenceOf: id => evidence(id) });
  assert.equal(value.classify('codex:none').state, 'plain');
  evidence = () => ({ kind: 'ambiguous' });
  assert.equal(value.classify('codex:ambiguous').state, 'unknown');
  store.setCompanyMode('acme', 'hub', 1);
  evidence = () => ({ kind: 'company', company: 'acme' });
  assert.equal(value.classify('codex:member').state, 'unknown');
  // A cached plain record yields to later company evidence, and back, generation-checked.
  const reclassified = value.classify('codex:none');
  assert.deepEqual([reclassified.state, reclassified.version], ['unknown', 2]);
  evidence = () => ({ kind: 'none' });
  assert.deepEqual([value.classify('codex:none').state, store.identity('codex:none').version], ['plain', 3]);
  assert.throws(() => store.reclassify('codex:none', 2, 'unknown'), /hub_identity_changed/);
  // A graph that cannot be read refuses the send and writes no record.
  evidence = () => { throw Error('graph locked'); };
  const { runtime, turnStarts } = codexSession({ sessionId: 'codex:unreadable' });
  await assert.rejects(runtime.send({ text: 'plain?', mode: 'edit' }), error => error.code === 'hub_identity_unavailable');
  assert.equal(store.identity('codex:unreadable'), undefined);
  assert.equal(turnStarts(), 0);
});

test('identity: a store replaced after use fails closed; a genuinely new store is legacy', () => {
  const file = storeFile();
  const fresh = new HubInterlockStore(file);
  assert.equal(fresh.companyMode('acme').mode, 'legacy');
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  const replaced = new HubInterlockStore(file);
  assert.equal(replaced.companyMode('acme').mode, 'frozen');
  const value = new HubInterlock({ store: replaced, evidenceOf: () => ({ kind: 'company', company: 'acme' }) });
  assert.equal(value.classify('codex:after-loss').state, 'unknown');
  assert.equal(new HubInterlockStore(file).companyMode('acme').mode, 'frozen', 'lost state survives a reopen');
});

test('identity: pending, unknown and tokenless sends are refused before any Hub call; plain work survives an unavailable Hub', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  // An unknown record with membership evidence stays unknown; with none it would be reclassified plain.
  interlock(store, double.client, { evidenceOf: id => ({ kind: id === 'codex:unknown-1' ? 'ambiguous' : 'none' }) });
  store.recordFirst('codex:pending-1', 'plain');
  store.beginTransition('codex:pending-1', 'adopt', 'T-pending', 'acme');
  const pending = codexSession({ sessionId: 'codex:pending-1' });
  await assert.rejects(pending.runtime.send({ text: 'blocked', mode: 'edit' }), error => error.code === 'hub_identity_pending');
  store.recordFirst('codex:unknown-1', 'unknown', 'acme');
  const unknown = codexSession({ sessionId: 'codex:unknown-1' });
  await assert.rejects(unknown.runtime.send({ text: 'blocked', mode: 'edit' }), error => error.code === 'hub_identity_unknown');
  makeManaged(store, 'codex:managed-tokenless', SELECTION);
  const tokenless = codexSession({ sessionId: 'codex:managed-tokenless' });
  const tokenlessInput = { text: 'blocked', mode: 'edit' };
  hub.tagHubPrincipal(tokenlessInput, 'tokenless');
  await assert.rejects(tokenless.runtime.send(tokenlessInput), error => error.code === 'hub_principal_refused');
  // An untagged managed send names no request (a retry or continuation) and is refused too.
  await assert.rejects(tokenless.runtime.send({ text: 'blocked', mode: 'edit' }), error => error.code === 'hub_operation_unidentified');
  assert.equal(pending.turnStarts() + unknown.turnStarts() + tokenless.turnStarts(), 0);
  assert.equal(double.admits.length, 0);
  interlock(store, undefined);
  const plain = codexSession();
  await plain.runtime.send({ text: 'plain work', mode: 'edit' });
  assert.equal(plain.turnStarts(), 1);
});

test('identity: a transition persists pending first and resolves only through decide', async () => {
  const store = new HubInterlockStore(storeFile());
  let answer = () => Promise.reject(new HubUnavailable());
  const value = interlock(store, { admit: async () => assert.fail(), decide: (...args) => answer(...args), report: async () => {} });
  store.recordFirst('claude:transition-1', 'plain');
  assert.equal((await value.requestTransition('claude:transition-1', 'adopt', 'acme')).state, 'pending');
  assert.throws(() => store.beginTransition('claude:transition-1', 'adopt', 'other', 'acme'), /hub_transition_already_pending/);
  // decide(T, abort) returns the earlier commit: reconciliation adopts it, never an abort.
  answer = async transitionId => ({ transitionId, decision: 'commit', bindingGeneration: 3, selection: CLAUDE_SELECTION, mode: 'edit' });
  const managed = await value.reconcile('claude:transition-1');
  assert.deepEqual([managed.state, managed.bindingGeneration], ['managed', 3]);
  store.recordFirst('claude:transition-2', 'unknown', 'acme');
  answer = () => Promise.reject(new HubUnavailable());
  await value.requestTransition('claude:transition-2', 'import', 'acme');
  answer = async transitionId => ({ transitionId, decision: 'abort' });
  assert.equal((await value.reconcile('claude:transition-2')).state, 'unknown', 'an aborted import returns to its prior unknown state');
});

// --- last-moment vetoes -----------------------------------------------------------------

// Finding 3: a session admitted as plain is rechecked at the frame.
test('Codex: a plain session that becomes pending during provider preparation writes nothing', async () => {
  const store = new HubInterlockStore(storeFile());
  interlock(store, undefined);
  const { runtime, turnStarts, holdStart, startCalls } = codexSession({ sessionId: 'codex:plain-then-pending' });
  const start = holdStart();
  const sending = runtime.send({ text: 'plain start', mode: 'edit' });
  await until(() => startCalls() === 1);
  assert.equal(store.identity('codex:plain-then-pending').state, 'plain');
  store.beginTransition('codex:plain-then-pending', 'adopt', 'T-late', 'acme');
  start.resolve();
  await sending;
  assert.equal(turnStarts(), 0);
});

test('Codex: a managed start is vetoed at the frame when the selection changed after authorization', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-selection', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { state, runtime, turnStarts } = codexSession({ sessionId: 'codex:managed-selection' });
  double.hold();
  const sending = runtime.send(ownerSend('managed start'));
  await until(() => double.admits.length === 1);
  state.selection = { ...SELECTION, model: 'm-other' };
  double.release();
  await sending;
  assert.equal(turnStarts(), 0);
  assert.deepEqual([journalOf(store, double.admits).state, journalOf(store, double.admits).outcome], ['abandoned', 'hub_selection_changed']);
});

test('Codex: a managed start is vetoed at the frame once its authorization window has passed', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-window', SELECTION);
  const double = hubDouble();
  let clock = 0;
  interlock(store, double.client, { now: () => clock });
  const { runtime, turnStarts, atFrame } = codexSession({ sessionId: 'codex:managed-window' });
  // The reply arrives in time; the window passes later, while the provider prepares the frame.
  atFrame['turn/start'] = () => { clock = 60_000; };
  await runtime.send(ownerSend('managed start'));
  assert.equal(turnStarts(), 0);
  assert.equal(journalOf(store, double.admits).outcome, 'hub_window_passed');
});

// Finding 6: nothing irreversible happens before the last veto.
test('Codex: a Stop at the frame leaves the admission unconsumed and writes no frame', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-frame', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { state, runtime, turnStarts, atFrame } = codexSession({ sessionId: 'codex:managed-frame' });
  let consumed = 0;
  const admission = { automatic: true, valid: () => true, admitted: () => { consumed++; } };
  atFrame['turn/start'] = () => cancelHubStart(state);
  await runtime.send({ text: 'managed start', mode: 'edit' }, admission);
  assert.deepEqual([consumed, turnStarts()], [0, 0]);
  assert.equal(journalOf(store, double.admits).outcome, 'hub_cancelled');
  delete atFrame['turn/start'];
  await runtime.send({ text: 'managed start', mode: 'edit' }, admission);
  assert.deepEqual([consumed, turnStarts()], [1, 1], 'control: without the Stop the admission is consumed once with its frame');
});

test('Claude: a managed inject vetoed at the frame declines no open question and writes no control response', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_C, CLAUDE_SELECTION);
  interlock(store, undefined);
  const fake = fakeClaude();
  const { state, session } = claudeSession(CLAUDE_C);
  state.currentProc = fake.proc; state.currentProcKey = 'normal:fake'; state.cliDone = false;
  state.askViaStdio = true; state.pendingAskTools.add('ask-1'); state.askRequests.set('ask-1', 'request-1');
  state.toolMap.set('ask-1', { name: 'AskUserQuestion', input: {} });
  let consumed = 0;
  // The Stop lands after admission, during the caller's own eligibility check.
  const admission = { automatic: true, valid: () => { cancelHubStart(state); return true; }, admitted: () => { consumed++; } };
  const input = { text: 'inject' };
  hub.tagHubPrincipal(input, 'owner-ui');
  await assert.rejects(session.send(input, admission), error => error instanceof HubWriteRefused && error.cancelled);
  assert.deepEqual(fake.writes, []);
  assert.equal(consumed, 0);
  assert.ok(state.pendingAskTools.has('ask-1'), 'the open question was declined before the veto');
});

// Finding 4: every authorized exit before the intent leaves one durable abandoned fact.
test('Codex and Claude: an authorized start that fails during provider preparation records one abandoned fact', async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-prep', SELECTION);
  makeManaged(store, CLAUDE_C, CLAUDE_SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId: 'codex:managed-prep', validate: async () => { throw Error('model validation failed'); } });
  await codex.runtime.send(ownerSend('managed start'));
  assert.equal(codex.turnStarts(), 0);
  assert.deepEqual([journalOf(store, double.admits).state, journalOf(store, double.admits).outcome], ['abandoned', 'hub_not_written']);
  cp.spawn = () => { throw Error('spawn UNKNOWN'); };
  cp.execFileSync = (binary, args, options) => binary === 'where' ? process.execPath + '\r\n' : realExec(binary, args, options);
  t.after(() => { cp.spawn = realSpawn; cp.execFileSync = realExec; });
  const claude = claudeSession(CLAUDE_C);
  await claude.session.send(ownerSend('managed claude start'));
  assert.deepEqual([journalOf(store, double.admits, 1).state, journalOf(store, double.admits, 1).outcome], ['abandoned', 'hub_not_written']);
  assert.deepEqual(double.facts.map(fact => fact.state), ['abandoned', 'abandoned']);
});

test('Codex: a Stop that lands before a delayed authorization writes nothing and is abandoned once', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-stop', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { state, runtime, events, turnStarts } = codexSession({ sessionId: 'codex:managed-stop' });
  double.hold();
  const sending = runtime.send(ownerSend('managed start'));
  await until(() => double.admits.length === 1);
  cancelHubStart(state);
  double.release();
  // Rejected like the Claude path; session.ts turns the rejection into a provider notice.
  await assert.rejects(sending, error => error instanceof HubWriteRefused && error.cancelled);
  assert.equal(turnStarts(), 0);
  assert.equal(journalOf(store, double.admits).state, 'abandoned');
  assert.ok(!events.some(event => event.type === 'thinking_start'), 'a vetoed start announced a turn');
  assert.deepEqual(double.facts.map(fact => [fact.state, fact.outcome]), [['abandoned', 'hub_cancelled']]);
});

test('Codex: an owner Stop still fences the write when the durable store refuses the cancellation', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-memory', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { state, runtime, turnStarts } = codexSession({ sessionId: 'codex:managed-memory' });
  double.hold();
  const sending = runtime.send(ownerSend('managed start'));
  await until(() => double.admits.length === 1);
  store.advanceCancellation = () => { throw Error('disk full'); };
  assert.doesNotThrow(() => cancelHubStart(state));
  double.release();
  await assert.rejects(sending, error => error instanceof HubWriteRefused && error.cancelled);
  assert.equal(turnStarts(), 0);
});

test('Claude: a Stop that lands before a delayed authorization writes nothing to the CLI', async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_A, CLAUDE_SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { state, session, events } = claudeSession(CLAUDE_A);
  double.hold();
  const sending = session.send(ownerSend('managed claude start'));
  await until(() => double.admits.length === 1);
  cancelHubStart(state);
  double.release();
  await assert.rejects(sending, error => error instanceof HubWriteRefused && error.cancelled);
  assert.equal(fake.writes.length, 0);
  assert.equal(journalOf(store, double.admits).state, 'abandoned');
  assert.ok(!events.some(event => event.type === 'thinking_start'), 'a vetoed start announced a turn');
  await session.send(ownerSend('managed claude start'));
  assert.equal(fake.writes.length, 1, 'control: without a Stop the same path writes exactly one frame');
});

test('inject: a Stop between admission and the write keeps the frame out, in both providers', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-inject', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId: 'codex:managed-inject' });
  await codex.runtime.send(ownerSend('managed start'));
  const steers = () => codex.calls.filter(call => call.method === 'turn/steer').length;
  // send() runs synchronously up to its first await, so the Stop lands after admission.
  const steering = codex.runtime.send(ownerSend('owner inject'));
  cancelHubStart(codex.state);
  await assert.rejects(steering, error => error instanceof HubWriteRefused);
  assert.equal(steers(), 0);
  await codex.runtime.send(ownerSend('owner inject'));
  assert.equal(steers(), 1, 'control: the same inject without a Stop is written');

  makeManaged(store, CLAUDE_C, CLAUDE_SELECTION);
  const fake = fakeClaude();
  const claude = claudeSession(CLAUDE_C);
  claude.state.currentProc = fake.proc; claude.state.currentProcKey = 'normal:fake'; claude.state.cliDone = false;
  const injecting = claude.session.send(ownerSend('managed inject'));
  cancelHubStart(claude.state);
  await assert.rejects(injecting, error => error instanceof HubWriteRefused && error.cancelled);
  assert.equal(fake.writes.length, 0);
  await claude.session.send(ownerSend('managed inject'));
  assert.equal(fake.writes.length, 1, 'control: the same inject without a Stop is written');
});

// Owner decision: with the switch on a plain conversation keeps its own path; a Stop does not veto its inject.
test('plain Claude inject with the switch on is written as with it off, a Stop notwithstanding', async () => {
  interlock(new HubInterlockStore(storeFile()), undefined);
  const fake = fakeClaude();
  const plain = claudeSession(CLAUDE_B);
  plain.state.currentProc = fake.proc; plain.state.currentProcKey = 'normal:fake'; plain.state.cliDone = false;
  const injecting = plain.session.send({ text: 'plain inject' });
  cancelHubStart(plain.state);
  await injecting;
  assert.equal(fake.writes.length, 1);
});

// --- correlated evidence (finding 5) ----------------------------------------------------

test('Codex: only the turn/completed naming the admitted turn ends the journaled operation', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-evidence', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { state, runtime, complete } = codexSession({ sessionId: 'codex:managed-evidence' });
  await runtime.send(ownerSend('managed start'));
  const turnId = runtime.activeTurnId;
  assert.deepEqual([journalOf(store, double.admits).state, journalOf(store, double.admits).nativeTurn], ['admitted', turnId]);
  state.broadcast(JSON.stringify({ type: 'done' }));
  complete('some-other-turn');
  assert.equal(journalOf(store, double.admits).state, 'admitted');
  complete(turnId);
  assert.deepEqual([journalOf(store, double.admits).state, journalOf(store, double.admits).outcome], ['terminal', 'success']);
  assert.deepEqual(double.facts.map(fact => fact.state), ['admitted', 'terminal']);
});

test('Claude: only the result on the same process ends a journaled turn; UI completion and a pipe error do not', async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_C, CLAUDE_SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { state, session } = claudeSession(CLAUDE_C);
  await session.send(ownerSend('managed claude start'));
  assert.equal(fake.writes.length, 1);
  assert.equal(journalOf(store, double.admits).state, 'intent');
  state.broadcast(JSON.stringify({ type: 'done' }));
  fake.proc.stdin.emit('error', Object.assign(Error('write EPIPE'), { code: 'EPIPE' }));
  hub.claudeTurnEnded(state, {}, 'success');
  assert.equal(journalOf(store, double.admits).state, 'intent');
  fake.emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  assert.deepEqual([journalOf(store, double.admits).state, journalOf(store, double.admits).outcome], ['terminal', 'success']);
});

// --- launch (finding 8) -----------------------------------------------------------------

function launchCodex(value) {
  const codex = codexSession();
  const launchKey = value.beginLaunch(codex.state, 'acme');
  return { ...codex, launchKey };
}

test('launch: the first send is the launch\'s one write; its session stays hidden and blocked until commit', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  let decision;
  const value = interlock(store, { ...double.client, decide: async transitionId => ({ transitionId, ...decision }) });
  const codex = launchCodex(value);
  await codex.runtime.send(ownerSend('launch first send'));
  const sessionId = codex.state.sessionId;
  assert.equal(codex.turnStarts(), 1);
  assert.equal(double.admits[0].launchId, codex.launchKey);
  assert.equal(value.isHidden(sessionId), true);
  assert.ok(value.hiddenSessions().has(sessionId));
  codex.complete();
  await assert.rejects(codex.runtime.send(ownerSend('second send')), error => error.code === 'hub_identity_pending');
  assert.equal(codex.turnStarts(), 1);
  decision = { decision: 'commit', bindingGeneration: 1, selection: SELECTION, mode: 'edit' };
  assert.equal((await value.reconcile(sessionId)).state, 'managed');
  assert.equal(value.isHidden(sessionId), false);
});

test('launch: an aborted launch keeps its session hidden until the owner reveals it', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  const value = interlock(store, { ...double.client, decide: async transitionId => ({ transitionId, decision: 'abort' }) });
  const codex = launchCodex(value);
  await codex.runtime.send(ownerSend('launch first send'));
  const sessionId = codex.state.sessionId;
  const aborted = await value.reconcile(sessionId);
  assert.deepEqual([aborted.state, aborted.hidden], ['unknown', true]);
  assert.equal(value.isHidden(sessionId), true);
  assert.equal(store.ownerRevealLaunch(sessionId, aborted.version).state, 'plain');
  assert.equal(value.isHidden(sessionId), false);
});

test('launch: a session whose bind cannot be stored stays hidden and its write is refused', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  const value = interlock(store, double.client);
  const codex = launchCodex(value);
  const bind = store.bindLaunchSession;
  store.bindLaunchSession = () => { throw Error('database is locked'); };
  await codex.runtime.send(ownerSend('launch first send'));
  const sessionId = codex.state.sessionId;
  assert.equal(codex.turnStarts(), 0);
  assert.equal(journalOf(store, double.admits).outcome, 'hub_launch_unbound');
  assert.equal(value.isHidden(sessionId), true);
  assert.equal(hub.filterHubVisible([{ id: sessionId }]).length, 0);
  store.bindLaunchSession = bind;
  assert.equal(value.isHidden(sessionId), true, 'bound later, still hidden until the Hub commits');
  assert.equal(store.identity(sessionId).launchId, codex.launchKey);
});

// --- Stop rule ----------------------------------------------------------------------------

test('Stop rule: owner UI stops locally, a tokenless non-UI Stop of managed work is refused, a delegated Stop needs a grant', () => {
  const store = new HubInterlockStore(storeFile());
  const value = interlock(store, hubDouble().client);
  makeManaged(store, 'codex:managed-stop-rule', SELECTION);
  store.recordFirst('codex:plain-stop-rule', 'plain');
  const managed = createSessionState(dir); managed.sessionId = 'codex:managed-stop-rule';
  const plain = createSessionState(dir); plain.sessionId = 'codex:plain-stop-rule';
  assert.deepEqual(value.stopDecision(managed, { ui: true, agentToken: undefined }), { allowed: true });
  assert.deepEqual(value.stopDecision(managed, { ui: false, agentToken: undefined }), { allowed: false, code: 'hub_stop_forbidden' });
  assert.deepEqual(value.stopDecision(managed, { ui: false, agentToken: 'token' }), { allowed: false, code: 'hub_grant_required' });
  assert.deepEqual(value.stopDecision(plain, { ui: false, agentToken: undefined }), { allowed: true });
  const grants = { holderGrant: (token, _key, action) => token === 'token' && action === 'stop' ? { grantId: 'g' } : undefined };
  const granted = new HubInterlock({ store, evidenceOf: NO_MEMBERSHIP, grants });
  assert.deepEqual(granted.stopDecision(managed, { ui: false, agentToken: 'token' }), { allowed: true });
});
