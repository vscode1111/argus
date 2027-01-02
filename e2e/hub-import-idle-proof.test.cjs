// Owner import (A8-a): a session becomes pending only after an exact-thread idle read of an attached Codex
// runtime, verified again at the compare-and-set, or for the Claude super after provider facts recorded by the
// real handlers. Fake runtimes, a fake Claude CLI and a fake Hub only; nothing native starts.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-import-idle-'));
const ownerKey = crypto.randomBytes(32).toString('hex');
process.env.ARGUS_S3A_OWNER_KEY = ownerKey;
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_GRAPH_DB = path.join(dir, 'graph.sqlite');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));
// The shared detached wire fixture, loaded the way the integration server preloads it; its markers live in `dir`.
require('./fixtures/detached-rpc.cjs');
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const interlockModule = require(path.join(out, 'backend/hubInterlock'));
const channel = require(path.join(out, 'backend/channel'));
const detachedOwner = require(path.join(out, 'backend/detachedOwner'));
const { CodexSession } = require(path.join(out, 'backend/providers/codex'));
const { AppServerRpc } = require(path.join(out, 'backend/providers/rpc'));
const { createClaudeSession } = require(path.join(out, 'backend/providers/claude'));
const { beginPendingInput } = require(path.join(out, 'backend/agentPendingInputs'));
const { resumeGraph } = require(path.join(out, 'backend/graphDrain'));
const { resumeGraphDelivery } = require(path.join(out, 'backend/agentDelivery'));
const { vpnMode } = require(path.join(out, 'backend/providerVpn'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
const { createHubPilotOperator } = require(path.join(out, 'backend/hubPilotOperator'));
const { HubRefusal } = require(path.join(out, 'backend/hubService'));

after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
const COMPANY = 'scub111g';
const SELECTION = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
const CLAUDE_SELECTION = { providerId: 'claude', model: 'claude-test', effort: 'high', thinking: true };
const SUPER = 'codex:super1';
const WORK = 'codex:thread1';
const CLAUDE = 'claude:11111111-1111-4111-8111-000000000001';
const SUPER_NODE = { nodeKey: 'super', role: 'super', workspace: dir };
const WORK_NODE = { team: 'task-1', nodeKey: 'work', role: 'work', workspace: dir, focus: 'implementation', parent: 'super' };
let files = 0;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

/**
 * A frozen company with one projected binding for `id`. `claudeSuper` projects `id` as the company's Claude
 * super; otherwise `id` is a team binding under a managed Codex super. `lost` reopens the store after its identity
 * marker was lost and records the owner's exit to frozen.
 */
function setup(t, { id = WORK, node = WORK_NODE, claudeSuper = false, seed, lost = false } = {}) {
  let store = new HubInterlockStore(path.join(dir, `store-${++files}.sqlite`));
  store.setCompanyMode(COMPANY, 'hub', 1);
  if (!claudeSuper) {
    store.recordFirst(SUPER, 'plain');
    store.beginTransition(SUPER, 'adopt', 'adopt-super', COMPANY);
    store.resolveTransition(SUPER, 'adopt-super', 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'full-access', node: SUPER_NODE });
  }
  store.setCompanyMode(COMPANY, 'frozen', 2);
  seed?.(store);
  if (lost) store = lostReopen(store, lost !== 'open');
  const selection = claudeSuper ? CLAUDE_SELECTION : SELECTION;
  const bound = claudeSuper ? SUPER_NODE : node;
  const decisions = [];
  // A Hub in shadow refuses `decide` and the pilot projection with `pilot_mode_off` (hub-service.js).
  const mode = { shadow: false };
  const hub = {
    decide: async (transitionId, decision, _generation, context) => {
      if (mode.shadow) throw new HubRefusal('pilot_mode_off', 'pilot_mode_off');
      decisions.push({ transitionId, decision, context });
      return { transitionId, decision: 'commit', bindingGeneration: 1, selection, mode: 'edit', node: bound };
    },
    admit: async () => assert.fail('import must not admit'),
    report: async () => {},
  };
  interlockModule.installHubInterlockForTest(new interlockModule.HubInterlock({ store, hub, evidenceOf: () => ({ kind: 'company', company: COMPANY }) }));
  const binding = { sessionId: id, bindingGeneration: 1, selection, node: bound };
  const view = claudeSuper ? { company: COMPANY, super: binding, teams: [] }
    : { company: COMPANY, super: { sessionId: SUPER, bindingGeneration: 1, selection: SELECTION, node: SUPER_NODE },
      teams: [{ state: 'open', bindings: [binding] }] };
  const evidence = { current: { kind: 'company', company: COMPANY } };
  const patches = [
    [interlockModule, 'hubPilotService', () => ({ projection: async () => view })],
    [interlockModule, 'graphEvidence', () => evidence.current],
    // SP-S7.3: leaving for legacy settles the ordinary queue through the receipts, so the stand-in must answer it (nothing queued).
    [detachedOwner, 'detachedReceipts', () => ({ settleOrdinaryIdle: () => 0 })],
  ];
  const saved = patches.map(([target, name, value]) => { const old = target[name]; target[name] = value; return [target, name, old]; });
  const states = [];
  const listed = channel.listAgentStates; channel.listAgentStates = () => states;
  t.after(() => {
    for (const [target, name, old] of saved) target[name] = old;
    channel.listAgentStates = listed;
    interlockModule.installHubInterlockForTest(undefined);
  });
  // `mode.projection` answers the pilot projection in place of the two modes above (a Hub off, unreachable, ...).
  const operator = createHubPilotOperator({
    projection: async () => {
      if (mode.projection) return mode.projection();
      if (mode.shadow) throw new HubRefusal('pilot_mode_off', 'pilot_mode_off');
      return view;
    },
  });
  const run = (extra = {}, operate = operator) =>
    operate(JSON.stringify({ type: 's3aPilot', action: 'import', sessionId: id, bindingGeneration: 1, ownerKey, ...extra }));
  const ask = (action, fields = {}) => operator(JSON.stringify({ type: 's3aPilot', action, ownerKey, ...fields }));
  const exit = to => ask('exit-lost-state', { to, quote: 'Owner exit', quoteDate: '2026-12-28' });
  return { store, decisions, states, run, evidence, operator, mode, ask, exit };
}

/** The same store file reopened after its identity marker was lost; `exit` records the owner's exit to frozen. */
function lostReopen(store, exit = false) {
  const preLoss = path.join(dir, `pre-loss-${++files}.sqlite`);
  fs.copyFileSync(store.file, preLoss);
  fs.writeFileSync(`${store.file}.store-id`, 'gone\n');
  const reopened = new HubInterlockStore(store.file);
  reopened.preLoss = preLoss;
  assert.equal(reopened.lostState, true);
  if (exit) reopened.ownerExitLostState(COMPANY, 'The store was lost; imports go on frozen', '2026-12-27', 'frozen');
  return reopened;
}
function frozenStore() {
  const store = new HubInterlockStore(path.join(dir, `store-${++files}.sqlite`));
  store.setCompanyMode(COMPANY, 'frozen', 2);
  return store;
}

function proofRows(store) {
  const db = new DatabaseSync(store.file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_import_proof'").get()) return [];
    return db.prepare('SELECT identity_key, transition_id, proof FROM hub_import_proof').all()
      .map(row => [row.identity_key, row.transition_id, row.proof]);
  } finally { db.close(); }
}

/** An attached Codex runtime whose app-server answers thread/read with `reply`. */
function runtime(reply, { threadId = 'thread1', cwd = dir, sessionId = WORK } = {}) {
  const state = createSessionState(cwd);
  state.sessionId = sessionId;
  const reads = [];
  const rpc = { pid: 4242, launchMode: vpnMode('codex'), request: async (method, params) => {
    reads.push({ method, params });
    return reply(params);
  } };
  const session = Object.create(CodexSession.prototype);
  Object.assign(session, { rpc, state, threadId, closed: false, busy: false, threadActivityRevision: 0, observedThreadBusy: false });
  state.runtime = session;
  return { state, session, reads };
}
const idle = threadId => params => ({ thread: { id: params.threadId, cwd: dir, status: { type: 'idle' }, ...(threadId && { id: threadId }) } });

test('an attached idle Codex runtime is read once and the identity turns pending with its proof in the same step', async t => {
  const { store, decisions, states, run } = setup(t);
  const target = runtime(idle());
  states.push(target.state);
  let pendingWhenDecided, rowsWhenDecided;
  const decide = interlockModule.hubInterlock().hub.decide;
  interlockModule.hubInterlock().hub.decide = async (...args) => {
    pendingWhenDecided = store.identity(WORK)?.state; rowsWhenDecided = proofRows(store);
    return decide(...args);
  };
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(target.reads.length, 1);
  assert.deepEqual(target.reads[0], { method: 'thread/read', params: { threadId: 'thread1', includeTurns: false } });
  assert.equal(pendingWhenDecided, 'pending', 'the identity is pending before the Hub decides, so Argus input is already refused');
  assert.deepEqual(rowsWhenDecided, [[WORK, decisions[0].transitionId, 'codex-thread-idle']]);
  assert.equal(decisions.length, 1);
  assert.equal(store.identity(WORK).state, 'managed');
});

function refused(label, code, prepare) {
  test(`import is refused: ${label}`, async t => {
    const { store, decisions, states, run, evidence } = setup(t, prepare.setup);
    const cleanup = prepare(states, evidence);
    let result;
    try { result = await run(); } finally { cleanup?.(); }
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(decisions.length, 0, 'the Hub is never asked');
    assert.equal(store.identity(WORK), undefined, 'a refused proof leaves no identity record behind');
    assert.deepEqual(proofRows(store), []);
  });
}

refused('a cold target with no attached runtime', 'hub_import_target_cold', () => {});
refused('an attached entry whose runtime never started its thread', 'hub_import_target_cold', states => {
  const target = runtime(idle(), { threadId: null }); states.push(target.state);
});
refused('a running turn the daemon can see', 'hub_import_target_busy', states => {
  const target = runtime(idle()); target.session.busy = true; states.push(target.state);
});
refused('a pending input on the target', 'hub_import_target_busy', states => {
  const target = runtime(idle()); target.state.pendingInputs = 1; states.push(target.state);
});
refused('a send queued on another entry of the same workspace (a pending switch can still reach the target)', 'hub_import_target_busy', states => {
  const target = runtime(idle()); states.push(target.state);
  return beginPendingInput(createSessionState(dir));
});
refused('a send queued behind a switch while the read is in flight', 'hub_import_target_busy', states => {
  let finish;
  const target = runtime(params => { finish = beginPendingInput(createSessionState(dir)); return idle()(params); });
  states.push(target.state);
  return () => finish?.();
});
refused('a pending input that begins on the target while the read is in flight', 'hub_import_target_busy', states => {
  const target = runtime(params => { target.state.pendingInputs = 1; return idle()(params); }); states.push(target.state);
});
refused('a Stop that lands while the read is in flight', 'hub_import_target_busy', states => {
  const target = runtime(params => { target.session.stopping = true; return idle()(params); }); states.push(target.state);
});
refused('a graph scope change while the read is in flight', 'hub_binding_changed', (states, evidence) => {
  const target = runtime(params => { evidence.current = { kind: 'ambiguous' }; return idle()(params); }); states.push(target.state);
});
refused('a turn the provider reports as active while local state looks idle', 'hub_import_target_busy', states => {
  const target = runtime(params => ({ thread: { id: params.threadId, cwd: dir, status: { type: 'active' } } })); states.push(target.state);
});
refused('a reply for another thread', 'hub_import_idle_unproven', states => {
  const target = runtime(() => ({ thread: { id: 'other-thread', cwd: dir, status: { type: 'idle' } } })); states.push(target.state);
});
refused('a reply for another workspace', 'hub_import_idle_unproven', states => {
  const target = runtime(params => ({ thread: { id: params.threadId, cwd: path.join(dir, 'elsewhere'), status: { type: 'idle' } } })); states.push(target.state);
});
refused('an unreadable reply', 'hub_import_idle_unproven', states => {
  const target = runtime(() => { throw Error('app-server down'); }); states.push(target.state);
});
refused('a status that is not idle', 'hub_import_idle_unproven', states => {
  const target = runtime(params => ({ thread: { id: params.threadId, cwd: dir, status: { type: 'notLoaded' } } })); states.push(target.state);
});
refused('a turn that starts while the read is in flight', 'hub_import_target_busy', states => {
  const target = runtime(params => { target.session.busy = true; return idle()(params); }); states.push(target.state);
});
refused('an activity revision that changes during the read', 'hub_import_idle_unproven', states => {
  const target = runtime(params => { target.session.threadActivityRevision++; return idle()(params); }); states.push(target.state);
});

test('import is refused when the identity record changes while the read is in flight', async t => {
  const { store, decisions, states, run } = setup(t, { seed: store => store.recordFirst(WORK, 'plain') });
  const target = runtime(params => { store.reclassify(WORK, 1, 'unknown', COMPANY); return idle()(params); });
  states.push(target.state);
  const result = await run();
  assert.equal(result.code, 'hub_identity_changed');
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(WORK).state, 'unknown');
  assert.deepEqual(proofRows(store), []);
});

// O2 (merge of super-notify): after a loss an unrecorded session may have been managed, so its import starts from
// unknown for the company (SP-F4); the operator records nothing before the proof (A8-a). Every row drives the owner
// import handler; the lost rows run after the owner's recorded exit to frozen.
const abortReply = transitionId => ({ transitionId, decision: 'abort' });
function atFirstDecision(store, reply) {
  const seen = {};
  const hub = interlockModule.hubInterlock().hub, decide = hub.decide;
  hub.decide = async (transitionId, ...rest) => {
    if (!('identity' in seen)) Object.assign(seen, { identity: store.identity(WORK), rows: proofRows(store) });
    return reply ? (await decide(transitionId, ...rest), reply(transitionId)) : decide(transitionId, ...rest);
  };
  return seen;
}

