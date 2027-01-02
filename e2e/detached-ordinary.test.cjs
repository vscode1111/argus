// SP-S7.3: detached send and sendWhenIdle for an ordinary goal of the pilot company, in hub mode.
// A real graph, a real interlock store and a real receipt ledger; the provider is scripted and follows CodexSession's fenced
// write: the interlock's route, its frame veto, then the admission's own callbacks, then one native frame. Every case counts
// native frames, Hub admission calls, ledger rows and receipts, and starts with a positive control.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'detached-ordinary-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const hub = require(path.join(out, 'backend/hubInterlock'));
const detachedSend = require(path.join(out, 'backend/detachedSend'));
const detachedOwner = require(path.join(out, 'backend/detachedOwner'));
const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
const channel = require(path.join(out, 'backend/channel'));
const registry = require(path.join(out, 'backend/providers/registry'));
const live = require(path.join(out, 'backend/agentGraphLive'));
const { createHash } = require('node:crypto');
// The Hub route's journal key for a detached operation (hubAdapter.operationKeyOf), spelled out so the test reads the stored form.
const operationKeyOf = id => 'op:' + createHash('sha256').update(`detached:${id}`).digest('hex').slice(0, 48);

after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const COMPANY = 'scub111g', GOAL = 'stock', KEY = 'work', PILOT_GOAL = 'pilot-goal';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what = 'condition') {
  const end = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < end, `timed out waiting for ${what}`); await sleep(5); }
}
async function settles(milliseconds = 150) { await sleep(milliseconds); }
let worlds = 0, operations = 0;
const adoptInto = (store, id, team, generation = 1, workspace = dir) => {
  store.recordFirst(id, 'plain');
  store.beginTransition(id, 'adopt', `adopt-${id}-${team}`, COMPANY);
  store.resolveTransition(id, `adopt-${id}-${team}`, 'commit', { bindingGeneration: generation,
    node: { role: 'work', nodeKey: id.replace(/\W/g, ''), team, workspace, parent: 'super' } });
};

/**
 * One company: an ordinary owner (codex) delegating to an ordinary worker in goal `stock`, a pilot worker bound to
 * `pilot-goal`, hub mode. The scripted worker counts frames, and every mock is undone at the end of the test.
 */
