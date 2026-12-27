const { test, after } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-admission-'));
require('./fixtures/runtime-home.cjs')(dir);
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json'); process.env.ARGUS_STATS_DB = path.join(dir, 'stats.sqlite');
process.env.ARGUS_USAGE_POLL = '0';
process.env.ARGUS_MODEL_REFRESH = '0';
const { createSessionState } = require('../out/backend/sessionState');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
test('busy native autonomous injection preserves parser discriminator and cancelled admission writes nothing', async () => {
  const { claudeProvider } = require('../out/backend/providers/claude'); const state = createSessionState(dir), events = [], writes = [];
  state.broadcast = text => events.push(JSON.parse(text)); state.sendLog = () => {};
  state.currentProc = { stdin: { writable: true, write: text => writes.push(text) } }; state.cliDone = false; state.autonomousTurn = true;
  const runtime = claudeProvider.createSession(state);
  await runtime.send({ text: '🤖 Synthetic inventory report' }, { automatic: true, valid: () => true, admitted() {} });
  assert.equal(state.autonomousTurn, true, 'native result discriminator survives automatic injection');
  assert.equal(writes.length, 1);
  await assert.rejects(runtime.send({ text: 'Synthetic cancelled report' }, { automatic: true, valid: () => false, admitted() { assert.fail('not admitted'); } }), /current/);
  assert.equal(writes.length, 1);
});
test('cold native orphan result cannot finish an ordinary graph-origin request', () => {
  const { handleCliEvent } = require('../out/backend/cliHandler'); const state = createSessionState(dir), frames = [];
  state.broadcast = text => frames.push(JSON.parse(text)); state.sendLog = () => {}; state.resetStaleTimer = () => {};
  state.watchdog = { state: {} }; state.cliDone = false; state.autonomousTurn = false;
  handleCliEvent(state, { type: 'result', subtype: 'success', num_turns: 0, origin: { kind: 'task-notification' } });
  assert.equal(frames.some(f => f.type === 'done'), false); assert.equal(state.cliDone, false);
});
test('native async preparation checks admission after validation and never submits a stale turn', async () => {
  const { CodexSession } = require('../out/backend/providers/codex'); const { saveSession } = require('../out/backend/providers/store');
  const state = createSessionState(dir), frames = [], calls = []; state.selection.providerId = 'codex'; state.sessionId = 'codex:inventory';
  saveSession({ id: state.sessionId, cwd: dir, selection: state.selection, title: 'Inventory', updatedAt: 1 });
  state.broadcast = text => frames.push(JSON.parse(text));
  let valid = true, release; const gate = new Promise(resolve => { release = resolve; });
  const rpc = { async start() {}, async request(method) { calls.push(method); return method === 'thread/resume' ? { thread: { id: 'inventory' } } : { turn: { id: 'report' } }; }, dispose() {} };
  const runtime = new CodexSession(state, rpc, async () => gate); state.runtime = runtime;
  try {
    const send = runtime.send({ text: '🤖 Synthetic report' }, { automatic: true, valid: () => valid, admitted() { assert.fail('stale admission'); } });
    await new Promise(r => setImmediate(r)); valid = false; release(); await assert.rejects(send, /current/);
    assert.deepEqual(calls, []); assert.equal(frames.some(f => f.type === 'message' || f.type === 'done' || f.type === 'error'), false);
  } finally { release(); runtime.dispose(); }
});
test('registry acquisition protects idle writer and releases only after pending work settles', () => {
  const { getOrCreateChannel, acquireSessionEntry, hasDispatchOwnership, reapIdleCliProcs, destroyChannel } = require('../out/backend/channel');
  const { observeAgentGraph } = require('../out/backend/agentGraphLive'); const { EventEmitter } = require('node:events');
  const channel = getOrCreateChannel(dir), ws = new EventEmitter(); ws.readyState = 1; ws.send = () => {}; channel.addClient(ws, true);
  const state = channel.getClientState(ws); state.sessionId = 'inventory'; state.cliDone = true;
  let disposed = 0; state.runtime = { active: false, dispose() { disposed++; } };
  const owned = acquireSessionEntry(dir, 'inventory', 43210); assert.equal(owned.state, state); assert.equal(hasDispatchOwnership(), true);
  assert.deepEqual(reapIdleCliProcs(1, Date.now() + 10000), []); assert.equal(disposed, 0);
  state.interaction = { id: 'human', kind: 'question', title: 'Choose' }; owned.release(); assert.equal(hasDispatchOwnership(), true);
  state.interaction = null; observeAgentGraph(state, { type: 'interaction_resolved', id: 'human' }); assert.equal(hasDispatchOwnership(), false);
  destroyChannel(dir);
});
test('subscription wire updates require the existing parent and exact store revision', async t => {
  const { getOrCreateChannel, destroyChannel } = require('../out/backend/channel');
  const { agentGraphService, handleAgentGraphRequest } = require('../out/backend/agentGraphRequests');
  const { EventEmitter } = require('node:events'); const channel = getOrCreateChannel(dir), ws = new EventEmitter(); ws.readyState = 1; const frames = []; ws.send = value => frames.push(JSON.parse(value));
  channel.addClient(ws, true); const state = channel.getClientState(ws); state.sessionId = 'inventory-parent';
  const graph = agentGraphService(); t.after(() => { graph.dispose(); destroyChannel(dir); });
  const node = id => ({ id, providerId: 'claude', role: 'work', workspace: dir, company: 'inventory', goal: 'stock', title: 'Inventory', createdAt: 1, updatedAt: 1 });
  graph.store.link('inventory-parent', 'inventory-child', 'delegates', [node('inventory-parent'), node('inventory-child')]);
  graph.store.link('other-parent', 'inventory-child', 'reviews', [node('other-parent')]);
  const push = { questions: false, errors: true, turnEnd: true, milestones: [] };
  const send = async value => { frames.length = 0; await handleAgentGraphRequest(ws, { type: 'setAgentEdgePush', requestId: 'settings', parent: 'inventory-parent', child: 'inventory-child', kind: 'delegates', push,
    expectedStoreRevision: graph.store.snapshot().storeRevision, agentToken: state.agentToken, ...value }); return frames[0]; };
  assert.equal((await send({ agentToken: 'invalid' })).error.code, 'graph_forbidden');
  assert.equal((await send({ parent: 'other-parent', kind: 'reviews' })).error.code, 'graph_forbidden');
  assert.equal((await send({ expectedStoreRevision: 0 })).error.code, 'graph_revision_conflict');
  assert.equal((await send({})).ok, true); assert.equal(graph.store.snapshot().edges.find(e => e.from === 'inventory-parent').push.questions, false);
});
test('socketless dispatch ownership inhibits existing server idle shutdown until release', async () => {
  const { startServer } = require('../out/backend/index'), { acquireSessionEntry, destroyChannel } = require('../out/backend/channel');
  const { observeAgentGraph } = require('../out/backend/agentGraphLive');
  let stopped = 0; const server = await startServer({ port: 0, idleTimeoutMs: 40, onIdleShutdown: () => { stopped++; } });
  const owned = acquireSessionEntry(dir, 'idle-parent', server.port); owned.state.interaction = { id: 'human', kind: 'question', title: 'Choose' };
  try {
    owned.release(); await new Promise(r => setTimeout(r, 80)); assert.equal(stopped, 0);
    owned.state.interaction = null; observeAgentGraph(owned.state, { type: 'interaction_resolved', id: 'human' });
    await new Promise(r => setTimeout(r, 80)); assert.equal(stopped, 1);
  } finally { owned.release(true); server.close(); destroyChannel(dir); }
});
// SP-A6 correction 4: a report kept by an interlock refusal lives only in memory, so the daemon must not exit on idle
// while one is queued, whatever the idle timeout. Here the timeout (40 ms) is far shorter than the 5-second retry
// interval, so no retry takes dispatch ownership in time. The report leaves by delivery after the thaw or by the
// owner's Stop of the parent; then idle shutdown proceeds.
for (const way of ['thaw', 'owner Stop']) test(`a kept report inhibits server idle shutdown until ${way === 'thaw' ? 'it is delivered' : 'the owner stops the parent'}`, async t => {
  const { startServer } = require('../out/backend/index'), { AgentDelivery, installAgentDelivery } = require('../out/backend/agentDelivery');
  const { AgentGraph } = require('../out/backend/agentGraph'), { HubStartRefused } = require('../out/backend/hubInterlock');
  let stopped = 0; const server = await startServer({ port: 0, idleTimeoutMs: 40, onIdleShutdown: () => { stopped++; } });
  const suffix = way === 'thaw' ? 'thaw' : 'stop', parentId = `codex:idle-parent-${suffix}`, childId = `codex:idle-child-${suffix}`;
  const graph = new AgentGraph(path.join(dir, `idle-${suffix}.sqlite`));
  const node = id => ({ id, providerId: 'codex', role: 'work', workspace: dir, company: 'inventory', goal: 'stock', title: id, createdAt: 1, updatedAt: 1 });
  graph.link(parentId, childId, 'delegates', [node(parentId), node(childId)]);
  const parent = createSessionState(dir), child = createSessionState(dir);
  parent.sessionId = parentId; parent.selection.providerId = 'codex'; child.sessionId = childId; child.selection.providerId = 'codex'; child.cliDone = true;
  let frozen = true, sends = 0, clock = 1000;
  const delivery = new AgentDelivery(graph, { states: () => [parent, child], now: () => clock, acquire: () => ({ state: parent, release() {} }),
    send: async (state, input, admission) => {
      if (frozen) throw new HubStartRefused('hub_company_frozen', 'Pilot authority is not active');
      sends++; admission.admitted();
    } }, { coalesce: 0 });
  installAgentDelivery(delivery);
  t.after(() => { installAgentDelivery(undefined); delivery.dispose(); server.close(); });
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.deepEqual([sends, delivery.stats().reports], [0, 1], 'kept by the refusal');
  await new Promise(r => setTimeout(r, 160));
  assert.equal(stopped, 0, 'the daemon exited on idle with a kept report');
  if (way === 'thaw') {
    frozen = false; clock += 6000;
    await delivery.flush();
    assert.deepEqual([sends, delivery.stats().reports], [1, 0], 'delivered once after the thaw');
  } else {
    delivery.stop(parent);
    assert.equal(delivery.stats().reports, 0, 'the Stop left the kept report queued');
  }
  await new Promise(r => setTimeout(r, 160));
  assert.equal(stopped, 1, 'idle shutdown did not proceed once nothing was kept');
});
// SP-A6 correction 5 (Fable round 5, M1): the idle gate counts every queued report, with the interlock off as well. A
// report on an edge whose parent has an open question is never attempted, so no dispatch ownership holds the daemon;
// before the gate it exited at the idle timeout and lost the report. Now it waits until the question resolves, the
// report is delivered once, and the next idle period ends it.
test('with the interlock off, a queued report never attempted behind an open question inhibits idle shutdown until it is delivered', async t => {
  const { startServer } = require('../out/backend/index'), { AgentDelivery, installAgentDelivery } = require('../out/backend/agentDelivery');
  const { AgentGraph } = require('../out/backend/agentGraph'), { hubInterlockEnabled } = require('../out/backend/hubInterlock');
  assert.equal(hubInterlockEnabled(), false, 'the interlock is on in this suite');
  let stopped = 0; const server = await startServer({ port: 0, idleTimeoutMs: 40, onIdleShutdown: () => { stopped++; } });
  const parentId = 'codex:idle-parent-question', childId = 'codex:idle-child-question';
  const graph = new AgentGraph(path.join(dir, 'idle-question.sqlite'));
  const node = id => ({ id, providerId: 'codex', role: 'work', workspace: dir, company: 'inventory', goal: 'stock', title: id, createdAt: 1, updatedAt: 1 });
  graph.link(parentId, childId, 'delegates', [node(parentId), node(childId)]);
  const parent = createSessionState(dir), child = createSessionState(dir);
  parent.sessionId = parentId; parent.selection.providerId = 'codex'; child.sessionId = childId; child.selection.providerId = 'codex'; child.cliDone = true;
  parent.interaction = { id: 'human', kind: 'question', title: 'Choose' };
  let attempts = 0, clock = 1000;
  const delivery = new AgentDelivery(graph, { states: () => [parent, child], now: () => clock, acquire: () => ({ state: parent, release() {} }),
    send: async (state, input, admission) => { attempts++; admission.admitted(); } }, { coalesce: 0 });
  installAgentDelivery(delivery);
  t.after(() => { installAgentDelivery(undefined); delivery.dispose(); server.close(); });
  delivery.observe(child, { type: 'done' });
  await delivery.flush();
  assert.deepEqual([attempts, delivery.stats().reports], [0, 1], 'queued and not attempted behind the question');
  await new Promise(r => setTimeout(r, 160));
  assert.equal(stopped, 0, 'the daemon exited on idle with a queued report');
  parent.interaction = null; clock += 6000;
  await delivery.flush();
  assert.deepEqual([attempts, delivery.stats().reports], [1, 0], 'delivered once after the question resolved');
  await new Promise(r => setTimeout(r, 160));
  assert.equal(stopped, 1, 'idle shutdown did not proceed once nothing was queued');
});