test('O2: on an exited lost store a cold or busy import records nothing and asks no Hub', async t => {
  const { store, decisions, states, run } = setup(t, { lost: true });
  assert.equal(store.lostStateExited(COMPANY), true);
  assert.equal((await run()).code, 'hub_import_target_cold');
  const target = runtime(idle()); target.session.busy = true; states.push(target.state);
  assert.equal((await run()).code, 'hub_import_target_busy');
  assert.equal(store.identity(WORK), undefined, 'a refused proof leaves no identity record behind, even after a loss');
  assert.deepEqual(proofRows(store), []);
  assert.equal(decisions.length, 0);
});

test('O2: on an exited lost store a proven import is pending from unknown for the company, with its proof row, before the Hub decides', async t => {
  const { store, decisions, states, run } = setup(t, { lost: true });
  states.push(runtime(idle()).state);
  const seen = atFirstDecision(store);
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([seen.identity.state, seen.identity.priorState, seen.identity.company], ['pending', 'unknown', COMPANY]);
  assert.deepEqual(seen.rows, [[WORK, decisions[0].transitionId, 'codex-thread-idle']]);
  assert.equal(store.identity(WORK).state, 'managed');
});

test('O2: on an exited lost store a Hub abort returns the import to unknown for the company', async t => {
  const { store, states, run } = setup(t, { lost: true });
  states.push(runtime(idle()).state);
  atFirstDecision(store, abortReply);
  const result = await run();
  assert.equal(result.code, 'hub_import_unknown');
  assert.deepEqual([store.identity(WORK).state, store.identity(WORK).company], ['unknown', COMPANY]);
});

test('O2: on an exited lost store an import whose Hub reply was lost and then aborted returns to unknown for the company', async t => {
  const { store, decisions, states, run } = setup(t, { lost: true });
  const target = runtime(idle());
  states.push(target.state);
  const hub = interlockModule.hubInterlock().hub, decide = hub.decide;
  hub.decide = async () => { throw Error('lost reply'); };
  assert.equal((await run()).code, 'hub_import_pending');
  assert.deepEqual([store.identity(WORK).state, store.identity(WORK).priorState], ['pending', 'unknown']);
  hub.decide = async (transitionId, ...rest) => { await decide(transitionId, ...rest); return abortReply(transitionId); };
  states.length = 0;
  const retry = await run();
  assert.equal(retry.code, 'hub_import_unknown');
  assert.equal(target.reads.length, 1, 'the recorded proof is reused');
  assert.deepEqual(decisions.map(each => each.decision), ['abort']);
  assert.deepEqual([store.identity(WORK).state, store.identity(WORK).company], ['unknown', COMPANY]);
});

test('O2: on a store that was never lost a proven import is pending from plain, and a Hub abort returns it to plain', async t => {
  const { store, states, run } = setup(t);
  assert.equal(store.lostState, false);
  states.push(runtime(idle()).state);
  const seen = atFirstDecision(store, abortReply);
  assert.equal((await run()).code, 'hub_import_plain');
  assert.deepEqual([seen.identity.state, seen.identity.priorState], ['pending', 'plain']);
  assert.equal(store.identity(WORK).state, 'plain');
});

test('O2: on an exited lost store an identity recorded during the read refuses the proof and keeps that record', async t => {
  const { store, decisions, states, run } = setup(t, { lost: true });
  states.push(runtime(params => { store.recordFirst(WORK, 'unknown', COMPANY); return idle()(params); }).state);
  assert.equal((await run()).code, 'hub_identity_changed');
  assert.deepEqual([store.identity(WORK).state, store.identity(WORK).version], ['unknown', 1]);
  assert.deepEqual(proofRows(store), []);
  assert.equal(decisions.length, 0);
});

test('O2: on an exited lost store a proof row that cannot be written rolls back the first record and asks no Hub', async t => {
  const { store, decisions, states, run } = setup(t, { lost: true });
  const db = new DatabaseSync(store.file);
  try {
    db.exec(`CREATE TABLE hub_import_proof (identity_key TEXT NOT NULL, transition_id TEXT NOT NULL, proof TEXT NOT NULL,
      recorded_at INTEGER NOT NULL, CHECK (proof = 'never'))`);
  } finally { db.close(); }
  states.push(runtime(idle()).state);
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(store.identity(WORK), undefined);
  assert.equal(decisions.length, 0);
});

// Store authority: an identity version belongs to one ledger. The proof awaits the provider read, so the commit
// compares the store the handler read from, as well as the row version. Each replacement lacks the target row too,
// so the version check alone cannot refuse it.
/** An exact idle read held until `release`; `reading` resolves once it is in flight. */
function heldRead(states) {
  const gate = deferred(), reading = deferred();
  states.push(runtime(async params => { reading.resolve(); await gate.promise; return idle()(params); }).state);
  return { reading: reading.promise, release: gate.resolve };
}
function replaceLedger(store, { file = true, marker = true } = {}) {
  const other = frozenStore();
  if (file) fs.copyFileSync(other.file, store.file);
  if (marker) fs.copyFileSync(`${other.file}.store-id`, `${store.file}.store-id`);
  return other;
}
/** A second handle opened beside a marker naming another store: a new loss, recorded in the same ledger. */
function newLoss(store) {
  fs.writeFileSync(`${store.file}.store-id`, 'replaced-elsewhere\n');
  const handle = new HubInterlockStore(store.file);
  assert.equal(handle.storeId, store.storeId);
  assert.equal(handle.lostStateExited(COMPANY), false);
}
function storeAuthority(label, { lost = false, during, code = 'hub_store_authority_changed' }) {
  test(`O2 store authority: ${label}`, async t => {
    const { store, decisions, states, run } = setup(t, { lost });
    const held = heldRead(states);
    const result = run();
    await held.reading;
    during(store);
    held.release();
    const answer = await result;
    assert.equal(answer.code, code, JSON.stringify(answer));
    assert.equal(decisions.length, 0, 'the Hub is never asked');
    assert.equal(store.identity(WORK), undefined, 'nothing is recorded in the ledger now at the path');
    assert.deepEqual(proofRows(store), []);
  });
}
storeAuthority('a ledger replaced by another initialized store during the read refuses and writes nothing there',
  { during: store => replaceLedger(store) });
storeAuthority('on an exited lost store, a ledger replaced by another initialized store during the read refuses and writes nothing there',
  { lost: true, during: store => replaceLedger(store) });
storeAuthority('a ledger file replaced beneath its own marker during the read refuses',
  { during: store => replaceLedger(store, { marker: false }) });
storeAuthority('a marker rewritten to another store during the read refuses',
  { during: store => { replaceLedger(store, { file: false }); } });
storeAuthority('on an exited lost store, a new loss recorded during the read supersedes the exit and refuses',
  { lost: true, during: newLoss, code: 'hub_identity_unavailable' });
storeAuthority('a store that becomes lost during the read refuses instead of seeding plain',
  { during: newLoss, code: 'hub_identity_unavailable' });
storeAuthority('on an exited lost store, an exit recorded again through another handle during the read refuses',
  { lost: true, during: store => { newLoss(store); new HubInterlockStore(store.file).ownerExitLostState(COMPANY, 'Again', '2026-12-27', 'frozen'); } });
storeAuthority('on a handle opened lost, the same store\'s file from before the loss put back during the read refuses',
  { lost: true, during: store => fs.copyFileSync(store.preLoss, store.file), code: 'hub_identity_unavailable' });

test('O2 store authority: a marker naming another store before the command refuses before any read', async t => {
  const { store, decisions, states, run } = setup(t);
  const target = runtime(idle()); states.push(target.state);
  fs.writeFileSync(`${store.file}.store-id`, 'another-store\n');
  assert.equal((await run()).code, 'hub_store_authority_changed');
  assert.equal(target.reads.length, 0, 'no provider read is made for a ledger that is not this store');
  assert.equal(decisions.length, 0);
});

test('O2 store authority: a ledger file replaced beneath its own marker before the command refuses before any read and writes nothing there', async t => {
  const { store, decisions, states, run } = setup(t);
  const target = runtime(idle()); states.push(target.state);
  replaceLedger(store, { marker: false });
  assert.equal((await run()).code, 'hub_store_authority_changed');
  assert.equal(target.reads.length, 0, 'no provider read is made for a ledger that is not this store');
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(WORK), undefined, 'nothing is recorded in the ledger now at the path');
  assert.deepEqual(proofRows(store), []);
});

test('O2 store authority: a loss recorded through another handle tells the owner to record an exit, after which the import starts from unknown', async t => {
  const { store, decisions, states, run, operator } = setup(t);
  const target = runtime(idle()); states.push(target.state);
  newLoss(store);
  const refused = await run();
  assert.equal(refused.code, 'hub_identity_unavailable');
  assert.match(refused.cause, /records a store loss/);
  assert.match(refused.cause, /exit-lost-state/);
  assert.equal(target.reads.length, 0);
  assert.equal(store.identity(WORK), undefined);
  const exit = await operator(JSON.stringify({ type: 's3aPilot', action: 'exit-lost-state', to: 'frozen', quote: 'Lost elsewhere', quoteDate: '2026-12-27', ownerKey }));
  assert.equal(exit.ok, true, JSON.stringify(exit));
  const seen = atFirstDecision(store);
  assert.equal((await run()).ok, true);
  assert.deepEqual([seen.identity.priorState, seen.identity.company], ['unknown', COMPANY]);
  assert.equal(decisions.length, 1);
});

// Every later identity write of the import carries the authority taken at the handler's read: the proof backfill of
// a pending import written by a build without proofs, and the apply of the Hub's reply. Each fixture keeps the pending
// row: a copy of the ledger under another store ID, and a new loss recorded in the same ledger.
function copyWithNewStoreId(store) {
  const copy = path.join(dir, `copy-${++files}.sqlite`);
  fs.copyFileSync(store.file, copy);
  const id = crypto.randomUUID();
  const db = new DatabaseSync(copy);
  try { db.prepare('UPDATE hub_meta SET store_id=? WHERE id=1').run(id); } finally { db.close(); }
  fs.copyFileSync(copy, store.file);
  fs.writeFileSync(`${store.file}.store-id`, id + '\n');
}
const pendingOf = store => { const row = store.identity(WORK); return row && [row.state, row.transitionId, row.version, row.priorState]; };
/** The Hub's reply held after the Hub recorded it: `asked` resolves then, `release` delivers it. */
function heldDecision() {
  const gate = deferred(), asked = deferred();
  const hub = interlockModule.hubInterlock().hub, decide = hub.decide;
  hub.decide = async (...args) => { const reply = await decide(...args); asked.resolve(); await gate.promise; return reply; };
  return { asked: asked.promise, release: gate.resolve };
}
/** A loss followed by the owner's exit, both through another handle: a valid authority, but not the one read. */
function lossAndExit(store) {
  newLoss(store);
  new HubInterlockStore(store.file).ownerExitLostState(COMPANY, 'Exit through another handle', '2026-12-28', 'frozen');
}
const laterWrites = [
  ['a copy of the ledger under another store ID', copyWithNewStoreId, 'hub_store_authority_changed'],
  ['a new loss recorded through another handle', newLoss, 'hub_identity_unavailable'],
  ['a loss, then a new exit, through another handle', lossAndExit, 'hub_store_authority_changed'],
];
/** The pending import is named in the refusal's status: the Hub may hold its decision (M3). */
const statusNamesPending = answer => assert.ok(answer.status?.bindings?.some(each => each.sessionId === WORK && each.state === 'pending'),
  JSON.stringify(answer));
for (const [label, during, code] of laterWrites) {
  test(`O2 store authority: on an exited lost store, ${label} during the read of a proofless pending import refuses the backfill`, async t => {
    const transitionId = crypto.randomUUID();
    const { store, decisions, states, run } = setup(t, { lost: true, seed: store => {
      store.recordFirst(WORK, 'plain');
      store.beginTransition(WORK, 'import', transitionId, COMPANY);
    } });
    const before = pendingOf(store);
    assert.equal(before[1], transitionId);
    const held = heldRead(states);
    const result = run();
    await held.reading;
    during(store);
    held.release();
    assert.equal((await result).code, code);
    assert.deepEqual(pendingOf(store), before, 'the pending row is unchanged');
    assert.deepEqual(proofRows(store), [], 'no proof row');
    assert.equal(decisions.length, 0, 'the Hub is never asked');
  });

  test(`O2 store authority: on an exited lost store, ${label} while the Hub's commit is in flight is not applied`, async t => {
    const { store, decisions, states, run } = setup(t, { lost: true });
    states.push(runtime(idle()).state);
    const held = heldDecision();
    const result = run();
    await held.asked;
    const before = pendingOf(store);
    assert.deepEqual([before[0], before[3]], ['pending', 'unknown']);
    during(store);
    held.release();
    const answer = await result;
    assert.equal(answer.code, code);
    statusNamesPending(answer);
    assert.deepEqual(pendingOf(store), before, 'the reply is not applied');
    assert.equal(decisions.length, 1);
  });

  test(`O2 store authority: on an exited lost store, ${label} while the replayed abort of a lost reply is in flight is not applied`, async t => {
    const { store, decisions, states, run } = setup(t, { lost: true });
    const target = runtime(idle()); states.push(target.state);
    const hub = interlockModule.hubInterlock().hub, decide = hub.decide;
    hub.decide = async () => { throw Error('lost reply'); };
    assert.equal((await run()).code, 'hub_import_pending');
    hub.decide = decide;
    const before = pendingOf(store);
    const held = heldDecision();
    const result = run();
    await held.asked;
    during(store);
    held.release();
    const answer = await result;
    assert.equal(answer.code, code);
    statusNamesPending(answer);
    assert.deepEqual(pendingOf(store), before, 'the reply is not applied');
    assert.equal(target.reads.length, 1, 'the recorded proof is reused');
    assert.deepEqual(decisions.map(each => each.decision), ['abort']);
  });
}