function world(t, options = {}) {
  const n = ++worlds;
  const wdir = path.join(dir, `w${n}`); fs.mkdirSync(wdir, { recursive: true });
  let graph;
  t.mock.method(detachedOwner, 'ownsDetachedStore', file => file === graph?.file);
  graph = new AgentGraph(path.join(wdir, 'graph.sqlite'));
  const store = new HubInterlockStore(path.join(wdir, 'store.sqlite'));
  const ledgerFile = path.join(wdir, 'ledger.sqlite');
  provisionDetachedReceipts(ledgerFile, `ledger-${n}`);
  const receipts = new DetachedReceipts(ledgerFile, `ledger-${n}`, () => true);
  receipts.enableIdle();
  const owner = `codex:ordinary-owner-${n}`, child = `codex:ordinary-worker-${n}`, pilotWorker = `codex:pilot-worker-${n}`;
  const node = (id, role, goal = GOAL) => ({ id, role, company: COMPANY, goal, providerId: 'codex', workspace: wdir, title: id, createdAt: 1, updatedAt: 1 });
  graph.putNodes([node(owner, 'orchestrator'), node(child, 'work'), node(pilotWorker, 'work', PILOT_GOAL)]);
  const slot = sessionId => ({ sessionId, role: 'work', providerId: 'codex', workspace: wdir, title: 'Worker', profile: 'normal',
    model: 'inventory-model', effort: 'low', mode: 'edit' });
  const document = workers => ({ version: 1, goal: { title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
    reviewCycles: [], workers });
  graph.updateScope(COMPANY, GOAL, document({ [KEY]: slot(child) }), 0);
  graph.updateScope(COMPANY, PILOT_GOAL, document({ [KEY]: slot(pilotWorker) }), 0);
  graph.link(owner, child, 'delegates');
  graph.link(owner, pilotWorker, 'delegates');
  adoptInto(store, pilotWorker, PILOT_GOAL, 1, wdir);
  store.setCompanyMode(COMPANY, 'hub', 1);
  const interlock = new hub.HubInterlock({ store, pilotCompany: COMPANY, membershipOf: id => graph.sessionMembership(id) });

  const state = { sessionId: child, workspaceDir: wdir, selection: { providerId: 'codex', model: 'inventory-model', effort: 'low' },
    pendingBgTasks: new Set(), daemonPort: 0 };
  const caller = { sessionId: owner, workspaceDir: wdir, selection: { providerId: 'codex' }, daemonPort: 0 };
  const callers = new Map([['owner-token', caller]]);
  const counts = { attempts: 0, admitted: 0, hubAdmissions: 0, pilotService: 0 };
  const hooks = {};
  let turns = 0;
  const provider = state.runtime = {
    active: false, activeTurnId: undefined, provenTurnId: undefined, reconnectNeeded: false, frames: [], last: undefined,
    getSessionControl: () => ({}),
    async send(input, admission) {
      counts.attempts++;
      const route = interlock.route(state, input, { admission, active: provider.active, activeTurn: () => provider.activeTurnId });
      if (!route.local) throw Error('managed route');
      if (!admission.valid()) throw Error('admission cancelled');
      route.veto();
      hooks.afterVeto?.();
      if (!admission.valid()) throw Error('admission cancelled');
      counts.admitted++;
      admission.admitted();
      provider.frames.push(input.text);
      const turn = `turn-${n}-${++turns}`;
      provider.active = true; provider.activeTurnId = provider.provenTurnId = turn;
      provider.last = { admission, turn };
      admission.detached.accepted(turn);
    },
    finish(outcome = 'success') {
      const { admission, turn } = provider.last;
      admission.detached.terminal(turn, outcome);
      provider.active = false;
      live.notifyNativeTerminal(state, turn, outcome);
    },
  };
  t.mock.method(interlock, 'admit', async () => { counts.hubAdmissions++; throw Error('no Hub admission for an ordinary delegation'); });
  const active = { value: options.active ?? true };
  t.mock.method(hub, 'hubInterlockActive', () => active.value);
  t.mock.method(hub, 'hubInterlockEnabled', () => active.value);
  t.mock.method(hub, 'hubInterlock', () => interlock);
  t.mock.method(hub, 'hubPilotService', () => { counts.pilotService++; throw Error('pilot_adapter_entry'); });
  const ledgerOn = { value: true };
  t.mock.method(detachedOwner, 'detachedReceipts', file => ledgerOn.value && file === graph.file ? receipts : undefined);
  t.mock.method(channel, 'findAgentState', token => callers.get(token));
  t.mock.method(channel, 'listAgentStates', () => [state]);
  t.mock.method(channel, 'acquireSessionEntry', () => ({ state, created: false, release() {} }));
  t.mock.method(registry, 'runtime', s => s.runtime);
  const init = () => { hooks.init?.(); };
  const stop = detachedSend.startIdleQueue(graph, init, () => false);
  t.after(stop);

  const command = message => detachedSend.detachedCommand(graph, message, init, () => false);
  const message = (extra = {}) => {
    const snapshot = graph.snapshot();
    const scope = snapshot.scopes.find(each => each.company === COMPANY && each.goal === (extra.goal ?? GOAL));
    const target = extra.sessionId ?? child;
    return { type: 'sendDetached', agentToken: 'owner-token', company: COMPANY, goal: GOAL, key: KEY, operationId: `op-${n}-${++operations}`,
      sessionId: target, text: 'Count receiving stock', expectedStoreId: snapshot.storeId, expectedRevision: scope?.revision ?? 1, expectedMode: 'edit',
      observedGrants: snapshot.edges.filter(edge => edge.to === target).map(edge => edge.grantId), ...extra };
  };
  const rows = () => {
    const db = new DatabaseSync(ledgerFile, { readOnly: true });
    try {
      return { sends: db.prepare('SELECT * FROM detached_send_v1').all(), queue: db.prepare('SELECT * FROM detached_idle').all() };
    } finally { db.close(); }
  };
  const lookup = original => command({ type: 'getDetachedReceipt', agentToken: original.agentToken, company: original.company, goal: original.goal,
    key: original.key, operationId: original.operationId, sessionId: original.sessionId });
  return { ledgerOn, n, graph, store, interlock, receipts, ledgerFile, owner, child, pilotWorker, state, caller, callers, counts, hooks, provider,
    active, command, message, rows, lookup, wdir, node, slot, document, restartQueue: () => { stop(); const next = detachedSend.startIdleQueue(graph, init, () => false); t.after(next); return next; } };
}
const refused = (promise, code) => assert.rejects(promise, error => { assert.equal(error.message, code); return true; });
/** The pilot leaves the ordinary goal alone: a team binding of another goal is not a change to it. */
const freeze = (w, generation) => w.store.setCompanyMode(COMPANY, 'frozen', generation);
const thaw = (w, generation) => w.store.setCompanyMode(COMPANY, 'hub', generation);

test('SP-S7.3 an ordinary immediate send in hub mode writes one frame, stores one receipt and replays with zero further writes', async t => {
  const w = world(t);
  const send = w.message();
  const first = await w.command(send);
  assert.equal(first.status, 'admitted');
  assert.equal(w.provider.frames.length, 1);
  w.provider.finish();
  const settled = await w.lookup(send);
  assert.deepEqual([settled.status, settled.outcome, settled.operationId], ['terminal', 'success', send.operationId]);
  const before = JSON.stringify(w.rows());
  assert.deepEqual(await w.command(send), settled, 'the replay returns the receipt');
  assert.deepEqual(await w.lookup(send), settled, 'a matched lookup returns the same receipt');
  assert.equal(w.provider.frames.length, 1);
  assert.equal(JSON.stringify(w.rows()), before, 'no ledger change');
  assert.deepEqual([w.counts.admitted, w.counts.hubAdmissions, w.counts.pilotService], [1, 0, 0]);
  const stored = w.receipts.provenance(send.operationId);
  assert.deepEqual([stored.hub, stored.session], [false, w.child]);
});

test('SP-S7.3 wrong caller, wrong goal or key, and a supplied pilot goal refuse before any claim or frame', async t => {
  const w = world(t);
  const refusals = [
    ['another goal name', { goal: PILOT_GOAL }],
    ['an unknown goal', { goal: 'nothing' }],
    ['another key', { key: 'review' }],
    ['no caller token', { agentToken: 'nobody' }],
  ];
  for (const [name, change] of refusals) {
    await refused(w.command(w.message(change)), 'agent_forbidden');
    assert.equal(w.provider.frames.length, 0, name);
    assert.deepEqual(w.rows(), { sends: [], queue: [] }, name);
  }
  // A second agent that is not the stored parent of the worker is no caller for it.
  const stranger = `codex:stranger-${w.n}`;
  w.graph.putNodes([w.node(stranger, 'orchestrator')]);
  w.callers.set('stranger-token', { sessionId: stranger, workspaceDir: w.wdir, selection: { providerId: 'codex' }, daemonPort: 0 });
  await refused(w.command(w.message({ agentToken: 'stranger-token' })), 'agent_forbidden');
  assert.equal(w.provider.frames.length, 0);
  assert.deepEqual(w.rows(), { sends: [], queue: [] });
  assert.equal(w.counts.admitted, 0);
  assert.equal((await w.command(w.message())).status, 'admitted', 'positive control: the same worker accepts the right request');
});

test('SP-S7.3 a managed target and a frozen company stay on the pilot route, and the managed queue refusal stays', async t => {
  const w = world(t);
  // Managed: the pilot worker is bound, so the ordinary proof fails and the pilot route refuses an ordinary caller.
  const managed = w.message({ goal: PILOT_GOAL, sessionId: w.pilotWorker });
  await refused(w.command(managed), 'agent_forbidden');
  await refused(w.command({ ...managed, type: 'sendWhenIdle', operationId: `${managed.operationId}-q` }), 'hub_s3b_only');
  assert.equal(w.provider.frames.length, 0);
  assert.deepEqual(w.rows(), { sends: [], queue: [] });
  // Frozen: an ordinary goal waits for hub mode; the pilot route refuses it and nothing is stored.
  freeze(w, 2);
  await refused(w.command(w.message()), 'agent_forbidden');
  await refused(w.command({ ...w.message(), type: 'sendWhenIdle' }), 'hub_s3b_only');
  assert.equal(w.provider.frames.length, 0);
  assert.deepEqual(w.rows(), { sends: [], queue: [] });
  thaw(w, 3);
  assert.equal((await w.command(w.message())).status, 'admitted', 'positive control after the thaw');
  assert.equal(w.provider.frames.length, 1);
});

test('SP-S7.3 an ordinary successor queued behind a running predecessor dispatches once after that exact predecessor ends', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle', text: 'Then recount the dock' });
  const receipt = await w.command(queued);
  assert.equal(receipt.status, 'queued');
  const row = w.rows().queue[0];
  assert.deepEqual([row.route, row.state, row.predecessor], ['ordinary', 'queued', 'turn-predecessor']);
  assert.ok(JSON.parse(row.route_proof).generation >= 1);
  await settles();
  assert.equal(w.provider.frames.length, 0, 'the predecessor still runs');
  // An unrelated turn ending does not release it.
  live.notifyNativeTerminal(w.state, 'turn-other', 'success');
  await settles();
  assert.equal(w.provider.frames.length, 0);
  w.provider.active = false;
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await until(() => w.provider.frames.length === 1, 'the successor frame');
  assert.ok(w.provider.frames[0].includes('Then recount the dock'));
  w.provider.finish();
  await until(() => w.receipts.lookup(queued.operationId, w.rows().sends[0].binding).status === 'terminal', 'the terminal receipt');
  const settled = await w.lookup(queued);
  assert.deepEqual([settled.status, settled.outcome], ['terminal', 'success']);
  const before = JSON.stringify(w.rows());
  assert.deepEqual(await w.command(queued), settled, 'replaying the queued request returns the receipt');
  await settles();
  assert.equal(w.provider.frames.length, 1, 'zero further writes');
  assert.equal(JSON.stringify(w.rows()), before);
  assert.deepEqual([w.counts.admitted, w.counts.hubAdmissions, w.counts.pilotService], [1, 0, 0]);
});

