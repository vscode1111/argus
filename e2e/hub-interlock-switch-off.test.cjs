// Hub-local interlock with the switch OFF (default config, no `hubInterlock` key): the open
// Round 2 review findings 1, 2, 3, 5, 6, 7, 8, 9 and 10 replayed as plain, non-Hub sessions.
// Nothing here requires the interlock modules, so the same file runs against a build of the
// commit before the interlock (ARGUS_TEST_OUT) and must give the same results there.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

// A canary Hub: a real discovery file and a listening port. With the switch off nothing may read the file or connect.
const net = require('node:net');
const canary = { reads: [], connections: 0 };

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-switch-off-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_ORCHESTRATOR_RUNS = path.join(dir, 'runs');
process.env.ARGUS_STATS_DB = path.join(dir, 'stats.sqlite');
process.env.ARGUS_USAGE_POLL = '0';
process.env.ARGUS_MODEL_REFRESH = '0';
delete process.env.ARGUS_HUB_INTERLOCK_DB;
// listAllSessions scans the home folder's transcripts: point it at an empty one.
process.env.USERPROFILE = process.env.HOME = path.join(dir, 'home');
fs.mkdirSync(process.env.HOME);
require('./fixtures/runtime-home.cjs')(process.env.HOME);
// The default config: no `hubInterlock` key at all.
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { startServer } = require(path.join(out, 'backend/index'));
const { providers } = require(path.join(out, 'backend/providers/registry'));
const { CodexSession } = require(path.join(out, 'backend/providers/codex'));
const { createClaudeSession } = require(path.join(out, 'backend/providers/claude'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
const { handleCliEvent } = require(path.join(out, 'backend/cliHandler'));
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery'));
const sessionHistory = require(path.join(out, 'backend/sessionHistory'));
const agentDelivery = require(path.join(out, 'backend/agentDelivery'));
// Present only on builds that carry the interlock; the pre-interlock build has none of it.
const interlockModule = fs.existsSync(path.join(out, 'backend/hubInterlock.js')) ? require(path.join(out, 'backend/hubInterlock')) : undefined;
const interlockFiles = () => fs.readdirSync(dir).filter(name => /hub-interlock/i.test(name));

const canaryData = path.join(dir, 'canary-hub-data'); fs.mkdirSync(canaryData);
process.env.ARGUS_HUB_DATA = canaryData;
const canaryServer = net.createServer(socket => { canary.connections++; socket.destroy(); }).listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(canaryData, 'daemon.json'), JSON.stringify({ port: canaryServer.address().port, instance: 'canary', protocols: [1], pid: 1, startedAt: 'x' }));
});
const realReadFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...rest) { if (String(file).startsWith(canaryData)) canary.reads.push(String(file)); return realReadFileSync.call(this, file, ...rest); };
const HUB_CLIENT_MODULES = ['hubWire', 'hubPeerKeys', 'hubService', 'hubAdapter', 'hubShadow', 'hubShadowStore'];

const UI_ORIGIN = 'http://localhost:5173';
const sockets = [], runtimes = [], calls = [], live = [];
const native = providers().find(p => p.descriptor.id === 'codex');
const previous = { create: native.createSession, validate: native.validate, load: native.load, loadPage: native.loadPage, reader: native.withHistoryReader };
// No real app-server process may start in this file: every native exchange is scripted.
const rpcModule = require(path.join(out, 'backend/providers/rpc'));
const realRpcStart = rpcModule.AppServerRpc.prototype.start;
rpcModule.AppServerRpc.prototype.start = () => Promise.reject(Error('a real app-server process was started'));
let server, turn = 0, validateGate;