/** What a daemon restart does to the ledger: a new handle on the same path. */
function restart(store) {
  const reopened = new HubInterlockStore(store.file);
  const hub = interlockModule.hubInterlock().hub;
  interlockModule.installHubInterlockForTest(new interlockModule.HubInterlock({ store: reopened, hub, evidenceOf: () => ({ kind: 'company', company: COMPANY }) }));
  return reopened;
}
function loseReply() {
  const hub = interlockModule.hubInterlock().hub, decide = hub.decide;
  hub.decide = async () => { throw Error('lost reply'); };
  return () => { hub.decide = decide; };
}

// A proof counts under the authority it was recorded under: after another loss and another owner exit the retry
// proves the session idle again, and a cold target cannot (supervisor decision 1, 2026-12-28).
test('O2 store authority: a proof recorded under one owner exit is not reused under the next: a cold retry is refused, a warm one proves again', async t => {
  const { store, decisions, states, run, exit } = setup(t, { lost: true });
  const target = runtime(idle()); states.push(target.state);
  const restore = loseReply();
  assert.equal((await run()).code, 'hub_import_pending');
  restore();
  const before = pendingOf(store);
  assert.deepEqual([before[0], before[3]], ['pending', 'unknown']);
  newLoss(store);
  assert.equal((await exit('frozen')).ok, true);
  states.length = 0;
  assert.equal((await run()).code, 'hub_import_target_cold');
  assert.deepEqual(pendingOf(store), before, 'the pending row is unchanged');
  assert.equal(decisions.length, 0, 'no reconcile on the proof of the earlier exit');
  states.push(target.state);
  const done = await run();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(target.reads.length, 2, 'a fresh proof under the current exit');
  assert.deepEqual(decisions.map(each => each.decision), ['abort']);
  assert.deepEqual(proofRows(store), [[WORK, before[1], 'codex-thread-idle']]);
  assert.equal(store.identity(WORK).state, 'managed');
});

// Reconcile checks the authority and the pending transition again immediately before it asks the Hub (decision 2).
// The seam is the handoff from the proof backfill to reconcile.
function atReconcile(during) {
  const interlock = interlockModule.hubInterlock(), reconcile = interlock.reconcile.bind(interlock);
  interlock.reconcile = async (...args) => { during(); return reconcile(...args); };
}
for (const [label, during, code] of [
  ['the pending transition changed', (store, old) => {
    store.resolveTransition(WORK, old, 'abort');
    store.beginTransition(WORK, 'import', crypto.randomUUID(), COMPANY);
  }, 'hub_identity_changed'],
  ['the authority changed with the transition kept', store => lossAndExit(store), 'hub_store_authority_changed'],
]) {
  test(`O2 store authority: after the proof backfill, ${label} before reconcile asks no Hub`, async t => {
    const old = crypto.randomUUID();
    const { store, decisions, states, run } = setup(t, { lost: true, seed: store => {
      store.recordFirst(WORK, 'plain');
      store.beginTransition(WORK, 'import', old, COMPANY);
    } });
    states.push(runtime(idle()).state);
    atReconcile(() => during(store, old));
    const answer = await run();
    assert.equal(answer.code, code);
    if (code === 'hub_store_authority_changed') assert.match(answer.cause, /changed while the import ran/);
    assert.equal(decisions.length, 0, 'no Hub call');
  });
}

test('O2 store authority: a proof row from a build before the authority columns is not reused: a cold retry is refused, a warm one proves again', async t => {
  const old = crypto.randomUUID();
  const { store, decisions, states, run } = setup(t, { seed: store => {
    store.recordFirst(WORK, 'plain');
    store.beginTransition(WORK, 'import', old, COMPANY);
    const db = new DatabaseSync(store.file);
    try {
      db.exec(`CREATE TABLE hub_import_proof (identity_key TEXT NOT NULL, transition_id TEXT NOT NULL, proof TEXT NOT NULL
        CHECK (proof IN ('codex-thread-idle','local-idle')), recorded_at INTEGER NOT NULL, PRIMARY KEY (identity_key, transition_id))`);
      db.prepare('INSERT INTO hub_import_proof VALUES (?,?,?,?)').run(WORK, old, 'codex-thread-idle', Date.now());
    } finally { db.close(); }
  } });
  assert.equal((await run()).code, 'hub_import_target_cold');
  assert.equal(decisions.length, 0);
  const target = runtime(idle()); states.push(target.state);
  const done = await run();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(target.reads.length, 1);
  assert.deepEqual(proofRows(store), [[WORK, old, 'codex-thread-idle']], 'the row is replaced, not duplicated');
  assert.deepEqual(decisions.map(each => [each.transitionId, each.decision]), [[old, 'abort']]);
});

// A daemon start leaves no runtime attached, and a pending identity refuses the input that would attach one, so after
// it no import can be proven (Fable B1 of round 3). R4 ends at that refusal and continues with the settlement.
test('O2 store authority: R4 (K2), a commit refused beside a copy under another store ID needs a daemon restart; after it no target is warm, and settle-import settles the import once the Hub is in shadow', async t => {
  const ctx = setup(t);
  const { decisions, states, run, mode } = ctx;
  const target = runtime(idle()); states.push(target.state);
  const held = heldDecision();
  const result = run();
  await held.asked;
  copyWithNewStoreId(ctx.store);
  held.release();
  const answer = await result;
  assert.equal(answer.code, 'hub_store_authority_changed');
  assert.match(answer.cause, /restart the daemon/);
  assert.match(answer.cause, /settle-import/);
  const again = await run();
  assert.equal(again.code, 'hub_store_authority_changed', 'this handle refuses every later import');
  assert.match(again.cause, /restart the daemon/);
  assert.equal(target.reads.length, 1, 'before any read');
  mode.shadow = true;
  assert.equal((await settle(ctx)).code, 'hub_store_authority_changed', 'and settles nothing on the other ledger');
  mode.shadow = false;
  const store = daemonRestart(ctx);
  assert.equal(store.lostState, false);
  const before = pendingOf(store);
  assert.equal(before[0], 'pending');
  assert.equal((await run()).code, 'hub_import_target_cold', 'the recorded proof belongs to the old store ID');
  const reopened = coldRuntime(); states.push(reopened.state);
  assert.equal(await sendThrough(reopened.session), 'hub_identity_pending', 'input to a pending identity is refused');
  assert.equal(reopened.reads.length, 0);
  assert.equal((await run()).code, 'hub_import_target_cold');
  assert.equal((await ctx.ask('legacy')).code, 'hub_pilot_bindings_remaining');
  assert.deepEqual(pick(await settle(ctx)), { ok: false, code: 'hub_shadow_required', hubReply: 'pilot' });
  assert.deepEqual(pendingOf(store), before);
  mode.shadow = true;
  const settled = await settle(ctx);
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(store.identity(WORK).state, 'plain');
  assert.deepEqual(settlements(store), [[WORK, before[1], 'pending', 'plain', 'plain']]);
  assert.equal(decisions.length, 1, 'the Hub holds the commit of the first command and is not asked again');
  await walkToLegacy(ctx);
});

test('O2 store authority: G1, on a handle opened lost whose ledger no longer records the loss, the refusal names a restart and exit-lost-state does not apply', async t => {
  const { store, states, run, exit } = setup(t, { lost: true });
  const held = heldRead(states);
  const result = run();
  await held.reading;
  fs.copyFileSync(store.preLoss, store.file);
  held.release();
  const answer = await result;
  assert.equal(answer.code, 'hub_identity_unavailable');
  assert.match(answer.cause, /restart the daemon/);
  assert.equal((await exit('frozen')).code, 'hub_lost_state_not_set');
  assert.equal((await run()).code, 'hub_identity_unavailable');
});

// The written recovery order (runbook Step 8.7), from the states a refused apply and a lost store leave behind.
test('O2 recovery order: R1, a pending import left by a refused apply is settled with the Hub in pilot, not in shadow', async t => {
  const { store, decisions, states, run, ask, exit, mode } = setup(t, { lost: true });
  const target = runtime(idle()); states.push(target.state);
  const held = heldDecision();
  const result = run();
  await held.asked;
  newLoss(store);
  held.release();
  const answer = await result;
  assert.equal(answer.code, 'hub_identity_unavailable');
  assert.match(answer.cause, /exit-lost-state, then import/);
  const before = pendingOf(store);
  mode.shadow = true;
  const steps = {
    exitLegacy: (await exit('legacy')).code,
    exitFrozen: (await exit('frozen')).ok,
    legacy: (await ask('legacy')).code,
    release: (await ask('release', { sessionId: WORK })).code,
    importInShadow: (await run()).code,
  };
  assert.deepEqual(steps, { exitLegacy: 'hub_pilot_bindings_remaining', exitFrozen: true, legacy: 'hub_pilot_bindings_remaining',
    release: 'hub_transition_invalid_state', importInShadow: 'hub_import_pending' });
  assert.deepEqual([pendingOf(store)[0], pendingOf(store)[1]], [before[0], before[1]], 'the same pending import after every step');
  mode.shadow = false;
  const done = await run();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(target.reads.length, 2, 'one fresh proof after the new exit');
  assert.deepEqual(decisions.map(each => each.decision), ['commit', 'abort']);
  assert.equal(store.identity(WORK).state, 'managed');
});

test('O2 recovery order: R5, on a lost store that kept managed bindings each binding is released between the frozen exit and legacy', async t => {
  const { store, ask, exit, mode } = setup(t, { lost: 'open', seed: store => {
    const old = crypto.randomUUID();
    store.recordFirst(WORK, 'plain');
    store.beginTransition(WORK, 'import', old, COMPANY);
    store.resolveTransition(WORK, old, 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'edit', node: WORK_NODE });
  } });
  assert.equal(store.identity(WORK).state, 'managed');
  mode.shadow = true;
  const steps = {
    beforeExit: (await ask('legacy')).code,
    exitLegacy: (await exit('legacy')).code,
    exitFrozen: (await exit('frozen')).ok,
    legacy: (await ask('legacy')).code,
    releaseWork: (await ask('release', { sessionId: WORK })).identity?.state,
    releaseSuper: (await ask('release', { sessionId: SUPER })).identity?.state,
    legacyAfter: (await ask('legacy')).status?.mode,
  };
  assert.deepEqual(steps, { beforeExit: 'hub_identity_unavailable', exitLegacy: 'hub_pilot_bindings_remaining', exitFrozen: true,
    legacy: 'hub_pilot_bindings_remaining', releaseWork: 'plain', releaseSuper: 'plain', legacyAfter: 'legacy' });
});

// --- A way out after a daemon start (A8-a merge fix 4, supervisor decisions of 2026-12-28) ------------------------
// A daemon start is modelled as a new handle on the ledger at the path, a new interlock on it and an empty runtime
// list; warming a target is attempted through the provider's own `send`. `settle-import` returns a pending import to
// its prior identity state on the Hub's own `pilot_mode_off`; every other Hub answer refuses.
const SETTLE_QUOTE = 'The import cannot be proven after the restart; return it to its prior state';
function settle(ctx, id = WORK) {
  return ctx.ask('settle-import', { sessionId: id, quote: SETTLE_QUOTE, quoteDate: '2026-12-28' });
}
function pick(answer) { return { ok: answer.ok, code: answer.code, hubReply: answer.hubReply }; }
/** Audit rows: [session, transition, previous state, its prior state, resulting state]. */
function settlements(store) {
  const db = new DatabaseSync(store.file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_import_settlement'").get()) return [];
    return db.prepare('SELECT identity_key, transition_id, previous_state, resulting_state, quote, quote_date FROM hub_import_settlement').all()
      .map(row => {
        assert.deepEqual([row.quote, row.quote_date], [SETTLE_QUOTE, '2026-12-28']);
        const previous = JSON.parse(row.previous_state);
        return [row.identity_key, row.transition_id, previous.state, previous.priorState, row.resulting_state];
      });
  } finally { db.close(); }
}
function daemonRestart(ctx, { loss = false } = {}) {
  if (loss) fs.writeFileSync(`${ctx.store.file}.store-id`, 'replaced-while-down\n');
  const reopened = restart(ctx.store);
  ctx.states.length = 0;
  ctx.store = reopened;
  return reopened;
}
/** The conversation opened in a panel of the new daemon: a runtime that has run no turn here, so no thread. */
function coldRuntime() {
  const cold = runtime(idle());
  cold.session.threadId = undefined;
  return cold;
}
/** One owner send through the provider's own entry: 'sent' or the refusal code. */
function sendThrough(session) {
  return session.send({ text: 'Warm up', mode: 'edit' }).then(() => 'sent', error => error.code ?? error.message);
}
/** The written order after the settlement: release the managed Codex super if any, then legacy with the Hub in shadow. */
async function walkToLegacy(ctx, { codexSuper = true } = {}) {
  ctx.mode.shadow = true;
  if (codexSuper) assert.equal((await ctx.ask('release', { sessionId: SUPER })).identity?.state, 'plain');
  const legacy = await ctx.ask('legacy');
  assert.equal(legacy.status?.mode, 'legacy', JSON.stringify(legacy));
  assert.deepEqual(legacy.status.bindings, []);
}
const pendingOfId = (store, id) => { const row = store.identity(id); return row && [row.state, row.transitionId, row.version, row.priorState]; };
function liveExit(store) {
  const db = new DatabaseSync(store.file, { readOnly: true });
  try { return db.prepare('SELECT id FROM hub_lost_state_exit WHERE company=? AND superseded=0').get(COMPANY)?.id; } finally { db.close(); }
}
// Every Hub answer to the pilot projection but `pilot_mode_off`: [label, answer, code, hubReply]. `null` serves it.
const NOT_SHADOW = [
  ['Hub in pilot', null, 'hub_shadow_required', 'pilot'],
  ['Hub off or an old build', () => { throw new HubRefusal('unknown_method', 'Unknown method'); }, 'hub_shadow_unverified', 'unknown_method'],
  ['Hub unreachable', () => { throw new interlockModule.HubUnavailable(); }, 'hub_shadow_unverified', 'no_answer'],
  ['another refusal', () => { throw new HubRefusal('invalid_arguments', 'Invalid arguments'); }, 'hub_shadow_unverified', 'invalid_arguments'],
];

