// Hub-local interlock wiring in session.ts, over a real server with a scripted Codex transport:
// Stop ordering against queued sends, the Stop rule for every handler that ends work, and
// sessions the Hub has not committed staying out of every listing, attach and replay path.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');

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

const UI_ORIGIN = 'http://localhost:5173';
const sockets = [], runtimes = [], calls = [];
const native = providers().find(p => p.descriptor.id === 'codex');
const previous = { create: native.createSession, validate: native.validate };
let server, store, interlock, turn = 0, validateGate;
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
    pid: 4343, start: async () => {}, dispose: () => {}, respond() {}, reject() {},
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
  native.createSession = previous.create; native.validate = previous.validate;
  installHubInterlockForTest(undefined);
  for (const ws of sockets) ws.terminate();
  for (const runtime of runtimes) { try { runtime.dispose(); } catch { /* scripted transport */ } }
  server?.close();
  require(path.join(out, 'backend/sessionStats')).closeStatsDatabase();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
// The close code of a connection the server refuses right after the upgrade.
async function closeCodeOf(params, origin) {
  const ws = await open(params, origin);
  return new Promise(resolve => ws.once('close', code => resolve(code)));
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