test('SP-S7.3 a goal bound to the pilot after enqueue cancels the queued row and nothing is written', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle' });
  assert.equal((await w.command(queued)).status, 'queued');
  adoptInto(w.store, w.child, GOAL, 1, w.wdir);
  w.provider.active = false;
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await until(() => w.rows().queue[0].state === 'cancelled', 'the cancelled row');
  await settles();
  assert.deepEqual([w.counts.attempts, w.provider.frames.length, w.counts.admitted], [0, 0, 0]);
  assert.equal((await w.lookup(queued)).status, 'cancelled');
  assert.equal(w.rows().queue[0].text, null, 'the queued payload is erased');
});

test('SP-S7.3 a freeze holds the queued row, and a thaw to the same mode does not renew its proof', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle' });
  assert.equal((await w.command(queued)).status, 'queued');
  freeze(w, 2);
  w.provider.active = false;
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await settles(300);
  assert.equal(w.rows().queue[0].state, 'queued', 'frozen: the row waits');
  assert.deepEqual([w.counts.attempts, w.provider.frames.length], [0, 0]);
  // The look-alike: hub mode again, the same goal and the same records, a later mode generation.
  thaw(w, 3);
  live.notifyNativeTerminal(w.state, 'turn-other', 'success');
  await until(() => w.rows().queue[0].state === 'cancelled', 'the stale row to be cancelled');
  assert.deepEqual([w.counts.attempts, w.provider.frames.length, w.counts.admitted], [0, 0, 0]);
  // A fresh operation under the new proof works.
  const fresh = await w.command(w.message());
  assert.equal(fresh.status, 'admitted');
  assert.equal(w.provider.frames.length, 1);
});