// Codex important of round 4: the fresh import checks the authority and its pending row before its first Hub call.
function atDecide(during) {
  const interlock = interlockModule.hubInterlock(), decide = interlock.decideTransition.bind(interlock);
  interlock.decideTransition = async (...args) => { during(); return decide(...args); };
}
for (const [label, during, code] of laterWrites) {
  test(`O2 store authority: on an exited lost store, ${label} after the fresh import's compare-and-set asks no Hub`, async t => {
    const { store, decisions, states, run } = setup(t, { lost: true });
    states.push(runtime(idle()).state);
    atDecide(() => during(store));
    const answer = await run();
    assert.equal(answer.code, code);
    statusNamesPending(answer);
    assert.equal(pendingOf(store)[0], 'pending', 'the compare-and-set stands');
    assert.equal(decisions.length, 0, 'no Hub request');
  });
}
test('O2 store authority: reconcile asks the Hub about the pending transition it checked, not about one read after the check', async t => {
  const old = crypto.randomUUID();
  const { store, decisions, states, run } = setup(t, { lost: true, seed: store => {
    store.recordFirst(WORK, 'plain');
    store.beginTransition(WORK, 'import', old, COMPANY);
  } });
  states.push(runtime(idle()).state);
  let replaced;
  const check = store.checkImportBeforeHub.bind(store);
  // Another writer right after the check (only another process could be there): the transition is replaced.
  store.checkImportBeforeHub = (...args) => {
    const checked = check(...args);
    store.resolveTransition(WORK, old, 'abort');
    replaced = crypto.randomUUID();
    store.beginTransition(WORK, 'import', replaced, COMPANY);
    return checked;
  };
  const answer = await run();
  assert.deepEqual(decisions.map(each => [each.transitionId, each.decision]), [[old, 'abort']], 'only the checked transition reaches the Hub');
  assert.equal(answer.code, 'hub_transition_mismatch');
  assert.equal(pendingOf(store)[1], replaced, 'the replacing transition is untouched');
});

for (const lost of [false, true]) {
  test(`O2 way out: C1 (${lost ? 'exited lost store' : 'store never lost'}), a plain daemon restart keeps the authority, so the recorded proof is reused with no target attached`, async t => {
    const ctx = setup(t, { lost });
    const target = runtime(idle()); ctx.states.push(target.state);
    const restore = loseReply();
    assert.equal((await ctx.run()).code, 'hub_import_pending');
    restore();
    const store = daemonRestart(ctx);
    assert.equal(store.lostState, lost);
    const done = await ctx.run();
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(target.reads.length, 1, 'no read after the restart');
    assert.deepEqual(ctx.decisions.map(each => each.decision), ['abort']);
    assert.equal(store.identity(WORK).state, 'managed');
  });
}

for (const lost of [false, true]) {
  test(`O2 way out: K1 (${lost ? 'second loss on an exited lost store' : 'first loss of a healthy store'}), a pending import kept across a daemon start that found a loss is settled with settle-import once the Hub is in shadow`, async t => {
    const ctx = setup(t, { lost });
    const first = runtime(idle()); ctx.states.push(first.state);
    const restore = loseReply();
    assert.equal((await ctx.run()).code, 'hub_import_pending');
    restore();
    const before = pendingOf(ctx.store);
    const prior = lost ? 'unknown' : 'plain';
    assert.equal(before[3], prior);

    const store = daemonRestart(ctx, { loss: true });
    assert.equal(store.lostState, true);
    assert.equal((await ctx.run()).code, 'hub_identity_unavailable');
    ctx.mode.shadow = true;
    assert.equal((await settle(ctx)).code, 'hub_identity_unavailable', 'no settlement before the exit');
    ctx.mode.shadow = false;
    assert.equal((await ctx.exit('frozen')).ok, true);
    // The fresh-proof rule of 14cafa8 stands: no import can be proven here.
    assert.equal((await ctx.run()).code, 'hub_import_target_cold');
    const reopened = coldRuntime(); ctx.states.push(reopened.state);
    assert.equal(await sendThrough(reopened.session), 'hub_identity_pending');
    assert.equal(reopened.session.threadId, undefined, 'no thread was attached');
    assert.equal(reopened.reads.length, 0, 'nothing reached the provider');
    assert.equal((await ctx.run()).code, 'hub_import_target_cold');
    assert.equal((await ctx.ask('release', { sessionId: WORK })).code, 'hub_transition_invalid_state');
    assert.equal((await ctx.ask('legacy')).code, 'hub_pilot_bindings_remaining');
    for (const [label, answer, code, hubReply] of NOT_SHADOW) {
      ctx.mode.projection = answer;
      assert.deepEqual(pick(await settle(ctx)), { ok: false, code, hubReply }, label);
    }
    ctx.mode.projection = undefined;
    assert.deepEqual(pendingOf(store), before, 'every refusal leaves the pending import');
    assert.deepEqual(settlements(store), []);

    ctx.mode.shadow = true;
    const settled = await settle(ctx);
    assert.equal(settled.ok, true, JSON.stringify(settled));
    const after = store.identity(WORK);
    // A prior `unknown` comes back as `unknown` for the company: its turns stay refused (SP-A6d).
    assert.deepEqual([after.state, after.company, after.transitionId], [prior, lost ? COMPANY : undefined, undefined]);
    assert.deepEqual(settlements(store), [[WORK, before[1], 'pending', prior, prior]]);
    assert.equal((await settle(ctx)).code, 'hub_import_not_pending', 'a settled import is not settled twice');
    assert.equal(ctx.decisions.length, 0, 'the Hub is never asked to decide');
    assert.equal(first.reads.length, 1);
    await walkToLegacy(ctx);
    const reopenedStore = new HubInterlockStore(store.file);
    assert.deepEqual(settlements(reopenedStore).length, 1, 'the audit survives a reopen');
  });
}

/** A Claude super whose turn ended with a result and whose process closed: provable with the acknowledgement. */
async function provenClaude(t, fakes) {
  interlockModule.installHubInterlockForTest(undefined);
  useFakeSpawn(t, fakes);
  const entry = claudeState();
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  assert.equal(fakes[0].writes.length, 1);
  fakes[0].emit(claudeResult);
  await entry.session.stop();
  closeFake(fakes[0]);
  return entry;
}

test('O2 way out: W1, the Claude super still attached in this daemon is proven again after a loss and a new exit, and only with the acknowledgement', async t => {
  const entry = await provenClaude(t, [fakeClaude()]);
  const ctx = setup(t, { id: CLAUDE, claudeSuper: true });
  ctx.states.push(entry.state);
  const restore = loseReply();
  assert.equal((await ctx.run({ acknowledgeLocalIdle: true })).code, 'hub_import_pending');
  restore();
  const before = pendingOfId(ctx.store, CLAUDE);
  assert.equal(ctx.store.importProof(CLAUDE, before[1]).authority.exitId, undefined);
  lossAndExit(ctx.store);
  const withoutAck = await ctx.run();
  assert.equal(withoutAck.code, 'hub_import_provider_unproven', 'the retry is a new proof and needs the acknowledgement again');
  assert.deepEqual(pendingOfId(ctx.store, CLAUDE), before);
  assert.equal(ctx.decisions.length, 0);
  const done = await ctx.run({ acknowledgeLocalIdle: true });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(ctx.store.importProof(CLAUDE, before[1]).authority.exitId, liveExit(ctx.store), 'the row carries the new exit');
  assert.equal(ctx.store.identity(CLAUDE).state, 'managed');
});

test('O2 way out: K3, the Claude super after a daemon start that found the loss cannot be proven, and settle-import settles it', async t => {
  const first = fakeClaude(), second = fakeClaude();
  const entry = await provenClaude(t, [first, second]);
  const ctx = setup(t, { id: CLAUDE, claudeSuper: true });
  ctx.states.push(entry.state);
  const restore = loseReply();
  assert.equal((await ctx.run({ acknowledgeLocalIdle: true })).code, 'hub_import_pending');
  restore();
  const before = pendingOfId(ctx.store, CLAUDE);
  const store = daemonRestart(ctx, { loss: true });
  assert.equal((await ctx.exit('frozen')).ok, true);
  const reopened = claudeState();
  ctx.states.push(reopened.state);
  assert.equal((await ctx.run({ acknowledgeLocalIdle: true })).code, 'hub_import_provider_unproven');
  assert.equal(await sendThrough(reopened.session), 'hub_identity_pending');
  assert.equal(second.writes.length, 0, 'nothing was written to a CLI');
  assert.equal((await ctx.run({ acknowledgeLocalIdle: true })).code, 'hub_import_provider_unproven');
  assert.deepEqual(pick(await settle(ctx, CLAUDE)), { ok: false, code: 'hub_shadow_required', hubReply: 'pilot' });
  assert.deepEqual(pendingOfId(store, CLAUDE), before);
  ctx.mode.shadow = true;
  const settled = await settle(ctx, CLAUDE);
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(store.identity(CLAUDE).state, 'plain');
  assert.deepEqual(settlements(store), [[CLAUDE, before[1], 'pending', 'plain', 'plain']]);
  assert.equal(ctx.decisions.length, 0);
  await walkToLegacy(ctx, { codexSuper: false });
});

test('O2 way out: K2 for the Claude super, a commit refused beside a copy under another store ID, then the prescribed restart: settle-import settles it', async t => {
  const first = fakeClaude(), second = fakeClaude();
  const entry = await provenClaude(t, [first, second]);
  const ctx = setup(t, { id: CLAUDE, claudeSuper: true });
  ctx.states.push(entry.state);
  const held = heldDecision();
  const result = ctx.run({ acknowledgeLocalIdle: true });
  await held.asked;
  copyWithNewStoreId(ctx.store);
  held.release();
  const answer = await result;
  assert.equal(answer.code, 'hub_store_authority_changed');
  assert.match(answer.cause, /settle-import/);
  const store = daemonRestart(ctx);
  assert.equal(store.lostState, false);
  const before = pendingOfId(store, CLAUDE);
  assert.equal(before[0], 'pending');
  const reopened = claudeState();
  ctx.states.push(reopened.state);
  assert.equal((await ctx.run({ acknowledgeLocalIdle: true })).code, 'hub_import_provider_unproven');
  assert.equal(await sendThrough(reopened.session), 'hub_identity_pending');
  assert.equal(second.writes.length, 0);
  assert.deepEqual(pick(await settle(ctx, CLAUDE)), { ok: false, code: 'hub_shadow_required', hubReply: 'pilot' });
  ctx.mode.shadow = true;
  const settled = await settle(ctx, CLAUDE);
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(store.identity(CLAUDE).state, 'plain');
  assert.equal(ctx.decisions.length, 1, 'only the commit of the first command');
  await walkToLegacy(ctx, { codexSuper: false });
});

/** One owner send as the providers make it: the route, then the frame veto (local path) or the admission. */
async function ownerSend(lock, id) {
  const state = createSessionState(dir);
  state.sessionId = id;
  const input = { text: 'Hello', mode: 'edit' };
  lock.tagPrincipal(input, 'owner-ui');
  let route;
  try { route = lock.route(state, input, { active: false, activeTurn: () => undefined }); }
  catch (error) { return { written: false, at: 'route', code: error.code ?? error.message }; }
  if (route.local) {
    try { route.veto(); return { written: true, at: 'local' }; }
    catch (error) { return { written: false, at: 'frame', code: error.code ?? error.message }; }
  }
  try { await route.admit(); return { written: true, at: 'managed' }; }
  catch (error) { return { written: false, at: 'admission', code: error.code ?? error.message }; }
}
test('O2 way out: K4, while that pending import is left the company stays frozen and refuses every member; settle-import lets it leave frozen', async t => {
  const ctx = setup(t);
  ctx.states.push(runtime(idle()).state);
  const restore = loseReply();
  assert.equal((await ctx.run()).code, 'hub_import_pending');
  restore();
  const store = daemonRestart(ctx, { loss: true });
  assert.equal((await ctx.exit('frozen')).ok, true);
  assert.equal((await ctx.run()).code, 'hub_import_target_cold');
  assert.equal((await ctx.ask('legacy')).code, 'hub_pilot_bindings_remaining');
  assert.equal((await ctx.ask('hub')).code, 'hub_pilot_bindings_incomplete');
  assert.equal(store.companyMode(COMPANY).mode, 'frozen');
  const hub = { decide: async () => assert.fail('no transition expected'), prepareAdmission: async () => assert.fail('no admission expected'),
    admit: async () => assert.fail('no admission expected'), report: async () => {} };
  const lock = new interlockModule.HubInterlock({ store, hub, pilotCompany: COMPANY, evidenceOf: () => ({ kind: 'company', company: COMPANY }) });
  const sends = { pending: await ownerSend(lock, WORK), managedSuper: await ownerSend(lock, SUPER), memberWithNoRecord: await ownerSend(lock, 'codex:member9') };
  for (const each of Object.values(sends)) assert.equal(each.written, false, JSON.stringify(sends));
  assert.equal(sends.pending.code, 'hub_identity_pending');
  ctx.mode.shadow = true;
  assert.equal((await settle(ctx)).ok, true);
  await walkToLegacy(ctx);
  assert.equal(store.companyMode(COMPANY).mode, 'legacy');
});

