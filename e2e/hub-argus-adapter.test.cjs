// Identity records with node bindings, and the M2b adapter for detached sends (S3a), against a fake Hub client.
// Nothing here reaches a network, a live Argus or a real native session: `dispatch` is a recording stub.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-argus-adapter-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock, HubUnavailable } = require(path.join(out, 'backend/hubInterlock'));
const { HubAdapter, NotWritten, S3B_ONLY_MESSAGES } = require(path.join(out, 'backend/hubAdapter'));
const { HubOutcomeUnknown } = require(path.join(out, 'backend/hubService'));

after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
let files = 0;
const storeFile = () => path.join(dir, `store-${++files}.sqlite`);
const SELECTION = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
const COMPANY = 'scub111g';
const SUPER = 'codex:super1', WORK = 'codex:work1', REVIEW = 'codex:review1', OTHER = 'codex:other1';
const OWNER = { pid: process.pid, instance: 'adapter-test' };

function manage(store, key, node, { mode, selection = SELECTION, generation = 1, company = COMPANY } = {}) {
  store.recordFirst(key, 'plain');
  store.beginTransition(key, 'adopt', `t-${key.replace(/[^A-Za-z0-9]/g, '')}`, company);
  return store.resolveTransition(key, `t-${key.replace(/[^A-Za-z0-9]/g, '')}`, 'commit', { bindingGeneration: generation, selection, mode, node });
}
function fixture({ workMode = 'edit', // null: the binding carries no approved mode
  pilot = SUPER,
  hub = {}, dispatch, grants } = {}) {
  const store = new HubInterlockStore(storeFile());
  manage(store, SUPER, { nodeKey: 'super', role: 'super', workspace: 'D:/w/super' }, { mode: 'full-access' });
  manage(store, WORK, { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w/work', focus: 'implementation', parent: 'super' }, { mode: workMode ?? undefined });
  manage(store, REVIEW, { team: 'task-1', nodeKey: 'review', role: 'review', workspace: 'D:/w/review', parent: 'super' }, { mode: 'plan' });
  const calls = { admit: [], report: [], lookup: [], dispatch: [], interrupt: [] };
  const client = {
    admit: async request => { calls.admit.push(request); return hub.admit ? hub.admit(request) : { result: 'authorized', operationKey: request.operationKey, windowMs: 10_000, bindingGeneration: request.bindingGeneration }; },
    report: async fact => { calls.report.push(fact); if (hub.report) return hub.report(fact); },
    lookup: async key => { calls.lookup.push(key); return hub.lookup ? hub.lookup(key) : { operationKey: key, state: 'unknown-key' }; },
  };
  const callers = { 'token-super': SUPER, 'token-work': WORK, 'token-other': OTHER };
  const adapter = new HubAdapter({
    company: COMPANY, store, hub: client, owner: OWNER, admitTimeoutMs: 300,
    resolveCaller: token => callers[token], pilotSupervisor: () => pilot,
    dispatch: async request => { calls.dispatch.push(request); return dispatch ? dispatch(request) : { nativeTurn: 'turn-1' }; },
    stopDecision: (sessionId, client) => new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }) }).stopDecision({ sessionId, runtime: undefined }, client),
    interrupt: id => calls.interrupt.push(id),
  });
  return { store, adapter, calls };
}
const send = (adapter, store, over = {}) => {
  const target = store.findNode(COMPANY, 'task-1', 'work');
  return adapter.sendDetached({ type: 'sendDetached', requestId: 'r', agentToken: 'token-super', company: COMPANY, goal: 'task-1', key: 'work',
    operationId: 'op-1', sessionId: WORK, text: 'do it', expectedStoreId: adapter.authorityId(), expectedRevision: target.identity.bindingGeneration,
    expectedMode: target.identity.mode ?? 'edit', observedGrants: [], ...over });
};
const code = expected => error => error.code === expected;