test('SP-S7.3 a change between the route and the native frame refuses the write and stores a refusal', async t => {
  for (const [name, arm] of [
    ['before the provider routes', (w, change) => { w.hooks.init = change; }],
    ['after the frame veto', (w, change) => { w.hooks.afterVeto = change; }],
    ['at the last callback before the write', (w, change) => {
      const available = w.receipts.available.bind(w.receipts);
      w.receipts.available = () => { w.receipts.available = available; change(); return available(); };
    }],
  ]) {
    await t.test(name, async sub => {
      const w = world(sub);
      const send = w.message();
      let changed = 0;
      arm(w, () => { changed++; adoptInto(w.store, w.child, GOAL, 1, w.wdir); });
      await assert.rejects(w.command(send));
      assert.equal(changed, 1);
      assert.equal(w.provider.frames.length, 0, 'no native frame');
      assert.equal(w.rows().sends[0]?.status, 'refused', 'a proven non-write is stored as refused');
      assert.equal((await w.lookup(send)).status, 'refused');
    });
  }
});

test('SP-S7.3 a queued row re-proves after a restart: a replay re-arms an unchanged row and a changed row is fenced', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle' });
  assert.equal((await w.command(queued)).status, 'queued');
  w.restartQueue();
  w.provider.active = false;
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await settles(300);
  assert.equal(w.provider.frames.length, 0, 'a restarted queue has no token: nothing is armed');
  assert.equal((await w.command(queued)).status, 'queued', 'the replay names the same request');
  await until(() => w.provider.frames.length === 1, 'the re-armed frame');
  w.provider.finish();
  // A second row, then a freeze and thaw across the restart: its replay is fenced, never re-armed.
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-second';
  const later = w.message({ type: 'sendWhenIdle', operationId: `${queued.operationId}-later` });
  assert.equal((await w.command(later)).status, 'queued');
  w.restartQueue();
  freeze(w, 2); thaw(w, 3);
  w.provider.active = false;
  const replayed = await w.command(later);
  assert.equal(replayed.status, 'cancelled');
  await settles(300);
  assert.equal(w.provider.frames.length, 1, 'no second frame');
});

test('SP-S7.3 a row with no recorded route is never armed into a hub route, and an ordinary row is not dispatched by the legacy route', async t => {
  const w = world(t);
  // A row written by an earlier build has no route. It waits under its own expiry and a replay under the ordinary route fences it.
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const old = w.message({ type: 'sendWhenIdle', operationId: `old-${w.n}` });
  w.active.value = false;
  assert.equal((await w.command(old)).status, 'queued', 'switch off: the original route queues it');
  w.active.value = true;
  assert.equal(w.rows().queue[0].route, 'legacy');
  const db = new DatabaseSync(w.ledgerFile);
  db.prepare('UPDATE detached_idle SET route=NULL,route_proof=NULL').run();
  db.close();
  assert.equal(w.rows().queue[0].route, null);
  w.provider.active = false;
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await settles(300);
  assert.deepEqual([w.counts.attempts, w.provider.frames.length], [0, 0], 'held: no admission call and no frame');
  assert.equal(w.rows().queue[0].state, 'queued');
  assert.equal((await w.command(old)).status, 'cancelled', 'the replay under the ordinary route fences it');
  await settles(200);
  assert.equal(w.provider.frames.length, 0);
});