test('O2 way out: K2b, after the refusal that names a restart, this daemon\'s own ledger and marker put back with no restart: the recorded proof counts again', async t => {
  const ctx = setup(t);
  const first = runtime(idle()); ctx.states.push(first.state);
  const held = heldDecision();
  const result = ctx.run();
  await held.asked;
  const own = path.join(dir, `own-${++files}.sqlite`);
  fs.copyFileSync(ctx.store.file, own);
  const ownMarker = fs.readFileSync(`${ctx.store.file}.store-id`, 'utf8');
  copyWithNewStoreId(ctx.store);
  held.release();
  assert.equal((await result).code, 'hub_store_authority_changed');
  assert.equal((await ctx.run()).code, 'hub_store_authority_changed', 'this handle refuses while the other ledger is at the path');
  fs.copyFileSync(own, ctx.store.file);
  fs.writeFileSync(`${ctx.store.file}.store-id`, ownMarker);
  ctx.states.length = 0;
  const done = await ctx.run();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(first.reads.length, 1, 'no second read');
  assert.deepEqual(ctx.decisions.map(each => each.decision), ['commit', 'abort']);
  assert.equal(ctx.store.identity(WORK).state, 'managed');
});

test('O2 way out: settle-import refuses what is not a pending import of the company, bad input, and a row replaced while the Hub is asked', async t => {
  const old = crypto.randomUUID();
  const ctx = setup(t, { seed: store => {
    store.recordFirst(WORK, 'plain');
    store.beginTransition(WORK, 'import', old, COMPANY);
  } });
  const { store, mode } = ctx;
  mode.shadow = true;
  const ask = fields => ctx.ask('settle-import', { quote: SETTLE_QUOTE, quoteDate: '2026-12-28', ...fields });
  assert.equal((await ask({ sessionId: SUPER })).code, 'hub_import_not_pending', 'a managed identity');
  assert.equal((await ask({ sessionId: 'codex:never-seen' })).code, 'hub_import_not_pending');
  assert.equal((await ask({ sessionId: 'not a session' })).code, 'hub_pilot_invalid_request');
  assert.equal((await ask({ sessionId: WORK, quote: '  ' })).code, 'detached_settle_quote_required');
  assert.equal((await ask({ sessionId: WORK, quote: 'say "no"' })).code, 'detached_settle_quote_invalid');
  assert.equal((await ask({ sessionId: WORK, quoteDate: '2026-02-30' })).code, 'detached_settle_bad_date');
  assert.equal(pendingOf(store)[1], old);
  let replaced;
  mode.projection = async () => {
    store.resolveTransition(WORK, old, 'abort');
    replaced = crypto.randomUUID();
    store.beginTransition(WORK, 'import', replaced, COMPANY);
    throw new HubRefusal('pilot_mode_off', 'pilot_mode_off');
  };
  assert.equal((await ask({ sessionId: WORK })).code, 'hub_identity_changed');
  assert.equal(pendingOf(store)[1], replaced, 'the replacing import is untouched');
  assert.deepEqual(settlements(store), []);
});

// --- Settlement restores the prior scope (A8-a merge fix 5, supervisor decisions of 2026-12-28) ---------------------
/** An owner send from the UI as the providers route it, through an interlock whose graph evidence the row controls. */
function evidenceLock(store, evidence) {
  const lock = new interlockModule.HubInterlock({ store, pilotCompany: COMPANY, evidenceOf: () => evidence.current });
  const state = runtime(idle()).state;
  const route = () => {
    const input = { text: 'Review the document', mode: 'edit' };
    lock.tagPrincipal(input, 'owner-ui');
    return lock.route(state, input, {});
  };
  return { lock, state, route };
}
test('O2 settlement scope: an unscoped unknown imported and settled stays unscoped, so the next hub mode gives it no local owner route', async t => {
  const ctx = setup(t);
  const evidence = { current: { kind: 'ambiguous' } };
  const { lock, state, route } = evidenceLock(ctx.store, evidence);
  const original = lock.classify(WORK);
  assert.deepEqual([original.state, original.company], ['unknown', undefined]);
  evidence.current = { kind: 'company', company: COMPANY };
  ctx.store.setCompanyMode(COMPANY, 'hub', 3);
  assert.equal(route().local, false, 'the original unknown is fenced even with current company evidence');
  ctx.store.setCompanyMode(COMPANY, 'frozen', 4);
  ctx.states.push(state);
  const restore = loseReply();
  try { assert.equal((await ctx.run()).code, 'hub_import_pending'); } finally { restore(); }
  ctx.mode.shadow = true;
  assert.equal((await settle(ctx)).ok, true);
  const settled = ctx.store.identity(WORK);
  assert.deepEqual([settled.state, settled.company, settled.priorState], ['unknown', undefined, undefined]);
  // The next window, another team: its managed bindings seeded, then the real owner `hub` command.
  const next = ['work', 'review'].map(role => {
    const sessionId = `codex:next-${role}`, transitionId = `next-${role}`;
    const node = { ...WORK_NODE, team: 'next-team', nodeKey: role, role };
    ctx.store.recordFirst(sessionId, 'plain');
    ctx.store.beginTransition(sessionId, 'import', transitionId, COMPANY);
    ctx.store.resolveTransition(sessionId, transitionId, 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'edit', node });
    return { sessionId, node, bindingGeneration: 1, selection: SELECTION };
  });
  ctx.mode.shadow = false;
  interlockModule.hubPilotService = () => ({ pilotProjection: async () => ({ company: COMPANY,
    super: { sessionId: SUPER, node: SUPER_NODE, bindingGeneration: 1, selection: SELECTION }, teams: [{ state: 'open', bindings: next }] }) });
  const promoted = await ctx.ask('hub');
  assert.equal(promoted.status?.mode, 'hub', JSON.stringify(promoted));
  assert.equal(route().local, false, 'settlement restores the original scope and its owner-send fence');
});
test('O2 settlement scope: a Hub abort of an import from an unscoped unknown restores it unscoped too', async t => {
  const ctx = setup(t, { seed: store => store.recordFirst(WORK, 'unknown') });
  ctx.states.push(runtime(idle()).state);
  const hub = interlockModule.hubInterlock().hub;
  hub.decide = async transitionId => ({ transitionId, decision: 'abort' });
  assert.equal((await ctx.run()).code, 'hub_import_unknown');
  const aborted = ctx.store.identity(WORK);
  assert.deepEqual([aborted.state, aborted.company, aborted.priorState], ['unknown', undefined, undefined]);
});
for (const [label, prior, company] of [['unscoped unknown', 'unknown', undefined], ['company-scoped unknown', 'unknown', COMPANY], ['plain', 'plain', undefined]]) {
  test(`O2 settlement scope: a pending import from a build that recorded no prior scope, started from a ${label}, settles ${prior === 'plain' ? 'back to plain' : 'fenced'}`, async t => {
    const old = crypto.randomUUID();
    const ctx = setup(t, { seed: store => {
      store.recordFirst(WORK, prior, company);
      store.beginTransition(WORK, 'import', old, COMPANY);
    } });
    ctx.mode.shadow = true;
    const settled = await settle(ctx);
    assert.equal(settled.ok, true, JSON.stringify(settled));
    const { store } = ctx;
    const after = store.identity(WORK);
    if (prior === 'plain') {
      assert.deepEqual([after.state, after.company, after.priorState], ['plain', undefined, undefined], 'a plain record never carries a company');
      return;
    }
    assert.deepEqual([after.state, after.company, after.priorState], ['unknown', undefined, 'unknown'], 'scope unknown: unscoped and fenced');
    const audit = new DatabaseSync(store.file, { readOnly: true });
    try { assert.equal(JSON.parse(audit.prepare('SELECT previous_state FROM hub_import_settlement').get().previous_state).priorScope, 'unrecorded'); }
    finally { audit.close(); }
    // No local route under any later evidence or mode: not reclassified to plain on positive plain evidence ...
    const none = evidenceLock(store, { current: { kind: 'none' } });
    assert.equal(none.lock.classify(WORK).state, 'unknown');
    assert.throws(() => store.reclassify(WORK, after.version, 'plain'), /hub_identity_owner_resolution_required/);
    // ... no unbound owner route in hub mode (the record names no company; the scoped case is the raw row below) ...
    store.setCompanyMode(COMPANY, 'hub', 9);
    assert.equal(evidenceLock(store, { current: { kind: 'company', company: COMPANY } }).route().local, false);
    assert.equal(store.unboundAuthority(WORK, COMPANY), undefined);
    // ... and under legacy no local route either: SP-A6d's `legacyLeftover` excludes the fence, so the entry refuses it
    // before any local preparation (A8-a merge fix 6), not only the final veto.
    store.setCompanyMode(COMPANY, 'legacy', 10);
    const legacy = evidenceLock(store, { current: { kind: 'company', company: COMPANY } });
    assert.equal(legacy.lock.classify(WORK).state, 'unknown', 'not the legacy route');
    const route = legacy.route();
    assert.equal(route.local, false);
    await assert.rejects(route.admit(), error => error.code === 'hub_identity_unknown');
    // The owner's own Stop stays available; a delegated Stop needs a grant.
    assert.deepEqual(legacy.lock.stopDecision(legacy.state, { ui: true }), { allowed: true });
    assert.deepEqual(legacy.lock.stopDecision(legacy.state, { ui: false, agentToken: 'agent-token' }), { allowed: false, code: 'hub_grant_required' });
  });
}
const FENCED = ['unknown', undefined, 'unknown'];
const scopeOf = store => { const row = store.identity(WORK); return [row.state, row.company, row.priorState]; };
// Fable M2 (a) of round 5: the fence is carried through every later import of the fenced record.
test('O2 settlement scope: a fenced old row stays fenced through a Hub abort, a second import the Hub aborts and a third that is settled', async t => {
  const ctx = setup(t, { seed: store => {
    store.recordFirst(WORK, 'unknown');
    store.beginTransition(WORK, 'import', crypto.randomUUID(), COMPANY);
  } });
  ctx.states.push(runtime(idle()).state);
  const hub = interlockModule.hubInterlock().hub, decide = hub.decide;
  hub.decide = async transitionId => ({ transitionId, decision: 'abort' });
  assert.equal((await ctx.run()).code, 'hub_import_unknown', 'the old row is proven, then aborted by the Hub');
  assert.deepEqual(scopeOf(ctx.store), FENCED);
  assert.equal((await ctx.run()).code, 'hub_import_unknown', 'a second import of the fenced record, aborted');
  assert.deepEqual(scopeOf(ctx.store), FENCED);
  hub.decide = decide;
  const restore = loseReply();
  try { assert.equal((await ctx.run()).code, 'hub_import_pending'); } finally { restore(); }
  ctx.mode.shadow = true;
  assert.equal((await settle(ctx)).ok, true);
  assert.deepEqual(scopeOf(ctx.store), FENCED);
});
// Fable M2 (b): `prior_state IS NULL` in unboundAuthority, shown on a fenced record that names the company.
test('O2 settlement scope: a fenced record that names the company still gets no unbound owner route in hub mode', async t => {
  const ctx = setup(t, { seed: store => {
    store.recordFirst(WORK, 'unknown');
    store.beginTransition(WORK, 'import', crypto.randomUUID(), COMPANY);
  } });
  ctx.mode.shadow = true;
  assert.equal((await settle(ctx)).ok, true);
  const { store } = ctx;
  // No writer produces this; a raw write gives the fence alone the decision.
  const db = new DatabaseSync(store.file);
  try { db.prepare('UPDATE hub_identity SET company=? WHERE key=?').run(COMPANY, WORK); } finally { db.close(); }
  assert.deepEqual(scopeOf(store), ['unknown', COMPANY, 'unknown']);
  store.setCompanyMode(COMPANY, 'hub', 9);
  assert.equal(store.unboundAuthority(WORK, COMPANY), undefined);
  assert.equal(evidenceLock(store, { current: { kind: 'company', company: COMPANY } }).route().local, false);
});
// Codex blocker of round 6: under legacy the real Codex send refuses a fenced record before any provider preparation.
test('O2 settlement scope: under legacy the real Codex send of a fenced record starts no provider, resumes no thread, announces nothing and keeps the metadata', async t => {
  const ctx = setup(t, { seed: store => {
    store.recordFirst(WORK, 'unknown');
    store.beginTransition(WORK, 'import', crypto.randomUUID(), COMPANY);
  } });
  ctx.mode.shadow = true;
  assert.equal((await settle(ctx)).ok, true);
  assert.deepEqual(scopeOf(ctx.store), FENCED);
  await walkToLegacy(ctx);
  const providers = require(path.join(out, 'backend/providers/store'));
  const target = coldRuntime();
  target.state.selection = SELECTION;
  providers.saveSession({ id: WORK, cwd: dir, title: 'Inspection', selection: SELECTION, updatedAt: 1 });
  let starts = 0;
  const methods = [], events = [];
  target.state.broadcast = data => events.push(JSON.parse(data).type);
  target.session.deltas = new Map();
  target.session.armIdleTimer = () => {};
  target.session.validate = async () => {};
  target.session.fail = error => { throw error; };
  target.session.rpc.start = async () => { starts++; };
  target.session.rpc.request = async (method, params, beforeWrite) => {
    beforeWrite?.();
    methods.push(method);
    if (method === 'thread/resume') return { thread: { id: params.threadId } };
    throw Error(`fixture received unexpected write: ${method}`);
  };
  const input = { text: 'Review the document', mode: 'edit' };
  interlockModule.hubInterlock().tagPrincipal(input, 'owner-ui');
  const outcome = await target.session.send(input).then(() => 'sent', error => error.code ?? error.message);
  assert.deepEqual({ starts, methods, events, metadataChanged: providers.sessionRecord(WORK).updatedAt !== 1, threadId: target.session.threadId, outcome },
    { starts: 0, methods: [], events: [], metadataChanged: false, threadId: undefined, outcome: 'hub_identity_unknown' });
});
// Fable M1 of round 4: the settlement transaction requires the authority the command read.
for (const [label, during, code] of laterWrites) {
  test(`O2 settlement scope: on an exited lost store, ${label} while settle-import asks the Hub settles nothing`, async t => {
    const old = crypto.randomUUID();
    const ctx = setup(t, { lost: true, seed: store => {
      store.recordFirst(WORK, 'plain');
      store.beginTransition(WORK, 'import', old, COMPANY);
    } });
    const { store, mode } = ctx;
    const before = pendingOf(store);
    mode.projection = async () => { during(store); throw new HubRefusal('pilot_mode_off', 'pilot_mode_off'); };
    assert.equal((await settle(ctx)).code, code);
    assert.deepEqual(pendingOf(store), before, 'the pending row at the path is unchanged');
    assert.deepEqual(settlements(store), [], 'no audit row in the ledger at the path');
  });
}
// Codex minor of round 5: the pre-Hub check and the refusal's status read never create a missing ledger.
test('O2 settlement scope: a ledger moved away after the compare-and-set refuses before the Hub and is not recreated', async t => {
  const { store, decisions, states, run } = setup(t);
  states.push(runtime(idle()).state);
  const moved = store.file + '.parked';
  atDecide(() => fs.renameSync(store.file, moved));
  const reply = await run();
  assert.equal(reply.code, 'hub_store_authority_changed', JSON.stringify(reply));
  assert.match(reply.cause, /not the store this daemon opened/);
  assert.equal(decisions.length, 0);
  assert.equal(fs.existsSync(store.file), false, 'the refusal and its status read left the path absent');
});