before(async () => {
  const rpc = {
    pid: 4545, start: async () => {}, dispose: () => {}, respond() {}, reject() {},
    request: async (method, input, beforeWrite, afterWrite, onResult) => {
      beforeWrite?.();
      calls.push({ method, input });
      afterWrite?.();
      const result = method === 'thread/start' ? { thread: { id: randomUUID() } } : method === 'thread/resume' ? { thread: { id: input.threadId } }
        : method === 'turn/start' ? { turn: { id: `off-turn-${++turn}` } } : {};
      onResult?.(result);
      if (method === 'turn/interrupt') {
        const target = runtimes.filter(r => r.threadId === input.threadId).pop();
        setImmediate(() => target?.receive('turn/completed', { threadId: input.threadId, turn: { id: target.activeTurnId, status: 'interrupted' } }));
      }
      return result;
    },
  };
  // A held validation keeps configureSession awaiting inside the ordered queue.
  native.validate = async () => { const gate = validateGate; validateGate = undefined; if (gate) await gate.promise; };
  native.createSession = state => { const r = new CodexSession(state, rpc, native.validate); runtimes.push(r); return r; };
  // History reads would start a real app-server process: every stored conversation reads as empty.
  native.load = async () => [];
  native.loadPage = undefined; native.withHistoryReader = undefined;
  server = await startServer({ port: 0 });
});
after(async () => {
  native.createSession = previous.create; native.validate = previous.validate; native.load = previous.load; native.loadPage = previous.loadPage; native.withHistoryReader = previous.reader;
  rpcModule.AppServerRpc.prototype.start = realRpcStart;
  for (const ws of sockets) ws.terminate();
  for (const runtime of [...runtimes, ...live]) { try { runtime.dispose(); } catch { /* scripted transport */ } }
  server?.close();
  fs.readFileSync = realReadFileSync; canaryServer.close();
  try { require(path.join(out, 'backend/sessionStats')).closeStatsDatabase(); } catch { /* older build */ }
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
  ws.closedWith = new Promise(resolve => ws.once('close', code => resolve(code)));
  sockets.push(ws);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return ws;
}
const panel = (name, origin = UI_ORIGIN) => open({ panel: `${name}-${randomUUID()}` }, origin);
const panelOf = ws => new URL(ws.url).searchParams.get('panel');
const send = (ws, message) => ws.send(JSON.stringify(message));
const turnStarts = () => calls.filter(call => call.method === 'turn/start');
const interrupts = () => calls.filter(call => call.method === 'turn/interrupt').length;
async function reply(ws, predicate, label) {
  await until(() => ws.seen.some(predicate), label);
  return ws.seen.find(predicate);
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
async function firstTurn(ws, text) {
  await configure(ws);
  const startsBefore = turnStarts().length;
  send(ws, { type: 'send', text, mode: 'plan' });
  await until(() => turnStarts().length === startsBefore + 1, 'first turn/start');
  const runtime = runtimes[runtimes.length - 1];
  await until(() => runtime.state.sessionId, 'session id');
  return runtime;
}
const complete = async runtime => {
  runtime.receive('turn/completed', { threadId: runtime.threadId, turn: { id: runtime.activeTurnId, status: 'completed' } });
  await until(() => !runtime.busy, 'turn end');
};
async function plainSession(name) {
  const ws = await panel(name);
  const runtime = await firstTurn(ws, `${name} first turn`);
  await complete(runtime);
  return { ws, runtime, state: runtime.state, sessionId: runtime.state.sessionId };
}
const ownRow = async ws => (await request(ws, { type: 'listClients' }, 'clientList')).clients.find(row => row.current);

// --- Finding 9: links, rejoin and listings ---------------------------------------------------

test('switch off: a deep link to a second session joins that session and the next send writes to its thread', async t => {
  const a = await plainSession('off-link-a');
  const b = await plainSession('off-link-b');
  const loads = [];
  const loadHistory = sessionHistory.loadSessionHistory;
  sessionHistory.loadSessionHistory = async (...args) => { loads.push(args[0]); return loadHistory(...args); };
  t.after(() => { sessionHistory.loadSessionHistory = loadHistory; });

  const linked = await open({ session: a.sessionId }, UI_ORIGIN);
  send(linked, { type: 'webviewReady' });
  await settle(300);
  assert.equal((await ownRow(linked)).sessionId, a.sessionId, 'the link did not join the session it names');
  const startsBefore = turnStarts().length;
  send(linked, { type: 'send', text: 'through the link', mode: 'plan' });
  await until(() => turnStarts().length === startsBefore + 1, 'linked turn/start');
  assert.deepEqual(turnStarts().slice(startsBefore).map(call => call.input.threadId), [a.runtime.threadId]);
  await complete(a.runtime);

  // The launching panel rejoins its own entry and a client naming no session joins the most
  // recently active one.
  const rejoined = await open({ panel: panelOf(b.ws) }, UI_ORIGIN);
  send(rejoined, { type: 'webviewReady' });
  await settle(200);
  assert.equal((await ownRow(rejoined)).sessionId, b.sessionId, 'the panel did not rejoin its own session');
  const unnamed = await open({}, UI_ORIGIN);
  send(unnamed, { type: 'webviewReady' });
  await settle(200);
  assert.ok([a.sessionId, b.sessionId].includes((await ownRow(unnamed)).sessionId), 'a client naming no session joined no existing entry');
});

test('switch off: every conversation is listed, pushed, found, watchable and selectable from its first turn (findings 8 and 9)', async () => {
  const owner = await plainSession('off-list-owner');
  const fresh = await panel('off-list-fresh');
  const runtime = await firstTurn(fresh, 'fresh conversation first turn');
  const id = runtime.state.sessionId, bare = id.slice('codex:'.length);
  assert.ok(runtime.busy, 'the first turn is live');
  const ids = answer => (answer.sessions ?? []).map(s => s.id);
  const all = await request(owner.ws, { type: 'listAllSessions' }, 'allSessionList');
  assert.ok(ids(all).includes(id) && ids(all).includes(owner.sessionId));
  assert.equal((await request(fresh, { type: 'listAllSessions' }, 'allSessionList')).currentId, id);
  const local = await request(fresh, { type: 'listSessions' }, 'sessionList');
  assert.ok(ids(local).includes(id)); assert.equal(local.currentId, id);
  assert.equal((await request(owner.ws, { type: 'findSession', id: bare }, 'sessionFound')).session?.id, id);
  assert.ok((await request(owner.ws, { type: 'getActiveSessions' }, 'activeSessions')).sessions.some(s => s.id === id));
  assert.ok((await request(owner.ws, { type: 'listClients' }, 'clientList')).clients.some(row => row.sessionId === id));
  const watch = await request(owner.ws, { type: 'watchSession', sessionId: id }, 'sessionEvents');
  assert.notEqual(watch.error?.code, 'session_hidden');
  const strict = await open({ purpose: 'dashboard-target', session: id, provider: 'codex' }, UI_ORIGIN);
  assert.equal(await Promise.race([strict.closedWith, settle(300).then(() => 'open')]), 'open');
  // A refresh naming another session is refused and names the current one, as before.
  const refused = await request(fresh, { type: 'refreshSession', id: owner.sessionId }, 'sessionRefreshRejected');
  assert.deepEqual([refused.type, refused.currentId], ['sessionRefreshRejected', id]);
  // The pushed set, raised by another conversation's turn, names both live conversations.
  const mark = owner.ws.seen.length;
  send(owner.ws, { type: 'send', text: 'owner second turn', mode: 'plan' });
  const pushed = await reply({ get seen() { return owner.ws.seen.slice(mark); } }, m => m.type === 'activeSessions' && m.sessions.some(s => s.id === owner.sessionId), 'activeSessions push');
  assert.ok(pushed.sessions.some(s => s.id === id), 'the push left a live conversation out');
  await complete(owner.runtime);
  await complete(runtime);
  // Refreshing the conversation on screen reloads it; selecting another one loads it.
  const refreshMark = fresh.seen.length;
  send(fresh, { type: 'refreshSession', id });
  await until(() => fresh.seen.slice(refreshMark).some(m => m.type === 'sessionLoaded' || m.type === 'sessionRefreshRejected'), 'refresh answer');
  assert.ok(!fresh.seen.slice(refreshMark).some(m => m.type === 'sessionRefreshRejected'), 'refreshing the current conversation was refused');
  const selected = await request(owner.ws, { type: 'resumeSession', id }, 'sessionLoaded');
  assert.deepEqual([selected.type, selected.code], ['sessionLoaded', undefined]);
});

test('switch off: a panel that returns after its entry was evicted continues its own conversation', async t => {
  const first = await plainSession('off-returning');
  const panelId = panelOf(first.ws);
  process.env.ARGUS_ENTRY_GRACE_MS = '100';
  t.after(() => { delete process.env.ARGUS_ENTRY_GRACE_MS; });
  first.ws.close();
  await first.ws.closedWith;
  await settle(400);
  const back = await open({ panel: panelId }, UI_ORIGIN);
  send(back, { type: 'webviewReady' });
  await settle(200);
  assert.equal((await ownRow(back)).sessionId, first.sessionId, 'the returning panel lost its conversation');
});

// --- Findings 1 and 2: Stop ordering and equivalent controls ----------------------------------

test('switch off: a Stop queued behind a held mutation and a send ends whatever the send started', async () => {
  const { ws, state } = await plainSession('off-ordered-stop');
  const startsBefore = turnStarts().length, interruptsBefore = interrupts();
  const validation = validateGate = deferred();
  send(ws, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  const stopId = randomUUID();
  send(ws, { type: 'send', text: 'plain start, then stopped', mode: 'plan' });
  send(ws, { type: 'stop', requestId: stopId });
  validation.resolve();
  await reply(ws, m => m.type === 'sessionStopAccepted' && m.requestId === stopId, 'Stop accepted');
  await until(() => !state.runtime.busy, 'stopped');
  await settle();
  const started = turnStarts().length - startsBefore;
  assert.ok(started <= 1);
  assert.equal(interrupts() - interruptsBefore, started, 'a start that went out was not interrupted');
  assert.equal(state.runtime.busy, false);
  // Control: without the Stop the same send is written.
  send(ws, { type: 'send', text: 'plain start', mode: 'plan' });
  await until(() => turnStarts().length === startsBefore + started + 1, 'control turn/start');
  await complete(state.runtime);
});

test('switch off: a tokenless script and the owner UI end a plain turn alike through Stop, force-error and /clear', async () => {
  const { ws: owner, state } = await plainSession('off-controls');
  const script = await open({ panel: panelOf(owner) });
  const liveTurn = async text => {
    const before = turnStarts().length;
    send(owner, { type: 'send', text, mode: 'plan' });
    await until(() => turnStarts().length === before + 1 && state.runtime.busy, 'live turn');
  };
  await liveTurn('stopped by a script');
  const interruptsBefore = interrupts();
  const stopped = await request(script, { type: 'stop' }, 'sessionStopAccepted');
  assert.equal(stopped.type, 'sessionStopAccepted');
  await until(() => interrupts() === interruptsBefore + 1 && !state.runtime.busy, 'script interrupt');
  await liveTurn('force-error by a script');
  const mark = owner.seen.length;
  send(script, { type: 'forceError' });
  await until(() => owner.seen.slice(mark).some(m => m.type === 'error'), 'forced error');
  send(script, { type: 'send', text: '/clear' });
  await until(() => owner.seen.slice(mark).some(m => m.type === 'clear'), 'script /clear');
  assert.equal(state.sessionId, undefined);
  assert.ok(!owner.seen.slice(mark).some(m => m.type === 'providerNotice' && m.code));
});

test('switch off: a Stop whose delivery bookkeeping throws is refused and leaves the turn running, as before', async t => {
  const { ws, state } = await plainSession('off-stop-bookkeeping');
  const before = turnStarts().length;
  send(ws, { type: 'send', text: 'live turn', mode: 'plan' });
  await until(() => turnStarts().length === before + 1 && state.runtime.busy, 'live turn');
  const original = agentDelivery.stopAgentDelivery;
  agentDelivery.stopAgentDelivery = () => { throw Error('graph database is locked'); };
  t.after(() => { agentDelivery.stopAgentDelivery = original; });
  const interruptsBefore = interrupts();
  const refused = await request(ws, { type: 'stop' }, 'sessionStopAccepted');
  assert.deepEqual([refused.type, refused.code], ['providerNotice', 'graph_stop_failed']);
  await settle();
  assert.equal(interrupts(), interruptsBefore);
  assert.ok(state.runtime.busy);
  agentDelivery.stopAgentDelivery = original;
  assert.equal((await request(ws, { type: 'stop' }, 'sessionStopAccepted')).type, 'sessionStopAccepted');
  await until(() => !state.runtime.busy, 'stopped');
});

// SP-A6 A6-2 correction 3 (second review M3): the real AgentDelivery.stop() with the switch off and the graph write locked by
// a second connection. The Stop is refused with graph_stop_failed and the turn runs on, so nothing may be dropped before
// the durable write: the report queued behind the turn still reaches it. This row pins the hubInterlockEnabled() gate.
test('switch off: a Stop whose mark cannot be written is refused, the turn runs on and its queued report survives', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { ws, state } = await plainSession('off-stop-real');
  const child = createSessionState(dir);
  child.sessionId = `codex:${randomUUID()}`;
  child.selection.providerId = 'codex';
  const node = (id, role) => ({ id, providerId: 'codex', role, company: 'off-stock', goal: 'stock', workspace: dir, title: 'Stock audit', createdAt: 1, updatedAt: 1 });
  const graph = new AgentGraph(path.join(dir, `off-stop-${randomUUID()}.sqlite`));
  graph.link(state.sessionId, child.sessionId, 'delegates', [node(state.sessionId, 'coordinator'), node(child.sessionId, 'work')]);
  let clock = 1000;
  const delivery = new AgentDelivery(graph, { now: () => clock, states: () => [state, child], acquire: () => ({ state, release: () => true }),
    send: (target, input, admission) => target.runtime.send(input, admission) }, { coalesce: 0 });
  const original = agentDelivery.stopAgentDelivery;
  agentDelivery.stopAgentDelivery = s => delivery.stop(s);
  let lock;
  t.after(() => { agentDelivery.stopAgentDelivery = original; delivery.dispose(); if (lock) lock.close(); });
  const before = turnStarts().length;
  send(ws, { type: 'send', text: 'live turn', mode: 'plan' });
  await until(() => turnStarts().length === before + 1 && state.runtime.busy, 'live turn');
  const mark = calls.length;
  delivery.observe(child, { type: 'done' });
  const queued = delivery.stats().reports, interruptsBefore = interrupts();
  lock = new DatabaseSync(graph.file);
  lock.exec('BEGIN IMMEDIATE');
  const stopId = randomUUID();
  send(ws, { type: 'stop', requestId: stopId });
  await until(() => ws.seen.some(frame => frame.requestId === stopId), 'the Stop reply', 20000);
  lock.exec('ROLLBACK');
  lock.close();
  lock = undefined;
  const refused = ws.seen.find(frame => frame.requestId === stopId);
  assert.deepEqual([queued, refused.type, refused.code, !!state.runtime.busy, interrupts() - interruptsBefore],
    [1, 'providerNotice', 'graph_stop_failed', true, 0], 'the refused Stop leaves the turn running');
  clock += 60_000;
  await delivery.flush();
  await settle();
  assert.deepEqual(calls.slice(mark).filter(frame => /turn\/(steer|start)/.test(frame.method)).map(frame => frame.method), ['turn/steer'],
    'the running turn still receives its queued report');
  agentDelivery.stopAgentDelivery = original;
  assert.equal((await request(ws, { type: 'stop' }, 'sessionStopAccepted')).type, 'sessionStopAccepted');
  await until(() => !state.runtime.busy, 'stopped');
});

// --- Finding 6: a plain answer -----------------------------------------------------------------

test('switch off: answering a plain async question writes one start, resolves the question and publishes the answer', async () => {
  const ws = await panel('off-answer');
  const runtime = await firstTurn(ws, 'asks a question');
  const questionId = `q-${randomUUID()}`;
  runtime.receive('item/completed', { threadId: runtime.threadId, turn: { id: runtime.activeTurnId },
    item: { type: 'agentMessage', id: questionId, text: 'Pick a section', delivery: 'async', questions: [{ title: 'Section', options: ['Stock'] }] } });
  await complete(runtime);
  await until(() => runtime.state.interaction?.id === questionId, 'async question shown');
  const startsBefore = turnStarts().length, mark = ws.seen.length;
  send(ws, { type: 'send', text: 'Stock', mode: 'plan', expectedInteractionId: questionId });
  await until(() => turnStarts().length === startsBefore + 1, () => 'answer turn/start ' + JSON.stringify(ws.seen.slice(mark).filter(m => /notice|error/i.test(m.type))));
  await until(() => ws.seen.slice(mark).some(m => m.type === 'interaction_resolved' && m.id === questionId), 'question resolved');
  await until(() => ws.seen.slice(mark).some(m => m.type === 'message' && m.message?.content === 'Stock'), 'answer published');
  assert.ok(!ws.seen.slice(mark).some(m => m.type === 'providerNotice' && m.error), 'the answer was refused');
  assert.equal(runtime.state.interaction ?? null, null);
  await complete(runtime);
});

// --- Finding 3: the frame that goes out --------------------------------------------------------

const SELECTION = { providerId: 'codex', model: 'm-a', effort: 'medium', thinking: true };
let conversation = 0;
function codexSession({ validate = async () => {} } = {}) {
  const state = createSessionState(dir);
  state.selection = { ...SELECTION };
  const events = [], frames = [];
  const threadId = `off-thread-${++conversation}`;
  let turnNo = 0;
  const rpc = {
    pid: 4646, disposed: false,
    start: () => Promise.resolve(),
    async request(method, params, beforeWrite, afterWrite, onResult) {
      beforeWrite?.();
      frames.push({ method, params });
      afterWrite?.();
      const result = method === 'thread/start' || method === 'thread/resume' ? { thread: { id: threadId } }
        : method === 'turn/start' ? { turn: rpc.noTurnId ? {} : { id: `off-unit-turn-${++turnNo}` } } : {};
      onResult?.(result);
      return result;
    },
    dispose() { this.disposed = true; }, respond() {}, reject() {},
  };
  const runtime = new CodexSession(state, rpc, validate);
  state.runtime = runtime; live.push(runtime);
  state.broadcast = text => events.push(JSON.parse(text));
  return { state, runtime, rpc, events, frames, threadId, starts: () => frames.filter(f => f.method === 'turn/start') };
}

test('switch off: a plain Codex start carries the selection current when its frame is built (A, then B, then A)', async () => {
  const gate = deferred();
  let session;
  session = codexSession({ validate: async () => { session.state.selection = { ...SELECTION, model: 'm-b' }; await gate.promise; } });
  const sending = session.runtime.send({ text: 'A then B then A', mode: 'edit' });
  await settle(20);
  session.state.selection = { ...SELECTION };
  gate.resolve();
  await sending;
  assert.equal(session.starts().length, 1);
  assert.equal(session.starts()[0].params.model, 'm-a');
});

const realSpawn = cp.spawn, realExec = cp.execFileSync;
function fakeClaude(pid) {
  const writes = [];
  const proc = new EventEmitter();
  proc.pid = pid; proc.killed = false;
  proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
  proc.stdin = Object.assign(new EventEmitter(), { writable: true, write: data => { writes.push(String(data)); return true; }, end() {} });
  return { proc, writes };
}
function claudeSession(sessionId) {
  const state = createSessionState(dir), events = [];
  state.selection = { providerId: 'claude', model: 'claude-test', effort: 'high', thinking: true };
  state.sessionId = sessionId; state.sendLog = () => {}; state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
  state.broadcast = raw => events.push(JSON.parse(raw));
  return { state, events, session: createClaudeSession(state) };
}
const userFrames = writes => writes.filter(w => JSON.parse(w).type === 'user');

test('switch off: a Claude send over a kept process whose input closed writes only to one replacement', async t => {
  const first = fakeClaude(990001), second = fakeClaude(990002);
  const spawned = [];
  cp.spawn = (binary, args) => { spawned.push(args); return spawned.length === 1 ? first.proc : second.proc; };
  // No external command reaches the OS: the executable lookup is answered, a termination is
  // recorded, and anything else is recorded before it throws, so a caller that swallows the
  // throw still fails the test.
  const kills = [], unexpected = [];
  cp.execFileSync = (binary, args) => {
    if (binary === 'where') return process.execPath + '\r\n';
    if (binary === 'taskkill') { kills.push(args[args.indexOf('/PID') + 1]); return ''; }
    unexpected.push(binary);
    throw Error(`unexpected external command: ${binary}`);
  };
  t.after(() => { cp.spawn = realSpawn; cp.execFileSync = realExec; });
  const { state, session } = claudeSession('claude:55555555-5555-4555-8555-555555555555');
  await session.send({ text: 'first plain turn', mode: 'edit' });
  assert.equal(userFrames(first.writes).length, 1);
  handleCliEvent(state, { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok' }, first.proc);
  assert.equal(state.cliDone, true);
  first.proc.stdin.writable = false;
  await session.send({ text: 'second plain turn', mode: 'edit' });
  assert.equal(spawned.length, 2, 'no replacement process');
  assert.equal(userFrames(first.writes).length, 1, 'input reached the closed process');
  assert.equal(userFrames(second.writes).length, 1);
  // The closed process, once; never the replacement, never a process the test did not start.
  assert.deepEqual(kills, [String(first.proc.pid)]);
  assert.deepEqual(unexpected, [], 'an external command other than the lookup and a termination');
  // Recorded, not asserted: whether the replacement resumes the conversation (review finding 3).
  t.diagnostic(`replacement resumes: ${spawned[1].includes('--resume')}; first: ${spawned[0].includes('--resume')}`);
});

test('switch off: a plain Claude inject into a running turn writes one frame and keeps it for retry', async () => {
  const fake = fakeClaude(990003);
  const { state, session } = claudeSession('claude:66666666-6666-4666-8666-666666666666');
  state.currentProc = fake.proc; state.currentProcKey = 'normal:fake'; state.cliDone = false;
  await session.send({ text: 'plain inject', mode: 'edit' });
  assert.equal(userFrames(fake.writes).length, 1);
  assert.equal(state.lastMessage?.text, 'plain inject');
});

// --- Finding 5: provider events ----------------------------------------------------------------

test('switch off: a task-notification result during a Claude stop ends the stop, as before', () => {
  const fake = fakeClaude(990004);
  const { state } = claudeSession('claude:77777777-7777-4777-8777-777777777777');
  state.currentProc = fake.proc; state.cliDone = false; state.stopping = true;
  handleCliEvent(state, { type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '', origin: { kind: 'task-notification' } }, fake.proc);
  assert.equal(state.stopping, false);
});

test('switch off: a Codex start with no turn ID and a non-terminal completion behave as before', async () => {
  const session = codexSession();
  session.rpc.noTurnId = true;
  await session.runtime.send({ text: 'no turn id', mode: 'edit' });
  assert.equal(session.starts().length, 1);
  assert.equal(session.runtime.activeTurnId, undefined);
  session.runtime.receive('turn/completed', { threadId: session.threadId, turn: { id: 'unrelated', status: 'inProgress' } });
  await settle(20);
  // Characterized on the pre-interlock build: the runtime reacts exactly the same way here.
  assert.deepEqual({ busy: session.runtime.busy, done: session.events.filter(e => e.type === 'done').length }, { busy: false, done: 1 });
});

// --- Finding 7: operation identity --------------------------------------------------------------

test('switch off: two later child events on one edge deliver two reports and build no operation keys', async t => {
  const graphDir = fs.mkdtempSync(path.join(dir, 'graph-'));
  const node = id => ({ id, providerId: 'claude', role: 'work', workspace: 'D:/inventory', company: 'inventory', goal: 'stock', title: id, createdAt: 1, updatedAt: 1 });
  const graph = new AgentGraph(path.join(graphDir, 'graph.sqlite'));
  graph.link('parent', 'child', 'delegates', [node('parent'), node('child')]);
  const states = ['parent', 'child'].map(id => { const s = createSessionState('D:/inventory'); s.sessionId = id; s.cliDone = true; return s; });
  let now = 0; const sends = [];
  const delivery = new AgentDelivery(graph, { states: () => states, now: () => now,
    acquire: n => ({ state: states.find(s => s.sessionId === n.id), release() {} }),
    send: async (s, input, admission) => { if (!admission.valid()) return; admission.admitted(); sends.push({ id: s.sessionId, admission }); } }, { coalesce: 0, interval: 0 });
  t.after(() => { delivery.dispose(); try { graph.close?.(); } catch { /* closed */ } });
  // Reaching the interlock's key allocation at all is the regression, so it is observed directly.
  const nodeCrypto = require('crypto'), realUUID = nodeCrypto.randomUUID;
  let uuids = 0;
  nodeCrypto.randomUUID = (...args) => { uuids++; return realUUID.apply(nodeCrypto, args); };
  t.after(() => { nodeCrypto.randomUUID = realUUID; });
  delivery.observe(states[1], { type: 'thinking_start' }); delivery.observe(states[1], { type: 'done' });
  await delivery.flush();
  now += 6000;
  delivery.observe(states[1], { type: 'thinking_start' }); delivery.observe(states[1], { type: 'done' });
  await delivery.flush();
  assert.deepEqual(sends.map(s => s.id), ['parent', 'parent']);
  assert.deepEqual(sends.map(s => s.admission.operationKey), [undefined, undefined]);
  assert.equal(uuids, 0, 'delivery allocated report identities with the switch off');
  assert.equal(delivery.stats().reports, 0);
});

// --- Finding 10 and the switch itself ----------------------------------------------------------

test('switch off: a plain send reads no graph membership, and no interlock store or marker exists', async t => {
  const original = AgentGraph.prototype.sessionMembership;
  let reads = 0;
  if (original) {
    AgentGraph.prototype.sessionMembership = function (...args) { reads++; return original.apply(this, args); };
    t.after(() => { AgentGraph.prototype.sessionMembership = original; });
  }
  const session = codexSession();
  await session.runtime.send({ text: 'plain send', mode: 'edit' });
  assert.equal(session.starts().length, 1);
  assert.equal(reads, 0);
  if (interlockModule) assert.equal(interlockModule.hubInterlockEnabled(), false);
  assert.deepEqual(interlockFiles(), []);
});

test('switch off: the Hub client, wire, key and adapter modules are never loaded; no discovery read, no connection, no key read', async () => {
  const session = codexSession();
  await session.runtime.send({ text: 'one more plain send', mode: 'edit' });
  await new Promise(resolve => setTimeout(resolve, 50));
  const loaded = Object.keys(require.cache).filter(file => HUB_CLIENT_MODULES.some(name => file.endsWith(path.join('backend', name + '.js'))));
  assert.deepEqual(loaded, []);
  assert.deepEqual(canary.reads, []);
  assert.equal(canary.connections, 0);
  assert.equal(process.env.ARGUS_HUB_PEERS_FILE, undefined);
  assert.deepEqual(interlockFiles(), []);
});