test('SP-S7.3 the switch-off and legacy routes keep the original behavior, and an ordinary row found after switch-off is cancelled', async t => {
  const w = world(t);
  // Legacy company mode: the original route, no route proof, one frame.
  w.store.setCompanyMode(COMPANY, 'legacy', 2);
  const legacy = await w.command(w.message());
  assert.equal(legacy.status, 'admitted');
  assert.equal(w.provider.frames.length, 1);
  w.provider.finish();
  w.store.setCompanyMode(COMPANY, 'hub', 3);
  // An ordinary row whose interlock is switched off afterwards is cancelled, not dispatched under the old route.
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle' });
  assert.equal((await w.command(queued)).status, 'queued');
  assert.equal(w.rows().queue[0].route, 'ordinary');
  w.active.value = false;
  w.provider.active = false;
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await until(() => w.rows().queue[0].state === 'cancelled', 'the ordinary row to be cancelled');
  assert.deepEqual([w.counts.attempts, w.provider.frames.length], [1, 1], 'still only the legacy frame');
});

test('SP-S7.3 a stored local operation is served without a proof, an operation the Hub knows stays on the pilot route, and a failed read never claims locally', async t => {
  const w = world(t);
  // Positive control: a local operation, then the goal leaves ordinary. Its replay and lookup return the stored receipt, no write.
  const local = w.message();
  assert.equal((await w.command(local)).status, 'admitted');
  w.provider.finish();
  const settled = await w.lookup(local);
  assert.equal(settled.status, 'terminal');
  adoptInto(w.store, w.child, GOAL, 1, w.wdir);
  const rows = JSON.stringify(w.rows());
  assert.deepEqual(await w.lookup(local), settled, 'the lookup needs no ordinary proof');
  assert.deepEqual(await w.command(local), settled, 'the replay needs none either');
  assert.equal(JSON.stringify(w.rows()), rows);
  assert.equal(w.provider.frames.length, 1);
  await refused(w.command(w.message()), 'agent_forbidden');
  // Back to ordinary after the committed release. Hub operations stay with the Hub route whatever the target is now.
  freeze(w, 2); w.store.releasePilotBinding(w.child, COMPANY); thaw(w, 3);
  const journalOnly = w.message({ operationId: `hub-journal-${w.n}` });
  w.store.reserve(operationKeyOf(journalOnly.operationId), w.child, 'digest', { pid: process.pid, instance: 'test' });
  await refused(w.command(journalOnly), 'agent_forbidden');
  await refused(w.lookup(journalOnly), 'agent_forbidden');
  assert.equal(w.provider.frames.length, 1, 'no second local claim of a Hub operation');
  assert.equal(w.rows().sends.length, 1);
  // A receipt the Hub route stored in the ledger counts too, even with no journal row.
  const preserved = w.message({ operationId: `hub-receipt-${w.n}` });
  w.receipts.preserveHubReceipt({ version: 1, operationId: preserved.operationId, status: 'terminal', turnId: 'hub-turn', outcome: 'success' },
    w.child, 'binding-of-the-hub-route', 1, 'digest-of-the-hub-route');
  assert.equal(w.receipts.provenance(preserved.operationId).hub, true);
  await refused(w.command(preserved), 'agent_forbidden');
  await refused(w.lookup(preserved), 'agent_forbidden');
  assert.equal(w.provider.frames.length, 1);
  // A journal that cannot be read refuses: the failed read cannot authorize a local claim.
  const journal = t.mock.method(w.store, 'journal', () => { throw Error('journal unreadable'); });
  await refused(w.command(w.message()), 'hub_identity_unavailable');
  assert.equal(w.provider.frames.length, 1);
  assert.equal(w.rows().sends.length, 2, 'the local row and the preserved Hub row only');
  journal.mock.restore();
  assert.equal((await w.command(w.message())).status, 'admitted', 'positive control once the journal reads again');
  assert.equal(w.counts.pilotService, 0);
});

test('SP-S7.3 a released worker is ordinary again only after the committed release; a retained binding keeps the pilot route', async t => {
  const w = world(t);
  adoptInto(w.store, w.child, GOAL, 1, w.wdir);
  await refused(w.command(w.message()), 'agent_forbidden');
  await refused(w.command({ ...w.message(), type: 'sendWhenIdle' }), 'hub_s3b_only');
  assert.equal(w.provider.frames.length, 0);
  assert.deepEqual(w.rows(), { sends: [], queue: [] });
  freeze(w, 2);
  w.store.releasePilotBinding(w.child, COMPANY);
  thaw(w, 3);
  const send = w.message();
  assert.equal((await w.command(send)).status, 'admitted');
  assert.equal(w.provider.frames.length, 1);
  assert.equal(w.rows().sends.length, 1);
});