// Declared residual (supervisor decision 3): restoring any copy of this ledger with the same store ID, lost flag and
// exit, including an older copy, while imports can be in flight is an operator recovery boundary. These rows show
// its width, so that a change of it is seen.
test('O2 residual: an older copy of this ledger put back between commands completes its pending import on the proof recorded in it, while the session is busy', async t => {
  const { store, states, run, ask, mode } = setup(t);
  const target = runtime(idle()); states.push(target.state);
  mode.shadow = true;
  assert.equal((await run()).code, 'hub_import_pending');
  mode.shadow = false;
  const image = path.join(dir, `image-${++files}.sqlite`);
  fs.copyFileSync(store.file, image);
  assert.equal((await run()).ok, true);
  assert.equal((await ask('release', { sessionId: WORK })).identity.state, 'plain');
  target.session.busy = true;
  assert.equal((await run()).code, 'hub_import_target_busy', 'on the current ledger a busy session is not imported');
  fs.copyFileSync(image, store.file);
  const answer = await run();
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(target.reads.length, 1, 'the only read is the one made before the copy was taken');
  assert.equal(store.identity(WORK).state, 'managed');
});

test('O2 residual: an older copy of this ledger put back during the read of a new import is not refused', async t => {
  const { store, states, run } = setup(t);
  const image = path.join(dir, `image-${++files}.sqlite`);
  fs.copyFileSync(store.file, image);
  store.recordFirst('codex:other', 'plain');
  const held = heldRead(states);
  const result = run();
  await held.reading;
  fs.copyFileSync(image, store.file);
  held.release();
  const answer = await result;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(store.identity('codex:other'), undefined, 'the ledger at the path is the older copy');
});

test('a proof record that cannot be written leaves no pending identity and asks no Hub', async t => {
  const { store, decisions, states, run } = setup(t);
  const db = new DatabaseSync(store.file);
  try {
    db.exec(`CREATE TABLE hub_import_proof (identity_key TEXT NOT NULL, transition_id TEXT NOT NULL, proof TEXT NOT NULL,
      recorded_at INTEGER NOT NULL, CHECK (proof = 'never'))`);
  } finally { db.close(); }
  states.push(runtime(idle()).state);
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(WORK), undefined);
});

test('an unanswered read is refused at the proof deadline and releases the target and the operator', { timeout: 15000 }, async t => {
  const { store, decisions, states, run } = setup(t);
  let answer = () => new Promise(() => {});
  const target = runtime(params => answer(params));
  states.push(target.state);
  const started = performance.now();
  const result = await run();
  const elapsed = performance.now() - started;
  assert.equal(result.code, 'hub_import_idle_unproven');
  assert.ok(elapsed >= 4500 && elapsed < 7000, `refused after ${Math.round(elapsed)} ms`);
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(WORK), undefined);
  answer = idle();
  const retry = await run();
  assert.equal(retry.ok, true, JSON.stringify(retry));
});

test('a send that meets the import read is refused with the import code and writes nothing', async t => {
  const { store, states, run } = setup(t);
  let sendError;
  const target = runtime(async params => {
    sendError = await target.session.send({ text: 'Check the inventory', mode: 'edit' }).then(() => 'sent', error => error.message);
    return idle()(params);
  });
  states.push(target.state);
  const result = await run();
  assert.equal(sendError, 'hub_import_target_busy');
  assert.deepEqual(target.reads.map(read => read.method), ['thread/read']);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(store.identity(WORK).state, 'managed');
});

test('a second import while one is reading is refused as busy and leaves the first intact', { timeout: 15000 }, async t => {
  const { store, decisions, states, run } = setup(t);
  const gate = deferred(), reading = deferred();
  const target = runtime(async params => { reading.resolve(); await gate.promise; return idle()(params); });
  states.push(target.state);
  const first = run();
  await reading.promise;
  assert.equal((await run()).code, 'hub_pilot_operator_busy');
  gate.resolve();
  assert.equal((await first).ok, true);
  assert.equal(decisions.length, 1);
  assert.equal(store.identity(WORK).state, 'managed');
});

test('the shared detached wire fixture certifies only threads its own app-server runs', async t => {
  const { store, decisions, states, run } = setup(t);
  const target = runtime(idle());
  const rpc = Object.create(AppServerRpc.prototype);
  Object.assign(rpc, { proc: { pid: 4343 }, launchMode: vpnMode('codex') });
  target.session.rpc = rpc;
  states.push(target.state);
  fs.writeFileSync(path.join(dir, 'detached-import-idle'), '');
  t.after(() => fs.rmSync(path.join(dir, 'detached-import-idle'), { force: true }));
  const result = await run();
  assert.equal(result.code, 'hub_import_idle_unproven');
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(WORK), undefined);
});

test('a pending import from before the proof existed is proven before its retry reconciles', async t => {
  const transitionId = crypto.randomUUID();
  const { store, decisions, states, run } = setup(t, { seed: store => {
    store.recordFirst(WORK, 'plain');
    store.beginTransition(WORK, 'import', transitionId, COMPANY);
  } });
  const cold = await run();
  assert.equal(cold.code, 'hub_import_target_cold', 'a cold target cannot prove the old pending import: it stays pending');
  assert.equal(store.identity(WORK).state, 'pending');
  const target = runtime(idle()); target.session.busy = true;
  states.push(target.state);
  const busy = await run();
  assert.equal(busy.code, 'hub_import_target_busy', 'the stored Hub commit is not replayed onto a busy target');
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(WORK).state, 'pending');
  target.session.busy = false;
  const proven = await run();
  assert.equal(proven.ok, true, JSON.stringify(proven));
  assert.deepEqual(decisions.map(each => [each.transitionId, each.decision]), [[transitionId, 'abort']]);
  assert.deepEqual(proofRows(store), [[WORK, transitionId, 'codex-thread-idle']]);
  assert.equal(store.identity(WORK).state, 'managed');
});

test('a proven pending import whose Hub reply was lost reconciles without another read', async t => {
  const { store, decisions, states, run } = setup(t);
  const target = runtime(idle());
  states.push(target.state);
  const decide = interlockModule.hubInterlock().hub.decide;
  interlockModule.hubInterlock().hub.decide = async () => { throw Error('lost reply'); };
  assert.equal((await run()).code, 'hub_import_pending');
  interlockModule.hubInterlock().hub.decide = decide;
  states.length = 0;
  const retry = await run();
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(target.reads.length, 1);
  assert.deepEqual(decisions.map(each => each.decision), ['abort']);
});

// Claude: a fake CLI process in place of spawn, driven through the real send, result, Stop and close handlers.
const realSpawn = cp.spawn, realExec = cp.execFileSync;
let nextPid = 999101;
function fakeClaude() {
  const writes = [];
  const proc = new EventEmitter();
  proc.pid = nextPid++; proc.killed = false;
  proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
  proc.stdin = Object.assign(new EventEmitter(), { writable: true, write: data => { writes.push(String(data)); return true; }, end() {} });
  return { proc, writes, closed: false, emit: event => proc.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n')) };
}
const closeFake = fake => { if (!fake.closed) { fake.closed = true; fake.proc.emit('close', null, 'SIGTERM'); } };
/**
 * Spawns hand out `fakes` in order (the last one repeats); taskkill on a fake PID is recorded and fails for
 * `failing`. Every fake is closed after the test, so no open process carries over to the next one.
 */
function useFakeSpawn(t, fakes, { failing = [] } = {}) {
  const kills = [], queue = [...fakes];
  cp.spawn = () => (queue.length > 1 ? queue.shift() : queue[0]).proc;
  cp.execFileSync = (binary, args) => {
    if (binary === 'where') return process.execPath + '\r\n';
    const pid = Number(args?.[args.indexOf('/PID') + 1]);
    if (binary === 'taskkill' && fakes.some(fake => fake.proc.pid === pid)) {
      kills.push(pid);
      if (failing.includes(pid)) throw Error('Access is denied');
      return '';
    }
    throw Error(`test double refuses ${binary}`);
  };
  t.after(() => { cp.spawn = realSpawn; cp.execFileSync = realExec; fakes.forEach(closeFake); });
  return kills;
}
/** `named` false: a new conversation, whose session ID arrives later with the CLI's init event; a string names another session. */
function claudeState(named = true) {
  const state = createSessionState(dir);
  state.selection = { ...CLAUDE_SELECTION };
  state.sessionId = named === true ? CLAUDE : named || undefined; state.sendLog = () => {}; state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
  state.broadcast = () => {};
  const session = createClaudeSession(state);
  state.runtime = session;
  return { state, session };
}
/** A fresh Claude entry for the super, as after a daemon restart: no process, no result recorded. */
function claudeEntry(t, { killFails = false } = {}) {
  interlockModule.installHubInterlockForTest(undefined);
  const fake = fakeClaude();
  const kills = useFakeSpawn(t, [fake], { failing: killFails ? [fake.proc.pid] : [] });
  return { ...claudeState(), fake, kills };
}
const claudeResult = { type: 'result', subtype: 'success', is_error: false, result: 'Plan ready', num_turns: 1 };

async function claudeImport(t, entry, extra = { acknowledgeLocalIdle: true }, others = []) {
  const context = setup(t, { id: CLAUDE, claudeSuper: true });
  context.states.push(entry.state, ...others);
  return { ...context, result: await context.run(extra) };
}
function assertClaudeRefused({ result, decisions, store }) {
  assert.equal(result.ok, false);
  assert.equal(result.code, 'hub_import_provider_unproven');
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(CLAUDE), undefined);
  assert.deepEqual(proofRows(store), []);
}

test('a Claude super whose turn ended with a result and whose process closed after Stop imports with its proof row', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  assert.equal(entry.fake.writes.length, 1);
  entry.fake.emit(claudeResult);
  await entry.session.stop();
  assert.deepEqual(entry.kills, [entry.fake.proc.pid]);
  const beforeClose = await claudeImport(t, entry);
  assertClaudeRefused(beforeClose);
  closeFake(entry.fake);
  const result = await beforeClose.run({ acknowledgeLocalIdle: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(beforeClose.decisions.length, 1);
  assert.equal(beforeClose.store.identity(CLAUDE).state, 'managed');
  assert.deepEqual(proofRows(beforeClose.store), [[CLAUDE, beforeClose.decisions[0].transitionId, 'local-idle']]);
});

test('a Claude super is refused without the acknowledgement even when its provider facts are complete', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  await entry.session.stop();
  closeFake(entry.fake);
  assertClaudeRefused(await claudeImport(t, entry, {}));
});

test('a Claude super is refused after Stop on a fresh entry: Stop is not a terminal result', async t => {
  const entry = claudeEntry(t);
  await entry.session.stop();
  assert.equal(entry.state.cliDone, true, 'the display flag says idle');
  assertClaudeRefused(await claudeImport(t, entry));
});

for (const close of [false, true]) {
  test(`a Claude super is refused after an unacknowledged interrupt and the kill fallback (${close ? 'process closed' : 'kill failed, process alive'})`, async t => {
    const entry = claudeEntry(t, { killFails: !close });
    await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await entry.session.stop();
    assert.equal(entry.state.stopping, true);
    t.mock.timers.tick(5000);
    t.mock.timers.reset();
    assert.equal(entry.state.stopping, false);
    assert.equal(entry.state.currentProc, undefined);
    assert.equal(entry.state.cliDone, true);
    assert.deepEqual(entry.kills, [entry.fake.proc.pid]);
    if (close) closeFake(entry.fake);
    assertClaudeRefused(await claudeImport(t, entry));
  });
}

async function interruptUnacknowledged(t, entry) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await entry.session.stop();
  assert.equal(entry.state.stopping, true);
  t.mock.timers.tick(5000);
  t.mock.timers.reset();
  assert.equal(entry.state.currentProc, undefined);
}

