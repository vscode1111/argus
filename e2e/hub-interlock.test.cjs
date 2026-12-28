// Hub-local interlock, driven on the compiled bundle with a test double for the Hub: identity
// records, the cancellation generation, the dispatch journal, launch visibility and the
// correlated evidence each provider reports. Session wiring is in hub-interlock-session.test.cjs.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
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
const refusedWith = code => error => error instanceof HubWriteRefused && error.code === code;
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
function codexSession({ sessionId, validate = async () => {}, turnReply, state = createSessionState(dir), launchMode } = {}) {
  state.selection = { ...SELECTION };
  const events = [], calls = [], atFrame = {};
  const threadId = sessionId ? sessionId.slice('codex:'.length) : `hub-thread-${++conversation}`;
  let turn = 0, startGate, startCalls = 0;
  const rpc = {
    pid: 4242, disposed: false, launchMode,
    start: () => { startCalls++; return startGate?.promise ?? Promise.resolve(); },
    async request(method, params, beforeWrite, afterWrite, onResult) {
      atFrame[method]?.();
      beforeWrite?.();
      calls.push({ method, params });
      afterWrite?.();
      const result = method === 'thread/start' || method === 'thread/resume' ? { thread: { id: threadId } }
        : method === 'turn/start' ? (turnReply ? turnReply(++turn) : { turn: { id: `hub-turn-${++turn}` } }) : {};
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
    state, runtime, rpc, events, calls, atFrame, complete,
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
// Each spawn takes the next fake (the last one repeats) and records its argv. Termination never reaches the OS:
// a taskkill aimed at a fake PID is recorded, and any other external command is refused.
function useFakeSpawn(t, ...fakes) {
  const kills = [], queue = [...fakes];
  cp.spawn = (command, args) => {
    const fake = queue.length > 1 ? queue.shift() : queue[0];
    fake.argv = [command, ...(args ?? [])].join(' ');
    return fake.proc;
  };
  cp.execFileSync = (binary, args) => {
    if (binary === 'where') return process.execPath + '\r\n';
    const pid = Number(args?.[args.indexOf('/PID') + 1]);
    if (binary === 'taskkill' && fakes.some(fake => fake.proc.pid === pid)) { kills.push(pid); return ''; }
    throw Error(`test double refuses ${binary}`);
  };
  t.after(() => { cp.spawn = realSpawn; cp.execFileSync = realExec; });
  return kills;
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

for (const readopt of [false, true]) {
  test(`owner start refuses a supervisor changed during reconciliation (re-adopt=${readopt})`, async () => {
    const store = new HubInterlockStore(storeFile());
    const sessionId = readopt ? 'codex:owner-readopt' : 'codex:owner-release';
    makeManaged(store, sessionId, SELECTION, 'edit');
    store.setCompanyMode('acme', 'hub', 1);
    const double = hubDouble();
    const peer = new HubInterlockStore(store.file);
    let reconciled = 0;
    interlock(store, double.client, { pilotCompany: 'acme', reconcilePilot: async () => {
      reconciled++;
      peer.beginTransition(sessionId, 'release', 'release-during-reconcile', 'acme');
      peer.resolveTransition(sessionId, 'release-during-reconcile', 'commit');
      if (readopt) {
        peer.beginTransition(sessionId, 'adopt', 'readopt-during-reconcile', 'acme');
        peer.resolveTransition(sessionId, 'readopt-during-reconcile', 'commit', {
          bindingGeneration: 7, selection: SELECTION, mode: 'edit',
        });
      }
    } });
    const codex = codexSession({ sessionId });
    await assert.rejects(codex.runtime.send(ownerSend('owner start after a peer transition')),
      error => error.code === 'hub_identity_changed');
    assert.equal(reconciled, 1);
    assert.equal(double.admits.length, 0);
    assert.equal(codex.turnStarts(), 0);
    const reopened = new HubInterlockStore(store.file);
    assert.equal(reopened.usedUnits(), 0);
    assert.equal(reopened.unsettled('acme').length, 0);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(store.file, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS count FROM hub_dispatch_journal').get().count, 0);
    } finally {
      db.close();
    }
  });
}

// --- switch off -------------------------------------------------------------------------

test('switch off by test override: no store is created and a plain Codex send writes once', async () => {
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

test('journal: two processes racing for one operation key get exactly one dispatch right', async t => {
  const file = storeFile();
  const store = new HubInterlockStore(file);
  store.reserve('op-race', 'codex:race', 'digest', { pid: process.pid, instance: 'test' });
  // Each child opens the store, reports ready, and claims only after both are ready.
  const source = `
    const { HubInterlockStore } = require(process.argv[1]);
    const store = new HubInterlockStore(process.argv[2]);
    process.stdout.write('ready\\n');
    process.stdin.once('data', () => {
      process.stdout.write(String(store.claimIntent('op-race', () => undefined).won) + '\\n');
      process.exit(0);
    });`;
  const children = [0, 1].map(() => realSpawn(process.execPath, ['-e', source, path.join(out, 'backend/hubInterlockStore'), file],
    { stdio: ['pipe', 'pipe', 'inherit'] }));
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const lines = children.map(child => {
    const seen = [];
    child.stdout.on('data', data => seen.push(...String(data).split('\n').filter(Boolean)));
    return seen;
  });
  assert.notEqual(children[0].pid, children[1].pid);
  await until(() => lines.every(seen => seen.includes('ready')));
  for (const child of children) child.stdin.write('go\n');
  await until(() => lines.every(seen => seen.length === 2));
  assert.deepEqual(lines.map(seen => seen[1]).sort(), ['false', 'true']);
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

for (const [failure, reply] of [['markRefused', () => ({ result: 'refused', code: 'capacity' })],
  ['markAbandoned', request => ({ ...authorized(request), bindingGeneration: -1 })],
  ['markUnknown', () => { throw new HubOutcomeUnknown(); }]]) test(`SP-F3 authorize: a failed ${failure} write is unknown to the caller and settles after recovery`, async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-f3', SELECTION);
  store.setCompanyMode('acme', 'hub', 1);
  const { HubAdapter } = require(path.join(out, 'backend/hubAdapter'));
  const admits = [];
  let reconciliations = 0;
  const client = { admit: async request => { admits.push(request); return admits.length === 1 ? reply(request) : authorized(request); },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {},
    lookup: async operationKey => ({ operationKey, state: 'unknown-key' }) };
  interlock(store, client, { pilotCompany: 'acme', reconcilePilot: () => {
    ++reconciliations;
    return HubAdapter.reconcile(store, client, 'acme');
  } });
  const { runtime, turnStarts } = codexSession({ sessionId: 'codex:managed-f3' });
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_settle BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state<>'reserved' BEGIN SELECT RAISE(ABORT,'fixture disk error'); END");
  const admission = { operationKey: 'scheduler-op-f3-' + failure, automatic: true, valid: () => true, admitted() {} };
  await assert.rejects(runtime.send({ text: 'managed', mode: 'edit' }, admission), error => error.code === 'hub_admission_unknown');
  assert.equal(journalOf(store, admits).state, 'reserved');
  await until(() => store.pendingTransitions.get(admits[0].operationKey)?.retry, 4000);
  db.exec('DROP TRIGGER reject_settle');
  assert.equal(turnStarts(), 0);
  await runtime.send({ text: 'next managed input', mode: 'edit' }, { ...admission, operationKey: admission.operationKey + '-next' });
  assert.equal(turnStarts(), 1);
  assert.equal(reconciliations, 2);
  assert.equal(journalOf(store, admits).state, 'acknowledged');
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

// Finding 7, through the scheduler. A parent with one child edge; reports flush with no coalescing and a
// five-second interval on an injected clock, as the delivery runs in session.ts.
function parentDelivery(t, client, options = {}, push) {
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery'));
  const store = new HubInterlockStore(storeFile());
  const parentId = `codex:scheduler-parent-${++files}`, childId = `codex:scheduler-child-${files}`;
  makeManaged(store, parentId, SELECTION, 'edit');
  interlock(store, client, options);
  const node = id => ({ id, providerId: 'codex', role: 'work', workspace: dir, company: 'acme', goal: 'g', title: id, createdAt: 1, updatedAt: 1 });
  const graph = new AgentGraph(path.join(dir, `graph-${files}.sqlite`));
  graph.link(parentId, childId, 'delegates', [node(parentId), node(childId)]);
  if (push) graph.configurePush(parentId, childId, 'delegates', push, graph.snapshot().storeRevision);
  const parent = codexSession({ sessionId: parentId });
  parent.state.lastInputMode = 'edit';
  const child = createSessionState(dir); child.sessionId = childId; child.cliDone = true; child.selection = { ...SELECTION };
  const states = [parent.state, child];
  const env = { store, graph, parent, child, now: 0 };
  env.delivery = new AgentDelivery(graph, { states: () => states, now: () => env.now,
    acquire: n => ({ state: states.find(s => s.sessionId === n.id), release() {} }),
    // As the registry does: a closed runtime is replaced over the same transport before the next send.
    send: (state, input, admission) => {
      if (state.runtime.closed) {
        const threadId = state.runtime.threadId;
        state.runtime = new CodexSession(state, parent.rpc, async () => {});
        state.runtime.threadId = threadId; live.push(state.runtime);
      }
      return state.runtime.send(input, admission);
    } }, { coalesce: 0, interval: 5000 });
  t.after(() => env.delivery.dispose());
  env.texts = () => parent.calls.filter(call => call.method === 'turn/start').map(call => JSON.stringify(call.params));
  return env;
}

// The parent report is retried after its interval and must reuse the operation key, so the
// unknown disposition refuses it without a second Hub call.
test('scheduler: a parent report whose admission came back unknown is not resubmitted after the retry interval', async t => {
  const admits = [];
  const { store, parent, child, delivery, ...env } = parentDelivery(t, silentHub(admits), { admitTimeoutMs: 30 });
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.equal(admits.length, 1);
  assert.equal(journalOf(store, admits).state, 'unknown');
  env.now += 6000;
  await delivery.flush();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(admits.length, 1, 'the retry asked the Hub for a second right');
  assert.equal(parent.turnStarts(), 0);
});

test('scheduler: a new child event six seconds after a delivered report is a new operation and is delivered', async t => {
  const double = hubDouble();
  const env = parentDelivery(t, double.client), { parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.equal(parent.turnStarts(), 1);
  parent.complete();
  env.now += 6000;
  delivery.observe(child, { type: 'thinking_start' });
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.equal(double.admits.length, 2);
  assert.notEqual(double.admits[1].operationKey, double.admits[0].operationKey, 'the second event reused the first key');
  assert.equal(parent.turnStarts(), 2);
});

test('scheduler: a report refused while the Hub was unavailable is not replayed when the Hub recovers', async t => {
  const admits = [];
  let up = false;
  const client = { admit: async request => { admits.push(request); if (!up) throw new HubUnavailable(); return authorized(request); },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client), { parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.equal(admits.length, 1);
  up = true;
  env.now += 6000;
  await delivery.flush();
  assert.deepEqual([admits.length, parent.turnStarts(), delivery.stats().reports], [1, 0, 0], 'recovery replayed the refused report');
});

// SP-A6 slice A6-1, Q5 (supervisor decisions of 2026-12-27, correction 4): a local refusal at entry keeps the report
// when an owner action clears it: a frozen pilot company (thaw) or a pending transition (import or abort). It is retried
// at the interval with no time limit and delivered once when the refusal clears. An unknown identity keeps it only with
// the interlock's mark, set when the unbound exception's proof holds at the admission, whatever the company mode
// (corrections 4 and 5; the session tests). The three unknown variants here have no such proof: their membership
// evidence is ambiguous, so they drop whatever the pilot mode (none, `hub` or frozen). They and an unreadable identity
// drop the report at the first refusal with a log line naming the edge and the code. A Hub decision still settles it.
for (const [variant, kept] of [['hub_company_frozen', true], ['hub_identity_pending', true], ['hub_identity_unknown with ambiguous evidence while frozen', false],
  ['hub_identity_unknown with ambiguous evidence', false], ['hub_identity_unknown with ambiguous evidence and the pilot in hub mode', false], ['hub_identity_unavailable', false]]) {
  test(`scheduler: a managed report refused at entry with ${variant} is ${kept ? 'kept and delivered once' : 'dropped'}`, async t => {
    const refusal = variant.split(' ')[0], pilot = variant === 'hub_company_frozen' || variant.includes(' while frozen') || variant.includes(' in hub mode');
    const double = hubDouble();
    // An unknown record with membership evidence stays unknown; with none the interlock would reclassify it.
    const env = parentDelivery(t, double.client, { ...(pilot && { pilotCompany: 'acme' }),
      ...(refusal === 'hub_identity_unknown' && { evidenceOf: () => ({ kind: 'ambiguous' }) }) });
    const { store, graph, parent, child, delivery } = env;
    const parentId = parent.state.sessionId;
    const clears = [];
    if (pilot) {
      store.setCompanyMode('acme', variant.includes(' in hub mode') ? 'hub' : 'frozen', 1);
      if (!variant.includes(' in hub mode')) clears.push(() => store.setCompanyMode('acme', 'hub', 2));
    }
    if (refusal === 'hub_identity_pending') {
      store.beginTransition(parentId, 'release', 'release-a6', 'acme');
      clears.push(() => store.resolveTransition(parentId, 'release-a6', 'abort'));
    } else if (refusal === 'hub_identity_unknown' || refusal === 'hub_identity_unavailable') {
      const identity = store.identity;
      store.identity = refusal === 'hub_identity_unknown'
        ? key => { const record = identity.call(store, key); return record && key === parentId ? { ...record, state: 'unknown' } : record; }
        : () => { throw Error('Fixture identity store unreadable'); };
      clears.unshift(() => { store.identity = identity; });
    }
    const codes = [], runtime = parent.state.runtime, send = runtime.send;
    runtime.send = async (...args) => {
      try { return await send.apply(runtime, args); } catch (error) { codes.push(error.code); throw error; }
    };
    const warnings = [], warn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    t.after(() => { console.warn = warn; });
    delivery.observe(child, { type: 'done' });
    // The third attempt is more than ten minutes after the first refusal: no time limit applies.
    for (const step of [0, 6000, 700_000]) {
      env.now += step;
      await delivery.flush();
      assert.deepEqual([double.admits.length, parent.turnStarts(), delivery.stats().reports], [0, 0, kept ? 1 : 0], `refused at ${env.now} ms`);
    }
    assert.deepEqual(codes, kept ? [refusal, refusal, refusal] : [refusal], 'the refusal codes that reached the scheduler');
    console.warn = warn;
    const edge = graph.snapshot().edges[0].id;
    if (kept) assert.deepEqual(warnings, [], 'a kept report logged a drop');
    else assert.ok(warnings.length === 1 && warnings[0].includes(edge) && warnings[0].includes(refusal), warnings.join('\n'));
    for (const clear of clears) clear();
    env.now += 6000;
    await delivery.flush();
    assert.deepEqual([double.admits.length, parent.turnStarts()], kept ? [1, 1] : [0, 0], 'after the refusal cleared');
    parent.complete();
    env.now += 6000;
    await delivery.flush();
    assert.deepEqual([double.admits.length, parent.turnStarts(), delivery.stats().reports], kept ? [1, 1, 0] : [0, 0, 0], 'delivered at most once');
  });
}

// SP-A6 correction 4 (Fable round 4, M1): the code changes under one kept report. A pending transition on a parent of a
// frozen pilot company keeps it (`hub_identity_pending`); the transition resolves while the company is still frozen
// (`hub_company_frozen`), which keeps the same report; the thaw delivers it once. Retention follows each refusal alone.
test('scheduler: one report kept through a pending transition and then a freeze is delivered once after the thaw', async t => {
  const double = hubDouble();
  const env = parentDelivery(t, double.client, { pilotCompany: 'acme' }), { store, parent, child, delivery } = env;
  const parentId = parent.state.sessionId;
  store.setCompanyMode('acme', 'frozen', 1);
  store.beginTransition(parentId, 'release', 'release-a6', 'acme');
  const codes = [], runtime = parent.state.runtime, send = runtime.send;
  runtime.send = async (...args) => {
    try { return await send.apply(runtime, args); } catch (error) { codes.push(error.code); throw error; }
  };
  delivery.observe(child, { type: 'done' });
  for (const round of [1, 2, 3, 4]) {
    if (round === 3) store.resolveTransition(parentId, 'release-a6', 'abort');
    await delivery.flush();
    env.now += 6000;
    assert.deepEqual([double.admits.length, parent.turnStarts(), delivery.stats().reports], [0, 0, 1], `kept at attempt ${round}`);
  }
  assert.deepEqual(codes, ['hub_identity_pending', 'hub_identity_pending', 'hub_company_frozen', 'hub_company_frozen']);
  store.setCompanyMode('acme', 'hub', 2);
  await delivery.flush();
  parent.complete();
  env.now += 6000;
  await delivery.flush();
  assert.deepEqual([double.admits.length, parent.turnStarts(), delivery.stats().reports], [1, 1, 0], 'delivered once after the thaw');
});

// SP-A6: the owner's Stop of the parent is the way out of a kept report. It drops the queued report at once, and the
// thaw that follows delivers nothing.
test('scheduler: an owner Stop of the parent drops a report kept by a frozen pilot company', async t => {
  const double = hubDouble();
  const env = parentDelivery(t, double.client, { pilotCompany: 'acme' }), { store, parent, child, delivery } = env;
  store.setCompanyMode('acme', 'frozen', 1);
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.deepEqual([double.admits.length, parent.turnStarts(), delivery.stats().reports], [0, 0, 1], 'kept while frozen');
  delivery.stop(parent.state);
  assert.equal(delivery.stats().reports, 0, 'the Stop left the kept report queued');
  store.setCompanyMode('acme', 'hub', 2);
  env.now += 6000;
  await delivery.flush();
  assert.deepEqual([double.admits.length, parent.turnStarts(), delivery.stats().reports], [0, 0, 0], 'delivered after the Stop');
});

// SP-A6 correction 1: the same code on the other side of the reservation. A Hub refusal settles the reserved operation,
// so the report is dropped as before this slice, though the local entry refusal above keeps a report with this code.
test('scheduler: a managed report the Hub refuses with hub_company_frozen after reservation is dropped', async t => {
  const admits = [];
  const client = { admit: async request => { admits.push(request); return { result: 'refused', code: 'hub_company_frozen' }; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client), { parent, child, delivery } = env;
  const codes = [], runtime = parent.state.runtime, send = runtime.send;
  runtime.send = async (...args) => {
    try { return await send.apply(runtime, args); } catch (error) { codes.push(error.code); throw error; }
  };
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.deepEqual([codes, admits.length, parent.turnStarts(), delivery.stats().reports], [['hub_company_frozen'], 1, 0, 0],
    'the settled refusal kept the report');
  env.now += 6000;
  await delivery.flush();
  assert.deepEqual([admits.length, parent.turnStarts(), delivery.stats().reports], [1, 0, 0], 'the settled report was retried');
});

// M2b: an `existing` admission reply is the Hub's answer for a key it already holds; it never authorizes the start.
test('scheduler: an existing admission reply refuses the report and is not replayed as authorized', async t => {
  const admits = [];
  const client = { admit: async request => { admits.push(request); return { result: 'existing', operationKey: request.operationKey, state: 'terminal', version: 2, outcome: 'success' }; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client), { parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.equal(admits.length, 1);
  assert.equal(parent.turnStarts(), 0, 'an existing reply authorized a start');
  assert.equal(env.store.journal(admits[0].operationKey).outcome, 'refused:hub_operation_existing');
});

// Round 3 follow-up: the refusal of one report must not take the event that arrived during its send.
test('scheduler: a refusal retires only its report; an event received during the send is delivered once, alone', async t => {
  const admits = [], replies = [];
  const client = { admit: request => { admits.push(request); const reply = deferred(); replies.push(reply); return reply.promise; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client), { parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  const first = delivery.flush();
  await until(() => admits.length === 1);
  delivery.observe(child, { type: 'thinking_start' });
  delivery.observe(child, { type: 'error' });
  replies[0].resolve({ result: 'refused', code: 'hub_capacity_exhausted' });
  await first;
  assert.equal(parent.turnStarts(), 0);
  env.now += 6000;
  const second = delivery.flush();
  await until(() => admits.length === 2);
  assert.notEqual(admits[1].operationKey, admits[0].operationKey, 'the later event reused the refused key');
  replies[1].resolve(authorized(admits[1]));
  await second;
  assert.equal(parent.turnStarts(), 1);
  assert.match(env.texts()[0], /error/);
  assert.doesNotMatch(env.texts()[0], /turn ended/, 'the refused facts were replayed');
  env.now += 6000;
  await delivery.flush();
  assert.deepEqual([admits.length, parent.turnStarts()], [2, 1], 'delivered once');
});

// R4-2: the Hub grants the first report, but the child errored during the send, so the admission is cancelled
// locally (the report changed). Nothing was written; the newer error must still reach the parent, once.
test('scheduler: a grant cancelled locally because the child errored during the send still delivers that error once', async t => {
  const admits = [], replies = [];
  const client = { admit: request => { admits.push(request); const reply = deferred(); replies.push(reply); return reply.promise; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client), { store, parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  const first = delivery.flush();
  await until(() => admits.length === 1);
  delivery.observe(child, { type: 'thinking_start' });
  delivery.observe(child, { type: 'error' });
  replies[0].resolve(authorized(admits[0]));
  await first;
  assert.equal(parent.turnStarts(), 0);
  assert.equal(journalOf(store, admits).state, 'abandoned');
  env.now += 6000;
  const second = delivery.flush();
  await until(() => admits.length === 2);
  assert.notEqual(admits[1].operationKey, admits[0].operationKey, 'the unwritten report was retried under its abandoned key');
  replies[1].resolve(authorized(admits[1]));
  await second;
  assert.equal(parent.turnStarts(), 1);
  // Nothing reached the parent the first time: it is owed both the turn end and the error that followed it.
  assert.match(env.texts()[0], /"🤖 error, turn ended\. Details/, 'the error received during the send was lost');
  assert.equal(delivery.stats().reports, 0);
  env.now += 6000;
  await delivery.flush();
  assert.deepEqual([admits.length, parent.turnStarts()], [2, 1], 'delivered once');
});

test('scheduler: a question and a tool failure received during a send cancelled locally are owed with the unsent facts', async t => {
  const admits = [], replies = [];
  const client = { admit: request => { admits.push(request); const reply = deferred(); replies.push(reply); return reply.promise; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client, {}, { questions: true, errors: true, turnEnd: true, milestones: ['tool-failure'] });
  const { parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  const first = delivery.flush();
  await until(() => admits.length === 1);
  delivery.observe(child, { type: 'thinking_start' });
  child.interaction = { id: 'child-question', kind: 'question' };
  delivery.observe(child, { type: 'interaction', request: { id: 'child-question', kind: 'question' } });
  delivery.observe(child, { type: 'tool_end', call: { outcome: 'failure' } });
  replies[0].resolve(authorized(admits[0]));
  await first;
  env.now += 6000;
  const second = delivery.flush();
  await until(() => admits.length === 2);
  replies[1].resolve(authorized(admits[1]));
  await second;
  assert.match(env.texts()[0], /"🤖 question pending, turn ended, tool failure\. Details/);
});

// R4-2, without a successor: the parent took a question while the Hub answered, so the grant is cancelled
// locally with no new child event. The unsent report is a new operation next time, not its abandoned key.
test('scheduler: a grant cancelled locally with no new child event is delivered later as a new operation', async t => {
  const admits = [], replies = [];
  const client = { admit: request => { admits.push(request); const reply = deferred(); replies.push(reply); return reply.promise; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client), { store, parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  const first = delivery.flush();
  await until(() => admits.length === 1);
  parent.state.interaction = { id: 'parent-question', kind: 'question' };
  replies[0].resolve(authorized(admits[0]));
  await first;
  assert.deepEqual([parent.turnStarts(), journalOf(store, admits).state], [0, 'abandoned']);
  parent.state.interaction = undefined;
  env.now += 6000;
  const second = delivery.flush();
  await until(() => admits.length === 2);
  assert.notEqual(admits[1].operationKey, admits[0].operationKey);
  replies[1].resolve(authorized(admits[1]));
  await second;
  assert.equal(parent.turnStarts(), 1);
  assert.match(env.texts()[0], /"🤖 turn ended\. Details/);
});

// R5-1: the two orderings the Round 5 review reproduced. Each retry flushes three more times, six seconds apart, and
// reads what the parent was actually sent. The switch-off controls show the reports the scheduler sends without it.
async function retryReports(env) {
  for (let i = 0; i < 3; i++) {
    env.now += 6000;
    await env.delivery.flush();
    if (env.parent.state.runtime.activeTurnId) env.parent.complete(env.parent.state.runtime.activeTurnId);
  }
  assert.equal(env.delivery.stats().reports, 0, 'a report was left queued');
  return env.texts().map(raw => JSON.parse(raw).input[0].text.split('. Details')[0]);
}
for (const enabled of [true, false]) {
  const label = enabled ? '' : ' (switch off control)';
  test(`scheduler: a validation failure during the send keeps the error received meanwhile${label}`, async t => {
    const double = hubDouble();
    const env = parentDelivery(t, double.client), { child, delivery, parent } = env;
    if (!enabled) installHubInterlockForTest(undefined);
    let attempts = 0;
    // The provider handles this failure itself: the send returns without having admitted anything.
    parent.runtime.validate = async () => {
      if (attempts++ > 0) return;
      delivery.observe(child, { type: 'thinking_start' });
      delivery.observe(child, { type: 'error' });
      throw Error('model validation failed');
    };
    delivery.observe(child, { type: 'done' });
    await delivery.flush();
    assert.equal(parent.turnStarts(), 0);
    if (enabled) {
      assert.equal(journalOf(env.store, double.admits).state, 'abandoned');
      // The merged facts are a new operation, written on the first retry rather than refused under the old key.
      env.now += 6000;
      await delivery.flush();
      assert.equal(parent.turnStarts(), 1);
      assert.notEqual(double.admits[1].operationKey, double.admits[0].operationKey);
    }
    assert.deepEqual(await retryReports(env), ['🤖 error, turn ended']);
  });

  test(`scheduler: a question resolved during the send retires only the question, not a tool failure received meanwhile${label}`, async t => {
    const double = hubDouble();
    const env = parentDelivery(t, double.client, {}, { questions: true, errors: true, turnEnd: true, milestones: ['tool-failure'] });
    const { child, delivery, parent } = env;
    const barrier = deferred();
    if (enabled) double.hold();
    else {
      // Off there is no Hub wait: hold the same send before the provider instead.
      installHubInterlockForTest(undefined);
      const send = delivery.deps.send;
      delivery.deps.send = async (...args) => { await barrier.promise; return send(...args); };
    }
    child.interaction = { id: 'open', kind: 'question' };
    delivery.observe(child, { type: 'interaction', request: child.interaction });
    const first = delivery.flush();
    if (enabled) await until(() => double.admits.length === 1);
    delivery.observe(child, { type: 'tool_end', call: { outcome: 'failure' } });
    child.interaction = undefined;
    delivery.observe(child, { type: 'interaction_resolved', id: 'open', reason: 'answered' });
    double.release();
    barrier.resolve();
    await first;
    assert.equal(parent.turnStarts(), 0);
    assert.deepEqual(await retryReports(env), ['🤖 tool failure']);
  });
}

// R5-1, the third case: an uncertain dispatch is never retried, even with a newer fact queued behind it. The admission
// comes back unknown; the error received meanwhile goes out alone as a new operation, and the old key is not reused.
test('scheduler: an unknown admission is not retried with the facts received meanwhile; those go out alone', async t => {
  const admits = [], replies = [];
  const client = { admit: request => { admits.push(request); const reply = deferred(); replies.push(reply); return reply.promise; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const env = parentDelivery(t, client, { admitTimeoutMs: 30 }), { store, parent, child, delivery } = env;
  delivery.observe(child, { type: 'done' });
  const first = delivery.flush();
  await until(() => admits.length === 1);
  delivery.observe(child, { type: 'thinking_start' });
  delivery.observe(child, { type: 'error' });
  await first;
  assert.deepEqual([parent.turnStarts(), journalOf(store, admits).state], [0, 'unknown']);
  env.now += 6000;
  const second = delivery.flush();
  await until(() => admits.length === 2);
  assert.notEqual(admits[1].operationKey, admits[0].operationKey);
  replies[1].resolve(authorized(admits[1]));
  await second;
  parent.complete();
  env.now += 6000;
  await delivery.flush();
  assert.equal(admits.length, 2, 'the unknown operation was asked for again');
  assert.deepEqual(env.texts().map(raw => JSON.parse(raw).input[0].text.split('. Details')[0]), ['🤖 error']);
  assert.equal(delivery.stats().reports, 0);
});

// R4-4, parent half: a restored parent entry has no last mode; its report takes the approved mode.
test('scheduler: a cold parent with no last mode is sent its report in the approved mode', async t => {
  const double = hubDouble();
  const env = parentDelivery(t, double.client), { parent, child, delivery } = env;
  delete parent.state.lastInputMode;
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.equal(parent.turnStarts(), 1);
  assert.match(env.texts()[0], /"sandboxPolicy":\{"type":"workspaceWrite"/);
});

// R4-7: the retry of an unchanged report names the same operation. After a failure the journal recorded as
// abandoned, that retry is refused locally from the journal with no new Hub request; only the attempt after it is a
// new operation. Not forwarding the parent key would ask the Hub again at once.
test('scheduler: the retry of an unchanged report forwards the same operation key and reads its abandoned disposition locally', async t => {
  const double = hubDouble();
  const env = parentDelivery(t, double.client), { store, parent, child, delivery } = env;
  let failures = 0;
  parent.runtime.validate = async () => { if (!failures++) throw Error('model validation failed'); };
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.deepEqual([double.admits.length, parent.turnStarts(), journalOf(store, double.admits).state], [1, 0, 'abandoned']);
  env.now += 6000;
  await delivery.flush();
  assert.deepEqual([double.admits.length, parent.turnStarts()], [1, 0], 'the retry asked the Hub under a new key');
  env.now += 6000;
  await delivery.flush();
  assert.equal(double.admits.length, 2);
  assert.notEqual(double.admits[1].operationKey, double.admits[0].operationKey);
  assert.equal(parent.turnStarts(), 1);
  assert.match(env.texts()[0], /"🤖 turn ended\. Details/);
});

// R4-7: a confirmed owner relay is admitted as owner-relay under the operation named by its audit ID, so two relays
// are two operations and each is written once. Graph proof, readiness and the receipt ledger are stubbed; the channel
// entry, the Codex runtime and the interlock are real.
test('relay: each confirmed relay is admitted as owner-relay under relay:<audit id> and written once', async () => {
  const { LiveRelay } = require(path.join(out, 'backend/liveRelay'));
  const { acquireSessionEntry } = require(path.join(out, 'backend/channel'));
  const { vpnMode } = require(path.join(out, 'backend/providerVpn'));
  const target = 'codex:relay-target';
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, target, SELECTION, 'plan');
  const double = hubDouble();
  interlock(store, double.client);
  const lease = acquireSessionEntry(dir, target, 0);
  lease.state.selection = { ...SELECTION };
  const codex = codexSession({ sessionId: target, state: lease.state, launchMode: vpnMode('codex') });
  const ledger = { available: () => true, decideRelay: () => true, admitRelay: audit => `native-${audit.id}`, accepted() {}, terminal() {} };
  const relay = new LiveRelay({}, ledger);
  Object.assign(relay, { available: () => true, ready: () => true, proof: () => ({ graphProof: 'proof' }) });
  const decide = async id => {
    const audit = { id, sender: 'codex:relay-sender', target, workspace: dir, digest: 'd', graphProof: 'proof',
      expiresAt: Date.now() + 60_000, createdAt: Date.now() };
    relay.pending.set(id, { audit, text: `relay ${id}`, token: 't', sender: { sessionId: audit.sender, daemonPort: 0 },
      identity: { sessionId: target, workspaceDir: dir, selection: SELECTION }, target: lease.state, runtime: codex.runtime,
      reserved: () => false, init() {}, dispatching: false, deadline: performance.now() + 60_000 });
    return relay.decide(audit, 'approve', 'owner', 'enrollment', () => true);
  };
  try {
    assert.equal((await decide('relay-one')).disposition, 'admitted');
    codex.complete();
    assert.equal((await decide('relay-two')).disposition, 'admitted');
  } finally { relay.close(); lease.release(true); }
  // The interlock names a caller's operation by a digest of its key.
  const named = key => 'op:' + require('node:crypto').createHash('sha256').update(key).digest('hex').slice(0, 48);
  assert.deepEqual(double.admits.map(request => [request.operationKey, request.principal]),
    [[named('relay:relay-one'), 'owner-relay'], [named('relay:relay-two'), 'owner-relay']]);
  assert.equal(codex.turnStarts(), 2);
});

test('interlock: an authorization that arrives after the admission timeout is unknown, whatever the timer did', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-late', SELECTION);
  let clock = 0;
  const admits = [];
  // The reply comes two seconds into a 1.5 second timeout, before the timer can fire, inside the window.
  interlock(store, { admit: async request => { admits.push(request); clock += 2000; return authorized(request); },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} }, { admitTimeoutMs: 1500, now: () => clock });
  const { runtime, turnStarts } = codexSession({ sessionId: 'codex:managed-late' });
  await assert.rejects(runtime.send(ownerSend('managed start')), error => error.code === 'hub_admission_unknown');
  assert.equal(turnStarts(), 0);
  assert.equal(journalOf(store, admits).state, 'unknown');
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

test('identity: a store replaced under its marker never reads a managed ID as plain, even with no graph membership', () => {
  const file = storeFile();
  const before = new HubInterlockStore(file);
  makeManaged(before, 'codex:managed-before-loss', SELECTION);
  // A different store's database put in place of this one, the marker kept.
  const other = storeFile();
  new HubInterlockStore(other);
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  fs.copyFileSync(other, file);
  const replaced = new HubInterlockStore(file);
  assert.equal(replaced.lostState, true);
  const value = new HubInterlock({ store: replaced, evidenceOf: NO_MEMBERSHIP });
  assert.equal(value.classify('codex:managed-before-loss').state, 'unknown');
});

// The real graph service, not a substituted evidence function.
test('identity: real graph: an orchestrator before its first worker is company; archived or only provider-owned, unknown', () => {
  const { agentGraphService } = require(path.join(out, 'backend/agentGraphRequests'));
  const graph = agentGraphService().store;
  const store = new HubInterlockStore(storeFile());
  const value = new HubInterlock({ store });
  const orchestrator = 'codex:orchestrator-before-workers', coordinator = 'codex:coordinator-before-workers';
  const goal = { title: 'Acme goal', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 };
  const worker = { role: 'work', providerId: 'codex', workspace: dir, title: 'Acme worker', profile: 'normal',
    model: '', effort: '', sessionId: null };
  const scope = (owner, field) => ({ version: 1, goal, reviewCycles: [], [field]: { sessionId: owner }, workers: { work: worker } });
  graph.updateScope('acme', 'orchestrated', scope(orchestrator, 'orchestratorConfiguration'), 0);
  assert.deepEqual(hub.graphEvidence(orchestrator), { kind: 'company', company: 'acme',
    goals: [{ company: 'acme', goal: 'orchestrated', archived: false }] });
  graph.archiveScope('acme', 'orchestrated', () => null);
  // An archive row written before the field was renamed still names its owner the old way.
  const { DatabaseSync } = require('node:sqlite');
  const legacy = new DatabaseSync(graph.file);
  try {
    legacy.prepare('INSERT INTO graph_scope_archive VALUES (?, ?, ?, ?, ?)').run('acme', 'coordinated',
      JSON.stringify({ company: 'acme', goal: 'coordinated', revision: 1, data: scope(coordinator, 'coordinatorConfiguration') }),
      Date.now(), null);
  } finally { legacy.close(); }
  assert.deepEqual(hub.graphEvidence(orchestrator), { kind: 'ambiguous' });
  assert.deepEqual(hub.graphEvidence(coordinator), { kind: 'ambiguous' });
  assert.equal(value.classify(orchestrator).state, 'unknown');
  assert.equal(value.classify(coordinator).state, 'unknown');
  // A provider ownership row whose registration is gone names no company, and is still not plain.
  const { SuperOwnership } = require(path.join(out, 'backend/superOwnership'));
  new SuperOwnership(graph.file);
  const raw = new DatabaseSync(graph.file);
  try { raw.prepare('INSERT INTO super_session_ownership VALUES (?, ?, ?, 0)').run('codex:provider-owned-only', 'gen-1', 'owner-1'); }
  finally { raw.close(); }
  assert.deepEqual(hub.graphEvidence('codex:provider-owned-only'), { kind: 'ambiguous' });
  assert.equal(value.classify('codex:provider-owned-only').state, 'unknown');
  // Control: a session no record names is plain.
  assert.equal(value.classify('codex:never-in-any-scope').state, 'plain');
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

// A12: in hub mode the Hub admits only delegation into managed children. An orchestrator the
// Hub does not bind is unknown, yet the owner's own UI input still reaches it locally.
const ORCHESTRATOR = 'codex:inventory-orchestrator';
function hubModeCompany(store, mode = 'hub') {
  store.recordFirst(ORCHESTRATOR, 'unknown', 'inventory');
  store.setCompanyMode('inventory', mode, 1);
  return { pilotCompany: 'inventory', evidenceOf: () => ({ kind: 'company', company: 'inventory' }) };
}

test('A12: owner input to an unknown orchestrator in hub mode is written locally without a Hub call', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  interlock(store, double.client, hubModeCompany(store));
  const orchestrator = codexSession({ sessionId: ORCHESTRATOR });

  await orchestrator.runtime.send(ownerSend('Plan the stock audit'));

  assert.equal(orchestrator.turnStarts(), 1);
  assert.equal(double.admits.length, 0);
  assert.equal(store.identity(ORCHESTRATOR).state, 'unknown');
});

test('A12: owner input to an unknown Claude orchestrator in hub mode is written locally', async t => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  store.recordFirst(CLAUDE_C, 'unknown', 'inventory');
  store.setCompanyMode('inventory', 'hub', 1);
  interlock(store, double.client, { pilotCompany: 'inventory', evidenceOf: () => ({ kind: 'company', company: 'inventory' }) });
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { session } = claudeSession(CLAUDE_C);

  await session.send(ownerSend('Summarize the audit plan'));

  assert.equal(fake.writes.length, 1);
  assert.equal(double.admits.length, 0);
});

test('A12: agent, relay, detached and untagged sends to an unknown orchestrator stay refused', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  interlock(store, double.client, hubModeCompany(store));
  const orchestrator = codexSession({ sessionId: ORCHESTRATOR });

  for (const principal of ['agent', 'owner-relay', 'tokenless']) {
    const input = { text: `Delegated by ${principal}`, mode: 'edit' };
    hub.tagHubPrincipal(input, principal);
    await assert.rejects(orchestrator.runtime.send(input), error => error.code === 'hub_identity_unknown', principal);
  }
  const detached = { operationKey: 'detached-orchestrator-1', detached: true, valid: () => true, admitted() {} };
  await assert.rejects(orchestrator.runtime.send({ text: 'Detached delegation', mode: 'edit' }, detached),
    error => error.code === 'hub_identity_unknown');
  await assert.rejects(orchestrator.runtime.send({ text: 'Untagged continuation', mode: 'edit' }),
    error => error.code === 'hub_identity_unknown');

  assert.equal(orchestrator.turnStarts(), 0);
  assert.equal(double.admits.length, 0);
});

test('A12: an automatic report from a child reaches an unknown orchestrator locally, never while frozen', async () => {
  for (const mode of ['hub', 'frozen']) {
    const store = new HubInterlockStore(storeFile());
    const double = hubDouble();
    interlock(store, double.client, hubModeCompany(store, mode));
    const orchestrator = codexSession({ sessionId: ORCHESTRATOR });
    const report = { operationKey: `child-report-${mode}`, automatic: true, valid: () => true, admitted() {} };

    const sending = orchestrator.runtime.send({ text: 'Work finished the stock audit', mode: 'edit' }, report);

    if (mode === 'hub') {
      await sending;
      assert.equal(orchestrator.turnStarts(), 1);
    } else {
      await assert.rejects(sending, error => error.code === 'hub_identity_unknown');
      assert.equal(orchestrator.turnStarts(), 0);
    }
    assert.equal(double.admits.length, 0, mode);
  }
});

test('A12: owner input to an unknown orchestrator is refused while the company is frozen or after lost state', async () => {
  const frozen = new HubInterlockStore(storeFile());
  interlock(frozen, hubDouble().client, hubModeCompany(frozen, 'frozen'));
  const duringFreeze = codexSession({ sessionId: ORCHESTRATOR });
  await assert.rejects(duringFreeze.runtime.send(ownerSend('Plan during freeze')), error => error.code === 'hub_identity_unknown');
  assert.equal(duringFreeze.turnStarts(), 0);

  const file = storeFile();
  fs.writeFileSync(`${file}.store-id`, 'lost-store-marker');
  const lost = new HubInterlockStore(file);
  assert.equal(lost.lostState, true);
  interlock(lost, hubDouble().client, hubModeCompany(lost));
  const afterLoss = codexSession({ sessionId: ORCHESTRATOR });
  await assert.rejects(afterLoss.runtime.send(ownerSend('Plan after loss')), error => error.code === 'hub_identity_unknown');
  assert.equal(afterLoss.turnStarts(), 0);
});

test('A12: owner local input is vetoed at the frame when the orchestrator became pending or the company froze', async () => {
  for (const change of ['pending', 'frozen']) {
    const store = new HubInterlockStore(storeFile());
    interlock(store, hubDouble().client, hubModeCompany(store));
    const orchestrator = codexSession({ sessionId: ORCHESTRATOR });
    orchestrator.atFrame['turn/start'] = change === 'pending'
      ? () => store.beginTransition(ORCHESTRATOR, 'import', 'T-import-orchestrator', 'inventory')
      : () => store.setCompanyMode('inventory', 'frozen', 2);

    await orchestrator.runtime.send(ownerSend(`Plan before ${change}`));

    assert.equal(orchestrator.turnStarts(), 0, change);
    const expected = change === 'pending' ? /hub_identity_changed/ : /hub_company_frozen/;
    assert.match(orchestrator.events.find(event => event.type === 'error')?.text ?? '', expected);
  }
});

for (const membership of ['archived', 'ambiguous', 'missing', 'same-company scopes']) {
  for (const principal of ['owner', 'automatic']) {
    test(`A12 narrow: ${principal} cannot start an orchestrator with ${membership} membership`, async () => {
      const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
      const label = membership.replaceAll(' ', '-');
      const sessionId = `codex:stock-${label}-${principal}`;
      const company = 'inventory-test';
      const goal = `stock-${label}-${principal}`;
      const scope = { version: 1, goal: { title: 'Stock audit', status: 'active', profile: 'normal',
        profileRevision: 1, createdAt: 1, updatedAt: 1 }, orchestratorConfiguration: { sessionId }, workers: {}, reviewCycles: [] };
      const store = new HubInterlockStore(storeFile());
      if (membership === 'missing') {
        store.recordFirst(sessionId, 'unknown', company);
      } else {
        graph.updateScope(company, goal, scope, 0);
        if (membership === 'archived') graph.archiveScope(company, goal, () => null);
        else graph.updateScope(membership === 'same-company scopes' ? company : 'warehouse-test', goal + '-second', scope, 0);
      }
      store.setCompanyMode(company, membership === 'same-company scopes' ? 'hub' : 'frozen', 1);
      const double = hubDouble();
      interlock(store, double.client, { pilotCompany: company, evidenceOf: hub.graphEvidence });
      const parent = codexSession({ sessionId });
      const input = { text: 'Review stock', mode: 'edit' };
      const admission = { automatic: true, valid: () => true, admitted() {} };
      const result = await parent.runtime.send(principal === 'owner' ? ownerSend(input.text) : input,
        principal === 'automatic' ? admission : undefined).catch(error => error);
      assert.equal(parent.turnStarts(), 0);
      assert.equal(result?.code, 'hub_identity_unknown');
      assert.equal(double.admits.length, 0);
    });
  }
}

for (const change of ['record removed', 'import aborted', 'store replaced', 'durable lost state', 'authority advanced',
  'membership changed', 'session ID cleared', 'original target became managed']) {
  test(`A12 narrow: ${change} during preparation vetoes the original native thread`, async () => {
    const { DatabaseSync } = require('node:sqlite');
    const store = new HubInterlockStore(storeFile());
    const double = hubDouble();
    const options = hubModeCompany(store);
    let company = 'inventory';
    interlock(store, double.client, { ...options, evidenceOf: () => ({ kind: 'company', company }) });
    const parent = codexSession({ sessionId: ORCHESTRATOR });
    const start = parent.holdStart();
    const sending = parent.runtime.send(ownerSend('Check the stock ledger')).catch(error => error);
    await until(() => parent.startCalls() === 1);
    try {
      switch (change) {
        case 'record removed':
        case 'durable lost state': {
          const db = new DatabaseSync(store.file);
          try {
            if (change === 'record removed') db.prepare('DELETE FROM hub_identity WHERE key=?').run(ORCHESTRATOR);
            else db.prepare('UPDATE hub_meta SET lost_state=1').run();
          } finally { db.close(); }
          break;
        }
        case 'import aborted':
          store.beginTransition(ORCHESTRATOR, 'import', 'stock-import', 'inventory');
          store.resolveTransition(ORCHESTRATOR, 'stock-import', 'abort');
          break;
        case 'store replaced': {
          const replacement = new HubInterlockStore(storeFile());
          hubModeCompany(replacement);
          for (const suffix of ['-wal', '-shm', '']) fs.rmSync(store.file + suffix, { force: true });
          fs.copyFileSync(replacement.file, store.file);
          assert.equal(new HubInterlockStore(store.file).lostState, true);
          break;
        }
        case 'authority advanced':
          store.setCompanyMode('inventory', 'frozen', 2);
          store.setCompanyMode('inventory', 'hub', 3);
          break;
        case 'membership changed':
          company = 'warehouse-test';
          break;
        case 'session ID cleared':
          parent.state.sessionId = undefined;
          break;
        case 'original target became managed':
          store.beginTransition(ORCHESTRATOR, 'import', 'stock-import', 'inventory');
          store.resolveTransition(ORCHESTRATOR, 'stock-import', 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'edit' });
          parent.state.sessionId = 'codex:other-stock-thread';
          break;
      }
    } finally { start.resolve(); }
    await sending;
    assert.equal(parent.turnStarts(), 0);
    assert.equal(double.admits.length, 0);
  });
}

function mutateUnbound(store, sessionId, change, selection) {
  if (change === 'store replacement') {
    const replacement = new HubInterlockStore(storeFile());
    replacement.recordFirst(sessionId, 'unknown', 'inventory');
    replacement.setCompanyMode('inventory', 'hub', 1);
    for (const suffix of ['-wal', '-shm', '']) fs.rmSync(store.file + suffix, { force: true });
    fs.copyFileSync(replacement.file, store.file);
    assert.equal(new HubInterlockStore(store.file).lostState, true);
  } else if (change === 'identity deletion') {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(store.file);
    try { db.prepare('DELETE FROM hub_identity WHERE key=?').run(sessionId); }
    finally { db.close(); }
  } else if (change === 'freeze' || change === 'freeze-thaw') {
    store.setCompanyMode('inventory', 'frozen', 2);
    if (change === 'freeze-thaw') store.setCompanyMode('inventory', 'hub', 3);
  } else {
    store.beginTransition(sessionId, 'import', 'stock-import', 'inventory');
    if (change === 'pending import') return;
    if (change === 'import-abort') store.resolveTransition(sessionId, 'stock-import', 'abort');
    else store.resolveTransition(sessionId, 'stock-import', 'commit', { bindingGeneration: 1, selection, mode: 'edit' });
  }
}

for (const change of ['freeze', 'pending import', 'identity deletion', 'import-abort', 'store replacement', 'became managed']) {
  for (const action of ['start', 'inject']) {
    for (const principal of ['owner', 'report']) {
      test(`A12 narrow: Claude ${principal} ${action} vetoes ${change} at stdin`, async t => {
        const store = new HubInterlockStore(storeFile());
        store.recordFirst(CLAUDE_C, 'unknown', 'inventory');
        store.setCompanyMode('inventory', 'hub', 1);
        const double = hubDouble();
        interlock(store, double.client, { pilotCompany: 'inventory', evidenceOf: () => ({ kind: 'company', company: 'inventory' }) });
        const fake = fakeClaude();
        useFakeSpawn(t, fake);
        const { state, session } = claudeSession(CLAUDE_C);
        if (action === 'inject') {
          state.currentProc = fake.proc;
          state.currentProcKey = 'normal:fake';
          state.cliDone = false;
        }
        let mutated = false;
        state.sendLog = (_level, text) => {
          if (!text.startsWith(action === 'inject' ? 'Mid-turn inject:' : 'stdin:')) return;
          mutated = true;
          mutateUnbound(store, CLAUDE_C, change, CLAUDE_SELECTION);
        };
        let consumed = 0;
        const input = principal === 'owner' ? ownerSend('Review stock') : { text: 'Audit completed', mode: 'edit' };
        await session.send(input, { automatic: principal === 'report', valid: () => true, admitted: () => { consumed++; } }).catch(() => {});
        assert.equal(mutated, true);
        assert.equal(fake.writes.length, 0);
        if (principal === 'report') assert.equal(consumed, 0);
        assert.equal(double.admits.length, 0);
      });
    }
  }
}

for (const change of ['freeze-thaw', 'import-abort', 'identity deletion', 'store replacement', 'became managed']) {
  test(`A12 narrow: Antigravity keeps its original unbound veto through ${change}`, async () => {
    const { AntigravitySession } = require(path.join(out, 'backend/providers/antigravity'));
    const { DatabaseSync } = require('node:sqlite');
    const store = new HubInterlockStore(storeFile());
    const state = createSessionState(dir);
    state.sessionId = 'antigravity:11111111-1111-4111-8111-000000000001';
    state.selection = { providerId: 'antigravity', model: '', effort: '', thinking: false };
    state.broadcast = () => {};
    store.recordFirst(state.sessionId, 'unknown', 'inventory');
    store.setCompanyMode('inventory', 'hub', 1);
    interlock(store, hubDouble().client, { pilotCompany: 'inventory', evidenceOf: () => ({ kind: 'company', company: 'inventory' }) });
    const session = new AntigravitySession(state);
    const prepared = deferred(), release = deferred();
    let prompts = 0, consumed = 0;
    const rpc = {
      async request(method, _args, options) {
        if (method === 'session/set_mode') { prepared.resolve(); await release.promise; }
        if (method === 'session/prompt') {
          options.beforeWrite();
          prompts++;
          options.afterWrite();
        }
        return { stopReason: 'end_turn' };
      },
      dispose() {},
    };
    session.ensureRpc = async () => {
      session.rpc = rpc;
      session.nativeSettings = { models: { currentModelId: 'stock-model' },
        configOptions: [{ id: 'thought_level', currentValue: 'low' }] };
      return rpc;
    };
    const sending = session.send(ownerSend('Review stock'), {
      valid: () => true, admitted: () => { consumed++; },
    }).catch(error => error);
    await prepared.promise;
    try { mutateUnbound(store, state.sessionId, change, state.selection); }
    finally { release.resolve(); }
    const error = await sending;
    assert.deepEqual([prompts, consumed], [0, 0]);
    assert.ok(error instanceof Error);
    session.dispose();
  });
}

function correctionReport(t, provider = 'codex', active = false) {
  const double = hubDouble();
  const env = parentDelivery(t, double.client);
  const { store, parent, delivery } = env;
  const id = provider === 'claude' ? CLAUDE_C : provider === 'antigravity'
    ? 'antigravity:11111111-1111-4111-8111-000000000007' : parent.state.sessionId;
  if (provider !== 'codex') {
    const graph = env.graph;
    const child = env.child.sessionId;
    graph.link(id, child, 'delegates', [{ id, providerId: provider, company: 'acme', goal: 'g',
      role: 'work', workspace: dir, title: 'Inventory', createdAt: 1, updatedAt: 1 }]);
    // Keep the original edge out of this report's input.
    graph.configurePush(parent.state.sessionId, child, 'delegates', { questions: false, errors: false, turnEnd: false, milestones: [] },
      graph.snapshot().storeRevision);
    store.recordFirst(id, 'unknown', 'acme');
  } else {
    store.beginTransition(id, 'release', 'release-inventory', 'acme');
    store.resolveTransition(id, 'release-inventory', 'commit');
  }
  store.setCompanyMode('acme', 'hub', 1);
  interlock(store, double.client, { pilotCompany: 'acme', evidenceOf: () => ({ kind: 'company', company: 'acme' }) });
  let arm = () => {};
  let target = parent.state;
  let writes = parent.turnStarts;
  if (provider === 'claude') {
    const fake = fakeClaude();
    useFakeSpawn(t, fake);
    const { state, session } = claudeSession(id);
    target = state;
    state.runtime = session;
    state.lastInputMode = 'edit';
    if (active) {
      state.currentProc = fake.proc;
      state.currentProcKey = 'normal:fixture';
      state.cliDone = false;
    }
    state.sendLog = (_level, message) => {
      if (message.startsWith(active ? 'Mid-turn inject:' : 'stdin:')) arm();
    };
    writes = () => fake.writes.length;
  } else if (provider === 'antigravity') {
    target = createSessionState(dir);
    target.sessionId = id;
    target.selection = { providerId: provider, model: '', effort: '', thinking: false };
    target.broadcast = () => {};
    let prompts = 0;
    target.runtime = mockCorrectionPrompt(target, () => {
      arm();
    }, () => { prompts++; });
    writes = () => prompts;
  } else {
    parent.atFrame['turn/start'] = () => arm();
  }
  const send = delivery.deps.send;
  if (provider !== 'codex') {
    delivery.deps.states = () => [target, env.child];
    delivery.deps.acquire = () => ({ state: target, release: () => true });
    delivery.deps.send = (state, input, admission) => state.runtime.send(input, admission);
  }
  t.after(() => { delivery.deps.send = send; });
  return { ...env, id, writes, double, atWrite: callback => { arm = callback; } };
}

function mockCorrectionPrompt(state, beforePrompt, wrote, prepare = async () => {}) {
  const { AntigravitySession } = require(path.join(out, 'backend/providers/antigravity'));
  const session = new AntigravitySession(state);
  session.ensureRpc = async () => {
    await prepare();
    const rpc = {
      async request(method, _args, options) {
        if (method === 'session/prompt') {
          beforePrompt();
          options.beforeWrite();
          wrote();
          options.afterWrite();
        }
        return { stopReason: 'end_turn' };
      },
      dispose() {},
    };
    session.rpc = rpc;
    session.nativeSettings = { models: { currentModelId: 'stock-model' },
      configOptions: [{ id: 'thought_level', currentValue: 'low' }] };
    return rpc;
  };
  return session;
}

for (const [provider, active, change] of [['codex', false, 'freeze'], ['codex', false, 'import-abort'],
  ['claude', false, 'freeze'], ['claude', true, 'freeze'], ['antigravity', false, 'freeze']]) {
  test(`Narrow correction: ${provider} ${active ? 'inject' : 'start'} sees ${change} during final graph validation`, async t => {
    const fixture = correctionReport(t, provider, active);
    const { store, graph, id, delivery, child } = fixture;
    const snapshot = graph.snapshot.bind(graph);
    let armed = false, changed = false;
    fixture.atWrite(() => { armed = true; });
    graph.snapshot = (...args) => {
      const result = snapshot(...args);
      if (armed && !changed) {
        changed = true;
        if (change === 'freeze') store.setCompanyMode('acme', 'frozen', 2);
        else {
          store.beginTransition(id, 'import', 'stock-import', 'acme');
          store.resolveTransition(id, 'stock-import', 'abort');
        }
      }
      return result;
    };
    delivery.observe(child, { type: 'done' });
    await delivery.flush();
    assert.equal(changed, true);
    assert.deepEqual([fixture.writes(), fixture.double.admits.length], [0, 0]);
  });
}

test('Narrow correction: a plain Antigravity prompt refuses newly ambiguous membership', async () => {
  const store = new HubInterlockStore(storeFile());
  const state = createSessionState(dir);
  state.sessionId = 'antigravity:11111111-1111-4111-8111-000000000009';
  state.selection = { providerId: 'antigravity', model: '', effort: '', thinking: false };
  state.broadcast = () => {};
  let evidence = { kind: 'none' }, written = 0;
  interlock(store, hubDouble().client, { evidenceOf: () => evidence });
  const session = mockCorrectionPrompt(state, () => {}, () => { written++; }, async () => {
    evidence = { kind: 'ambiguous' };
  });
  const result = await session.send({ text: 'Review stock', mode: 'edit' }).catch(error => error);
  assert.equal(written, 0);
  assert.ok(result instanceof Error);
});

test('A12: owner input to a managed child in hub mode still goes through Hub admission', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:inventory-work', SELECTION, 'edit');
  store.setCompanyMode('acme', 'hub', 1);
  const double = hubDouble();
  interlock(store, double.client, { pilotCompany: 'acme', evidenceOf: () => ({ kind: 'company', company: 'acme' }) });
  const work = codexSession({ sessionId: 'codex:inventory-work' });

  await work.runtime.send(ownerSend('Count the shelf stock'));

  assert.equal(double.admits.length, 1);
  assert.equal(work.turnStarts(), 1);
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

// Item 12: routing and admission read the identity twice. A conversation managed at routing and plain by
// admission (released in between) is refused at admission; it is never sent through a second, local gate.
test('identity: managed at routing and released before admission is refused with nothing asked or written', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:released-between', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { state, turnStarts } = codexSession({ sessionId: 'codex:released-between' });
  const route = hub.routeHubSend(state, ownerSend('managed then released'), { active: false, activeTurn: () => undefined });
  assert.equal(route.local, false, 'routing saw managed work');
  store.beginTransition('codex:released-between', 'release', 'R-between', 'acme');
  store.resolveTransition('codex:released-between', 'R-between', 'commit');
  assert.equal(store.identity('codex:released-between').state, 'plain');
  // SP-A6d: unmarked, so the scheduler drops a report refused here; only a rollback to legacy may mark this refusal.
  await assert.rejects(route.admit(), error => error instanceof HubStartRefused && error.code === 'hub_identity_changed' && hub.markedAsFreeze(error) === false);
  assert.deepEqual([double.admits.length, turnStarts()], [0, 0]);
});

// --- last-moment vetoes -----------------------------------------------------------------

// Finding 3: a session admitted as plain is rechecked at the frame.
test('Codex: a plain session that becomes pending during provider preparation writes nothing', async () => {
  const store = new HubInterlockStore(storeFile());
  interlock(store, undefined);
  const { runtime, events, turnStarts, holdStart, startCalls } = codexSession({ sessionId: 'codex:plain-then-pending' });
  const start = holdStart();
  const sending = runtime.send({ text: 'plain start', mode: 'edit' });
  await until(() => startCalls() === 1);
  assert.equal(store.identity('codex:plain-then-pending').state, 'plain');
  store.beginTransition('codex:plain-then-pending', 'adopt', 'T-late', 'acme');
  start.resolve();
  await sending;
  assert.equal(turnStarts(), 0);
  // As any provider failure before the write: the turn ends with the veto's error and the runtime is replaced.
  assert.match(events.find(event => event.type === 'error')?.text ?? '', /hub_identity_changed/);
  assert.equal(runtime.closed, true);
});

test('S3a freeze vetoes a legacy turn at the final native frame and leaves plain work available', async () => {
  const store = new HubInterlockStore(storeFile());
  const pilotSession = 'codex:inventory-pilot';
  interlock(store, undefined, { pilotCompany: 'scub111g',
    evidenceOf: id => id === pilotSession ? { kind: 'company', company: 'scub111g' } : { kind: 'none' } });
  const pilot = codexSession({ sessionId: pilotSession });
  pilot.atFrame['turn/start'] = () => store.setCompanyMode('scub111g', 'frozen', 1);
  await pilot.runtime.send({ text: 'Check stock levels', mode: 'edit' });
  assert.equal(pilot.turnStarts(), 0);
  assert.match(pilot.events.find(event => event.type === 'error')?.text ?? '', /hub_company_frozen/);
  const plain = codexSession({ sessionId: 'codex:inventory-local' });
  await plain.runtime.send({ text: 'Check shipping supplies', mode: 'edit' });
  assert.equal(plain.turnStarts(), 1);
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
  await assert.rejects(sending, error => error instanceof HubWriteRefused && error.code === 'hub_selection_changed');
  assert.equal(turnStarts(), 0);
  const journal = journalOf(store, double.admits);
  assert.deepEqual([journal.state, journal.outcome], ['abandoned', 'hub_selection_changed']);
});

// R4-5: the caller still holds the input object while the Hub decides. Changing its mode there must not change the
// policy written: the frame carries the approved mode (edit: workspace-write), in both providers and for a launch.
const policyOf = codex => codex.calls.filter(call => call.method === 'turn/start').map(call => call.params.sandboxPolicy.type);
test('Codex: a managed start whose caller changes the input mode during admission writes the approved policy', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-mode-hold', SELECTION, 'edit');
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId: 'codex:managed-mode-hold' });
  double.hold();
  const input = ownerSend('managed start, mode changed while held', 'edit');
  const sending = codex.runtime.send(input);
  await until(() => double.admits.length === 1);
  input.mode = 'plan';
  double.release();
  await sending;
  assert.deepEqual(policyOf(codex), ['workspaceWrite']);
});

test('Codex: managed admission freezes attachment content until the native frame', async () => {
  const store = new HubInterlockStore(storeFile());
  const sessionId = 'codex:managed-attachment';
  makeManaged(store, sessionId, SELECTION, 'edit');
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId });
  const input = ownerSend('inspect attachment');
  input.images = [{ data: Buffer.from('original').toString('base64'), mediaType: 'text/plain', name: 'note.txt' }];
  double.hold();
  const sending = codex.runtime.send(input);
  await until(() => double.admits.length === 1);
  input.images[0].data = Buffer.from('changed').toString('base64');
  input.images[0].name = 'changed.txt';
  input.images.push({ data: Buffer.from('extra').toString('base64'), mediaType: 'text/plain' });
  double.release();
  await sending;
  assert.equal(double.admits[0].expectedMode, 'edit');
  const { createHash } = require('node:crypto');
  const attachment = createHash('sha256').update('text/plain').update(Buffer.from('original').toString('base64'))
    .update('\0').update('note.txt').digest('hex');
  const digest = createHash('sha256').update(JSON.stringify({ identityKey: sessionId, text: 'inspect attachment', images: [attachment], mode: 'edit' })).digest('hex');
  assert.equal(double.admits[0].digest, digest);
  const frame = codex.calls.find(call => call.method === 'turn/start');
  assert.deepEqual(frame.params.input.filter(item => item.type === 'text').map(item => item.text),
    ['inspect attachment', '[note.txt]\noriginal']);
});

test('attachment names that become native text are bound to the admission digest', async () => {
  async function digestFor(name) {
    const store = new HubInterlockStore(storeFile());
    const sessionId = 'codex:attachment-name';
    makeManaged(store, sessionId, SELECTION, 'edit');
    const double = hubDouble();
    interlock(store, double.client);
    const codex = codexSession({ sessionId });
    const input = ownerSend('inspect attachment');
    input.images = [{ data: Buffer.from('contents').toString('base64'), mediaType: 'text/plain', name }];
    await codex.runtime.send(input);
    return double.admits[0].digest;
  }
  assert.notEqual(await digestFor('one.txt'), await digestFor('two.txt'));
});

test('owner UI managed supervisor turn uses the service admission before the native start', async () => {
  const store = new HubInterlockStore(storeFile());
  const sessionId = 'codex:pilot-supervisor';
  store.recordFirst(sessionId, 'plain');
  store.beginTransition(sessionId, 'adopt', 'pilot-supervisor-adopt', 'scub111g');
  store.resolveTransition(sessionId, 'pilot-supervisor-adopt', 'commit',
    { bindingGeneration: 7, selection: SELECTION, mode: 'edit' });
  const { serviceHub } = require(path.join(out, 'backend/hubService'));
  const calls = [];
  const api = serviceHub({ call: async (method, args) => {
    calls.push({ method, args });
    if (method === 'admit') return { result: 'authorized', operationKey: args.operationKey, windowMs: 10000, bindingGeneration: 7 };
    return {};
  } }, { company: 'scub111g' });
  interlock(store, api);
  const codex = codexSession({ sessionId });
  await codex.runtime.send(ownerSend('Inspect inventory'));
  const admission = calls.find(call => call.method === 'admit');
  assert.equal(admission.args.principal, 'owner-ui');
  assert.equal(admission.args.identityKey, sessionId);
  assert.equal(admission.args.bindingGeneration, 7);
  assert.equal(admission.args.expectedMode, 'edit');
  assert.equal(codex.turnStarts(), 1);
});

test('owner UI supervisor turn reaches an isolated S3a Hub and releases occupancy after native completion', {
  skip: !process.env.HUB_S3A_BUILD_DIR && 'Set HUB_S3A_BUILD_DIR to a verified S3a Hub build',
}, async t => {
  const { randomBytes } = require('node:crypto');
  const build = path.resolve(process.env.HUB_S3A_BUILD_DIR);
  const { Ledger } = require(path.join(build, 'ledger.js'));
  const { startDaemon } = require(path.join(build, 'daemon.js'));
  const { readArgusGraph } = require(path.join(build, 'argus-graph.js'));
  const { writeArgusGraph } = require(path.resolve(build, '../test/fixtures/argus-graph.js'));
  const { HubServiceClient, serviceHub } = require(path.join(out, 'backend/hubService'));
  const data = fs.mkdtempSync(path.join(dir, 'owner-hub-'));
  const ledgerPath = path.join(data, 'test-ledger.sqlite');
  const graphPath = path.join(data, 'graph.sqlite');
  const company = 'scub111g', superId = 'codex:pilot-supervisor', workId = 'codex:pilot-worker';
  writeArgusGraph(graphPath, { company, supers: { [company]: superId },
    scopes: [{ goal: 'inventory', workers: { work: { role: 'work', providerId: 'codex', sessionId: workId,
      mode: 'edit', workspace: data, model: SELECTION.model, effort: SELECTION.effort } } }],
    edges: [{ from: superId, to: workId, kind: 'delegates' }] });
  new Ledger(ledgerPath, false, { create: true }).close();
  const key = randomBytes(32);
  const daemon = await startDaemon({ data, ledgerPath, port: 0, registry: () => [company], keys: async () => key });
  const client = new HubServiceClient({ data, keys: async () => Buffer.from(key), callTimeoutMs: 1000 });
  t.after(async () => { client.close(); await daemon.close(); });
  const graph = readArgusGraph(graphPath);
  const confirmation = { quote: 'Use the disposable inventory team.', quoteDate: '2026-12-18' };
  const team = daemon.ledger.orchestration.teams;
  team.registerSuper(company, { sessionId: superId, provider: 'codex', workspace: data, mode: 'edit',
    model: SELECTION.model, effort: SELECTION.effort, thinking: SELECTION.thinking }, confirmation, graph);
  const obligation = daemon.ledger.addObligation({ company, text: 'Inspect stock' }).id;
  assert.equal(daemon.ledger.linkObligationGoal({ id: obligation, company, goal: 'inventory' }), true);
  team.confirmTeam(company, { obligationId: obligation, goal: 'inventory' }, confirmation, graph);
  team.importBinding(company, { obligationId: obligation, workerKey: 'work' }, confirmation, graph);
  daemon.ledger.orchestration.setMode(company, 'pilot', confirmation);
  const api = serviceHub(client, { company });
  const projection = await api.projection();
  assert.equal(projection.super.sessionId, superId);
  const store = new HubInterlockStore(storeFile());
  store.recordFirst(superId, 'plain');
  store.beginTransition(superId, 'adopt', 'adopt-real-hub-super', company);
  store.resolveTransition(superId, 'adopt-real-hub-super', 'commit',
    { bindingGeneration: projection.super.bindingGeneration, selection: SELECTION, mode: projection.super.mode });
  const admissions = [];
  interlock(store, {
    ...api,
    async prepareAdmission(request) {
      const send = await api.prepareAdmission(request);
      return () => {
        admissions.push(request);
        return send();
      };
    },
  });
  const codex = codexSession({ sessionId: superId });
  await codex.runtime.send(ownerSend('Inspect inventory'));
  assert.equal(codex.turnStarts(), 1);
  assert.equal(admissions.length, 1);
  assert.ok(projection.teams.length > 0);
  codex.complete();
  const end = Date.now() + 3000;
  let disposition;
  do {
    disposition = await api.lookup(admissions[0].operationKey);
    if (disposition.state === 'terminal') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < end);
  assert.equal(disposition.state, 'terminal');
  const next = await api.admit({ ...admissions[0], operationKey: 'next-owner-turn', digest: 'different-digest' });
  assert.equal(next.result, 'authorized');
  await api.report({ operationKey: 'next-owner-turn', state: 'abandoned', version: 1 });
  const worker = projection.teams[0].bindings.find(binding => binding.sessionId === workId);
  const workerStore = new HubInterlockStore(storeFile());
  workerStore.recordFirst(workId, 'plain');
  workerStore.beginTransition(workId, 'adopt', 'adopt-real-hub-worker', company);
  workerStore.resolveTransition(workId, 'adopt-real-hub-worker', 'commit',
    { bindingGeneration: worker.bindingGeneration, selection: SELECTION, mode: worker.mode });
  interlock(workerStore, api);
  const denied = codexSession({ sessionId: workId });
  await assert.rejects(denied.runtime.send(ownerSend('Wrong target')), error => error.code === 'principal_not_pilot_supervisor');
  assert.equal(denied.turnStarts(), 0);

  // A fresh process uses the ordinary singleton and its service client, with test-only ephemeral key injection.
  const { spawn } = require('node:child_process');
  const config = path.join(data, 'argus-settings.json');
  const db = path.join(data, 'argus-interlock.sqlite');
  fs.writeFileSync(config, JSON.stringify({ hubInterlock: true }));
  const productionStore = new HubInterlockStore(db);
  productionStore.recordFirst(superId, 'plain');
  productionStore.beginTransition(superId, 'adopt', 'production-super', company);
  productionStore.resolveTransition(superId, 'production-super', 'commit',
    { bindingGeneration: projection.super.bindingGeneration, selection: SELECTION, mode: projection.super.mode });
  productionStore.setCompanyMode(company, 'hub', 1);
  const script = `const path=require('node:path');
    const out=process.argv[1], key=Buffer.from(process.argv[2],'hex'), sessionId=process.argv[3], mode=process.argv[4];
    // SP-A2: a cold key read longer than the admission timeout (1500 ms) must stay outside the timed admission,
    // which only the preparation hook of the production wiring guarantees. A read held past the 5 second connect
    // limit refuses before any native start. Mode 'vault' keeps the real provider and its worker (SP-A3).
    const threads=require('node:worker_threads');const Original=threads.Worker;const workers={created:0,exited:0};
    threads.Worker=class extends Original{constructor(...a){super(...a);workers.created++;this.once('exit',()=>workers.exited++)}};
    if(mode!=='vault')require(path.join(out,'backend/hubPeerKeys')).vaultServiceKey=async()=>{await new Promise(r=>setTimeout(r,Number(mode)));return Buffer.from(key)};
    const hub=require(path.join(out,'backend/hubInterlock'));
    const {CodexSession}=require(path.join(out,'backend/providers/codex'));
    const {createSessionState}=require(path.join(out,'backend/sessionState'));
    const state=createSessionState(process.env.ARGUS_TEST_WORKSPACE);
    state.selection=${JSON.stringify(SELECTION)};state.sessionId=sessionId;state.broadcast=()=>{};
    let starts=0;
    const rpc={pid:4242,start:async()=>{},dispose(){},respond(){},reject(){},
      async request(method,params,before,after,onResult){before?.();if(method==='turn/start')starts++;
        after?.();const result=method==='turn/start'?{turn:{id:'production-turn'}}:{thread:{id:sessionId.slice(6)}};
        onResult?.(result);return result}};
    const runtime=new CodexSession(state,rpc,async()=>{});state.runtime=runtime;runtime.threadId=sessionId.slice(6);
    const input={text:'Inspect stock',mode:'edit'};hub.tagHubPrincipal(input,'owner-ui');
    const report=async body=>{if(mode==='vault'){const end=Date.now()+1500;
      while(workers.exited<workers.created&&Date.now()<end)await new Promise(r=>setTimeout(r,20));Object.assign(body,workers)}
      process.stdout.write(JSON.stringify(body));process.exit(0)};
    runtime.send(input).then(()=>report({starts}),error=>report({starts,code:error.code||error.message}));`;
  async function singleton(mode, extraEnv = {}) {
    const child = spawn(process.execPath, ['-e', script, out, key.toString('hex'), superId, String(mode)], {
      env: { ...process.env, ARGUS_CONFIG: config, ARGUS_HUB_INTERLOCK_DB: db, ARGUS_HUB_DATA: data, ARGUS_TEST_WORKSPACE: data, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; });
    child.stderr.on('data', value => { stderr += value; });
    const result = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(result, 0, stderr);
    return JSON.parse(stdout);
  }
  assert.deepEqual(await singleton(6000), { starts: 0, code: 'hub_unavailable' });
  // SP-A3: the production wiring with the real provider. A fixture library reads for 9 seconds; the 5 second connect
  // limit must cancel the worker through the signal the client passes, well before the read could finish. It runs
  // before the started turn below, whose pending operation would make the next start reconcile first.
  const vaultHome = fs.mkdtempSync(path.join(data, 'slow-vault-'));
  const vaultLib = path.join(vaultHome, 'slow-vault.cjs');
  const peersFile = path.join(vaultHome, 'peers');
  fs.writeFileSync(peersFile, `HUB_ARGUS_SERVICE_KEY=${key.toString('hex')}\n`);
  fs.writeFileSync(vaultLib, `exports.getKey = () => Buffer.alloc(32, 7);
    exports.showFile = f => { const end = Date.now() + 9000; while (Date.now() < end); return require('fs').readFileSync(f, 'utf8'); };`);
  assert.deepEqual(await singleton('vault', { ARGUS_VAULT_LIB: vaultLib, ARGUS_HUB_PEERS_FILE: peersFile }),
    { starts: 0, code: 'hub_unavailable', created: 1, exited: 1 });
  assert.deepEqual(await singleton(2000), { starts: 1 });
});

test('Codex: re-adoption with the same generation and changed mode before reservation prevents a stale write', async () => {
  const store = new HubInterlockStore(storeFile());
  const sessionId = 'codex:readopted-before-reservation';
  makeManaged(store, sessionId, SELECTION, 'edit');
  const reserve = store.reserve.bind(store);
  store.reserve = (...args) => {
    store.beginTransition(sessionId, 'release', 'release-before-reserve', 'acme');
    store.resolveTransition(sessionId, 'release-before-reserve', 'commit');
    store.beginTransition(sessionId, 'adopt', 'adopt-before-reserve', 'acme');
    store.resolveTransition(sessionId, 'adopt-before-reserve', 'commit',
      { bindingGeneration: 7, selection: SELECTION, mode: 'plan' });
    return reserve(...args);
  };
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId });
  await assert.rejects(codex.runtime.send(ownerSend('stale mode')), error => /hub_/.test(error.code));
  assert.equal(codex.turnStarts(), 0);
});

test('Codex: re-adoption with unchanged generation and policy still invalidates the earlier authority', async () => {
  const store = new HubInterlockStore(storeFile());
  const sessionId = 'codex:readopted-identical';
  makeManaged(store, sessionId, SELECTION, 'edit');
  const reserve = store.reserve.bind(store);
  store.reserve = (...args) => {
    store.beginTransition(sessionId, 'release', 'release-identical', 'acme');
    store.resolveTransition(sessionId, 'release-identical', 'commit');
    store.beginTransition(sessionId, 'adopt', 'adopt-identical', 'acme');
    store.resolveTransition(sessionId, 'adopt-identical', 'commit',
      { bindingGeneration: 7, selection: SELECTION, mode: 'edit' });
    return reserve(...args);
  };
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId });
  await assert.rejects(codex.runtime.send(ownerSend('stale authority')), error => /hub_/.test(error.code));
  assert.equal(codex.turnStarts(), 0);
});

test('Codex: a malformed authorization window cannot permit a native write', async () => {
  const store = new HubInterlockStore(storeFile());
  const sessionId = 'codex:invalid-window';
  makeManaged(store, sessionId, SELECTION, 'edit');
  const client = { admit: async request => ({ result: 'authorized', operationKey: request.operationKey,
    bindingGeneration: request.bindingGeneration, windowMs: NaN }), decide: async () => ({}), report: async () => {} };
  interlock(store, client);
  const codex = codexSession({ sessionId });
  await assert.rejects(codex.runtime.send(ownerSend('invalid window')), error => /hub_/.test(error.code));
  assert.equal(codex.turnStarts(), 0);
});

test('a pilot frozen during admission cannot reach the native frame', async () => {
  const store = new HubInterlockStore(storeFile());
  const sessionId = 'codex:pilot-frozen';
  makeManaged(store, sessionId, SELECTION, 'edit');
  store.setCompanyMode('acme', 'hub', 1);
  const double = hubDouble();
  interlock(store, double.client, { pilotCompany: 'acme' });
  const codex = codexSession({ sessionId });
  double.hold();
  const sending = codex.runtime.send(ownerSend('held pilot'));
  await until(() => double.admits.length === 1);
  store.setCompanyMode('acme', 'frozen', 2);
  double.release();
  await assert.rejects(sending, error => error.code === 'hub_company_frozen');
  assert.equal(codex.turnStarts(), 0);
});

// SP-A7: an owner steer of a running managed pilot turn needs `hub` mode with the generation seen at admission,
// checked at admission and again at the frame, like a start. Nothing is queued; the owner resends after thaw.
// Each provider has its own test, so a red run shows the failing position of each half separately.
function pilotCodexTurn(store, sessionId, options = {}) {
  makeManaged(store, sessionId, SELECTION);
  store.setCompanyMode('acme', 'hub', 1);
  const double = hubDouble();
  const value = interlock(store, double.client, { pilotCompany: 'acme', ...options });
  return { ...codexSession({ sessionId }), double, value };
}
const steersOf = codex => codex.calls.filter(call => call.method === 'turn/steer').length;
const injectsOf = events => events.filter(event => event.type === 'user_inject').length;
const startRefused = code => error => error instanceof HubStartRefused && error.code === code;
function pilotClaudeTurn(store, onLog) {
  makeManaged(store, CLAUDE_C, CLAUDE_SELECTION);
  const fake = fakeClaude();
  const claude = claudeSession(CLAUDE_C);
  const { state } = claude;
  state.currentProc = fake.proc; state.currentProcKey = 'normal:fake'; state.cliDone = false;
  state.askViaStdio = true; state.pendingAskTools.add('ask-1'); state.askRequests.set('ask-1', 'request-1');
  state.toolMap.set('ask-1', { name: 'AskUserQuestion', input: {} });
  state.lastMessage = 'before the steer';
  if (onLog) state.sendLog = (level, text) => { if (String(text).startsWith('Mid-turn inject')) onLog(); };
  return { ...claude, fake };
}
/** A frozen-company Claude steer left no trace: no stdin write, no published inject, the question and lastMessage kept. */
function assertClaudeUntouched(claude) {
  assert.deepEqual(claude.fake.writes, []);
  assert.equal(injectsOf(claude.events), 0);
  assert.ok(claude.state.pendingAskTools.has('ask-1'), 'the open question was declined');
  assert.equal(claude.state.lastMessage, 'before the steer');
}
const wroteSteer = (claude, text) => claude.fake.writes.some(frame => frame.includes(text));
function pilotClaude() {
  const store = new HubInterlockStore(storeFile());
  store.setCompanyMode('acme', 'hub', 1);
  interlock(store, hubDouble().client, { pilotCompany: 'acme' });
  return store;
}
// Fails only the mode reads made by the SP-A7 check, so earlier reads (identity, binding) cannot refuse in its place.
function failPilotModeReads(store) {
  const original = store.companyMode;
  store.companyMode = function (company) {
    if (new Error().stack.includes('pilotInjectAuthority')) throw Error('fixture mode read failure');
    return original.call(this, company);
  };
  return () => { store.companyMode = original; };
}
function tagged(text, principal, token) {
  const input = { text, mode: 'edit' };
  hub.tagHubPrincipal(input, principal, token);
  return input;
}

test('SP-A7 Codex: an owner steer of a running managed pilot turn is refused while the company is frozen', async () => {
  const store = new HubInterlockStore(storeFile());
  const codex = pilotCodexTurn(store, 'codex:pilot-steer-frozen');
  await codex.runtime.send(ownerSend('managed start'));
  store.setCompanyMode('acme', 'frozen', 2);
  await assert.rejects(codex.runtime.send(ownerSend('owner steer')), startRefused('hub_company_frozen'));
  assert.deepEqual([steersOf(codex), injectsOf(codex.events)], [0, 0]);
  store.setCompanyMode('acme', 'hub', 3);
  await codex.runtime.send(ownerSend('owner steer'));
  assert.equal(steersOf(codex), 1, 'control: after thaw the same Codex steer is written');
});

test('SP-A7 Claude: an owner steer of a running managed pilot turn is refused while the company is frozen', async () => {
  const store = pilotClaude();
  const claude = pilotClaudeTurn(store);
  store.setCompanyMode('acme', 'frozen', 2);
  await assert.rejects(claude.session.send(ownerSend('owner steer')), startRefused('hub_company_frozen'));
  assertClaudeUntouched(claude);
  store.setCompanyMode('acme', 'hub', 3);
  await claude.session.send(ownerSend('owner steer'));
  assert.ok(wroteSteer(claude, 'owner steer'), 'control: after thaw the same Claude steer is written');
});

test('SP-A7 Codex: a freeze landing between admission and the frame refuses the steer at the frame', async () => {
  const store = new HubInterlockStore(storeFile());
  const codex = pilotCodexTurn(store, 'codex:pilot-steer-frame');
  await codex.runtime.send(ownerSend('managed start'));
  codex.atFrame['turn/steer'] = () => { delete codex.atFrame['turn/steer']; store.setCompanyMode('acme', 'frozen', 2); };
  await assert.rejects(codex.runtime.send(ownerSend('owner steer')), refusedWith('hub_company_frozen'));
  assert.deepEqual([steersOf(codex), injectsOf(codex.events)], [0, 0]);
});

test('SP-A7 Claude: a freeze landing between admission and the frame refuses the steer at the frame', async () => {
  const store = pilotClaude();
  const claude = pilotClaudeTurn(store, () => store.setCompanyMode('acme', 'frozen', 2));
  await assert.rejects(claude.session.send(ownerSend('owner steer')), refusedWith('hub_company_frozen'));
  assertClaudeUntouched(claude);
});

test('SP-A7 Codex: a freeze and thaw between admission and the frame still refuse the steer (generation 1, 2, 3)', async () => {
  const store = new HubInterlockStore(storeFile());
  const codex = pilotCodexTurn(store, 'codex:pilot-steer-thaw');
  await codex.runtime.send(ownerSend('managed start'));
  codex.atFrame['turn/steer'] = () => {
    delete codex.atFrame['turn/steer'];
    store.setCompanyMode('acme', 'frozen', 2);
    store.setCompanyMode('acme', 'hub', 3);
  };
  await assert.rejects(codex.runtime.send(ownerSend('owner steer')), refusedWith('hub_company_frozen'));
  assert.equal(steersOf(codex), 0);
  await codex.runtime.send(ownerSend('owner steer'));
  assert.equal(steersOf(codex), 1, 'control: a steer admitted under generation 3 is written');
});

test('SP-A7 Claude: a freeze and thaw between admission and the frame still refuse the steer (generation 1, 2, 3)', async () => {
  const store = pilotClaude();
  let thawAtLog = true;
  const claude = pilotClaudeTurn(store, () => {
    if (!thawAtLog) return;
    thawAtLog = false;
    store.setCompanyMode('acme', 'frozen', 2);
    store.setCompanyMode('acme', 'hub', 3);
  });
  await assert.rejects(claude.session.send(ownerSend('owner steer')), refusedWith('hub_company_frozen'));
  assertClaudeUntouched(claude);
  await claude.session.send(ownerSend('owner steer again'));
  assert.ok(wroteSteer(claude, 'owner steer again'), 'control: a steer admitted under generation 3 is written');
});

test('SP-A7 Codex: a failed mode read refuses the steer at admission and at the frame', async () => {
  const store = new HubInterlockStore(storeFile());
  const codex = pilotCodexTurn(store, 'codex:pilot-steer-read');
  await codex.runtime.send(ownerSend('managed start'));
  let restore = failPilotModeReads(store);
  await assert.rejects(codex.runtime.send(ownerSend('owner steer')), startRefused('hub_identity_unavailable'));
  restore();
  codex.atFrame['turn/steer'] = () => { delete codex.atFrame['turn/steer']; restore = failPilotModeReads(store); };
  await assert.rejects(codex.runtime.send(ownerSend('owner steer')), refusedWith('hub_identity_unavailable'));
  restore();
  assert.deepEqual([steersOf(codex), injectsOf(codex.events)], [0, 0]);
  await codex.runtime.send(ownerSend('owner steer'));
  assert.equal(steersOf(codex), 1, 'control: with the mode readable the same steer is written');
});

test('SP-A7 Claude: a failed mode read refuses the steer at admission and at the frame', async () => {
  const store = pilotClaude();
  let restore = () => {}, failAtLog = false;
  const claude = pilotClaudeTurn(store, () => { if (failAtLog) restore = failPilotModeReads(store); });
  restore = failPilotModeReads(store);
  await assert.rejects(claude.session.send(ownerSend('owner steer')), startRefused('hub_identity_unavailable'));
  restore();
  assertClaudeUntouched(claude);
  failAtLog = true;
  await assert.rejects(claude.session.send(ownerSend('owner steer')), refusedWith('hub_identity_unavailable'));
  restore();
  assertClaudeUntouched(claude);
});

test('SP-A7 controls: hub mode steers, another company steers while the pilot is frozen, a non-owner keeps its grant code', async () => {
  const store = new HubInterlockStore(storeFile());
  const codex = pilotCodexTurn(store, 'codex:pilot-steer-hub');
  await codex.runtime.send(ownerSend('managed start'));
  await codex.runtime.send(ownerSend('owner steer'));
  assert.equal(steersOf(codex), 1, 'a steer in hub mode is written');

  const otherId = 'codex:other-company-steer';
  store.recordFirst(otherId, 'plain');
  store.beginTransition(otherId, 'adopt', `adopt-${otherId}`, 'other');
  store.resolveTransition(otherId, `adopt-${otherId}`, 'commit', { bindingGeneration: 7, selection: SELECTION, mode: 'edit' });
  const other = codexSession({ sessionId: otherId });
  await other.runtime.send(ownerSend('managed start'));
  store.setCompanyMode('acme', 'frozen', 2);
  await other.runtime.send(ownerSend('owner steer'));
  assert.equal(steersOf(other), 1, 'a managed session of another company is not frozen with the pilot');

  await assert.rejects(codex.runtime.send(tagged('agent steer', 'agent')), error => error.code === 'hub_grant_required');
  assert.equal(steersOf(codex), 1);
});

test('SP-A7: a non-owner holding a valid inject grant passes the grant stage and is then refused while frozen', async () => {
  const store = new HubInterlockStore(storeFile());
  const grants = { holderGrant: (token, _key, action) => token === 'token' && action === 'inject' ? { grantId: 'g' } : undefined };
  const codex = pilotCodexTurn(store, 'codex:pilot-steer-grant', { grants });
  await codex.runtime.send(ownerSend('managed start'));
  await codex.runtime.send(tagged('granted steer', 'agent', 'token'));
  assert.equal(steersOf(codex), 1, 'control: a grant holder steers in hub mode');
  codex.atFrame['turn/steer'] = () => { delete codex.atFrame['turn/steer']; store.setCompanyMode('acme', 'frozen', 2); };
  await assert.rejects(codex.runtime.send(tagged('granted steer at the frame', 'agent', 'token')), refusedWith('hub_company_frozen'));
  await assert.rejects(codex.runtime.send(tagged('granted steer while frozen', 'agent', 'token')), startRefused('hub_company_frozen'));
  assert.equal(steersOf(codex), 1);
});

test('SP-A7: owner Stop stays allowed while the company is frozen and the interrupted end is recorded', async () => {
  const store = new HubInterlockStore(storeFile());
  const codex = pilotCodexTurn(store, 'codex:pilot-stop-frozen');
  await codex.runtime.send(ownerSend('managed start'));
  const turnId = codex.runtime.activeTurnId;
  store.setCompanyMode('acme', 'frozen', 2);
  assert.deepEqual(hub.hubControlDecision(codex.state, { ui: true, agentToken: undefined }), { allowed: true });
  cancelHubStart(codex.state);
  codex.complete(turnId, 'interrupted');
  await until(() => codex.double.facts.length === 2);
  assert.deepEqual([journalOf(store, codex.double.admits).state, journalOf(store, codex.double.admits).outcome], ['terminal', 'interrupted']);
  assert.deepEqual(codex.double.facts.map(fact => fact.state), ['admitted', 'terminal']);
});

test('Codex: a launch first send whose caller changes the input mode during admission writes the approved policy', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  const codex = launchCodex(interlock(store, double.client));
  double.hold();
  const input = ownerSend('launch first send, mode changed while held', 'edit');
  const sending = codex.runtime.send(input);
  await until(() => double.admits.length === 1);
  input.mode = 'plan';
  double.release();
  await sending;
  assert.equal(codex.calls.find(call => call.method === 'thread/start').params.sandbox, 'workspace-write');
  assert.deepEqual(policyOf(codex), ['workspaceWrite']);
});

// R4-7: why the commit guard compares no stored mode or selection. A managed record changes only through release,
// which the store refuses while the operation is outstanding: during the Hub wait and up to the frame.
test('Codex: the stored binding cannot change while a managed start is outstanding; the start writes the approved policy', async () => {
  const store = new HubInterlockStore(storeFile());
  const sessionId = 'codex:managed-no-drift';
  const before = makeManaged(store, sessionId, SELECTION, 'edit');
  const double = hubDouble();
  interlock(store, double.client);
  const tryRelease = id => { try { store.beginTransition(sessionId, 'release', id, 'acme'); return 'released'; } catch (error) { return error.message; } };
  const attempts = [];
  const codex = codexSession({ sessionId, validate: async () => { attempts.push(tryRelease('release-at-frame')); } });
  double.hold();
  const sending = codex.runtime.send(ownerSend('managed start, release attempted twice', 'edit'));
  await until(() => double.admits.length === 1);
  attempts.push(tryRelease('release-during-wait'));
  double.release();
  await sending;
  assert.deepEqual(attempts, ['hub_transition_outstanding', 'hub_transition_outstanding']);
  assert.deepEqual(store.identity(sessionId), before);
  assert.deepEqual(policyOf(codex), ['workspaceWrite']);
});

test('Claude: a managed start whose caller changes the input mode during admission spawns with the approved mode', async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_B, CLAUDE_SELECTION, 'edit');
  const double = hubDouble();
  interlock(store, double.client);
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { session } = claudeSession(CLAUDE_B);
  double.hold();
  const input = ownerSend('managed claude start, mode changed while held', 'edit');
  const sending = session.send(input);
  await until(() => double.admits.length === 1);
  input.mode = 'plan';
  double.release();
  await sending;
  assert.equal(fake.writes.length, 1);
  assert.doesNotMatch(fake.argv, /--permission-mode plan/);
});

test('Claude: managed admission freezes image bytes before the native frame', async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_B, CLAUDE_SELECTION, 'edit');
  const double = hubDouble();
  interlock(store, double.client);
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { session } = claudeSession(CLAUDE_B);
  const input = ownerSend('inspect image');
  input.images = [{ data: Buffer.from('original-image').toString('base64'), mediaType: 'image/png' }];
  double.hold();
  const sending = session.send(input);
  await until(() => double.admits.length === 1);
  input.images[0].data = Buffer.from('changed-image').toString('base64');
  input.images.push({ data: Buffer.from('extra-image').toString('base64'), mediaType: 'image/png' });
  double.release();
  await sending;
  assert.equal(fake.writes.length, 1);
  assert.ok(fake.writes[0].includes(Buffer.from('original-image').toString('base64')));
  assert.ok(!fake.writes[0].includes(Buffer.from('changed-image').toString('base64')));
  assert.ok(!fake.writes[0].includes(Buffer.from('extra-image').toString('base64')));
});

// Finding 3: the guard compares the frozen selection with the prepared turn/start arguments, not only with live
// state. A, then B during the Hub wait (captured by the send), then A again during validation: live state matches
// the authorization while the frame would carry B.
function restoreDuringValidation() {
  const box = {};
  return { box, validate: async () => { box.state.selection = { ...SELECTION }; } };
}
test('Codex: A, B, A: a managed start whose prepared frame carries B is vetoed although live state is back to A', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:aba', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const restore = restoreDuringValidation();
  const { state, runtime, turnStarts } = codexSession({ sessionId: 'codex:aba', validate: restore.validate });
  restore.box.state = state;
  double.hold();
  const sending = runtime.send(ownerSend('managed start'));
  await until(() => double.admits.length === 1);
  state.selection = { ...SELECTION, model: 'm-b' };
  double.release();
  await assert.rejects(sending, error => error instanceof HubWriteRefused && error.code === 'hub_selection_changed');
  assert.equal(state.selection.model, 'm-1', 'validation restored A');
  assert.equal(turnStarts(), 0, 'no turn/start carrying B');
  const journal = journalOf(store, double.admits);
  assert.deepEqual([journal.state, journal.outcome], ['abandoned', 'hub_selection_changed']);
});

test('Codex: A, B, A: a launch first send whose prepared frame carries B is vetoed', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  const value = interlock(store, double.client);
  const restore = restoreDuringValidation();
  const codex = launchCodex(value, { validate: restore.validate });
  restore.box.state = codex.state;
  double.hold();
  const sending = codex.runtime.send(ownerSend('launch first send'));
  await until(() => double.admits.length === 1);
  codex.state.selection = { ...SELECTION, model: 'm-b' };
  double.release();
  await assert.rejects(sending, error => error instanceof HubWriteRefused && error.code === 'hub_selection_changed');
  assert.equal(codex.turnStarts(), 0);
  const journal = journalOf(store, double.admits);
  assert.deepEqual([journal.state, journal.outcome], ['abandoned', 'hub_selection_changed']);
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
  await assert.rejects(runtime.send(ownerSend('managed start')), refusedWith('hub_window_passed'));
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

// Finding 3: between the early check and the write the inject serializes and logs. A Stop or a process change
// injected at the mid-turn log is caught at the frame, before any effect.
function managedInjectAt(onLog) {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_C, CLAUDE_SELECTION);
  interlock(store, undefined);
  const fake = fakeClaude(), other = fakeClaude();
  const { state, session } = claudeSession(CLAUDE_C);
  state.currentProc = fake.proc; state.currentProcKey = 'normal:fake'; state.cliDone = false;
  state.askViaStdio = true; state.pendingAskTools.add('ask-1'); state.askRequests.set('ask-1', 'request-1');
  state.toolMap.set('ask-1', { name: 'AskUserQuestion', input: {} });
  state.sendLog = (level, text) => { if (String(text).startsWith('Mid-turn inject')) onLog(state, other); };
  return { state, session, fake, other };
}
test('Claude: a Stop at the mid-turn log keeps the managed inject out of stdin and leaves the open question', async () => {
  const { state, session, fake } = managedInjectAt(value => cancelHubStart(value));
  await assert.rejects(session.send(ownerSend('managed inject')), error => error instanceof HubWriteRefused && error.cancelled);
  assert.deepEqual(fake.writes, []);
  assert.ok(state.pendingAskTools.has('ask-1'));
});

test('Claude: a managed inject whose turn ended at the mid-turn log is not written as a new, unadmitted turn', async () => {
  const { session, fake } = managedInjectAt(value => { value.cliDone = true; });
  await assert.rejects(session.send(ownerSend('managed inject')), refusedWith('hub_target_changed'));
  assert.deepEqual(fake.writes, []);
});

test('Claude: a managed inject whose process stopped taking input at the mid-turn log writes nothing', async () => {
  const { session, fake } = managedInjectAt(value => { value.currentProc.stdin.writable = false; });
  await assert.rejects(session.send(ownerSend('managed inject')), refusedWith('hub_target_changed'));
  assert.deepEqual(fake.writes, []);
});

test('Claude: a managed inject whose process was replaced at the mid-turn log writes to neither process', async () => {
  const { state, session, fake, other } = managedInjectAt((value, next) => { value.currentProc = next.proc; });
  await assert.rejects(session.send(ownerSend('managed inject')), refusedWith('hub_target_changed'));
  assert.deepEqual([fake.writes, other.writes], [[], []]);
  assert.ok(state.pendingAskTools.has('ask-1'));
});

// Finding 6: an answer to an async question. The admission reads the question while it still exists; the question
// is cleared and the answer announced only once the frame commits. A refused answer leaves both as they were.
function pendingQuestion(codex, id) {
  const question = { id, kind: 'question', async: true, title: 'Your input is needed',
    questions: [{ id: '0', question: 'Pick', options: ['a', 'b'] }] };
  codex.state.interaction = question; codex.runtime.pendingAsyncQuestion = question;
  let consumed = 0;
  const admission = { valid: () => codex.runtime.pendingAsyncQuestion?.id === id, admitted: () => { consumed++; } };
  return { admission, consumed: () => consumed };
}
function answerTo(id, text) {
  const input = { text, mode: 'edit', expectedInteractionId: id };
  hub.tagHubPrincipal(input, 'owner-ui');
  return input;
}
const announced = codex => codex.events.filter(event => event.type === 'message' && event.message.role === 'user')
  .map(event => event.message.content);
const resolved = codex => codex.events.filter(event => event.type === 'interaction_resolved').map(event => event.id);

test('Codex: a managed answer is admitted while its question exists, then clears it and is announced', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:managed-answer', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId: 'codex:managed-answer' });
  const question = pendingQuestion(codex, 'q-1');
  await codex.runtime.send(answerTo('q-1', 'answer a'), question.admission);
  assert.deepEqual([codex.turnStarts(), question.consumed()], [1, 1]);
  assert.deepEqual([resolved(codex), announced(codex), codex.runtime.pendingAsyncQuestion], [['q-1'], ['answer a'], undefined]);
});

test('Codex: a managed answer refused at the frame keeps its question and announces nothing; the next answer is written', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:refused-answer', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const codex = codexSession({ sessionId: 'codex:refused-answer' });
  const question = pendingQuestion(codex, 'q-2');
  // A veto that is not a Stop: the selection changed after authorization.
  codex.atFrame['turn/start'] = () => { delete codex.atFrame['turn/start']; codex.state.selection = { ...SELECTION, model: 'm-other' }; };
  await codex.runtime.send(answerTo('q-2', 'refused answer'), question.admission).catch(() => {});
  assert.deepEqual([codex.turnStarts(), question.consumed()], [0, 0]);
  assert.deepEqual([resolved(codex), announced(codex), codex.runtime.pendingAsyncQuestion?.id], [[], [], 'q-2']);
  assert.equal(codex.runtime.closed, false, 'a veto at the frame does not close the provider session');
  codex.state.selection = { ...SELECTION };
  await codex.runtime.send(answerTo('q-2', 'next answer'), question.admission);
  assert.deepEqual([codex.turnStarts(), question.consumed()], [1, 1]);
  assert.deepEqual([resolved(codex), announced(codex)], [['q-2'], ['next answer']]);
});

// R4-1, answer half: a plain answer vetoed at the frame (the conversation became pending) writes nothing and
// still ends its turn with an error and done, as before the interlock; the runtime is replaced, not left busy.
test('Codex: a plain answer vetoed at the frame writes nothing, ends its turn with error and done, and frees the session', async () => {
  const store = new HubInterlockStore(storeFile());
  interlock(store, undefined);
  const codex = codexSession({ sessionId: 'codex:plain-answer-veto' });
  pendingQuestion(codex, 'q-plain');
  const input = { text: 'plain answer', mode: 'edit', expectedInteractionId: 'q-plain' };
  codex.atFrame['turn/start'] = () => { store.beginTransition('codex:plain-answer-veto', 'adopt', 'T-plain-answer', 'acme'); };
  await codex.runtime.send(input).catch(() => {});
  assert.equal(codex.turnStarts(), 0);
  const tail = codex.events.slice(codex.events.findIndex(event => event.type === 'thinking_start'));
  assert.deepEqual(tail.filter(event => event.type === 'error' || event.type === 'done').map(event => event.type), ['error', 'done']);
  assert.deepEqual([codex.runtime.closed, codex.runtime.busy, codex.state.cliDone], [true, false, true]);
});

// Finding 6, second half: the super notice is consumed by the admission callback, which runs last, right before the
// write. A start refused at the frame leaves the notice pending and the journal abandoned (a proven non-write), and
// the same notice is then delivered exactly once.
test('Claude: a staged super notice refused at the frame stays pending, then a new operation consumes it once with one write', async t => {
  const { SuperInbox } = require(path.join(out, 'backend/superInbox'));
  const { AdmissionCancelled } = require(path.join(out, 'backend/providers/types'));
  const inbox = new SuperInbox(path.join(dir, `super-${++files}.sqlite`), () => 0);
  assert.equal(inbox.tryOwnDispatch(), true);
  t.after(() => inbox.releaseDispatch());
  const batch = { company: 'acme', batchId: 'b-1', items: [{ id: 'i-1' }] };
  const notice = inbox.accept(batch, () => ({ sessionId: CLAUDE_A, queued: true }), () => 'super notice').added;
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_A, CLAUDE_SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { state, session } = claudeSession(CLAUDE_A);
  state.cliDone = true;
  let consumed = 0;
  const staged = () => ({ automatic: true, nextTurnOnly: true, inboxOnly: true, operationKey: `super:${notice.id}`, valid: () => true,
    admitted: () => { if (!inbox.admit(notice, () => true)) throw new AdmissionCancelled(); consumed++; } });
  double.hold();
  const first = session.send({ type: 'send', text: notice.text ?? 'super notice', mode: 'edit' }, staged());
  await until(() => double.admits.length === 1);
  cancelHubStart(state);
  double.release();
  await first.catch(() => {});
  assert.deepEqual([fake.writes.length, consumed, inbox.pending().length], [0, 0, 1], 'nothing written, the notice still pending');
  assert.equal(journalOf(store, double.admits).state, 'abandoned');
  // The same operation is settled: asking again under its key is refused as abandoned, which is how the delivery
  // knows to retry the pending notice as a new operation (next test). The notice is untouched either way.
  await assert.rejects(session.send({ type: 'send', text: 'super notice', mode: 'edit' }, staged()),
    error => error instanceof HubStartRefused && error.code === 'hub_operation_abandoned' && error.disposition.state === 'abandoned');
  assert.deepEqual([fake.writes.length, consumed, inbox.pending().length], [0, 0, 1]);
  await session.send({ type: 'send', text: 'super notice', mode: 'edit' }, { ...staged(), operationKey: `super:${notice.id}:1` });
  assert.deepEqual([fake.writes.length, consumed, inbox.pending().length], [1, 1, 0]);
});

// The same through the real super delivery: the refused attempt's operation is settled as abandoned, and the
// pending notice is delivered once more as a new operation, instead of being refused forever under the old key.
// A super notice whose start was proven unwritten stays pending; its next attempt is a new Hub operation.
function superDelivery(t, mode = 'edit') {
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery'));
  const graph = new AgentGraph(path.join(dir, `super-graph-${++files}.sqlite`));
  graph.putNodes([{ id: CLAUDE_A, company: 'acme', role: 'coordinator', providerId: 'claude', workspace: dir,
    title: 'Acme coordinator', goal: 'acme', createdAt: 1, updatedAt: 1 }]);
  graph.registerSuper('acme', CLAUDE_A, 'claude', dir);
  const file = storeFile(), store = new HubInterlockStore(file);
  makeManaged(store, CLAUDE_A, CLAUDE_SELECTION, mode);
  const double = hubDouble();
  interlock(store, double.client);
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { state, session } = claudeSession(CLAUDE_A);
  state.cliDone = true;
  // The notice carries the session's last input mode, which must be the approved one.
  state.lastInputMode = mode;
  const env = { store, graph, double, fake, state, session, clock: 1000 };
  env.open = () => {
    const delivery = new AgentDelivery(graph, {
      now: () => env.clock, states: () => [env.state], acquire: () => ({ state: env.state, release: () => true }),
      send: (_state, input, admission) => env.session.send(input, admission),
    }, {}, true);
    t.after(() => delivery.dispose());
    return delivery;
  };
  env.delivery = env.open();
  assert.ok(env.delivery.acceptSuper({ company: 'acme', batchId: 'b-1', items: [{ id: 'i-1' }] }, () => 'super notice').receipt);
  // Flushes until the first admit is asked; the caller settles it and awaits the returned flushes.
  env.firstAdmit = async () => {
    env.clock += 60_000;
    const flushes = [];
    for (let i = 0; i < 5 && double.admits.length === 0; i++) {
      flushes.push(env.delivery.flush());
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await until(() => double.admits.length === 1);
    return flushes;
  };
  env.next = async () => { env.clock += 60_000; await env.delivery.flush(); };
  // A process restart: the store, interlock and delivery are reopened over the same files, and the provider state
  // is cold, as a restored entry is (selection only: no previous message, no last mode, no process).
  env.restart = () => {
    env.delivery.dispose();
    env.store = new HubInterlockStore(file);
    interlock(env.store, double.client);
    const cold = claudeSession(CLAUDE_A);
    cold.state.cliDone = true;
    Object.assign(env, { state: cold.state, session: cold.session });
    env.delivery = env.open();
  };
  return env;
}

test('Combined timing: the inbox transaction vetoes a freeze during its own target read', async t => {
  const env = superDelivery(t);
  const { store, graph, delivery, fake, state } = env;
  store.beginTransition(CLAUDE_A, 'release', 'stock-release', 'acme');
  store.resolveTransition(CLAUDE_A, 'stock-release', 'commit');
  store.setCompanyMode('acme', 'hub', 1);
  interlock(store, env.double.client, { pilotCompany: 'acme', evidenceOf: id => {
    const [company] = graph.sessionMembership(id).companies;
    return company ? { kind: 'company', company } : { kind: 'none' };
  } });
  let frame = false, reads = 0;
  state.sendLog = (_level, text) => { if (text.startsWith('stdin:')) frame = true; };
  const targets = graph.superTargets.bind(graph);
  graph.superTargets = () => {
    const result = targets();
    if (frame && ++reads === 2) store.setCompanyMode('acme', 'frozen', 2);
    return result;
  };
  await env.next();
  assert.ok(reads >= 2);
  assert.deepEqual([fake.writes.length, delivery.superInbox.pending().length, env.double.admits.length], [0, 1, 0]);
});

for (const delayed of [true, false]) {
  test(`Combined timing: Claude preserves unanswered questions after ${delayed ? 'late control' : 'partial denial'}`, async () => {
    require('tsx/cjs');
    const { initialState, reducer } = require('../webview/src/reducer.ts');
    const store = new HubInterlockStore(storeFile());
    store.recordFirst(CLAUDE_C, 'unknown', 'inventory');
    store.setCompanyMode('inventory', 'hub', 1);
    interlock(store, hubDouble().client, { pilotCompany: 'inventory', evidenceOf: () => ({ kind: 'company', company: 'inventory' }) });
    const fake = fakeClaude();
    const { state, session, events } = claudeSession(CLAUDE_C);
    state.currentProc = fake.proc;
    state.currentProcKey = 'normal:fixture';
    state.cliDone = false;
    state.askViaStdio = true;
    const { handleCliEvent } = require(path.join(out, 'backend/cliHandler'));
    const request = id => handleCliEvent(state, { type: 'control_request', request_id: `req-${id}`,
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: id, input: {} } }, fake.proc);
    const questions = delayed ? ['one'] : ['one', 'two'];
    let view = reducer(initialState, { type: 'thinking_start' });
    for (const id of questions) {
      state.toolMap.set(id, { name: 'AskUserQuestion', input: {} });
      state.pendingAskTools.add(id);
      view = reducer(view, { type: 'tool_start', call: { id, name: 'AskUserQuestion', input: {} } });
      if (!delayed) request(id);
    }
    let freeze = !delayed;
    const write = fake.proc.stdin.write;
    fake.proc.stdin.write = raw => {
      const result = write(raw);
      if (freeze) { freeze = false; store.setCompanyMode('inventory', 'frozen', 2); }
      return result;
    };
    await session.send(ownerSend('Review stock')).catch(() => {});
    if (delayed) {
      store.setCompanyMode('inventory', 'frozen', 2);
      request('one');
    }
    assert.deepEqual(fake.writes.map(raw => JSON.parse(raw).type), delayed ? [] : ['control_response']);
    const pending = [...state.pendingAskTools];
    const endings = events.filter(event => event.type === 'tool_end');
    for (const event of endings) view = reducer(view, event);
    assert.deepEqual(endings.map(event => event.call.id), delayed ? [] : ['one']);
    assert.deepEqual(view.streaming?.blocks.filter(block => block.type === 'tool' && !block.call.result)
      .map(block => block.call.id), pending, 'the unanswered question must remain answerable in the webview');
    store.setCompanyMode('inventory', 'hub', 3);
    await session.send(ownerSend('Review stock after thaw'));
    assert.deepEqual(pending, [delayed ? 'one' : 'two']);
    assert.equal(fake.writes.filter(raw => JSON.parse(raw).type === 'control_response').length, questions.length);
    assert.equal(fake.writes.filter(raw => JSON.parse(raw).type === 'user').length, 1);
  });
}

test('super delivery: a notice whose start was abandoned before any write is delivered once as a new operation', async t => {
  const env = superDelivery(t), { double, fake, store, state } = env;
  double.hold();
  const flushes = await env.firstAdmit();
  cancelHubStart(state);
  double.release();
  await Promise.all(flushes);
  assert.deepEqual([fake.writes.length, journalOf(store, double.admits).state], [0, 'abandoned']);
  await env.next();
  assert.equal(double.admits.length, 2, 'the pending notice asked again');
  assert.notEqual(double.admits[1].operationKey, double.admits[0].operationKey, 'as a new operation');
  assert.equal(fake.writes.length, 1);
  await env.next();
  assert.deepEqual([double.admits.length, fake.writes.length], [2, 1], 'delivered once');
});

test('super delivery: a notice whose inbox admission is lost at the frame is delivered once as a new operation', async t => {
  const env = superDelivery(t), { double, fake, store, state } = env;
  double.hold();
  const flushes = await env.firstAdmit();
  // The target turns busy while the Hub decides, so the inbox refuses the admission at the frame.
  state.interaction = { kind: 'question' };
  double.release();
  await Promise.all(flushes);
  assert.deepEqual([fake.writes.length, journalOf(store, double.admits).state], [0, 'abandoned']);
  delete state.interaction;
  await env.next();
  assert.equal(double.admits.length, 2, 'the pending notice asked again');
  assert.notEqual(double.admits[1].operationKey, double.admits[0].operationKey, 'as a new operation');
  assert.equal(fake.writes.length, 1);
});

// R4-4 and R4-8: a real restart. The cold provider state has no last mode, so the notice takes the approved mode from
// current authority (here plan, visible in the native arguments) rather than being refused as a mode mismatch.
test('super delivery: after a restart with a cold provider state, an abandoned key is skipped and the notice is delivered once in the approved mode', async t => {
  const env = superDelivery(t, 'plan'), { double, fake, store, state } = env;
  double.hold();
  const flushes = await env.firstAdmit();
  cancelHubStart(state);
  double.release();
  await Promise.all(flushes);
  env.restart();
  assert.deepEqual([env.state.lastInputMode, env.state.lastMessage, env.store.identity(CLAUDE_A).mode], [undefined, null, 'plan']);
  await env.next();
  assert.deepEqual([double.admits.length, fake.writes.length], [1, 0], 'the abandoned key is refused locally, not asked again');
  await env.next();
  assert.equal(double.admits.length, 2);
  assert.notEqual(double.admits[1].operationKey, double.admits[0].operationKey, 'the next attempt is a new operation');
  assert.equal(fake.writes.length, 1);
  assert.match(fake.argv, /--permission-mode plan/);
  await env.next();
  assert.deepEqual([double.admits.length, fake.writes.length], [2, 1], 'delivered once');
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

// Finding 5: only correlated provider evidence moves a journaled start.
test('Codex: a turn/start reply that names no turn leaves the start at intent, and no completion settles it', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:no-turn-id', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { runtime, complete, turnStarts } = codexSession({ sessionId: 'codex:no-turn-id', turnReply: () => ({ turn: {} }) });
  await runtime.send(ownerSend('managed start without a turn id'));
  assert.equal(turnStarts(), 1);
  assert.equal(journalOf(store, double.admits).state, 'intent', 'a reply without a turn ID is not admission evidence');
  complete('hub-turn-1');
  complete(undefined);
  assert.equal(journalOf(store, double.admits).state, 'intent', 'no completion is correlated with an unnamed turn');
  assert.deepEqual(double.facts, []);
});

test('Codex: a completion with a non-terminal status leaves the start admitted; it is not a settlement', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:status-allowlist', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { runtime, complete } = codexSession({ sessionId: 'codex:status-allowlist' });
  await runtime.send(ownerSend('managed start'));
  complete(runtime.activeTurnId, 'inProgress');
  assert.equal(journalOf(store, double.admits).state, 'admitted');
  assert.deepEqual(double.facts.map(fact => fact.state), ['admitted']);
});

test('Codex: an interrupted completion settles the start, and the terminal fact names the native turn', async () => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, 'codex:interrupted-fact', SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const { runtime, complete } = codexSession({ sessionId: 'codex:interrupted-fact' });
  await runtime.send(ownerSend('managed start'));
  const turnId = runtime.activeTurnId;
  complete(turnId, 'interrupted');
  assert.deepEqual([journalOf(store, double.admits).state, journalOf(store, double.admits).outcome], ['terminal', 'interrupted']);
  assert.deepEqual(double.facts.map(fact => [fact.state, fact.nativeTurn]), [['admitted', turnId], ['terminal', turnId]]);
});

test('round 2: Claude supervision bypass ends when the matching process loses stdin', async t => {
  const { HubAdapter } = require(path.join(out, 'backend/hubAdapter'));
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_B, CLAUDE_SELECTION);
  store.setCompanyMode('acme', 'hub', 1);
  const double = hubDouble();
  interlock(store, double.client, { pilotCompany: 'acme' });
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { session } = claudeSession(CLAUDE_B);
  await session.send(ownerSend('managed claude proof'));
  const key = double.admits[0].operationKey;
  const lookups = [];
  const client = { ...double.client, lookup: async operationKey => {
    lookups.push(operationKey);
    return { operationKey, state: 'admitted', version: 3 };
  } };
  await HubAdapter.reconcile(store, client, 'acme', undefined, undefined, 'codex:other-worker');
  assert.deepEqual(lookups, []);
  fake.proc.stdin.writable = false;
  await assert.rejects(() => HubAdapter.reconcile(store, client, 'acme', undefined, undefined, 'codex:other-worker'),
    error => error.code === 'hub_dispatch_pending');
  assert.deepEqual(lookups, [key]);
  assert.deepEqual(double.facts.map(fact => fact.state), ['admitted']);
  assert.equal(fake.writes.length, 1);
});

test('Claude: a task-notification result during the Stop of a journaled turn neither ends the Stop nor settles the turn', async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_B, CLAUDE_SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const fake = fakeClaude();
  useFakeSpawn(t, fake);
  const { state, session } = claudeSession(CLAUDE_B);
  await session.send(ownerSend('managed claude start'));
  assert.equal(journalOf(store, double.admits).state, 'intent');
  state.stopping = true; // as handleStop sets it after writing the interrupt
  fake.emit({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, origin: { kind: 'task-notification' } });
  assert.equal(state.stopping, true, 'the background mini-turn is not the interrupted turn');
  assert.equal(journalOf(store, double.admits).state, 'intent');
  fake.emit({ type: 'result', subtype: 'error_during_execution', is_error: true });
  assert.equal(state.stopping, false);
  assert.deepEqual([journalOf(store, double.admits).state, journalOf(store, double.admits).outcome], ['terminal', 'interrupted']);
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

// Finding 3: a managed Claude start decides reuse once. A process it does not reuse is replaced with --resume on
// the admitted conversation, and the old process receives nothing.
test('Claude: a managed start whose process can no longer take input is replaced with --resume; the old process gets nothing', async t => {
  const store = new HubInterlockStore(storeFile());
  makeManaged(store, CLAUDE_A, CLAUDE_SELECTION);
  const double = hubDouble();
  interlock(store, double.client);
  const first = fakeClaude(), second = fakeClaude();
  second.proc.pid = 999002;
  const kills = useFakeSpawn(t, first, second);
  const { session } = claudeSession(CLAUDE_A);
  await session.send(ownerSend('first managed turn'));
  first.emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  assert.equal(journalOf(store, double.admits).state, 'terminal');
  first.proc.stdin.writable = false; // same process and key, but it cannot take input
  await session.send(ownerSend('second managed turn'));
  assert.ok(second.argv?.includes('--resume ' + CLAUDE_A.slice('claude:'.length)), 'the replacement resumes the exact native ID');
  assert.deepEqual([first.writes.length, second.writes.length], [1, 1]);
  assert.deepEqual(kills, [first.proc.pid], 'only the replaced fake is terminated');
});

// --- launch (finding 8) -----------------------------------------------------------------

function launchCodex(value, options) {
  const codex = codexSession(options);
  const launchKey = value.beginLaunch(codex.state, 'acme');
  return { ...codex, launchKey };
}

test('pilot fresh managed launch is refused before Hub admission and native start', async () => {
  const store = new HubInterlockStore(storeFile());
  store.setCompanyMode('acme', 'hub', 1);
  const double = hubDouble();
  const codex = launchCodex(interlock(store, double.client, { pilotCompany: 'acme' }));
  await assert.rejects(codex.runtime.send(ownerSend('fresh launch')), error => error.code === 'hub_s3b_only');
  assert.equal(double.admits.length, 0);
  assert.equal(codex.turnStarts(), 0);
});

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
  await assert.rejects(codex.runtime.send(ownerSend('launch first send')), refusedWith('hub_launch_unbound'));
  const sessionId = codex.state.sessionId;
  assert.equal(codex.turnStarts(), 0);
  assert.equal(journalOf(store, double.admits).outcome, 'hub_launch_unbound');
  assert.equal(value.isHidden(sessionId), true);
  assert.equal(hub.filterHubVisible([{ id: sessionId }]).length, 0);
  store.bindLaunchSession = bind;
  assert.equal(value.isHidden(sessionId), true, 'bound later, still hidden until the Hub commits');
  assert.equal(store.identity(sessionId).launchId, codex.launchKey);
});

// Finding 8: the launch and its session settle together, one to one, and stay hidden until resolved.
test('launch: after a failed bind a second interlock on its own connection to the same database sees the session hidden and unknown, never plain', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  const value = interlock(store, double.client);
  const codex = launchCodex(value);
  const bind = store.bindLaunchSession;
  store.bindLaunchSession = () => { throw Error('database is locked'); };
  await assert.rejects(codex.runtime.send(ownerSend('launch first send')), error => error.code === 'hub_launch_unbound');
  store.bindLaunchSession = bind;
  const sessionId = codex.state.sessionId;
  // A second interlock with its own connection to the database file, in this process, stands in for another Argus
  // process opening it before this one retries the bind.
  const other = new HubInterlock({ store: new HubInterlockStore(store.file), hub: double.client, evidenceOf: NO_MEMBERSHIP });
  const seen = other.classify(sessionId);
  assert.deepEqual([seen.state, seen.hidden, seen.launchId], ['unknown', true, codex.launchKey]);
  assert.equal(other.isHidden(sessionId), true);
  assert.equal(store.bindLaunchSession(codex.launchKey, sessionId).state, 'pending', 'the retried bind upgrades the quarantine');
});

test('launch: one launch binds one session; a second session ID for it is refused', () => {
  const store = new HubInterlockStore(storeFile());
  store.beginTransition('launch:one-to-one', 'launch', 'launch-t-1', 'acme');
  store.bindLaunchSession('launch:one-to-one', 'codex:first-bound');
  assert.throws(() => store.bindLaunchSession('launch:one-to-one', 'codex:second-bound'), /hub_launch_already_bound/);
  assert.equal(store.identity('codex:second-bound'), undefined);
});

test('launch: a committed launch settles both records, and release waits while the first send is still admitted', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  const value = interlock(store, { ...double.client,
    decide: async transitionId => ({ transitionId, decision: 'commit', bindingGeneration: 1, selection: SELECTION, mode: 'edit' }) });
  const codex = launchCodex(value);
  await codex.runtime.send(ownerSend('launch first send'));
  const sessionId = codex.state.sessionId;
  assert.equal(journalOf(store, double.admits).state, 'admitted');
  assert.equal((await value.reconcile(sessionId)).state, 'managed');
  assert.equal(store.identity(codex.launchKey).state, 'managed', 'the launch record was left pending');
  // The first send is journaled under the launch key; it still counts against the session.
  assert.throws(() => store.beginTransition(sessionId, 'release', 'release-1', 'acme'), /hub_transition_outstanding/);
  codex.complete();
  assert.equal(store.beginTransition(sessionId, 'release', 'release-2', 'acme').state, 'pending');
});

test('launch: aborting the launch and then an adoption of its session keeps the session hidden', async () => {
  const store = new HubInterlockStore(storeFile());
  const double = hubDouble();
  const value = interlock(store, { ...double.client, decide: async transitionId => ({ transitionId, decision: 'abort' }) });
  const codex = launchCodex(value);
  await codex.runtime.send(ownerSend('launch first send'));
  const sessionId = codex.state.sessionId;
  assert.deepEqual([(await value.reconcile(sessionId)).hidden], [true]);
  store.beginTransition(sessionId, 'adopt', 'adopt-after-abort', 'acme');
  const rolledBack = store.resolveTransition(sessionId, 'adopt-after-abort', 'abort');
  assert.deepEqual([rolledBack.state, rolledBack.hidden], ['unknown', true]);
  assert.equal(value.isHidden(sessionId), true);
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