test('SP-S7.3 an owner bound to the pilot has no ordinary route, and a record it gained is not renewed', async t => {
  const w = world(t);
  assert.equal((await w.command(w.message())).status, 'admitted', 'positive control');
  w.provider.finish();
  const rows = JSON.stringify(w.rows());
  adoptInto(w.store, w.owner, PILOT_GOAL, 1, w.wdir);
  await refused(w.command(w.message()), 'agent_forbidden');
  await refused(w.command({ ...w.message(), type: 'sendWhenIdle' }), 'hub_s3b_only');
  assert.deepEqual([w.counts.attempts, w.provider.frames.length], [1, 1]);
  assert.equal(JSON.stringify(w.rows()), rows);
});

test('SP-S7.3 an owner that is not disjoint from the pilot has no ordinary route', async t => {
  const w = world(t);
  assert.equal((await w.command(w.message())).status, 'admitted', 'positive control');
  w.provider.finish();
  const rows = JSON.stringify(w.rows());
  // The company slot holder is the pilot super: it is never an ordinary caller.
  w.graph.registerSuper(COMPANY, w.owner, 'codex', w.wdir);
  await refused(w.command(w.message()), 'pilot_adapter_entry');
  assert.equal(w.counts.pilotService, 1, 'the pilot route was entered');
  assert.equal(w.provider.frames.length, 1);
  assert.equal(JSON.stringify(w.rows()), rows);
});

test('SP-S7.3 a queued row waits while the ordinary evidence cannot be read, and dispatches once it can', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  assert.equal((await w.command(w.message({ type: 'sendWhenIdle' }))).status, 'queued');
  const unreadable = t.mock.method(w.store, 'ordinarySnapshot', () => { throw Error('interlock store is busy'); });
  w.provider.active = false;
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await settles(300);
  assert.equal(w.rows().queue[0].state, 'queued', 'waits: not cancelled');
  assert.deepEqual([w.counts.attempts, w.provider.frames.length], [0, 0]);
  unreadable.mock.restore();
  live.notifyNativeTerminal(w.state, 'turn-other', 'success');
  await until(() => w.provider.frames.length === 1, 'the frame once the evidence reads');
  assert.equal(w.counts.attempts, 1);
});

// ---- Correction 1 ----

test('SP-S7.3 c1 a replay that is not the stored receipt cancels nothing, and one that is the receipt is fenced by a conditional cancel', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle', text: 'Then recount the dock' });
  assert.equal((await w.command(queued)).status, 'queued');
  // The proof no longer matches (a freeze and thaw): any replay that reaches the proof comparison would fence the row.
  freeze(w, 2); thaw(w, 3);
  const before = JSON.stringify(w.rows());
  // Same operation ID, another payload: the receipt is not this request's, so the stored row is neither cancelled nor erased.
  await assert.rejects(w.command({ ...queued, text: 'A different request under the same ID' }), error => /receipt_payload_conflict/.test(error.message));
  assert.equal(JSON.stringify(w.rows()), before, 'the queued row and its text are untouched');
  // Another revision of the same request fails closed the same way.
  await assert.rejects(w.command({ ...queued, expectedMode: 'plan' }));
  assert.equal(JSON.stringify(w.rows()), before);
  // The ledger-level cancel is conditional on the receipt it names.
  const { route, route_proof: proof } = w.rows().queue[0], sent = w.rows().sends[0];
  for (const other of [{ binding: 'not-the-binding' }, { digest: 'not-the-digest' }, { session: 'codex:someone-else' }]) {
    w.receipts.cancelIdle(queued.operationId, { session: w.child, binding: sent.binding, digest: sent.digest, route, proof, ...other });
    assert.equal(JSON.stringify(w.rows()), before, 'a cancel that names another receipt changes nothing');
  }
  w.receipts.cancelIdle(queued.operationId, { session: w.child, binding: sent.binding, digest: sent.digest, route: 'legacy', proof });
  assert.equal(JSON.stringify(w.rows()), before, 'nor does one that names another route');
  // Positive control: the exact request is fenced and erased.
  assert.equal((await w.command(queued)).status, 'cancelled');
  assert.equal(w.rows().queue[0].text, null);
});