test('a Claude super is refused when a result is followed by a user turn on the reused process that ends without one', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  await entry.session.send({ text: 'Now a long second task', mode: 'edit' });
  assert.equal(entry.fake.writes.length, 2, 'the second turn was written to the reused process');
  await interruptUnacknowledged(t, entry);
  closeFake(entry.fake);
  assertClaudeRefused(await claudeImport(t, entry));
});

test('a Claude super is refused when a result is followed by an autonomous turn that ends without one', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  entry.fake.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'A background task finished; continuing.' }] } });
  assert.equal(entry.state.autonomousTurn, true);
  await interruptUnacknowledged(t, entry);
  closeFake(entry.fake);
  assertClaudeRefused(await claudeImport(t, entry));
});

test('an interrupt acknowledged by its own result counts once the CLI is stopped and closed', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await entry.session.stop();
  assert.equal(entry.state.stopping, true);
  entry.fake.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', num_turns: 1 });
  assert.equal(entry.state.stopping, false);
  assertClaudeRefused(await claudeImport(t, entry));
  interlockModule.installHubInterlockForTest(undefined);
  await entry.session.stop();
  t.mock.timers.reset();
  closeFake(entry.fake);
  const { result } = await claudeImport(t, entry);
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('a task-notification result during the Stop of an unjournaled turn is not that turn\'s terminal result', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await entry.session.stop();
  assert.equal(entry.state.stopping, true);
  // A replayed notification mini-turn answers first; the user's own turn produces no result.
  entry.fake.emit({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, origin: { kind: 'task-notification' } });
  await entry.session.stop();
  t.mock.timers.reset();
  closeFake(entry.fake);
  assertClaudeRefused(await claudeImport(t, entry));
});

test('a process left open by an evicted entry still refuses the session after it reopens on a new entry', async t => {
  interlockModule.installHubInterlockForTest(undefined);
  const old = fakeClaude(), fresh = fakeClaude();
  const kills = useFakeSpawn(t, [old, fresh], { failing: [old.proc.pid] });
  const first = claudeState();
  await first.session.send({ text: 'A long task', mode: 'edit' });
  // Eviction as channel.ts performs it: the runtime is disposed and the kill is attempted; here it fails.
  first.session.dispose();
  first.state.runtime = undefined;
  assert.deepEqual(kills, [old.proc.pid]);
  const second = claudeState();
  await second.session.send({ text: 'Short question', mode: 'edit' });
  fresh.emit(claudeResult);
  await second.session.stop();
  closeFake(fresh);
  const open = await claudeImport(t, { state: second.state });
  assertClaudeRefused(open);
  closeFake(old);
  const result = await open.run({ acknowledgeLocalIdle: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(proofRows(open.store), [[CLAUDE, open.decisions[0].transitionId, 'local-idle']]);
});

// Entry replacement with an open process left behind (a failed kill). The witness must keep every session that
// process served: the ID known at spawn (K), the ID its init named (G), and the entry's current ID (L).
const claudeInit = { type: 'system', subtype: 'init', session_id: CLAUDE.slice('claude:'.length) };
/** The steps of `/clear` that touch the entry: the runtime is disposed (the kill fails here), the session ID dropped. */
function clearEntry(entry) {
  entry.state.runtime.dispose(); entry.state.runtime = undefined;
  entry.state.sessionId = undefined;
  assert.equal(entry.state.currentProc, undefined);
}
/** The eviction steps: the runtime is disposed (the kill fails here); the entry keeps its session ID. */
function evictEntry(entry) {
  entry.state.runtime.dispose(); entry.state.runtime = undefined;
  assert.equal(entry.state.currentProc, undefined);
}
/** The reopened conversation: a new entry for the same session whose one turn ends with a result, Stop and close. */
async function reopenedAndIdle(fresh) {
  const second = claudeState();
  await second.session.send({ text: 'Short question', mode: 'edit' });
  fresh.emit(claudeResult);
  await second.session.stop();
  closeFake(fresh);
  return second;
}
async function refusedUntilOldCloses(t, old, states) {
  const open = await claudeImport(t, { state: states[0] }, { acknowledgeLocalIdle: true }, states.slice(1));
  assertClaudeRefused(open);
  closeFake(old);
  const result = await open.run({ acknowledgeLocalIdle: true });
  assert.equal(result.ok, true, JSON.stringify(result));
}
function replacementSpawns(t) {
  interlockModule.installHubInterlockForTest(undefined);
  const old = fakeClaude(), fresh = fakeClaude();
  const kills = useFakeSpawn(t, [old, fresh], { failing: [old.proc.pid] });
  return { old, fresh, kills };
}

test('K: a resumed conversation cleared after a failed kill still refuses the session reopened on a new entry', async t => {
  const { old, fresh, kills } = replacementSpawns(t);
  const first = claudeState();
  await first.session.send({ text: 'A long task', mode: 'edit' });
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid]);
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('H: a process spawned before its conversation had an ID still refuses after its named entry is evicted', async t => {
  const { old, fresh } = replacementSpawns(t);
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  assert.equal(first.state.sessionId, undefined, 'spawned before the conversation had an ID');
  old.emit(claudeInit);
  assert.equal(first.state.sessionId, CLAUDE, 'the init event named the conversation');
  evictEntry(first);
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state]);
});

test('G: a process spawned before its conversation had an ID still refuses after /clear dropped the ID from its entry', async t => {
  const { old, fresh, kills } = replacementSpawns(t);
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  assert.equal(first.state.sessionId, undefined, 'spawned before the conversation had an ID');
  old.emit(claudeInit);
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid], 'the kill was attempted and failed');
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('L: an open process of an entry that learned its session ID without an init from that process still refuses', async t => {
  const { old, fresh } = replacementSpawns(t);
  // Spawned for another session, so its record is not empty and only the entry's current ID names the super's session.
  const first = claudeState(OTHER_CLAUDE);
  await first.session.send({ text: 'Work on the other conversation', mode: 'edit' });
  // The entry is pointed at the session by another path (no init from this process), then evicted keeping the ID.
  first.state.sessionId = CLAUDE;
  evictEntry(first);
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state]);
});

// An init the daemon never handles for the entry: during a Stop (the stop guard drops it) or after a detach (the
// stdout filter drops it). The witness learns the session from the first case and refuses on "not learned yet" in both.
const OTHER_CLAUDE = 'claude:22222222-2222-4222-8222-000000000002';
const interruptedResult = { type: 'result', subtype: 'error_during_execution', is_error: true, result: '', num_turns: 1 };
const initFor = session => ({ type: 'system', subtype: 'init', session_id: session.slice('claude:'.length) });
/** A new conversation whose first turn is stopped; its init arrives before or after the Stop click. */
async function stoppedFirstTurn(t, old, { initBeforeStop, session = CLAUDE }) {
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  assert.equal(old.writes.length, 1, 'the first message went to the new process');
  assert.equal(first.state.sessionId, undefined, 'spawned before the conversation had an ID');
  if (initBeforeStop) old.emit(initFor(session));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await first.session.stop();
  assert.equal(first.state.stopping, true, 'the turn was live, so Stop interrupts and keeps the process');
  if (!initBeforeStop) old.emit(initFor(session));
  old.emit(interruptedResult);
  assert.equal(first.state.stopping, false, 'the interrupt was acknowledged by the turn\'s own result');
  t.mock.timers.reset();
  assert.equal(first.state.currentProc, old.proc, 'the process is kept for reuse');
  assert.equal(old.closed, false);
  return first;
}
function twoSpawns(t, failing = []) {
  interlockModule.installHubInterlockForTest(undefined);
  const old = fakeClaude(), fresh = fakeClaude();
  const kills = useFakeSpawn(t, [old, fresh], { failing: failing.map(fake => fake === 'old' ? old.proc.pid : fresh.proc.pid) });
  return { old, fresh, kills };
}

test('N0: a first turn stopped after its init leaves the entry named, and the session reopened on a second entry is refused', async t => {
  const { old, fresh } = twoSpawns(t);
  const first = await stoppedFirstTurn(t, old, { initBeforeStop: true });
  assert.equal(first.state.sessionId, CLAUDE, 'the init named the conversation');
  const second = await reopenedAndIdle(fresh);
  // Refusal only: the first entry still carries the session, which keeps it refused after the close as well.
  assertClaudeRefused(await claudeImport(t, { state: second.state }, undefined, [first.state]));
});