// --- identity records ------------------------------------------------------------------
test('a committed adoption stores company, team alias, node key, role, provider, mode, focus, thinking, generation and parent', () => {
  const { store } = fixture();
  const found = store.findNode(COMPANY, 'task-1', 'work');
  assert.equal(found.identity.key, WORK);
  assert.equal(found.identity.state, 'managed');
  assert.deepEqual(found.node, { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w/work', focus: 'implementation', parent: 'super' });
  assert.deepEqual([found.identity.selection.providerId, found.identity.selection.thinking, found.identity.mode, found.identity.bindingGeneration], ['codex', true, 'edit', 1]);
  assert.equal(store.managedNode(WORK).company, COMPANY);
  assert.equal(store.findNode(COMPANY, undefined, 'super').identity.key, SUPER, 'a super has no team');
  assert.deepEqual(store.companyNodes(COMPANY).map(n => n.node.nodeKey), ['super', 'review', 'work']);
  assert.equal(store.findNode(COMPANY, 'task-2', 'work'), undefined);
});

test('a node record is never an authority without a managed identity; release retires it; an abort keeps what was', () => {
  const { store } = fixture();
  store.beginTransition(WORK, 'release', 'rel-1', COMPANY);
  assert.equal(store.findNode(COMPANY, 'task-1', 'work'), undefined, 'a pending identity is not a managed node');
  store.resolveTransition(WORK, 'rel-1', 'abort');
  assert.equal(store.findNode(COMPANY, 'task-1', 'work').identity.state, 'managed');
  store.beginTransition(WORK, 'release', 'rel-2', COMPANY);
  store.resolveTransition(WORK, 'rel-2', 'commit');
  assert.equal(store.identity(WORK).state, 'plain');
  assert.equal(store.managedNode(WORK), undefined);
  assert.equal(store.companyNodes(COMPANY).some(n => n.identity.key === WORK), false);
  manage(store, 'codex:successor1', { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w/next', parent: 'super' }, { mode: 'edit' });
  assert.equal(store.findNode(COMPANY, 'task-1', 'work').identity.key, 'codex:successor1', 'the retired node key can be held by another session');
});

test('a fresh launch commits one node, held by its native session and never by the launch key', () => {
  const store = new HubInterlockStore(storeFile());
  store.beginTransition('launch:L1', 'launch', 'L1', COMPANY);
  store.bindLaunchSession('launch:L1', 'codex:launched1');
  store.resolveTransition('launch:L1', 'L1', 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'plan',
    node: { team: 'task-1', nodeKey: 'review', role: 'review', workspace: 'D:/w/r', parent: 'super' } });
  assert.equal(store.findNode(COMPANY, 'task-1', 'review').identity.key, 'codex:launched1');
  assert.equal(store.managedNode('launch:L1'), undefined);
  assert.equal(store.companyNodes(COMPANY).length, 1);
});

test('a node must be well formed: a super has no team, every other role has one', () => {
  const store = new HubInterlockStore(storeFile());
  assert.throws(() => manage(store, 'codex:bad1', { nodeKey: 'work', role: 'work', workspace: 'w' }), /hub_interlock_invalid_team/);
  assert.throws(() => manage(store, 'codex:bad2', { team: 't', nodeKey: 's', role: 'super', workspace: 'w' }), /hub_interlock_invalid_team/);
  assert.throws(() => manage(store, 'codex:bad3', { team: 't', nodeKey: 'x', role: 'boss', workspace: 'w' }), /hub_interlock_invalid_role/);
  assert.equal(store.identity('codex:bad1').state, 'pending', 'the failed commit rolled back whole: still pending');
});

test('the interlock places a managed node by its own record, not by graph membership', () => {
  const { store } = fixture();
  const interlock = new HubInterlock({ store, evidenceOf: () => { throw Error('the graph must not be read for a managed node'); } });
  assert.equal(interlock.classify(WORK).state, 'managed');
  assert.equal(interlock.callerNode(WORK).node.nodeKey, 'work');
  assert.equal(interlock.callerNode('codex:nobody'), undefined);
  const guessing = new HubInterlock({ store, evidenceOf: () => ({ kind: 'company', company: 'wrong-company' }) });
  assert.equal(guessing.evidenceOf(WORK).company, COMPANY, 'the record wins over the graph');
});

// --- projection and capability ---------------------------------------------------------
test('getServerInfo adds teamAdapter 1 and keeps detachedSend 2', async () => {
  const { adapter } = fixture();
  const result = await adapter.handle({ type: 'getServerInfo' }, { ui: true }, { version: 1, orchestration: 1, detachedSend: 2 });
  assert.deepEqual(result.reply.agentGraph, { version: 1, orchestration: 1, detachedSend: 2, teamAdapter: 1 });
});

test('getAgentGraph projects mode, focus, thinking, provider, session and parent; a binding with no mode is omitted', async () => {
  const { adapter } = fixture();
  const graph = (await adapter.handle({ type: 'getAgentGraph' }, { ui: true })).reply;
  assert.equal(graph.storeId, adapter.authorityId());
  assert.deepEqual(graph.supers, [{ key: 'super', sessionId: SUPER }]);
  const work = graph.scopes.find(s => s.goal === 'task-1').workers.work;
  assert.deepEqual(work, { role: 'work', providerId: 'codex', model: 'm-1', effort: 'medium', mode: 'edit', thinking: true, workspace: 'D:/w/work',
    sessionId: WORK, revision: 1, focus: 'implementation', parent: 'super' });
  const bare = fixture({ workMode: null });
  const projected = await bare.adapter.agentGraph();
  assert.ok(!('work' in (projected.scopes.find(s => s.goal === 'task-1').workers)), 'omitted, not defaulted');
  assert.deepEqual(projected.omitted, [{ key: 'work', reason: 'hub_mode_missing' }]);
  assert.ok(!JSON.stringify(projected).includes('full-access') || projected.supers.length === 1);
});

// --- detached sends --------------------------------------------------------------------
test('a binding without a stored approved mode is refused, never defaulted to full access', async () => {
  const { adapter, store, calls } = fixture({ workMode: null });
  await assert.rejects(() => send(adapter, store, { expectedMode: 'full-access' }), code('hub_mode_missing'));
  await assert.rejects(() => send(adapter, store, { expectedMode: 'edit' }), code('hub_mode_missing'));
  assert.equal(calls.admit.length + calls.dispatch.length, 0, 'no Hub call and no native write');
  assert.equal(store.journal('op:' + 'x'), undefined);
  assert.equal(store.usedUnits(), 0, 'no journal capacity was taken');
});

test('a detached send admits once, writes once, and a repeat returns the same receipt with no second start', async () => {
  const { adapter, store, calls } = fixture();
  const first = await send(adapter, store);
  assert.deepEqual([first.status, first.turnId], ['admitted', 'turn-1']);
  assert.equal(calls.dispatch[0].mode, 'edit', 'the stored approved mode is what is written');
  assert.equal(calls.admit[0].principal, 'agent');
  assert.equal(calls.admit[0].bindingGeneration, 1);
  const again = await send(adapter, store);
  assert.deepEqual(again, first);
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 1]);
  await assert.rejects(() => send(adapter, store, { text: 'something else' }), code('hub_idempotency_conflict'));
  assert.equal(calls.dispatch.length, 1);
  assert.deepEqual(calls.report.map(f => f.state), ['admitted']);
});

test('lost admission reply: nothing is written; the receipt lookup resolves it once; the same ID never starts afterwards', async () => {
  let reachable = true;
  const { adapter, store, calls } = fixture({
    hub: { admit: async () => { throw new HubOutcomeUnknown(); }, lookup: async key => { if (!reachable) throw new HubUnavailable(); return { operationKey: key, state: 'authorized' }; } },
  });
  const sent = await send(adapter, store);
  assert.equal(sent.status, 'dispatch-unknown');
  assert.equal(calls.dispatch.length, 0, 'an unknown authorization never writes');
  const receiptMsg = { type: 'getDetachedReceipt', agentToken: 'token-super', company: COMPANY, goal: 'task-1', key: 'work', operationId: 'op-1', sessionId: WORK };
  reachable = false;
  assert.equal((await adapter.getDetachedReceipt(receiptMsg)).status, 'dispatch-unknown', 'Hub unreachable: stays unknown');
  reachable = true;
  const resolved = await adapter.getDetachedReceipt(receiptMsg);
  assert.deepEqual([resolved.status, resolved.outcome], ['refused', 'hub_authorized']);
  assert.deepEqual(calls.report.map(f => f.state), ['abandoned'], 'the abandoned fact releases the Hub slot');
  assert.equal((await adapter.getDetachedReceipt(receiptMsg)).status, 'refused');
  assert.equal((await send(adapter, store)).status, 'refused', 'a resend of the same ID returns the disposition');
  assert.deepEqual([calls.admit.length, calls.dispatch.length, calls.lookup.length], [1, 0, 2 + 0], 'one admit, no write; lookups stop once settled');
});

test('receipt lookup of an operation this journal never saw is refused, and the Hub is not asked to start anything', async () => {
  const { adapter, calls } = fixture();
  await assert.rejects(() => adapter.getDetachedReceipt({ type: 'getDetachedReceipt', agentToken: 'token-super', company: COMPANY, goal: 'task-1', key: 'work', operationId: 'nope', sessionId: WORK }), code('unknown_operation'));
  assert.equal(calls.admit.length + calls.dispatch.length, 0);
});

test('Hub unavailable is a definite refusal that may ask again; a Hub refusal is final', async () => {
  let up = false;
  const { adapter, store, calls } = fixture({ hub: { admit: async request => { if (!up) throw new HubUnavailable(); return { result: 'authorized', operationKey: request.operationKey, windowMs: 10_000, bindingGeneration: request.bindingGeneration }; } } });
  const first = await send(adapter, store);
  assert.deepEqual([first.status, first.outcome], ['refused', 'hub_unavailable']);
  assert.equal(calls.dispatch.length, 0);
  up = true;
  assert.equal((await send(adapter, store)).status, 'admitted', 'the same ID asks again after a definite non-delivery');
  assert.equal(calls.dispatch.length, 1);
  const refusing = fixture({ hub: { admit: async () => ({ result: 'refused', code: 'capacity' }) } });
  assert.deepEqual((await send(refusing.adapter, refusing.store)).outcome, 'capacity');
  assert.equal((await send(refusing.adapter, refusing.store)).status, 'refused');
  assert.equal(refusing.calls.admit.length, 1);
});

test('only the named pilot supervisor, as the target\'s parent, may send; a worker, a stranger and a tokenless caller may not', async () => {
  const { adapter, store, calls } = fixture();
  for (const token of ['token-work', 'token-other', 'token-missing', undefined]) {
    await assert.rejects(() => send(adapter, store, { agentToken: token }), code('agent_forbidden'));
  }
  const other = fixture({ pilot: 'codex:someone-else' });
  await assert.rejects(() => send(other.adapter, other.store), code('s3a_pilot_supervisor_only'), 'managed and the parent, but not the named supervisor');
  assert.equal(other.calls.admit.length, 0);
  assert.equal(calls.admit.length, 0);
});

test('a supervisor that is not the direct parent, a non-Codex binding and a stale binding are refused before the Hub is asked', async () => {
  const { adapter, store, calls } = fixture();
  manage(store, 'codex:orphan1', { team: 'task-1', nodeKey: 'orphan', role: 'work', workspace: 'w', parent: 'someone-else' }, { mode: 'edit' });
  await assert.rejects(() => send(adapter, store, { key: 'orphan', sessionId: 'codex:orphan1' }), code('agent_forbidden'));
  manage(store, 'codex:claudey1', { team: 'task-1', nodeKey: 'claudey', role: 'work', workspace: 'w', parent: 'super' }, { mode: 'edit', selection: { ...SELECTION, providerId: 'claude' } });
  await assert.rejects(() => send(adapter, store, { key: 'claudey', sessionId: 'codex:claudey1' }), code('agent_forbidden'));
  await assert.rejects(() => send(adapter, store, { expectedStoreId: 'hub:old' }), code('detached_binding_changed'));
  await assert.rejects(() => send(adapter, store, { expectedRevision: 7 }), code('detached_binding_changed'));
  await assert.rejects(() => send(adapter, store, { expectedMode: 'plan' }), code('detached_binding_changed'));
  await assert.rejects(() => send(adapter, store, { extra: 1 }), code('invalid_detached_request'));
  assert.equal(calls.admit.length, 0);
});

test('a Stop that lands while the Hub is deciding wins: no write, the operation is abandoned and reported', async () => {
  const { adapter, store, calls } = fixture({ hub: { admit: async request => { store.advanceCancellation(WORK); return { result: 'authorized', operationKey: request.operationKey, windowMs: 10_000, bindingGeneration: request.bindingGeneration }; } } });
  const receipt = await send(adapter, store);
  assert.deepEqual([receipt.status, receipt.outcome], ['refused', 'hub_cancelled']);
  assert.equal(calls.dispatch.length, 0);
  assert.deepEqual(calls.report.map(f => f.state), ['abandoned']);
});

test('a dispatcher that proves nothing was written abandons; any other failure keeps the intent and the outcome unknown', async () => {
  const proven = fixture({ dispatch: async () => { throw new NotWritten('hub_target_busy'); } });
  assert.deepEqual([(await send(proven.adapter, proven.store)).status, proven.calls.report[0].state], ['refused', 'abandoned']);
  const unproven = fixture({ dispatch: async () => { throw Error('socket closed mid-write'); } });
  const receipt = await send(unproven.adapter, unproven.store);
  assert.equal(receipt.status, 'dispatch-unknown');
  assert.equal(unproven.calls.report.length, 0, 'no abandoned fact for a write that may have happened');
  assert.equal((await send(unproven.adapter, unproven.store)).status, 'dispatch-unknown');
  assert.equal(unproven.calls.dispatch.length, 1);
});

// --- stop and refusals -----------------------------------------------------------------
test('stop is local: the owner UI host always, nobody tokenless and non-UI, and the Hub is never called', async () => {
  const { adapter, calls } = fixture();
  const accepted = await adapter.handle({ type: 'stop', requestId: 'q', expectedSessionId: WORK }, { ui: true, agentToken: undefined });
  assert.deepEqual(accepted.reply, { type: 'sessionStopAccepted', requestId: 'q', sessionId: WORK });
  assert.deepEqual(calls.interrupt, [WORK]);
  const refused = await adapter.handle({ type: 'stop', requestId: 'q', expectedSessionId: WORK }, { ui: false, agentToken: undefined });
  assert.equal(refused.error.code, 'hub_stop_forbidden');
  assert.deepEqual(calls.interrupt, [WORK], 'the refused Stop interrupted nothing');
  assert.deepEqual([calls.admit.length, calls.report.length, calls.lookup.length], [0, 0, 0]);
});

test('S3b-only messages are refused naming S3b, queue reads are empty, and local reads are left to the runtime', async () => {
  const { adapter, calls } = fixture();
  for (const type of S3B_ONLY_MESSAGES) {
    const result = await adapter.handle({ type, ...(type === 'reserveAgentTurn' && { fresh: true }) }, { ui: true });
    assert.equal(result.error.code, 'hub_s3b_only', type);
    assert.match(result.error.message, /S3b/);
  }
  assert.deepEqual((await adapter.handle({ type: 'getIdleQueue' }, { ui: true })).reply, { queue: [] });
  assert.equal((await adapter.handle({ type: 'registerAgentSuper' }, { ui: true })).error.code, 'hub_super_registered_before_cutover');
  assert.equal((await adapter.handle({ type: 'listArchivedAgentScopes', company: COMPANY }, { ui: true })).reply.archived.length, 0);
  assert.deepEqual(await adapter.handle({ type: 'reserveAgentTurn', company: COMPANY, key: 'work' }, { ui: true }), { handled: false }, 'respond is a local check');
  for (const type of ['whoami', 'listSessions', 'getSessionControl', 'watchSession', 'steer', 'configureSession']) {
    assert.deepEqual(await adapter.handle({ type }, { ui: true }), { handled: false }, type);
  }
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [0, 0], 'setup and refused messages never write native input');
});