test('SP-S7.3 c1 a rollback to a build from before routes finds no queued ordinary row once the legacy transition settled them', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle' });
  assert.equal((await w.command(queued)).status, 'queued');
  assert.equal(w.receipts.ordinaryQueued(), 1, 'the daemon reports the row, so a stop for a rollback refuses');
  assert.deepEqual(detachedOwner.detachedHealthOf(w.receipts, 'r'), { state: 'ready', ordinaryQueued: 1 });
  assert.deepEqual(detachedOwner.detachedHealthOf(undefined, 'r'), { state: 'unavailable', reason: 'r' });
  const old = process.env.ARGUS_S7_3_BASE_OUT;
  const reader = old && require(path.join(old, 'backend/detachedReceipt'));
  const oldRows = () => new reader.DetachedReceipts(w.ledgerFile, `ledger-${w.n}`, () => true).pendingIdle()
    .map(row => [row.operation, row.text]);
  if (reader) assert.deepEqual(oldRows().map(row => row[0]), [queued.operationId], 'control: the base reader sees the row as queued work');
  assert.equal(w.receipts.settleOrdinaryIdle(), 1);
  assert.equal(w.receipts.ordinaryQueued(), 0);
  if (reader) assert.deepEqual(oldRows(), [], 'the base reader finds nothing to arm or dispatch');
  assert.equal((await w.lookup(queued)).status, 'cancelled');
  assert.equal(w.rows().queue[0].text, null);
  // A legacy-route row is not an ordinary row: it is left alone.
  w.active.value = false;
  assert.equal((await w.command(w.message({ type: 'sendWhenIdle', operationId: `legacy-${w.n}` }))).status, 'queued');
  w.active.value = true;
  assert.equal(w.receipts.settleOrdinaryIdle(), 0);
  assert.equal(w.rows().queue.filter(row => row.state === 'queued').length, 1);
});

test('SP-S7.3 c1 the legacy transition settles queued ordinary rows, and the restart script refuses to stop while any remain', async t => {
  const { randomBytes } = require('node:crypto');
  const w = world(t);
  const ownerKey = randomBytes(32).toString('hex');
  // The operator reads its owner key at load, so it runs in a child with the same mocks' data on disk.
  const script = `
    const path = require('node:path');
    process.env.ARGUS_S3A_OWNER_KEY = ${JSON.stringify(ownerKey)};
    const out = ${JSON.stringify(out)};
    const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
    const hub = require(path.join(out, 'backend/hubInterlock'));
    const requests = require(path.join(out, 'backend/agentGraphRequests'));
    const owner = require(path.join(out, 'backend/detachedOwner'));
    const { DetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
    const { createHubPilotOperator } = require(path.join(out, 'backend/hubPilotOperator'));
    // A company with no binding, frozen, so that the only thing between it and legacy is the queue.
    const store = new HubInterlockStore(${JSON.stringify(path.join(w.wdir, 'operator-store.sqlite'))});
    store.setCompanyMode('scub111g', 'frozen', 1);
    const receipts = new DetachedReceipts(${JSON.stringify(w.ledgerFile)}, ${JSON.stringify(`ledger-${w.n}`)}, () => true);
    receipts.enableIdle();
    requests.agentGraphPath = () => ${JSON.stringify(w.graph.file)};
    owner.detachedReceipts = () => receipts;
    hub.installHubInterlockForTest(new hub.HubInterlock({ store, pilotCompany: 'scub111g', membershipOf: () => ({ companies: [], goals: [] }) }));
    const run = createHubPilotOperator({ states: () => [] });
    (async () => {
      const before = receipts.ordinaryQueued();
      const reply = await run(JSON.stringify({ type: 's3aPilot', action: 'legacy', ownerKey: ${JSON.stringify(ownerKey)} }));
      console.log(JSON.stringify({ before, reply, after: receipts.ordinaryQueued(), mode: store.companyMode('scub111g').mode }));
    })();`;
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  assert.equal((await w.command(w.message({ type: 'sendWhenIdle' }))).status, 'queued');
  const { spawnSync } = require('node:child_process');
  const ran = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, ARGUS_CONFIG: process.env.ARGUS_CONFIG } });
  const result = JSON.parse(ran.stdout.trim().split('\n').pop() || '{}');
  assert.equal(result.before, 1, ran.stderr);
  assert.equal(result.reply.ok, true, JSON.stringify(result));
  assert.deepEqual([result.after, result.mode], [0, 'legacy']);
  assert.equal(w.rows().queue[0].state, 'cancelled');
  // The restart script refuses a stop while the daemon reports queued ordinary rows, with or without --require-drained.
  const source = fs.readFileSync(path.join(__dirname, '../scripts/restart-daemon-detached.js'), 'utf8');
  assert.match(source, /ordinaryQueued[\s\S]{0,200}Ordinary queued rows remain/);
  assert.ok(source.indexOf('Ordinary queued rows remain') < source.indexOf("includes('--require-drained')"), 'checked before, and regardless of, the optional flag');
});