test('N1: an init dropped by the Stop guard still reaches the witness, so the kept process refuses the reopened session', async t => {
  const { old, fresh, kills } = twoSpawns(t);
  const first = await stoppedFirstTurn(t, old, { initBeforeStop: false });
  assert.equal(first.state.sessionId, undefined, 'the Stop guard dropped the init for the entry (base behavior)');
  const second = await reopenedAndIdle(fresh);
  assert.deepEqual(kills, [fresh.proc.pid], 'no kill was attempted on the first process, and none failed');
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('N1m: the same, with a new turn running on the kept process when the import arrives', async t => {
  const { old, fresh } = twoSpawns(t);
  const first = await stoppedFirstTurn(t, old, { initBeforeStop: false });
  const second = await reopenedAndIdle(fresh);
  await first.session.send({ text: 'Continue in the first panel', mode: 'edit' });
  // Three writes: the first message, the interrupt request of the Stop, and this message.
  assert.equal(old.writes.length, 3, 'the message was written to the kept process');
  assert.equal(JSON.parse(old.writes[2]).type, 'user');
  assert.equal(first.state.cliDone, false, 'a turn is running on it');
  assert.equal(first.state.sessionId, undefined, 'its init has not been handled yet');
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('N2: a first process detached by /clear before its init (kill failed) refuses the reopened session until it closes', async t => {
  const { old, fresh, kills } = twoSpawns(t, ['old']);
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid], 'the kill was attempted and failed');
  // The late init is fenced from the entry and the caller; the witness only knows a live process with no session.
  old.emit(claudeInit);
  assert.equal(first.state.sessionId, undefined, 'the detached process is not heard');
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('N2e: a first process detached by eviction before its init (kill failed) refuses the reopened session until it closes', async t => {
  const { old, fresh, kills } = twoSpawns(t, ['old']);
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  evictEntry(first);
  assert.deepEqual(kills, [old.proc.pid], 'the kill was attempted and failed');
  old.emit(claudeInit);
  assert.equal(first.state.sessionId, undefined, 'the detached process is not heard');
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state]);
});

test('N3: a later init handled on the kept process names the session, and the record then outlives a /clear with a failed kill', async t => {
  const { old, fresh, kills } = twoSpawns(t, ['old']);
  const first = await stoppedFirstTurn(t, old, { initBeforeStop: false });
  await first.session.send({ text: 'Continue in the first panel', mode: 'edit' });
  assert.equal(JSON.parse(old.writes.at(-1)).type, 'user', 'the kept process was reused');
  old.emit(claudeInit);
  assert.equal(first.state.sessionId, CLAUDE, 'the next turn\'s init named the conversation');
  old.emit(claudeResult);
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid], 'the kill was attempted and failed');
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

// Controls: a learned session narrows the refusal to that session, so another session's process does not block.
test('P1: an init dropped by the Stop guard for another conversation names it, and the super still imports', async t => {
  const { old, fresh } = twoSpawns(t);
  const first = await stoppedFirstTurn(t, old, { initBeforeStop: false, session: OTHER_CLAUDE });
  assert.equal(first.state.sessionId, undefined, 'the entry did not learn its session (base behavior)');
  const second = await reopenedAndIdle(fresh);
  const { result } = await claudeImport(t, { state: second.state }, undefined, [first.state]);
  assert.equal(old.closed, false, 'the other conversation\'s process is open');
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('P2: a process resumed for another conversation is named from spawn, and the super imports before its init', async t => {
  const { old, fresh } = twoSpawns(t);
  const first = claudeState(OTHER_CLAUDE);
  await first.session.send({ text: 'Work on the other conversation', mode: 'edit' });
  const second = await reopenedAndIdle(fresh);
  const { result } = await claudeImport(t, { state: second.state }, undefined, [first.state]);
  assert.equal(old.closed, false, 'the other conversation\'s process is open, with its turn running');
  assert.equal(result.ok, true, JSON.stringify(result));
});

// Only a valid Claude ID counts as learned (Codex round 5): a malformed init leaves the record "not learned yet".
test('N2m: a malformed init during the Stop leaves the session unlearned, so the process detached before its valid init still refuses', async t => {
  const { old, fresh, kills } = twoSpawns(t, ['old']);
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await first.session.stop();
  assert.equal(first.state.stopping, true);
  old.emit({ type: 'system', subtype: 'init', session_id: 42 });
  old.emit({ type: 'system', subtype: 'init', session_id: 'not-a-session' });
  old.emit(interruptedResult);
  assert.equal(first.state.stopping, false, 'the interrupt was acknowledged');
  t.mock.timers.reset();
  assert.equal(first.state.currentProc, old.proc, 'the process is kept for reuse');
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid], 'the kill was attempted and failed');
  // The valid init arrives only after the detach and is not heard.
  old.emit(claudeInit);
  assert.equal(first.state.sessionId, undefined);
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('R1: an init value with the prefix in another case is not a Claude ID, so the record stays unlearned and refuses', async t => {
  const { old, fresh, kills } = twoSpawns(t, ['old']);
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await first.session.stop();
  old.emit({ type: 'system', subtype: 'init', session_id: 'CLAUDE:22222222-2222-4222-8222-000000000002' });
  old.emit(interruptedResult);
  assert.equal(first.state.stopping, false, 'the interrupt was acknowledged');
  t.mock.timers.reset();
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid], 'the kill was attempted and failed');
  old.emit(claudeInit);
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('R2u: a UUID in upper case, from an init or as the resumed session, leaves the record unlearned, so it blocks the lowercase session', () => {
  const evidence = require(path.join(out, 'backend/claudeIdleEvidence'));
  const lower = 'claude:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', upper = 'claude:AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  const fromInit = new EventEmitter(), fromSeed = new EventEmitter();
  fromInit.pid = 999650; fromSeed.pid = 999651;
  evidence.noteClaudeProcess({ sessionId: undefined, workspaceDir: dir }, fromInit, undefined);
  evidence.noteClaudeProcessSession(fromInit, upper);
  evidence.noteClaudeProcess({ sessionId: undefined, workspaceDir: dir }, fromSeed, upper);
  try {
    const blocking = evidence.claudeBlockingProcesses(lower).filter(each => each.pid >= 999650).map(each => [each.pid, each.sessions]);
    assert.deepEqual(blocking, [[999650, []], [999651, []]]);
  } finally { fromInit.emit('close'); fromSeed.emit('close'); }
});

// The init on the normal path (Fable round 5, I1). A record that already holds another session is never empty, so
// there the init is the only part that can refuse the session the process reports.
test('Q0: a new conversation blocks an unrelated import only until its init is handled on the normal path', async t => {
  const { old, fresh, kills } = twoSpawns(t);
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  const second = await reopenedAndIdle(fresh);
  const open = await claudeImport(t, { state: second.state }, undefined, [first.state]);
  assertClaudeRefused(open);
  assert.equal(first.state.stopping, false, 'no Stop is involved anywhere in this row');
  old.emit(initFor(OTHER_CLAUDE));
  assert.equal(first.state.sessionId, OTHER_CLAUDE, 'the init named the new conversation');
  assert.equal(first.state.cliDone, false, 'its turn is still running');
  const result = await open.run({ acknowledgeLocalIdle: true });
  assert.deepEqual(kills, [fresh.proc.pid]);
  assert.equal(old.closed, false, 'the other conversation\'s process is open');
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('Q1: a process resumed for one conversation whose normal init names the super\'s session refuses it after /clear (kill failed)', async t => {
  const { old, fresh, kills } = twoSpawns(t, ['old']);
  const first = claudeState(OTHER_CLAUDE);
  await first.session.send({ text: 'Continue the other conversation', mode: 'edit' });
  old.emit(claudeInit);
  assert.equal(first.state.sessionId, CLAUDE, 'the entry follows the session the CLI reported');
  old.emit(claudeResult);
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid], 'the kill was attempted and failed');
  const second = await reopenedAndIdle(fresh);
  // The record holds the session it was resumed on and its entry no longer names one: only the init can refuse.
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

test('Q1s: the same on the Stop path: a resumed process whose init arrives during a Stop and names the super\'s session refuses it', async t => {
  const { old, fresh, kills } = twoSpawns(t);
  const first = claudeState(OTHER_CLAUDE);
  await first.session.send({ text: 'Continue the other conversation', mode: 'edit' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await first.session.stop();
  assert.equal(first.state.stopping, true);
  old.emit(claudeInit);
  old.emit(interruptedResult);
  assert.equal(first.state.stopping, false, 'the interrupt was acknowledged');
  t.mock.timers.reset();
  assert.equal(first.state.sessionId, OTHER_CLAUDE, 'the Stop guard dropped the init for the entry');
  assert.equal(first.state.currentProc, old.proc, 'the process is kept for reuse');
  const second = await reopenedAndIdle(fresh);
  assert.deepEqual(kills, [fresh.proc.pid], 'nothing failed');
  // The record holds the other session and its entry names the other session: only the init can refuse.
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

// The refusal names the open processes behind it (Fable round 5, I2); the reply itself is unchanged.
test('Q2: a first turn stopped with no init leaves an idle process with no session; the refusal logs its PID until it closes', async t => {
  const { old, fresh, kills } = twoSpawns(t);
  const warn = t.mock.method(console, 'warn', () => {});
  // An open panel in another workspace: the deployed daemon has no console, so the line must reach its Debug Log.
  const panelDir = fs.mkdtempSync(path.join(dir, 'panel-')), frames = [];
  const socket = Object.assign(new EventEmitter(), { readyState: 1, send: value => frames.push(JSON.parse(value)) });
  channel.getOrCreateChannel(panelDir).addClient(socket, true);
  t.after(() => channel.destroyChannel(panelDir));
  const first = claudeState(false);
  await first.session.send({ text: 'Start a new conversation', mode: 'edit' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await first.session.stop();
  old.emit(interruptedResult);
  assert.equal(first.state.stopping, false, 'the interrupt was acknowledged');
  t.mock.timers.reset();
  assert.equal(first.state.currentProc, old.proc, 'the process is kept for reuse');
  assert.equal(first.state.cliDone, true, 'and it is idle');
  assert.equal(first.state.sessionId, undefined);
  const second = await reopenedAndIdle(fresh);
  assert.deepEqual(kills, [fresh.proc.pid], 'nothing was killed and nothing failed');
  const open = await claudeImport(t, { state: second.state }, undefined, [first.state]);
  assertClaudeRefused(open);
  assert.deepEqual(open.result, { ok: false, code: 'hub_import_provider_unproven' }, 'the reply format is unchanged');
  const lines = warn.mock.calls.map(call => String(call.arguments[0])).filter(line => line.startsWith('[hub-pilot]'));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], new RegExp(`process ${old.proc.pid} `));
  assert.match(lines[0], /attached/);
  assert.match(lines[0], /no session learned/);
  assert.ok(lines[0].includes(dir), 'the line names the workspace');
  const logged = frames.filter(frame => frame.type === 'log' && String(frame.text).startsWith('[hub-pilot]'));
  assert.equal(logged.length, 1, JSON.stringify(logged));
  assert.equal(logged[0].text, lines[0], 'the panel receives the same line');
  assert.equal(logged[0].level, 'warn');
  assert.ok(!Number.isNaN(Date.parse(logged[0].timestamp)));
  closeFake(old);
  const result = await open.run({ acknowledgeLocalIdle: true });
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('R3: the line for a detached process that holds the session says detached and lists its sessions', async t => {
  const { old, fresh, kills } = twoSpawns(t, ['old']);
  const warn = t.mock.method(console, 'warn', () => {});
  const first = claudeState();
  await first.session.send({ text: 'A long task', mode: 'edit' });
  clearEntry(first);
  assert.deepEqual(kills, [old.proc.pid]);
  const second = await reopenedAndIdle(fresh);
  const open = await claudeImport(t, { state: second.state }, undefined, [first.state]);
  assertClaudeRefused(open);
  const lines = warn.mock.calls.map(call => String(call.arguments[0])).filter(line => line.startsWith('[hub-pilot]'));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.equal(lines[0], `[hub-pilot] Claude import of ${CLAUDE} refused while process ${old.proc.pid} is open (detached, workspace ${dir}): sessions ${CLAUDE}`);
  closeFake(old);
  assert.equal((await open.run({ acknowledgeLocalIdle: true })).ok, true);
});

test('R7: a process resumed on an ID that is not a Claude UUID stays unlearned and refuses an unrelated import', async t => {
  const { old, fresh } = twoSpawns(t);
  const first = claudeState('claude:legacy-session');
  await first.session.send({ text: 'Work on the other conversation', mode: 'edit' });
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, old, [second.state, first.state]);
});

// The record is seeded with what the process was started on (Fable round 5, M13), not with the entry's ID.
test('M13: a blank replacement after a closed stdin has no session learned, so detached before its init it refuses an unrelated import', async t => {
  interlockModule.installHubInterlockForTest(undefined);
  const resumed = fakeClaude(), blank = fakeClaude(), fresh = fakeClaude();
  const kills = useFakeSpawn(t, [resumed, blank, fresh], { failing: [blank.proc.pid] });
  const fakeSpawn = cp.spawn, spawnArgs = [];
  cp.spawn = (binary, args, options) => { spawnArgs.push(JSON.stringify(args)); return fakeSpawn(binary, args, options); };
  const first = claudeState(OTHER_CLAUDE);
  await first.session.send({ text: 'Work on the other conversation', mode: 'edit' });
  resumed.emit(claudeResult);
  // Its stdin closes while it is still the entry's process: the next send assumes reuse and leaves out --resume.
  resumed.proc.stdin.writable = false;
  await first.session.send({ text: 'Next message', mode: 'edit' });
  assert.equal(first.state.currentProc, blank.proc, 'the process was replaced');
  assert.equal(spawnArgs.length, 2);
  assert.ok(spawnArgs[0].includes('--resume'), 'the first process was resumed');
  assert.ok(!spawnArgs[1].includes('--resume'), 'the replacement was started blank');
  clearEntry(first);
  assert.ok(kills.includes(blank.proc.pid), 'the kill of the blank process was attempted and failed');
  const second = await reopenedAndIdle(fresh);
  await refusedUntilOldCloses(t, blank, [second.state, first.state]);
});

test('F: after a Stop ended on a notification result, a later notification turn with output does not certify the user turn', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'The user turn that never gets a result', mode: 'edit' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await entry.session.stop();
  const notification = { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, origin: { kind: 'task-notification' } };
  entry.fake.emit(notification);
  assert.equal(entry.state.stopping, false, 'the first notification result ended the stop');
  entry.fake.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'The background task finished.' }] } });
  assert.equal(entry.state.autonomousTurn, true, 'the display hook took the output for an autonomous turn');
  entry.fake.emit(notification);
  await entry.session.stop();
  t.mock.timers.reset();
  closeFake(entry.fake);
  assertClaudeRefused(await claudeImport(t, entry));
});

test('a notification turn while the session is idle after the user turn\'s own result still ends that turn normally', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  entry.fake.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'A background task finished.' }] } });
  entry.fake.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Reported', num_turns: 1, origin: { kind: 'task-notification' } });
  await entry.session.stop();
  closeFake(entry.fake);
  const { result } = await claudeImport(t, entry);
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('I: a message injected into an autonomous turn is not answered by later notification results', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  const output = { type: 'assistant', message: { content: [{ type: 'text', text: 'A background task finished; continuing.' }] } };
  entry.fake.emit(output);
  assert.equal(entry.state.autonomousTurn, true);
  await entry.session.send({ text: 'Also check the second report', mode: 'edit' });
  assert.equal(entry.fake.writes.length, 2, 'the message was injected into the running turn');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await entry.session.stop();
  const notification = { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, origin: { kind: 'task-notification' } };
  entry.fake.emit(notification);
  assert.equal(entry.state.stopping, false, 'the notification result ended the stop');
  // A later notification turn sets the display flag again; the injected message still has no result of its own.
  entry.fake.emit(output);
  assert.equal(entry.state.autonomousTurn, true);
  entry.fake.emit(notification);
  await entry.session.stop();
  t.mock.timers.reset();
  closeFake(entry.fake);
  assertClaudeRefused(await claudeImport(t, entry));
});

test('a result recorded for one session does not prove another session the same entry is re-pointed to', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  await entry.session.stop();
  closeFake(entry.fake);
  const other = 'claude:11111111-1111-4111-8111-000000000002';
  entry.state.sessionId = other;
  const context = setup(t, { id: other, claudeSuper: true });
  context.states.push(entry.state);
  const result = await context.run({ acknowledgeLocalIdle: true });
  assert.equal(result.code, 'hub_import_provider_unproven');
  assert.equal(context.decisions.length, 0);
  assert.equal(context.store.identity(other), undefined);
});

test('a Claude super is refused while a send is queued in its workspace', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  await entry.session.stop();
  closeFake(entry.fake);
  const finish = beginPendingInput(createSessionState(dir));
  try { assertClaudeRefused(await claudeImport(t, entry)); } finally { finish(); }
});

test('a Claude super is refused when it is not attached (cold)', async t => {
  const context = setup(t, { id: CLAUDE, claudeSuper: true });
  assertClaudeRefused({ ...context, result: await context.run({ acknowledgeLocalIdle: true }) });
});

test('the acknowledgement path is refused for a claude: ID bound as a team worker', async t => {
  const entry = claudeEntry(t);
  await entry.session.send({ text: 'Plan the audit', mode: 'edit' });
  entry.fake.emit(claudeResult);
  await entry.session.stop();
  closeFake(entry.fake);
  const context = setup(t, { id: CLAUDE });
  context.states.push(entry.state);
  assertClaudeRefused({ ...context, result: await context.run({ acknowledgeLocalIdle: true }) });
});

test('the acknowledgement flag is refused when malformed, on a Codex import and on every other action', async t => {
  const { run, decisions, operator, states, store } = setup(t);
  states.push(runtime(idle()).state);
  const vault = process.env.ARGUS_VAULT_LIB; delete process.env.ARGUS_VAULT_LIB;
  t.after(() => { if (vault !== undefined) process.env.ARGUS_VAULT_LIB = vault; resumeGraph(); resumeGraphDelivery(); });
  assert.equal((await run({ acknowledgeLocalIdle: 'yes' })).code, 'hub_pilot_invalid_request');
  assert.equal((await run({ acknowledgeLocalIdle: true })).code, 'hub_pilot_invalid_request', 'the flag never stands in for the Codex read');
  for (const action of ['vault-proof', 'graph-window-status', 'abort-graph', 'drain', 'resume-graph', 'status', 'freeze', 'hub', 'legacy',
    'release', 'settle-detached', 'settle-journal', 'exit-lost-state']) {
    const reply = await operator(JSON.stringify({ type: 's3aPilot', action, sessionId: WORK, ownerKey, acknowledgeLocalIdle: true }));
    assert.equal(reply.code, 'hub_pilot_invalid_request', action);
  }
  assert.equal(decisions.length, 0);
  assert.equal(store.identity(WORK), undefined);
});