test('SP-S7.3 c1 an unavailable Hub ledger stops the scan at one fast read, and a pass after it proceeds', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = [w.message({ type: 'sendWhenIdle', text: 'first' }), w.message({ type: 'sendWhenIdle', text: 'second' })];
  for (const each of queued) assert.equal((await w.command(each)).status, 'queued');
  // A row that is not a dispatch candidate (its predecessor still runs) is not proved: the scan reads no Hub authority for it.
  const reads = t.mock.method(w.store, 'companyMode');
  live.notifyNativeTerminal(w.state, 'turn-other', 'success');
  await settles(250);
  assert.equal(reads.mock.callCount(), 0, 'no Hub read while no row is a dispatch candidate');
  // Another writer holds the Hub store.
  const lock = new DatabaseSync(w.store.file);
  lock.exec('BEGIN EXCLUSIVE');
  w.provider.active = false;
  const started = Date.now();
  live.notifyNativeTerminal(w.state, 'turn-predecessor', 'success');
  await settles(400);
  await sleep(0);
  assert.ok(Date.now() - started < 3000, `the scan did not wait on the locked ledger (${Date.now() - started} ms)`);
  assert.deepEqual([w.counts.attempts, w.provider.frames.length], [0, 0], 'held: no admission call and no frame');
  assert.deepEqual(w.rows().queue.map(row => row.state), ['queued', 'queued'], 'neither row was cancelled');
  lock.exec('ROLLBACK'); lock.close();
  await until(() => w.provider.frames.length === 1, 'the head dispatches once the ledger is readable');
  assert.ok(w.provider.frames[0].includes('first'));
});

test('SP-S7.3 c1 after one failed Hub read the rest of a scan reads nothing and holds, and a fresh scan reads again', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  assert.equal((await w.command(w.message({ type: 'sendWhenIdle' }))).status, 'queued');
  const row = w.rows().queue[0];
  const reads = t.mock.method(w.store, 'companyMode');
  const lock = new DatabaseSync(w.store.file);
  lock.exec('BEGIN EXCLUSIVE');
  const scan = { down: false };
  const started = Date.now();
  assert.equal(detachedSend.rowRoute(row, scan), 'hold');
  assert.ok(Date.now() - started < 2000, 'the failed read was fast');
  assert.equal(scan.down, true);
  lock.exec('ROLLBACK'); lock.close();
  const after = reads.mock.callCount();
  assert.equal(detachedSend.rowRoute(row, scan), 'hold', 'the same scan holds without reading, although the ledger is readable again');
  assert.equal(reads.mock.callCount(), after, 'no read in the rest of the scan');
  assert.equal(typeof detachedSend.rowRoute(row, { down: false }), 'object', 'a fresh scan reads and proves the row');
});

test('SP-S7.3 c1 the queue status lists an ordinary row only while its stored proof is current, and a legacy row stays listed', async t => {
  const w = world(t);
  w.provider.active = true; w.provider.activeTurnId = w.provider.provenTurnId = 'turn-predecessor';
  const queued = w.message({ type: 'sendWhenIdle' });
  assert.equal((await w.command(queued)).status, 'queued');
  const ask = () => detachedSend.idleQueueStatus(w.graph, { agentToken: 'owner-token', company: COMPANY, goal: GOAL, key: KEY }).map(entry => entry.operationId);
  assert.deepEqual(ask(), [queued.operationId], 'positive control');
  freeze(w, 2);
  assert.deepEqual(ask(), [], 'frozen: not listed');
  thaw(w, 3);
  assert.deepEqual(ask(), [], 'a look-alike thaw does not renew the proof');
  // A legacy-route row (queued by the original route while the interlock was off) stays visible as before.
  const legacy = w.message({ type: 'sendWhenIdle', operationId: `legacy-${w.n}`, text: 'legacy text' });
  w.active.value = false;
  assert.equal((await w.command(legacy)).status, 'queued');
  assert.deepEqual(ask(), [legacy.operationId]);
  w.active.value = true;
  assert.deepEqual(ask(), [legacy.operationId]);
});

test('SP-S7.3 c1 the policy follows the stored company, and a managed queue request is refused before any receipt read', async t => {
  const w = world(t);
  // An asserted company that is not the stored one is refused before the ledger is looked at.
  w.ledgerOn.value = false;
  await refused(w.command(w.message({ company: 'acme' })), 'agent_forbidden');
  w.ledgerOn.value = true;
  // A confirmed managed target gets the queue refusal although every receipt read fails; the control shows those reads do fail.
  const managed = w.message({ type: 'sendWhenIdle', goal: PILOT_GOAL, sessionId: w.pilotWorker });
  t.mock.method(w.store, 'journal', () => { throw Error('journal unreadable'); });
  await refused(w.command(w.message()), 'hub_identity_unavailable');
  await refused(w.command(managed), 'hub_s3b_only');
  assert.deepEqual(w.rows(), { sends: [], queue: [] });
  assert.equal(w.provider.frames.length, 0);
});
