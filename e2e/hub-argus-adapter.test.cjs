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
const { HubAdapter, NotWritten, S3B_ONLY_MESSAGES, receiptOf } = require(path.join(out, 'backend/hubAdapter'));
const { HubOutcomeUnknown } = require(path.join(out, 'backend/hubService'));

after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
let files = 0;
const storeFile = () => path.join(dir, `store-${++files}.sqlite`);
const SELECTION = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
const COMPANY = 'scub111g';
const PILOT_OWNER_KEY = require('node:crypto').randomBytes(32).toString('hex');
const SUPER = 'codex:super1', WORK = 'codex:work1', REVIEW = 'codex:review1', OTHER = 'codex:other1';
const OWNER = { pid: process.pid, instance: 'adapter-test' };

function manage(store, key, node, { mode, selection = SELECTION, generation = 1, company = COMPANY } = {}) {
  store.recordFirst(key, 'plain');
  store.beginTransition(key, 'adopt', `t-${key.replace(/[^A-Za-z0-9]/g, '')}`, company);
  return store.resolveTransition(key, `t-${key.replace(/[^A-Za-z0-9]/g, '')}`, 'commit', { bindingGeneration: generation, selection, mode, node });
}
function fixture({ workMode = 'edit', // null: the binding carries no approved mode
  pilot = SUPER,
  hub = {}, dispatch, grants, now, admitTimeoutMs = 300, preserve } = {}) {
  const store = new HubInterlockStore(storeFile());
  store.setCompanyMode(COMPANY, 'hub', 1);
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
  const interlock = new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }) });
  const state = { sessionId: WORK, runtime: undefined };
  const adapter = new HubAdapter({
    company: COMPANY, store, hub: client, owner: OWNER, admitTimeoutMs, now,
    resolveCaller: token => callers[token], pilotSupervisor: () => pilot,
    dispatch: async request => { calls.dispatch.push(request); return dispatch ? dispatch(request) : { nativeTurn: 'turn-1' }; },
    stopDecision: (sessionId, client) => interlock.stopDecision({ sessionId, runtime: undefined }, client),
    cancel: sessionId => interlock.cancel(sessionId === WORK ? state : { sessionId }),
    captureStop: () => require(path.join(out, 'backend/hubInterlock')).captureHubStop(state),
    interrupt: id => calls.interrupt.push(id),
    ...(preserve && { preserveRecovered: preserve }),
  });
  return { store, adapter, calls, client };
}
const send = (adapter, store, over = {}, execution) => {
  const target = store.findNode(COMPANY, 'task-1', 'work');
  return adapter.sendDetached({ type: 'sendDetached', requestId: 'r', agentToken: 'token-super', company: COMPANY, goal: 'task-1', key: 'work',
    operationId: 'op-1', sessionId: WORK, text: 'do it', expectedStoreId: adapter.authorityId(), expectedRevision: target.identity.bindingGeneration,
    expectedMode: target.identity.mode ?? 'edit', observedGrants: [], ...over }, execution);
};
const code = expected => error => error.code === expected;

for (const [failure, trigger, reply] of [
  ['markRefused', "UPDATE ON hub_dispatch_journal WHEN NEW.outcome='refused:capacity'", () => ({ result: 'refused', code: 'capacity' })],
  ['markUnknown', "UPDATE ON hub_dispatch_journal WHEN NEW.state='unknown'", () => ({ result: 'authorized', operationKey: 'wrong' })],
  ['markAbandoned', "UPDATE ON hub_dispatch_journal WHEN NEW.state='abandoned'", request => ({ result: 'authorized', operationKey: request.operationKey, bindingGeneration: -1 })],
  ['recordExistingDisposition', 'INSERT ON hub_existing_disposition', request => ({ result: 'existing', operationKey: request.operationKey,
    state: 'terminal', version: 3, nativeTurn: 'existing-turn', outcome: 'success' })],
]) test('SP-F3 detached ' + failure + ' returns unknown and recovers', async t => {
  let first = true;
  const { store, adapter, calls } = fixture({ hub: { admit(request) {
    if (first) { first = false; return reply(request); }
    return { result: 'authorized', operationKey: request.operationKey, bindingGeneration: request.bindingGeneration, windowMs: 10000 };
  } } });
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_transition BEFORE " + trigger + " BEGIN SELECT RAISE(ABORT,'fixture disk error'); END");
  const result = await send(adapter, store);
  assert.equal(result.status, 'dispatch-unknown');
  assert.equal(calls.dispatch.length, 0);
  db.exec('DROP TRIGGER reject_transition');
  const operationKey = calls.admit[0].operationKey;
  const stop = Date.now() + 4000;
  while (store.journal(operationKey).state === 'reserved') {
    assert.ok(Date.now() < stop, 'state write recovered');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await send(adapter, store, { operationId: 'next', key: 'review', sessionId: REVIEW, expectedMode: 'plan' })).status, 'admitted');
  assert.equal(calls.dispatch.length, 1);
});

test('SP-F3 a failed admitted write does not reach the result handler and converges after recovery', async t => {
  const { store, adapter, calls } = fixture();
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_admitted BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='admitted' BEGIN SELECT RAISE(ABORT,'fixture disk error'); END");
  const result = await send(adapter, store);
  assert.equal(result.status, 'dispatch-unknown');
  assert.equal(calls.dispatch.length, 1);
  const operationKey = calls.admit[0].operationKey;
  assert.equal(store.journal(operationKey).state, 'intent', 'the fence stays closed while the write is pending');
  db.exec('DROP TRIGGER reject_admitted');
  const stop = Date.now() + 4000;
  while (store.journal(operationKey).state !== 'admitted') {
    assert.ok(Date.now() < stop, 'admitted write recovered');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(store.journal(operationKey).nativeTurn, 'turn-1');
  assert.ok(calls.report.some(fact => fact.operationKey === operationKey && fact.state === 'admitted'));
});

async function f3Wait(check, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'journal reached the expected state');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

for (const result of [false, true]) test('SP-F3 correction retains the native turn across ' + (result ? 'result and close' : 'proven close'), async t => {
  const { store, adapter, calls } = fixture();
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_admitted BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='admitted' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  if (result) db.exec("CREATE TRIGGER reject_terminal BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='terminal' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  const proc = new (require('node:events').EventEmitter)();
  await send(adapter, store, {}, { binding: 'test-binding', validate() {}, isLive: () => true, dispatch: async gate => {
    gate.commit('start', undefined, { selection: SELECTION });
    gate.observeProviderEnd(proc, () => true);
    gate.admitted('native-f3');
    if (result) gate.ended('success', 'native-f3');
    proc.emit('close');
  } });
  const key = calls.admit[0].operationKey;
  if (result) {
    db.exec('DROP TRIGGER reject_admitted');
    await f3Wait(() => {
      store.retryTransitions(key);
      return store.journal(key)?.state === 'admitted';
    });
    db.exec('DROP TRIGGER reject_terminal');
    await f3Wait(() => {
      store.providerEndPending(key);
      return store.journal(key)?.state === 'acknowledged';
    });
    assert.equal(store.supervised.has(key), false);
    assert.equal(store.journal(key).outcome, 'success');
  } else {
    assert.equal(store.journal(key).outcome, 'owner_lost');
  }
  assert.equal(store.journal(key).nativeTurn, 'native-f3');
});

for (const revoke of [false, true]) test('SP-F3 correction retries ' + (revoke ? 'proven unwritten revoke' : 'final journal read'), async t => {
  const { store, adapter, calls } = fixture();
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  let prepared = 0, writes = 0;
  const answer = await send(adapter, store, {}, { binding: 'test-binding', validate() {}, dispatch: async gate => {
    if (revoke) {
      db.exec("CREATE TRIGGER reject_revoke BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
      gate.commit('start', () => { ++prepared; throw new Error('fixture non-write'); }, { selection: SELECTION });
    } else {
      const read = store.journal.bind(store);
      store.journal = (...args) => {
        store.journal = read;
        throw new Error('fixture read error');
      };
      throw new NotWritten('fixture_busy');
    }
    ++writes;
  } });
  assert.deepEqual([prepared, writes], [revoke ? 1 : 0, 0]);
  assert.equal(answer.status, 'dispatch-unknown');
  if (revoke) db.exec('DROP TRIGGER reject_revoke');
  await f3Wait(() => store.journal(calls.admit[0].operationKey)?.state === 'acknowledged');
  assert.equal((await send(adapter, store, { operationId: 'next', key: 'review', sessionId: REVIEW, expectedMode: 'plan' })).status, 'admitted');
});

test('SP-F3 correction repeats a parked refusal once per request and returns unknown meanwhile', async t => {
  const { store, adapter, calls } = fixture({ hub: { admit: async () => ({ result: 'refused', code: 'capacity' }) } });
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_refusal BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='acknowledged' BEGIN SELECT RAISE(ABORT,'hub_fixture_disk_error'); END");
  let attempts = 0;
  const mark = store.markRefused.bind(store);
  store.markRefused = (...args) => { ++attempts; return mark(...args); };
  assert.equal((await send(adapter, store)).status, 'dispatch-unknown');
  assert.equal((await f3Lookup(adapter)).status, 'dispatch-unknown');
  assert.equal(attempts, 1);
  await f3Wait(() => attempts === 6);
  assert.equal((await f3Lookup(adapter)).status, 'dispatch-unknown');
  assert.equal(attempts, 7);
  await new Promise(resolve => setTimeout(resolve, 125));
  assert.equal(attempts, 7);
  db.exec('DROP TRIGGER reject_refusal');
  assert.equal((await f3Lookup(adapter)).status, 'refused');
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 0]);
});

for (const state of ['acknowledged', 'abandoned', 'unknown']) test('SP-F3 correction frozen release drives an exhausted ' + state + ' write', async t => {
  let respond;
  const { store, adapter, client, calls } = fixture({ hub: {
    admit: () => new Promise(resolve => { respond = resolve; }),
  }, admitTimeoutMs: 5000 });
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_frozen BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='" + state
    + "' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  const { installHubInterlockForTest } = require(path.join(out, 'backend/hubInterlock'));
  const ownerKey = PILOT_OWNER_KEY;
  const previous = process.env.ARGUS_S3A_OWNER_KEY;
  process.env.ARGUS_S3A_OWNER_KEY = ownerKey;
  installHubInterlockForTest(new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }),
    pilotCompany: COMPANY, reconcilePilot: () => HubAdapter.reconcile(store, client, COMPANY) }));
  t.after(() => {
    installHubInterlockForTest(undefined);
    if (previous === undefined) delete process.env.ARGUS_S3A_OWNER_KEY;
    else process.env.ARGUS_S3A_OWNER_KEY = previous;
  });
  const operator = require(path.join(out, 'backend/hubPilotOperator')).createHubPilotOperator();
  const owner = (action, extra = {}) => operator(JSON.stringify({ type: 's3aPilot', action, ownerKey, ...extra }));
  const pending = send(adapter, store);
  await f3Wait(() => respond);
  const key = calls.admit[0].operationKey;
  assert.equal((await owner('freeze')).ok, true);
  assert.equal((await owner('release', { sessionId: WORK })).code, 'hub_transition_outstanding');
  respond(state === 'acknowledged' ? { result: 'refused', code: 'capacity' }
    : { result: 'authorized', operationKey: state === 'unknown' ? 'other-op' : key, bindingGeneration: -1, windowMs: 10000 });
  assert.equal((await pending).status, 'dispatch-unknown');
  await f3Wait(() => typeof store.pendingTransitions.get(key)?.retry === 'function');
  assert.equal(store.journal(key).state, 'reserved');
  db.exec('DROP TRIGGER reject_frozen');
  if (state === 'unknown') {
    store.retryTransitions(key);
    assert.equal(store.journal(key).state, 'unknown');
  }
  assert.equal((await owner('release', { sessionId: WORK })).ok, true);
  assert.equal(store.journal(key).state, 'acknowledged');
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 0]);
  assert.equal(calls.report.filter(fact => fact.state === 'abandoned').length, state === 'abandoned' ? 1 : 0);
});

test('SP-F3 correction a copied disposition stays fenced until its detached receipt commits', async t => {
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const { store, adapter, client, calls } = fixture({ hub: {
    admit: request => ({ result: 'existing', operationKey: request.operationKey, state: 'terminal', version: 3, nativeTurn: 'copied-turn', outcome: 'success' }),
  } });
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_copy BEFORE INSERT ON hub_existing_disposition BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  const file = storeFile();
  provisionDetachedReceipts(file, 'frozen');
  const ledger = new DetachedReceipts(file, 'frozen', () => true);
  const save = (receipt, digest) => ledger.preserveHubReceipt(receipt, WORK, 'binding', 1, digest);
  const execution = { binding: 'binding', validate() {}, legacyDigest: 'legacy-digest', legacyRevision: 1,
    dispatch: () => assert.fail('copied receipt must not dispatch') };
  assert.equal((await send(adapter, store, {}, execution)).status, 'dispatch-unknown');
  const key = calls.admit[0].operationKey;
  db.exec('DROP TRIGGER reject_copy');
  await f3Wait(() => store.journal(key).state === 'terminal');
  store.setCompanyMode(COMPANY, 'frozen', 2);
  await assert.rejects(HubAdapter.reconcile(store, client, COMPANY, undefined, undefined, undefined,
    () => { throw new Error('fixture ledger write error'); }));
  assert.throws(() => store.releasePilotBinding(WORK, COMPANY), /hub_transition_outstanding/);
  await HubAdapter.reconcile(store, client, COMPANY, undefined, undefined, undefined,
    (receipt, _row, context) => save(receipt, context.digest));
  assert.equal(ledger.lookup('op-1', 'binding', 'legacy-digest').turnId, 'copied-turn');
  assert.equal(store.releasePilotBinding(WORK, COMPANY).state, 'plain');
  assert.equal(calls.dispatch.length, 0);
});

test('SP-F3 correction a committed refusal needs no second journal read', async () => {
  const { store, adapter, calls } = fixture({ hub: { admit: async () => ({ result: 'refused', code: 'capacity' }) } });
  const write = store.markRefused.bind(store);
  store.markRefused = (...args) => {
    const row = write(...args);
    store.journal = () => { throw new Error('fixture read after commit'); };
    return row;
  };
  assert.equal((await send(adapter, store)).status, 'refused');
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 0]);
});

test('SP-F3 correction a repeat that writes an exhausted unavailable refusal never asks the Hub again', async t => {
  const { store, adapter, calls } = fixture({ hub: { admit: async () => { throw new HubUnavailable(); } } });
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_unavailable BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='acknowledged' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  assert.equal((await send(adapter, store)).status, 'dispatch-unknown');
  const key = calls.admit[0].operationKey;
  await f3Wait(() => typeof store.pendingTransitions.get(key)?.retry === 'function');
  db.exec('DROP TRIGGER reject_unavailable');
  assert.equal((await send(adapter, store)).outcome, 'hub_unavailable');
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 0]);
});

test('SP-F3 correction an eligible owner settlement preserves the turn from a blocked admission', async t => {
  const { store, adapter, calls } = fixture();
  const key = 'op:owner-f3';
  store.reserve(key, WORK, 'fingerprint', OWNER);
  store.claimIntent(key, () => undefined);
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_admit BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='admitted' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  store.retainNativeTurn(key, 'owner-turn');
  assert.equal(store.persistTransition(key, () => store.markAdmitted(key, 'owner-turn'), undefined, true), undefined);
  const proc = new (require('node:events').EventEmitter)();
  store.observeProviderEnd(key, proc, () => false);
  const { owner } = c2Operator(t, store);
  const settle = () => owner('settle-journal', { operationId: key, quote: 'Confirmed the worker ended.', quoteDate: '2026-12-21' });
  await f3Wait(() => store.pendingTransitions.get(key)?.retry);
  assert.equal((await settle()).code, 'hub_journal_provider_alive');
  proc.emit('close');
  assert.equal(store.hasTransition(key), true, 'an unverified close does not retire the admission');
  const { ok, journal: settled } = await settle();
  assert.equal(ok, true);
  assert.deepEqual([settled.state, settled.outcome, settled.nativeTurn], ['terminal', 'owner_lost', 'owner-turn']);
  assert.equal(db.prepare('SELECT native_turn FROM hub_owner_settlement WHERE op_key=?').get(key).native_turn, 'owner-turn');
  assert.equal(store.hasTransition(key), false);
  db.exec('DROP TRIGGER reject_admit');
  assert.equal((await send(adapter, store, { operationId: 'after-owner' })).status, 'admitted');
  assert.equal(calls.dispatch.length, 1);
});

test('SP-F3 correction a stale transition stops and rollback preserves its primary error', () => {
  const { store } = fixture();
  const key = 'op:stale-f3';
  store.reserve(key, WORK, 'fingerprint', OWNER);
  store.markRefused(key, 'capacity');
  assert.throws(() => store.persistTransition(key, () => store.markUnknown(key)), /hub_journal_state_acknowledged/);
  assert.equal(store.hasTransition(key), false);
  const { inImmediateTransaction } = require(path.join(out, 'backend/durableSqlite'));
  const primary = new Error('primary state write error');
  const db = { exec(statement) { if (statement === 'ROLLBACK') throw new Error('rollback write error'); } };
  assert.throws(() => inImmediateTransaction(db, () => { throw primary; }), error => error === primary);
});

function f3Lookup(adapter) {
  return adapter.getDetachedReceipt({ type: 'getDetachedReceipt', operationId: 'op-1', sessionId: WORK,
    company: COMPANY, goal: 'task-1', key: 'work', agentToken: 'token-super' });
}

for (const outcome of ['close', 'success']) test('SP-F3 C2 immediate terminal receipt after ' + outcome, async t => {
  const { store, adapter, calls } = fixture();
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER c2_hold BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='admitted' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  let starts = 0, attempts = 0;
  const admitted = store.markAdmitted.bind(store);
  store.markAdmitted = (...args) => { ++attempts; return admitted(...args); };
  const execution = { binding: 'test-binding', validate() {}, dispatch: async gate => {
    gate.commit('start', undefined, { selection: SELECTION });
    const proc = new (require('node:events').EventEmitter)();
    gate.observeProviderEnd(proc, () => true);
    ++starts;
    gate.admitted('native-first');
    if (outcome === 'success') gate.ended('success', 'native-first');
    proc.emit('close');
  } };
  const receipt = await send(adapter, store, {}, execution);
  assert.deepEqual([receipt.status, receipt.turnId, receipt.outcome], ['terminal', 'native-first', outcome === 'close' ? 'interrupted' : 'success']);
  assert.deepEqual(await f3Lookup(adapter), receipt);
  assert.deepEqual(await send(adapter, store, {}, execution), receipt);
  assert.equal(store.hasTransition(calls.admit[0].operationKey), false);
  await new Promise(resolve => setTimeout(resolve, 125));
  assert.deepEqual([attempts, starts, calls.admit.length], [1, 1, 1]);
});

test('SP-F3 C2 copied disposition keeps the typed refusal', async () => {
  const { AdapterError } = require(path.join(out, 'backend/hubAdapter'));
  const { store, adapter, calls } = fixture({ hub: { admit: request => ({
    result: 'existing', operationKey: request.operationKey, state: 'terminal', nativeTurn: 't-copy', outcome: 'success',
  }) } });
  const execution = { binding: 'copy', validate() {}, preserveReceipt() { throw new AdapterError('detached_binding_changed'); } };
  await assert.rejects(send(adapter, store, {}, execution), code('detached_binding_changed'));
  await assert.rejects(send(adapter, store, {}, execution), code('detached_binding_changed'));
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 0]);
});

function c2Operator(t, store, reconcilePilot) {
  const { installHubInterlockForTest } = require(path.join(out, 'backend/hubInterlock'));
  const interlock = new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }), pilotCompany: COMPANY, reconcilePilot });
  installHubInterlockForTest(interlock);
  const previous = process.env.ARGUS_S3A_OWNER_KEY;
  process.env.ARGUS_S3A_OWNER_KEY = PILOT_OWNER_KEY;
  t.after(() => {
    installHubInterlockForTest(undefined);
    if (previous === undefined) delete process.env.ARGUS_S3A_OWNER_KEY;
    else process.env.ARGUS_S3A_OWNER_KEY = previous;
  });
  const operator = require(path.join(out, 'backend/hubPilotOperator')).createHubPilotOperator();
  return { interlock, owner: (action, extra = {}) => operator(JSON.stringify({ type: 's3aPilot', action, ownerKey: PILOT_OWNER_KEY, ...extra })) };
}

test('SP-F3 C2 frozen recovery prioritizes a parked result over admission', async t => {
  let remote;
  const { store, adapter, client, calls } = fixture({ hub: {
    lookup: key => remote ?? { operationKey: key, state: 'authorized' },
    report: fact => { remote = fact; },
  } });
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  for (const state of ['admitted', 'terminal']) db.exec('CREATE TRIGGER c2_' + state
    + " BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='" + state + "' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  let starts = 0;
  await send(adapter, store, {}, { binding: 'test-binding', validate() {}, dispatch: async gate => {
    gate.commit('start', undefined, { selection: SELECTION });
    const proc = new (require('node:events').EventEmitter)();
    gate.observeProviderEnd(proc, () => true);
    ++starts;
    gate.admitted('native-parked');
    gate.ended('success', 'native-parked');
    proc.emit('close');
  } });
  const key = calls.admit[0].operationKey;
  await f3Wait(() => store.pendingTransitions.get(key)?.retry && store.providerEnds.get(key)?.retry);
  const { owner } = c2Operator(t, store, () => HubAdapter.reconcile(store, client, COMPANY));
  assert.equal((await owner('freeze')).ok, true);
  assert.equal((await owner('settle-journal', { operationId: key, quote: 'Provider ended.', quoteDate: '2026-12-21' })).code, 'hub_journal_end_pending');
  assert.equal((await owner('release', { sessionId: WORK })).code, 'hub_transition_outstanding');
  assert.equal(store.journal(key).state, 'intent');
  db.exec('DROP TRIGGER c2_terminal');
  assert.equal((await owner('release', { sessionId: WORK })).ok, true);
  assert.deepEqual([store.journal(key).nativeTurn, store.journal(key).outcome, remote.nativeTurn, remote.outcome],
    ['native-parked', 'success', 'native-parked', 'success']);
  assert.equal(store.hasTransition(key), false);
  assert.deepEqual([starts, calls.admit.length], [1, 1]);
});

test('SP-F3 C2 frozen operator recovers a local refusal without a Hub callback', async t => {
  const { store } = fixture();
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER c2_refusal BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='acknowledged' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  const { interlock, owner } = c2Operator(t, store);
  const uncertain = 'op:c2-uncertain';
  store.reserve(uncertain, REVIEW, 'fingerprint', OWNER);
  store.markUnknown(uncertain);
  const input = { text: 'stock', mode: 'edit' };
  interlock.tagPrincipal(input, 'owner-ui');
  let nativeStarts = 0;
  await assert.rejects(async () => {
    await interlock.admit({ sessionId: WORK, selection: SELECTION }, input, { active: false });
    ++nativeStarts;
  }, code('hub_admission_unknown'));
  const key = store.unsettled(COMPANY).find(row => row.identityKey === WORK).opKey;
  await f3Wait(() => store.pendingTransitions.get(key)?.retry);
  assert.equal((await owner('freeze')).ok, true);
  db.exec('DROP TRIGGER c2_refusal');
  assert.equal((await owner('release', { sessionId: WORK })).ok, true);
  assert.deepEqual([store.journal(key).state, store.journal(key).outcome], ['acknowledged', 'refused:hub_unavailable']);
  assert.equal((await owner('release', { sessionId: REVIEW })).code, 'hub_transition_outstanding');
  assert.equal(store.journal(uncertain).state, 'unknown');
  assert.equal(nativeStarts, 0);
});

test('SP-F3 C2 retry attempts yield while a worker holds the journal lock', async t => {
  const { store } = fixture();
  const key = 'op:c2-busy';
  store.reserve(key, WORK, 'fingerprint', OWNER);
  const { Worker } = require('node:worker_threads');
  const worker = new Worker("const { parentPort, workerData } = require('node:worker_threads');"
    + "const db = new (require('node:sqlite').DatabaseSync)(workerData);"
    + "db.exec('BEGIN IMMEDIATE'); parentPort.postMessage('locked');"
    + "const release = () => { db.exec('ROLLBACK'); db.close(); parentPort.close(); };"
    + "const timer = setTimeout(release, 9500); parentPort.once('message', () => { clearTimeout(timer); release(); });",
  { eval: true, workerData: store.file });
  const exited = new Promise(resolve => worker.once('exit', resolve));
  t.after(() => worker.terminate());
  await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  const attempts = [];
  let last = performance.now(), longestGap = 0;
  const monitor = setInterval(() => {
    const now = performance.now();
    longestGap = Math.max(longestGap, now - last);
    last = now;
  }, 10);
  t.after(() => clearInterval(monitor));
  assert.equal(store.persistTransition(key, () => {
    const start = performance.now();
    try { return store.markUnknown(key); } finally { attempts.push(performance.now() - start); }
  }), undefined);
  assert.ok(attempts[0] >= 4000);
  last = performance.now();
  await f3Wait(() => store.pendingTransitions.get(key)?.retry || !store.hasTransition(key), 8000);
  if (store.hasTransition(key)) store.retryTransitions(key);
  assert.ok(Math.max(longestGap, ...attempts.slice(1)) < 1000, JSON.stringify({ attempts, longestGap }));
  assert.equal(attempts.length, 7);
  worker.postMessage('release');
  await exited;
  store.retryTransitions(key);
  assert.equal(store.journal(key).state, 'unknown');
});

for (const readopt of [false, true]) test(`round 2: reservation checks the target after reconciliation (re-adopt=${readopt})`, async () => {
  let peer;
  const { store, adapter, calls } = fixture({ hub: {
    lookup: async operationKey => {
      peer.beginTransition(WORK, 'release', 'release-before-reserve', COMPANY);
      peer.resolveTransition(WORK, 'release-before-reserve', 'commit');
      if (readopt) manage(peer, WORK, { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w/work', parent: 'super' }, { mode: 'edit' });
      return { operationKey, state: 'terminal', version: 4, nativeTurn: 'review-turn', outcome: 'success' };
    },
    admit: async () => { throw new HubOutcomeUnknown(); },
  } });
  peer = new HubInterlockStore(store.file);
  store.reserve('op:held-review', REVIEW, 'review-digest', OWNER);
  store.claimIntent('op:held-review', () => undefined);
  store.markAdmitted('op:held-review', 'review-turn');
  const result = await send(adapter, store);
  assert.equal(calls.admit.length, 0);
  assert.equal(result.outcome, 'hub_identity_changed');
  const reopened = new HubInterlockStore(store.file);
  const staleKey = 'op:' + require('node:crypto').createHash('sha256').update('detached:op-1').digest('hex').slice(0, 48);
  assert.equal(reopened.journal(staleKey), undefined);
  assert.equal(reopened.usedUnits(), 0);
  assert.equal(reopened.unsettled(COMPANY).length, 0);
});

for (const [change, expected] of [['cancel', 'hub_cancelled'], ['freeze', 'hub_company_frozen'], ['clock', 'hub_window_passed']]) {
  test(`round 2: the final frame rechecks ${change} after committing the legacy receipt`, async () => {
    const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
    const file = storeFile();
    provisionDetachedReceipts(file, 'round-two');
    const legacy = new DetachedReceipts(file, 'round-two', () => true);
    let clock = 0;
    let frames = 0;
    const { store, adapter, calls } = fixture({ now: () => clock });
    const peer = new HubInterlockStore(store.file);
    const receipt = await send(adapter, store, {}, {
      binding: 'binding', stopped: () => false, validate() {},
      revokeWrite: () => legacy.revokeUnwritten('op-1'),
      async dispatch(gate) {
        gate.commit('start', () => {
          legacy.claim('op-1', WORK, 'binding', 'digest', 1);
          legacy.beforeWrite('op-1');
          if (change === 'cancel') peer.advanceCancellation(WORK);
          if (change === 'freeze') peer.setCompanyMode(COMPANY, 'frozen', 2);
        }, { selection: SELECTION });
        if (change === 'clock') clock = 10000;
        gate.beforeNativeWrite();
        frames++;
      },
    });
    assert.equal(frames, 0);
    assert.equal(receipt.outcome, expected);
    assert.equal(legacy.lookup('op-1', 'binding').status, 'refused');
    assert.equal(store.journal(calls.admit[0].operationKey).state, 'acknowledged');
    assert.deepEqual(calls.report.map(fact => fact.state), ['abandoned']);
  });
}

for (const startup of [true, false]) test(`round 2: terminal proof settles and mirrors once (startup=${startup})`, async () => {
  const { createHash } = require('node:crypto');
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const operationId = 'recovery-probe';
  const opKey = 'op:' + createHash('sha256').update('detached:' + operationId).digest('hex').slice(0, 48);
  const terminal = { operationKey: opKey, state: 'terminal', nativeTurn: 'remote-turn', outcome: 'success', version: 4 };
  const waiters = [];
  const { store, adapter, client, calls } = fixture({ hub: { lookup: async () => startup ? terminal : new Promise(resolve => {
    waiters.push(resolve);
    if (waiters.length === 2) for (const ready of waiters) ready(terminal);
  }) } });
  const file = storeFile();
  provisionDetachedReceipts(file, 'recovery');
  const legacy = new DetachedReceipts(file, 'recovery', () => true);
  let copies = 0;
  const save = (receipt, digest) => { copies++; legacy.preserveHubReceipt(receipt, WORK, 'binding', 1, digest); };
  store.reserve(opKey, WORK, 'hub-digest', OWNER, 'legacy-digest', undefined, { operationId, binding: 'binding', revision: 1 });
  store.markUnknown(opKey);
  const fresh = new HubInterlockStore(store.file);
  if (startup) {
    await assert.rejects(() => HubAdapter.reconcile(fresh, client, COMPANY, undefined, undefined, undefined, () => {
      throw Error('private legacy mirror unavailable');
    }), /private legacy mirror unavailable/);
    assert.equal(fresh.journal(opKey).state, 'terminal');
    assert.throws(() => fresh.beginTransition(WORK, 'release', 'release-before-mirror', COMPANY), /hub_transition_outstanding/);
    await HubAdapter.reconcile(fresh, client, COMPANY, undefined, undefined, undefined,
      (receipt, _record, fence) => save(receipt, fence.digest));
  }
  const msg = { type: 'getDetachedReceipt', company: COMPANY, goal: 'task-1', key: 'work', sessionId: WORK, agentToken: 'token-super', operationId };
  const results = await Promise.all([adapter.getDetachedReceipt(msg, save), adapter.getDetachedReceipt(msg, save)]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].turnId, terminal.nativeTurn);
  assert.equal(copies, 1);
  assert.equal(fresh.journal(opKey).version, 4);
  assert.equal(legacy.lookup(operationId, 'binding', 'legacy-digest').status, 'terminal');
  assert.equal(calls.dispatch.length, 0);
  assert.equal(fresh.usedUnits(), 0);
});

test('an older lookup reply returns the terminal receipt recorded by a newer reply', async () => {
  const { createHash } = require('node:crypto');
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const operationId = 'ordered-recovery';
  const opKey = 'op:' + createHash('sha256').update('detached:' + operationId).digest('hex').slice(0, 48);
  const replies = [];
  const { store, adapter } = fixture({ hub: { lookup: () => new Promise(resolve => replies.push(resolve)) } });
  const file = storeFile();
  provisionDetachedReceipts(file, 'ordered');
  const legacy = new DetachedReceipts(file, 'ordered', () => true);
  const save = (receipt, digest) => legacy.preserveHubReceipt(receipt, WORK, 'binding', 1, digest);
  store.reserve(opKey, WORK, 'hub-digest', OWNER, 'legacy-digest', undefined, { operationId, binding: 'binding', revision: 1 });
  store.markUnknown(opKey);
  const msg = { type: 'getDetachedReceipt', company: COMPANY, goal: 'task-1', key: 'work', sessionId: WORK, agentToken: 'token-super', operationId };
  const older = adapter.getDetachedReceipt(msg, save);
  const newer = adapter.getDetachedReceipt(msg, save);
  assert.equal(replies.length, 2);
  replies[1]({ operationKey: opKey, state: 'terminal', nativeTurn: 'remote-turn', outcome: 'success', version: 4 });
  const recorded = await newer;
  replies[0]({ operationKey: opKey, state: 'admitted', nativeTurn: 'remote-turn', version: 3 });
  assert.deepEqual(await older, recorded);
  assert.equal(recorded.status, 'terminal');
  assert.equal(legacy.lookup(operationId, 'binding', 'legacy-digest').status, 'terminal');
  assert.equal(store.usedUnits(), 0);
});

test('frozen rollback lists a copied admission until restart recovery mirrors its terminal receipt', async t => {
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  let hubState = 'admitted';
  const { store, adapter, client, calls } = fixture({ hub: {
    admit: async request => ({ result: 'existing', operationKey: request.operationKey, state: 'admitted', version: 2, nativeTurn: 'turn-remote' }),
    lookup: async operationKey => hubState === 'admitted'
      ? { operationKey, state: 'admitted', version: 2, nativeTurn: 'turn-remote' }
      : { operationKey, state: 'terminal', version: 3, nativeTurn: 'turn-remote', outcome: 'success' },
  } });
  const file = storeFile();
  provisionDetachedReceipts(file, 'frozen');
  const legacy = new DetachedReceipts(file, 'frozen', () => true);
  const save = (receipt, digest) => legacy.preserveHubReceipt(receipt, WORK, 'binding', 1, digest);
  const receipt = await send(adapter, store, {}, {
    binding: 'binding', stopped: () => false, validate() {}, legacyDigest: 'legacy-digest', legacyRevision: 1,
    preserveReceipt: save, dispatch: async () => assert.fail('existing admission must not dispatch'),
  });
  assert.equal(receipt.status, 'admitted');
  store.setCompanyMode(COMPANY, 'frozen', 2);
  hubState = 'terminal';
  const ownerKey = PILOT_OWNER_KEY;
  process.env.ARGUS_S3A_OWNER_KEY = ownerKey;
  const { createHubPilotOperator } = require(path.join(out, 'backend/hubPilotOperator'));
  const { installHubInterlockForTest } = require(path.join(out, 'backend/hubInterlock'));
  installHubInterlockForTest(new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }) }));
  t.after(() => installHubInterlockForTest(undefined));
  const operator = createHubPilotOperator();
  const refused = await operator(JSON.stringify({ type: 's3aPilot', action: 'release', sessionId: WORK, ownerKey }));
  assert.equal(refused.code, 'hub_transition_outstanding');
  const outstanding = store.outstandingOperations(COMPANY, WORK);
  assert.equal(outstanding.length, 1);
  assert.equal(outstanding[0].operationId, 'op-1');
  assert.equal(outstanding[0].sessionId, WORK);
  assert.deepEqual(refused.outstanding, outstanding);
  const reopened = new HubInterlockStore(store.file);
  await HubAdapter.reconcile(reopened, client, COMPANY, undefined, undefined, undefined,
    (value, record, context) => legacy.preserveHubReceipt(value, record.identityKey, context.binding, context.revision, context.digest));
  assert.equal(legacy.lookup('op-1', 'binding').status, 'terminal');
  assert.equal(reopened.releasePilotBinding(WORK, COMPANY).state, 'plain');
  assert.equal(reopened.usedUnits(), 0);
  assert.equal(calls.dispatch.length, 0);
});

for (const applied of [true, false]) test(`round 1: released worker terminal acknowledgement after reopening (Hub applied=${applied})`, async () => {
  let attempts = 0;
  let disposition = 'admitted';
  const { adapter, store, client, calls } = fixture({ hub: {
    report: async fact => {
      if (fact.state !== 'terminal') return;
      if (++attempts === 1) {
        if (applied) disposition = 'terminal';
        throw new HubOutcomeUnknown();
      }
      disposition = 'terminal';
    },
    lookup: async operationKey => ({ operationKey, state: disposition, nativeTurn: 'tracked',
      ...(disposition === 'terminal' ? { outcome: 'success', version: 4 } : { version: 3 }) }),
  } });
  await send(adapter, store, {}, {
    binding: 'binding', stopped: () => false, validate: () => {},
    async dispatch(gate) {
      gate.commit('start', undefined, { selection: SELECTION });
      gate.admitted('tracked');
      gate.ended('success', 'tracked');
    },
  });
  const opKey = calls.admit[0].operationKey;
  assert.equal(store.usedUnits(), 3);
  store.beginTransition(WORK, 'release', 'release-lost-terminal', COMPANY);
  store.resolveTransition(WORK, 'release-lost-terminal', 'commit');
  const fresh = new HubInterlockStore(store.file);
  await HubAdapter.reconcile(fresh, client, COMPANY);
  const final = fresh.journal(opKey);
  assert.equal(final.state, 'acknowledged');
  assert.equal(fresh.usedUnits(), 0);
  await HubAdapter.reconcile(fresh, client, COMPANY);
  assert.equal(fresh.journal(opKey).version, final.version);
  assert.equal(attempts, applied ? 1 : 2);
});

test('round 1: an elapsed RPC deadline wins even when the admission resolves before the timer', async () => {
  let time = 0;
  const { adapter, store, calls } = fixture({ now: () => time, admitTimeoutMs: 5, hub: { admit: async request => {
    time += 30;
    // Block this tick so the real timeout cannot run before this resolved reply.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    return { result: 'authorized', operationKey: request.operationKey, bindingGeneration: 1, windowMs: 10000 };
  } } });
  assert.equal((await send(adapter, store)).status, 'dispatch-unknown');
  assert.equal(store.journal(calls.admit[0].operationKey).state, 'unknown');
  assert.equal(calls.dispatch.length, 0);
  assert.equal(calls.report.length, 0);
});

test('round 1: a private legacy receipt lock consumes the grant at the native callback', async () => {
  const { Worker } = require('node:worker_threads');
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const file = storeFile();
  provisionDetachedReceipts(file, 'private-ledger');
  const legacy = new DetachedReceipts(file, 'private-ledger', () => true);
  const handshake = new Int32Array(new SharedArrayBuffer(12));
  const lock = new Worker(`
    const { workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const control = new Int32Array(workerData.buffer);
    Atomics.wait(control, 0, 0, 1000);
    const db = new DatabaseSync(workerData.file);
    db.exec('BEGIN IMMEDIATE');
    try {
      Atomics.store(control, 1, 1);
      Atomics.notify(control, 1);
      Atomics.wait(control, 0, 1, 100);
      Atomics.store(control, 2, 70);
    } finally {
      db.exec('ROLLBACK');
      db.close();
    }`, { eval: true, workerData: { file, buffer: handshake.buffer } });
  const exit = new Promise((resolve, reject) => { lock.once('exit', resolve); lock.once('error', reject); });
  let writes = 0;
  const { adapter, store, calls } = fixture({ now: () => Atomics.load(handshake, 2), hub: { admit: async request => ({
    result: 'authorized', operationKey: request.operationKey, bindingGeneration: 1, windowMs: 1035,
  }) } });
  const receipt = await send(adapter, store, {}, {
    binding: 'binding', stopped: () => false, validate: () => {},
    revokeWrite: () => legacy.revokeUnwritten('op-1'),
    async dispatch(gate) {
      gate.commit('start', () => {
        assert.equal(legacy.claim('op-1', WORK, 'binding', 'digest', 1), true);
        Atomics.store(handshake, 0, 1);
        Atomics.notify(handshake, 0);
        if (Atomics.load(handshake, 1) === 0) assert.equal(Atomics.wait(handshake, 1, 0, 2000), 'ok');
        legacy.beforeWrite('op-1');
      }, { selection: SELECTION });
      gate.beforeNativeWrite?.();
      writes++;
    },
  });
  assert.equal(await exit, 0);
  assert.equal(Atomics.load(handshake, 1), 1);
  assert.equal(writes, 0);
  assert.equal(receipt.outcome, 'hub_window_passed');
  assert.equal(legacy.lookup('op-1', 'binding').status, 'refused');
  assert.deepEqual(calls.report.map(fact => fact.state), ['abandoned']);
  assert.equal(store.journal(calls.admit[0].operationKey).state, 'acknowledged');
});

for (const method of ['findNode', 'managedNode', 'companyNodes']) {
  test(`round 1: ${method} reads binding and generation from one snapshot`, () => {
    const { DatabaseSync } = require('node:sqlite');
    const { store } = fixture();
    const peer = new HubInterlockStore(store.file);
    const prepare = DatabaseSync.prototype.prepare;
    let swapped = false;
    DatabaseSync.prototype.prepare = function(sql) {
      const statement = prepare.call(this, sql);
      if (!/select .*from hub_binding(?:\s|$)/is.test(sql) || swapped) return statement;
      const read = method === 'companyNodes' ? 'all' : 'get';
      const original = statement[read].bind(statement);
      statement[read] = (...args) => {
        const row = original(...args);
        swapped = true;
        peer.beginTransition(WORK, 'release', 'swap-old', COMPANY);
        peer.resolveTransition(WORK, 'swap-old', 'commit');
        manage(peer, WORK, { team: 'successor', nodeKey: 'new-key', role: 'work', workspace: 'D:/w/work', parent: 'super' },
          { mode: 'edit', generation: 2 });
        return row;
      };
      return statement;
    };
    try {
      const read = method === 'companyNodes' ? store.companyNodes(COMPANY).find(row => row.identity.key === WORK)
        : method === 'managedNode' ? store.managedNode(WORK) : store.findNode(COMPANY, 'task-1', 'work');
      assert.equal(swapped, true);
      assert.deepEqual([read.node.team, read.node.nodeKey, read.identity.bindingGeneration], ['task-1', 'work', 1]);
    } finally { DatabaseSync.prototype.prepare = prepare; }
    assert.equal(store.findNode(COMPANY, 'successor', 'new-key').identity.bindingGeneration, 2);
  });
}

test('accepted adapter Stop fences held admission with durable cancellation and no write', async () => {
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const { adapter, store, calls } = fixture({ hub: { admit: async request => {
    entered();
    await hold;
    return { result: 'authorized', operationKey: request.operationKey, bindingGeneration: 1, windowMs: 10000 };
  } } });
  const request = send(adapter, store);
  await waiting;
  const generation = store.cancellation(WORK);
  assert.equal(adapter.stop({ expectedSessionId: WORK }, { ui: true }).type, 'sessionStopAccepted');
  release();
  const receipt = await request;
  assert.equal(receipt.outcome, 'hub_cancelled');
  assert.equal(store.cancellation(WORK), generation + 1);
  assert.deepEqual(calls.interrupt, [WORK]);
  assert.equal(calls.dispatch.length, 0);
});

test('reopened pilot journal looks up a dead pending operation and an unknown operation before admitting', async () => {
  const order = [];
  const { adapter, store } = fixture({ hub: {
    admit: async request => {
      order.push('admit');
      return { result: 'authorized', operationKey: request.operationKey, bindingGeneration: 1, windowMs: 10000 };
    },
    lookup: async operationKey => { order.push(operationKey); return { operationKey, state: 'unknown-key' }; },
  } });
  const { spawnSync } = require('node:child_process');
  const previous = spawnSync(process.execPath, ['-e', `
    const {HubInterlockStore}=require(process.argv[1]);
    const store=new HubInterlockStore(process.argv[2]);
    const owner={pid:process.pid,instance:'previous-pilot-process'};
    store.reserve('op:pending',process.argv[3],'digest',owner);
    store.reserve('op:unknown',process.argv[4],'digest',owner);
    store.markUnknown('op:unknown');`, path.join(out, 'backend/hubInterlockStore'), store.file, WORK, REVIEW],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(previous.status, 0, previous.stderr);
  const reopened = new HubInterlockStore(store.file);
  new HubInterlock({ store: reopened });
  const result = await send(adapter, reopened);
  assert.equal(result.status, 'admitted');
  assert.deepEqual(order, ['op:pending', 'op:unknown', 'admit']);
  assert.ok(['abandoned', 'acknowledged'].includes(reopened.journal('op:pending').state));
  assert.ok(['abandoned', 'acknowledged'].includes(reopened.journal('op:unknown').state));
});

// Pilot backlog SP-A11: a power loss left an admitted detached row and an owner-UI intent row of the old boot;
// every send and both mode transitions were refused.
function previousBoot(file, script) {
  const { spawnSync } = require('node:child_process');
  const run = spawnSync(process.execPath, ['-e', `
    const {HubInterlockStore}=require(process.argv[1]);
    const store=new HubInterlockStore(process.argv[2]);
    const owner={pid:process.pid,instance:'previous-boot-process'};
    const [WORK,SUPER,REVIEW]=process.argv.slice(3);${script}`, path.join(out, 'backend/hubInterlockStore'), file, WORK, SUPER, REVIEW],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
}
test('rows of an earlier boot become owner_lost, are reported above the Hub version and settle the detached ledger', async () => {
  const order = [], preserved = [];
  const { adapter, store, calls } = fixture({ preserve: (receipt, record, context) => preserved.push({ receipt, key: record.opKey, context }), hub: {
    admit: async request => {
      order.push('admit');
      return { result: 'authorized', operationKey: request.operationKey, bindingGeneration: 1, windowMs: 10000 };
    },
    lookup: async operationKey => {
      order.push(operationKey);
      return operationKey === 'op:admitted'
        ? { operationKey, state: 'admitted', nativeTurn: 'turn-lost', version: 3 }
        : { operationKey, state: 'admitted', version: 2 };
    },
  } });
  previousBoot(store.file, `
    store.reserve('op:admitted',WORK,'digest',owner,'legacy-digest',undefined,{operationId:'lost-op',binding:'b-1',revision:7});
    store.claimIntent('op:admitted',()=>undefined);
    store.markAdmitted('op:admitted','turn-lost');
    store.reserve('op:intent',SUPER,'digest',owner);
    store.claimIntent('op:intent',()=>undefined);`);
  const reopened = new HubInterlockStore(store.file);
  new HubInterlock({ store: reopened, bootedAt: Date.now() + 1 });
  assert.deepEqual([reopened.journal('op:admitted').state, reopened.journal('op:admitted').outcome, reopened.journal('op:admitted').nativeTurn],
    ['terminal', 'owner_lost', 'turn-lost']);
  assert.equal(reopened.journal('op:intent').state, 'terminal');
  const result = await send(adapter, reopened);
  assert.equal(result.status, 'admitted');
  assert.deepEqual(order, ['op:admitted', 'op:intent', 'admit']);
  const facts = calls.report.filter(fact => ['op:admitted', 'op:intent'].includes(fact.operationKey));
  assert.deepEqual(facts.map(fact => [fact.operationKey, fact.state, fact.outcome, fact.nativeTurn]),
    [['op:admitted', 'terminal', 'owner_lost', 'turn-lost'], ['op:intent', 'terminal', 'owner_lost', undefined]]);
  const hubVersion = { 'op:admitted': 3, 'op:intent': 2 };
  assert.ok(facts.every(fact => fact.version > hubVersion[fact.operationKey]), 'each terminal fact must carry a version above its Hub row');
  assert.deepEqual(preserved.map(each => [each.key, each.receipt, each.context.operationId]),
    [['op:admitted', { operationId: 'lost-op', turnId: 'turn-lost', status: 'terminal', outcome: 'interrupted' }, 'lost-op']]);
  assert.equal(reopened.journal('op:admitted').state, 'acknowledged');
  assert.equal(reopened.journal('op:intent').state, 'acknowledged');
  // The receipt never claims a lost write was refused.
  assert.deepEqual(receiptOf('lost-op', reopened.journal('op:admitted')), { operationId: 'lost-op', turnId: 'turn-lost', status: 'terminal', outcome: 'interrupted' });
  assert.deepEqual(receiptOf('intent-op', reopened.journal('op:intent')), { operationId: 'intent-op', status: 'dispatch-unknown' });
});

test('a row written in the current boot stays admitted even when its process is gone', async () => {
  const { store } = fixture();
  previousBoot(store.file, `
    store.reserve('op:this-boot',WORK,'digest',owner);
    store.claimIntent('op:this-boot',()=>undefined);
    store.markAdmitted('op:this-boot','turn-maybe-running');`);
  const bootedAt = Date.now() - 60_000;
  new HubInterlock({ store, bootedAt, alive: () => false });
  assert.equal(store.journal('op:this-boot').state, 'admitted', 'a provider launched through a shell may outlive its daemon');
  new HubInterlock({ store, bootedAt: Date.now() + 1 });
  assert.equal(store.journal('op:this-boot').state, 'terminal');
});

test('an owner_lost row meets a Hub terminal fact for the same turn and takes the Hub outcome', async () => {
  const preserved = [];
  const { adapter, store, calls } = fixture({ preserve: receipt => preserved.push(receipt), hub: {
    lookup: async operationKey => operationKey === 'op:finished'
      ? { operationKey, state: 'terminal', nativeTurn: 'turn-done', outcome: 'success', version: 4 }
      : { operationKey, state: 'unknown-key' },
  } });
  previousBoot(store.file, `
    store.reserve('op:finished',REVIEW,'digest',owner,'legacy-digest',undefined,{operationId:'done-op',binding:'b-2',revision:3});
    store.claimIntent('op:finished',()=>undefined);
    store.markAdmitted('op:finished','turn-done');`);
  new HubInterlock({ store, bootedAt: Date.now() + 1 });
  const result = await send(adapter, store);
  assert.equal(result.status, 'admitted');
  assert.equal(calls.report.filter(fact => fact.operationKey === 'op:finished').length, 0, 'nothing to report: the Hub already holds the terminal fact');
  assert.deepEqual(preserved, [{ operationId: 'done-op', turnId: 'turn-done', status: 'terminal', outcome: 'success' }]);
  assert.equal(store.journal('op:finished').state, 'acknowledged');
});

function recoveredDetached({ localTurn = true, remoteOutcome, failFirstMirror = false } = {}) {
  const { createHash } = require('node:crypto');
  const { DatabaseSync } = require('node:sqlite');
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const operationId = 'receiving-recovery', binding = 'receiving-binding', digest = 'receiving-digest';
  const opKey = 'op:' + createHash('sha256').update('detached:' + operationId).digest('hex').slice(0, 48);
  const file = storeFile(), nativeTurn = 'receiving-turn';
  provisionDetachedReceipts(file, 'receiving');
  const ledger = new DetachedReceipts(file, 'receiving', () => true);
  let remote = remoteOutcome
    ? { operationKey: opKey, state: 'terminal', nativeTurn, outcome: remoteOutcome, version: 4 }
    : { operationKey: opKey, state: 'admitted', nativeTurn, version: 3 };
  let mirrors = 0, lookupUnavailable = false;
  const preserve = (receipt, record, context) => {
    if (++mirrors === 1 && failFirstMirror) throw Error('Fixture mirror unavailable');
    ledger.preserveHubReceipt(receipt, record.identityKey, context.binding, context.revision, context.digest, record.state === 'acknowledged');
  };
  const { store, adapter, calls, client } = fixture({ preserve, hub: {
    lookup: async operationKey => {
      assert.equal(operationKey, opKey);
      if (lookupUnavailable) throw new HubUnavailable();
      return remote;
    },
    report: async fact => { if (fact.operationKey === opKey) remote = fact; },
  }, dispatch: async () => {
    assert.equal(ledger.claim('op-1', WORK, binding, 'next-digest', 1), true);
    ledger.beforeWrite('op-1');
    ledger.accepted('op-1', 'next-turn');
    return { nativeTurn: 'next-turn' };
  } });
  assert.equal(ledger.claim(operationId, WORK, binding, digest, 1), true);
  ledger.beforeWrite(operationId);
  if (localTurn) ledger.accepted(operationId, nativeTurn);
  previousBoot(store.file, `
    store.reserve(${JSON.stringify(opKey)},WORK,'hub-digest',owner,${JSON.stringify(digest)},undefined,
      ${JSON.stringify({ operationId, binding, revision: 1 })});
    store.claimIntent(${JSON.stringify(opKey)},()=>undefined);
    ${localTurn ? `store.markAdmitted(${JSON.stringify(opKey)},${JSON.stringify(nativeTurn)});` : ''}`);
  return {
    ledger, file, binding, digest, store, adapter, calls, client, opKey, operationId, nativeTurn,
    nextReceipt: () => ledger.lookup('op-1', binding, 'next-digest'),
    saved: () => ledger.lookup(operationId, binding, digest),
    lookup: (save, read, service = adapter) => service.getDetachedReceipt({ operationId, sessionId: WORK, company: COMPANY,
      goal: 'task-1', key: 'work', agentToken: 'token-super' }, save, read),
    setLookupUnavailable: unavailable => { lookupUnavailable = unavailable; },
    setRemoteTurn: turn => { remote = { ...remote, nativeTurn: turn }; },
    reconcile: (fresh = new HubInterlockStore(store.file)) =>
      HubAdapter.reconcile(fresh, client, COMPANY, undefined, undefined, undefined, preserve),
    recover: () => new HubInterlock({ store, bootedAt: Date.now() + 1 }),
    mirrorAttempts: () => mirrors,
    ageLedger() {
      const db = new DatabaseSync(file);
      try { db.prepare('UPDATE detached_send_v1 SET boot=? WHERE operation=?').run('previous-boot', operationId); }
      finally { db.close(); }
    },
    settleOwner() {
      this.ageLedger();
      ledger.settleStale(ledger.staleSettlementCandidate(operationId), 'Receiving turn ended at restart', '2026-12-20', () => {});
    },
  };
}

test('SP-A12 owner settlement unblocks journal recovery and the next worker send', async () => {
  const f = recoveredDetached();
  f.settleOwner();
  const settled = f.saved();
  assert.equal(settled.ownerSettled, true);
  f.recover();
  await f.reconcile();
  assert.equal(f.store.journal(f.opKey).state, 'acknowledged');
  assert.equal(f.store.usedUnits(), 0);
  assert.deepEqual(f.saved(), settled);
  const next = await send(f.adapter, f.store);
  assert.equal(next.status, 'admitted');
  assert.deepEqual([f.nextReceipt().status, f.nextReceipt().turnId], ['admitted', next.turnId]);
  assert.deepEqual(await send(f.adapter, f.store), next);
  assert.deepEqual([f.calls.admit.length, f.calls.dispatch.length], [1, 1]);
});

test('SP-A12 a conflicting non-owner terminal fact still fences the journal', async () => {
  const f = recoveredDetached();
  f.ledger.terminal(f.operationId, f.nativeTurn, 'success');
  const settled = f.saved();
  f.recover();
  await assert.rejects(f.reconcile, code('hub_dispatch_pending'));
  assert.equal(f.store.journal(f.opKey).state, 'terminal');
  assert.deepEqual(f.saved(), settled);
  await assert.rejects(() => send(f.adapter, f.store), code('hub_dispatch_pending'));
  assert.deepEqual([f.calls.admit.length, f.calls.dispatch.length], [0, 0]);
});

for (const scenario of ['Hub success', 'Hub supplies turn', 'mirror retry', 'lookup before mirror retry']) {
  test(`SP-A13 recovered journal and detached ledger agree after ${scenario}`, async () => {
    const failFirstMirror = scenario.includes('mirror retry');
    const f = recoveredDetached({ localTurn: scenario !== 'Hub supplies turn',
      remoteOutcome: failFirstMirror ? undefined : 'success', failFirstMirror });
    f.recover();
    if (failFirstMirror) {
      await assert.rejects(f.reconcile, code('hub_dispatch_pending'));
      const outstanding = f.store.journal(f.opKey);
      assert.equal(outstanding.state, 'terminal');
      assert.equal(f.saved().status, 'admitted');
      if (scenario === 'lookup before mirror retry') {
        await f.lookup();
        assert.deepEqual(f.store.journal(f.opKey), outstanding);
        assert.equal(f.saved().status, 'admitted');
      }
    }
    await f.reconcile();
    const final = f.store.journal(f.opKey);
    assert.deepEqual([final.state, final.nativeTurn, final.outcome],
      ['acknowledged', f.nativeTurn, failFirstMirror ? 'owner_lost' : 'success']);
    const { version, sessionId, ...receipt } = f.saved();
    assert.deepEqual([version, sessionId], [1, WORK]);
    assert.deepEqual(await f.lookup(), receipt);
    assert.deepEqual(receipt, { operationId: f.operationId, status: 'terminal', turnId: f.nativeTurn,
      outcome: failFirstMirror ? 'interrupted' : 'success' });
    await f.reconcile();
    assert.deepEqual(f.store.journal(f.opKey), final);
    assert.equal(f.mirrorAttempts(), failFirstMirror ? 2 : 1);
    assert.equal(f.store.usedUnits(), 0);
    assert.deepEqual([f.calls.report.length, f.calls.admit.length, f.calls.dispatch.length], [Number(failFirstMirror), 0, 0]);
  });
}

for (const acknowledged of [false, true]) {
  test(`SP-A12 correction: upgrade reads a legacy ${acknowledged ? 'acknowledged' : 'outstanding'} receipt`,
    { skip: !process.env.SP_A12_LEGACY_OUT && 'Set SP_A12_LEGACY_OUT to a build of 55077a5' }, async () => {
      const oldOut = process.env.SP_A12_LEGACY_OUT;
      const { HubAdapter: OldAdapter } = require(path.join(oldOut, 'backend/hubAdapter'));
      const { HubInterlockStore: OldStore } = require(path.join(oldOut, 'backend/hubInterlockStore'));
      const { DetachedReceipts: OldLedger } = require(path.join(oldOut, 'backend/detachedReceipt'));
      const f = recoveredDetached();
      f.recover();
      const oldStore = new OldStore(f.store.file);
      const oldLedger = new OldLedger(f.file, 'receiving', () => true);
      const runOld = preserve => OldAdapter.reconcile(oldStore, f.client, COMPANY, undefined, undefined, undefined, preserve);
      await assert.rejects(() => runOld(() => { throw Error('Fixture mirror unavailable'); }), code('hub_dispatch_pending'));
      if (!acknowledged) oldStore.acknowledge = () => { throw Error('Fixture stopped after ledger commit'); };
      const mirror = () => runOld((receipt, row, ctx) =>
        oldLedger.preserveHubReceipt(receipt, row.identityKey, ctx.binding, ctx.revision, ctx.digest));
      if (acknowledged) await mirror();
      else await assert.rejects(mirror, /Fixture stopped after ledger commit/);
      assert.equal(oldLedger.lookup(f.operationId, f.binding, f.digest).outcome, 'owner_lost');
      assert.equal(f.store.journal(f.opKey).state, acknowledged ? 'acknowledged' : 'terminal');
      await f.reconcile();
      await f.reconcile();
      assert.equal(f.store.usedUnits(), 0);
      assert.equal(f.saved().outcome, 'interrupted');
      assert.equal((await f.lookup()).outcome, 'interrupted');
      assert.equal((await send(f.adapter, f.store)).status, 'admitted');
      assert.deepEqual([f.calls.admit.length, f.calls.dispatch.length], [1, 1]);
    });
}

for (const localTurn of [true, false]) {
  test(`SP-A12 correction: owner audit survives a Hub success with local turn=${localTurn}`, async () => {
    const f = recoveredDetached({ localTurn, remoteOutcome: 'success' });
    f.settleOwner();
    f.recover();
    await f.reconcile();
    await f.reconcile();
    const { ownerSettled, outcome, turnId } = f.saved();
    assert.deepEqual([ownerSettled, outcome, turnId], [true, 'success', f.nativeTurn]);
    assert.deepEqual(await f.lookup(), { operationId: f.operationId, status: 'terminal', outcome, turnId });
    assert.equal(f.store.journal(f.opKey).state, 'acknowledged');
  });

  test(`SP-A13 correction: lookup completes recovery after a stop between commits with local turn=${localTurn}`, async () => {
    const f = recoveredDetached({ localTurn, remoteOutcome: 'success' });
    f.recover();
    const interrupted = new HubInterlockStore(f.store.file);
    interrupted.acknowledge = () => { throw Error('Fixture stopped after ledger commit'); };
    await assert.rejects(() => f.reconcile(interrupted), /Fixture stopped after ledger commit/);
    assert.equal(f.saved().outcome, 'success');
    assert.equal(f.store.usedUnits(), 3);
    const receipt = await f.lookup((value, digest) => f.ledger.preserveHubReceipt(value, WORK, f.binding, 1, digest));
    assert.deepEqual(receipt, { operationId: f.operationId, status: 'terminal', outcome: 'success', turnId: f.nativeTurn });
    assert.deepEqual([f.store.journal(f.opKey).state, f.store.usedUnits()], ['acknowledged', 0]);
    assert.equal(f.calls.dispatch.length, 0);
  });
}

for (const legacyCase of ['premature lookup', 'Hub success with local turn', 'Hub success without local turn']) {
  test(`SP-A12 cycle 2: repairs an acknowledged legacy receipt after ${legacyCase}`,
    { skip: !process.env.SP_A12_LEGACY_OUT && 'Set SP_A12_LEGACY_OUT to a build of 55077a5' }, async () => {
      const oldOut = process.env.SP_A12_LEGACY_OUT;
      const { HubAdapter: OldAdapter } = require(path.join(oldOut, 'backend/hubAdapter'));
      const { HubInterlockStore: OldStore } = require(path.join(oldOut, 'backend/hubInterlockStore'));
      const { DetachedReceipts: OldLedger } = require(path.join(oldOut, 'backend/detachedReceipt'));
      const premature = legacyCase === 'premature lookup';
      const f = recoveredDetached({ localTurn: legacyCase !== 'Hub success without local turn',
        remoteOutcome: premature ? undefined : 'success' });
      f.recover();
      const oldStore = new OldStore(f.store.file);
      const oldLedger = new OldLedger(f.file, 'receiving', () => true);
      const old = new OldAdapter({ ...f.adapter.deps, store: oldStore });
      const runOld = mirror => OldAdapter.reconcile(oldStore, f.client, COMPANY, undefined, undefined, undefined, mirror);
      if (premature) {
        f.ageLedger();
        await assert.rejects(() => runOld(() => { throw Error('Fixture mirror unavailable'); }), code('hub_dispatch_pending'));
        await f.lookup(undefined, undefined, old);
        assert.equal(f.saved().status, 'outcome-unknown');
        f.setRemoteTurn('wrong-turn');
        await f.reconcile();
        assert.equal(f.saved().status, 'outcome-unknown');
        assert.equal(f.ledger.claim('insufficient-proof', WORK, f.binding, 'probe-digest', 1), true);
        assert.throws(() => f.ledger.beforeWrite('insufficient-proof'), /receipt_unresolved_dispatch/);
        f.setRemoteTurn(f.nativeTurn);
      } else await runOld((receipt, row, ctx) =>
        oldLedger.preserveHubReceipt(receipt, row.identityKey, ctx.binding, ctx.revision, ctx.digest));
      assert.deepEqual([f.store.journal(f.opKey).state, f.store.usedUnits()], ['acknowledged', 0]);
      await f.reconcile();
      const repaired = f.store.journal(f.opKey);
      await f.reconcile();
      assert.equal(f.mirrorAttempts(), 1);
      const { version, sessionId, ...receipt } = f.saved();
      assert.deepEqual(receipt, { operationId: f.operationId, status: 'terminal', turnId: f.nativeTurn,
        outcome: premature ? 'interrupted' : 'success' });
      assert.deepEqual(await f.lookup(), receipt);
      assert.deepEqual(f.store.journal(f.opKey), repaired);
      assert.deepEqual([repaired.state, repaired.nativeTurn, repaired.outcome, f.store.usedUnits()],
        ['acknowledged', f.nativeTurn, premature ? 'owner_lost' : 'success', 0]);
      assert.equal((await send(f.adapter, f.store)).status, 'admitted');
      assert.equal(f.nextReceipt().turnId, 'next-turn');
      assert.deepEqual([f.calls.admit.length, f.calls.dispatch.length], [1, 1]);
    });
}

for (const localTurn of [true, false]) for (const outage of [true, false]) {
  test(`SP-A13 cycle 2: durable success survives ${outage ? 'Hub outage' : 'refused repeat mirror'} with local turn=${localTurn}`, async () => {
    const f = recoveredDetached({ localTurn, remoteOutcome: 'success' });
    f.recover();
    const interrupted = new HubInterlockStore(f.store.file);
    interrupted.acknowledge = () => { throw Error('Fixture stopped after ledger commit'); };
    await assert.rejects(() => f.reconcile(interrupted), /Fixture stopped after ledger commit/);
    f.setLookupUnavailable(outage);
    const receipt = await f.lookup(() => { throw Error('Fixture repeat mirror refused'); }, f.ledger.lookup.bind(f.ledger));
    assert.deepEqual(receipt, { operationId: f.operationId, status: 'terminal', outcome: 'success', turnId: f.nativeTurn });
    assert.deepEqual([f.store.journal(f.opKey).state, f.store.usedUnits()], ['terminal', 3]);
    f.setLookupUnavailable(false);
    await f.reconcile();
    assert.deepEqual(await f.lookup(), receipt);
    assert.deepEqual([f.store.journal(f.opKey).state, f.store.usedUnits()], ['acknowledged', 0]);
  });
}

test('an existing admitted receipt refreshes to a matching terminal disposition without dispatch', async () => {
  let terminal = false;
  const { adapter, store, calls } = fixture({ hub: {
    admit: async request => ({ result: 'existing', operationKey: request.operationKey, state: 'admitted', nativeTurn: 'native-1', version: 1 }),
    lookup: async operationKey => terminal
      ? { operationKey, state: 'terminal', nativeTurn: 'native-1', version: 2, outcome: 'success' }
      : { operationKey, state: 'admitted', nativeTurn: 'native-1', version: 1 },
  } });
  const first = await send(adapter, store);
  assert.equal(first.status, 'admitted');
  assert.deepEqual(await send(adapter, store), first);
  terminal = true;
  const receipt = await adapter.getDetachedReceipt({ operationId: 'op-1', sessionId: WORK, company: COMPANY,
    goal: 'task-1', key: 'work', agentToken: 'token-super' });
  assert.deepEqual(receipt, { operationId: 'op-1', status: 'terminal', turnId: 'native-1', outcome: 'success' });
  assert.deepEqual(await send(adapter, store), receipt);
  assert.equal(store.usedUnits(), 0);
  assert.equal(calls.dispatch.length, 0);
});

test('a wrong-turn terminal lookup cannot release a local pilot dispatch', async () => {
  const { adapter, store, calls } = fixture({ hub: { lookup: async operationKey => ({
    operationKey, state: 'terminal', nativeTurn: 'different-turn', version: 5, outcome: 'success',
  }) } });
  store.reserve('op:prior-terminal', REVIEW, 'prior', OWNER);
  store.claimIntent('op:prior-terminal', () => undefined);
  store.markAdmitted('op:prior-terminal', 'local-turn');
  store.markTerminal('op:prior-terminal', 'success', 'local-turn');
  await assert.rejects(() => send(adapter, store), code('hub_dispatch_pending'));
  assert.equal(store.journal('op:prior-terminal').state, 'terminal');
  assert.equal(calls.admit.length, 0);
});

test('a retry with a changed expected mode conflicts with the original operation', async () => {
  const { adapter, store, calls } = fixture();
  await send(adapter, store);
  await assert.rejects(() => send(adapter, store, { expectedMode: 'plan' }), code('hub_idempotency_conflict'));
  assert.equal(calls.admit.length, 1);
  assert.equal(calls.dispatch.length, 1);
});

test('an atomic reservation already won by a peer causes no Hub admission or native write', async () => {
  const { adapter, store, calls } = fixture();
  const reserve = store.reserve.bind(store);
  store.reserve = (...args) => {
    reserve(...args);
    return reserve(...args);
  };
  const receipt = await send(adapter, store);
  assert.equal(receipt.status, 'prepared');
  assert.equal(calls.admit.length, 0);
  assert.equal(calls.dispatch.length, 0);
});

test('two processes racing to reserve one operation cause one Hub admission and one native write', async () => {
  const { spawn } = require('node:child_process');
  const { store, adapter } = fixture();
  const race = fs.mkdtempSync(path.join(dir, 'reservation-race-'));
  const script = `const fs=require('node:fs'),path=require('node:path');
    const {HubInterlockStore}=require(path.join(process.argv[1],'backend/hubInterlockStore'));
    const {HubAdapter}=require(path.join(process.argv[1],'backend/hubAdapter'));
    const [out,file,root,side,authority]=process.argv.slice(1);
    const store=new HubInterlockStore(file), read=store.journal.bind(store);
    let barrier=false;
    store.journal=key=>{const row=read(key);if(!barrier){barrier=true;fs.writeFileSync(path.join(root,side),'');
      const end=Date.now()+5000;while(!fs.existsSync(path.join(root,side==='a'?'b':'a'))){
        if(Date.now()>end)throw Error('race barrier timeout');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
      }}return row};
    const hub={admit:async request=>{fs.appendFileSync(path.join(root,'admit'),'a');await new Promise(r=>setTimeout(r,150));
      return {result:'authorized',operationKey:request.operationKey,bindingGeneration:1,windowMs:10000}},
      report:async()=>{},lookup:async operationKey=>({operationKey,state:'unknown-key'})};
    const adapter=new HubAdapter({company:'scub111g',store,hub,owner:{pid:process.pid,instance:side},
      resolveCaller:()=> 'codex:super1',pilotSupervisor:()=> 'codex:super1',
      dispatch:async()=>{fs.appendFileSync(path.join(root,'write'),'w');return {nativeTurn:'turn-1'}},
      stopDecision:()=>({allowed:true}),interrupt:()=>{}});
    adapter.sendDetached({type:'sendDetached',agentToken:'token-super',company:'scub111g',goal:'task-1',key:'work',
      operationId:'race',sessionId:'codex:work1',text:'do it',expectedStoreId:authority,expectedRevision:1,
      expectedMode:'edit',observedGrants:[]}).catch(e=>{console.error(e);process.exitCode=1});`;
  const children = ['a', 'b'].map(side => spawn(process.execPath, ['-e', script, out, store.file, race, side, adapter.authorityId()],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }));
  const results = await Promise.all(children.map(child => new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('exit', code => resolve({ code, stderr }));
  })));
  assert.deepEqual(results, [{ code: 0, stderr: '' }, { code: 0, stderr: '' }]);
  assert.equal(fs.readFileSync(path.join(race, 'admit'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(path.join(race, 'write'), 'utf8'), 'w');
});

test('an authorization received after its window never reaches native dispatch', async () => {
  const { adapter, store, calls } = fixture({ hub: { admit: async request => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return { result: 'authorized', operationKey: request.operationKey, bindingGeneration: request.bindingGeneration, windowMs: 1 };
  } } });
  const result = await send(adapter, store);
  assert.equal(result.status, 'refused');
  assert.equal(calls.dispatch.length, 0);
});

test('adapter refuses a binding replaced with the same generation before its reservation', async () => {
  const { adapter, store, calls } = fixture();
  const reserve = store.reserve.bind(store);
  store.reserve = (...args) => {
    store.beginTransition(WORK, 'release', 'adapter-release', COMPANY);
    store.resolveTransition(WORK, 'adapter-release', 'commit');
    store.beginTransition(WORK, 'adopt', 'adapter-adopt', COMPANY);
    store.resolveTransition(WORK, 'adapter-adopt', 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'edit',
      node: { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w/work', parent: 'super' } });
    return reserve(...args);
  };
  const result = await send(adapter, store);
  assert.equal(result.status, 'refused');
  assert.equal(calls.dispatch.length, 0);
});

test('adapter refuses a frozen company before and during Hub admission', async () => {
  const before = fixture();
  before.store.setCompanyMode(COMPANY, 'frozen', 2);
  await assert.rejects(() => send(before.adapter, before.store), code('hub_company_frozen'));
  assert.equal(before.calls.admit.length, 0);
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const during = fixture({ hub: { admit: async request => {
    entered();
    await hold;
    return { result: 'authorized', operationKey: request.operationKey, bindingGeneration: request.bindingGeneration, windowMs: 10000 };
  } } });
  const sending = send(during.adapter, during.store);
  await waiting;
  during.store.setCompanyMode(COMPANY, 'frozen', 2);
  release();
  const result = await sending;
  assert.equal(result.status, 'refused');
  assert.equal(during.calls.dispatch.length, 0);
});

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

test('an older writer cannot reactivate retired node metadata after release and re-adoption', {
  skip: !process.env.ARGUS_OLD_INTERLOCK_OUT && 'Set ARGUS_OLD_INTERLOCK_OUT to a private 1bbb427 build',
}, () => {
  // Set but missing (a fresh worktree has no private build): say so, rather than fail inside a child process.
  assert.ok(fs.existsSync(path.join(process.env.ARGUS_OLD_INTERLOCK_OUT, 'backend/hubInterlockStore.js')),
    `ARGUS_OLD_INTERLOCK_OUT must be the out directory of a private 1bbb427 build; backend/hubInterlockStore.js is missing under ${process.env.ARGUS_OLD_INTERLOCK_OUT}`);
  const { spawnSync } = require('node:child_process');
  const { store } = fixture();
  const script = `const path=require('node:path');
    const {HubInterlockStore}=require(path.join(process.argv[1],'backend/hubInterlockStore'));
    const store=new HubInterlockStore(process.argv[2]);
    store.beginTransition('codex:work1','release','old-abort','scub111g');
    store.resolveTransition('codex:work1','old-abort','abort');
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(process.argv[2],{readOnly:true});
    try { if(!db.prepare("SELECT 1 FROM hub_binding WHERE identity_key='codex:work1'").get()) throw Error('aborted release lost its node'); }
    finally { db.close(); }
    store.beginTransition('codex:work1','release','old-release','scub111g');
    store.resolveTransition('codex:work1','old-release','commit');
    store.beginTransition('codex:work1','adopt','old-adopt','scub111g');
    store.resolveTransition('codex:work1','old-adopt','commit',{bindingGeneration:2,
      selection:{providerId:'codex',model:'m-1',effort:'medium',thinking:true},mode:'edit'});`;
  const child = spawnSync(process.execPath, ['-e', script, process.env.ARGUS_OLD_INTERLOCK_OUT, store.file], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(store.identity(WORK).bindingGeneration, 2);
  assert.equal(store.managedNode(WORK), undefined);
});

test('opening a v1 store hides an already revived node without a proven binding write', () => {
  const { DatabaseSync } = require('node:sqlite');
  const { store } = fixture();
  const db = new DatabaseSync(store.file);
  try {
    // Represent a v1 database left by an old writer before the retirement trigger existed.
    db.exec('DROP TABLE IF EXISTS hub_binding_verified');
    db.prepare("UPDATE hub_identity SET version=7,binding_generation=2 WHERE key=?").run(WORK);
  } finally { db.close(); }
  const reopened = new HubInterlockStore(store.file);
  assert.equal(reopened.identity(WORK).bindingGeneration, 2);
  assert.equal(reopened.managedNode(WORK), undefined);
  assert.equal(reopened.managedNode(REVIEW).identity.key, REVIEW);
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

test('receipt lookup cannot use a different target or settle from a mismatched Hub key', async () => {
  const { adapter, store, calls } = fixture({ hub: {
    admit: async () => { throw new HubOutcomeUnknown(); },
    lookup: async () => ({ operationKey: 'other-operation', state: 'authorized' }),
  } });
  await send(adapter, store);
  const receipt = { type: 'getDetachedReceipt', agentToken: 'token-super', company: COMPANY,
    goal: 'task-1', key: 'work', operationId: 'op-1', sessionId: WORK };
  await assert.rejects(() => adapter.getDetachedReceipt({ ...receipt, key: 'review', sessionId: REVIEW }), code('unknown_operation'));
  assert.equal((await adapter.getDetachedReceipt(receipt)).status, 'dispatch-unknown');
  assert.equal(calls.report.length, 0);
});

test('simultaneous receipt readers settle an unknown operation only once', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { adapter, store, calls } = fixture({ hub: {
    admit: async () => { throw new HubOutcomeUnknown(); },
    lookup: async key => { await gate; return { operationKey: key, state: 'authorized' }; },
  } });
  await send(adapter, store);
  const receipt = { type: 'getDetachedReceipt', agentToken: 'token-super', company: COMPANY,
    goal: 'task-1', key: 'work', operationId: 'op-1', sessionId: WORK };
  const a = adapter.getDetachedReceipt(receipt);
  const b = adapter.getDetachedReceipt(receipt);
  release();
  assert.deepEqual((await Promise.all([a, b])).map(value => value.status), ['refused', 'refused']);
  assert.equal(calls.report.length, 1);
});

test('Hub existing terminal disposition survives repeat, lookup and store reopen', async () => {
  const { adapter, store, calls } = fixture({ hub: {
    admit: async request => ({ result: 'existing', operationKey: request.operationKey,
      state: 'terminal', version: 4, nativeTurn: 'prior-turn', outcome: 'success' }),
  } });
  const first = await send(adapter, store);
  const repeated = await send(adapter, store);
  const lookup = await adapter.getDetachedReceipt({ type: 'getDetachedReceipt', agentToken: 'token-super',
    company: COMPANY, goal: 'task-1', key: 'work', operationId: 'op-1', sessionId: WORK });
  assert.deepEqual(first, { operationId: 'op-1', status: 'terminal', turnId: 'prior-turn', outcome: 'success' });
  assert.deepEqual(repeated, first);
  assert.deepEqual(lookup, first);
  const reopened = new HubInterlockStore(store.file);
  assert.deepEqual(reopened.existingDisposition(calls.admit[0].operationKey),
    { state: 'terminal', version: 4, nativeTurn: 'prior-turn', outcome: 'success' });
  assert.equal(reopened.usedUnits(), 0, 'a known terminal operation releases local journal capacity');
  assert.equal(calls.dispatch.length, 0);
});

test('an existing disposition for another operation never becomes this receipt', async () => {
  const { adapter, store, calls } = fixture({ hub: {
    admit: async () => ({ result: 'existing', operationKey: 'other', state: 'terminal', version: 1, outcome: 'success' }),
  } });
  const result = await send(adapter, store);
  assert.equal(result.status, 'dispatch-unknown');
  assert.equal(calls.dispatch.length, 0);
});

test('an authorization for another operation is unknown and never reported as abandoned', async () => {
  const { adapter, store, calls } = fixture({ hub: {
    admit: async request => ({ result: 'authorized', operationKey: 'other',
      bindingGeneration: request.bindingGeneration, windowMs: 10000 }),
  } });
  const result = await send(adapter, store);
  assert.equal(result.status, 'dispatch-unknown');
  assert.equal(calls.dispatch.length, 0);
  assert.equal(calls.report.length, 0);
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

// A worker thread holds the journal write lock until released (or 15 seconds, so a mutated run still ends).
async function f3Lock(t, file) {
  const { Worker } = require('node:worker_threads');
  const worker = new Worker("const { parentPort, workerData } = require('node:worker_threads');"
    + "const db = new (require('node:sqlite').DatabaseSync)(workerData);"
    + "db.exec('BEGIN IMMEDIATE'); parentPort.postMessage('locked');"
    + "const release = () => { db.exec('ROLLBACK'); db.close(); parentPort.close(); };"
    + "const timer = setTimeout(release, 15000); parentPort.once('message', () => { clearTimeout(timer); release(); });",
  { eval: true, workerData: file });
  const exited = new Promise(resolve => worker.once('exit', resolve));
  t.after(() => worker.terminate());
  await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  return { release: async () => { worker.postMessage('release'); await exited; } };
}

for (const route of ['transition', 'provider result']) test(`SP-F3 M6 a parked ${route} write commits by itself after the lock clears`, async t => {
  const { store, adapter, calls } = fixture();
  let key;
  if (route === 'transition') store.reserve(key = 'op:m6-busy', WORK, 'fingerprint', OWNER);
  else {
    assert.equal((await send(adapter, store)).status, 'admitted');
    key = calls.admit[0].operationKey;
  }
  const warnings = [], warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = warn; });
  const lock = await f3Lock(t, store.file);
  const reports = [];
  if (route === 'transition') assert.equal(store.persistTransition(key, () => store.markUnknown(key)), undefined);
  else store.recordProviderResult(key, 'success', 'turn-1', row => reports.push(row.state));
  const parked = () => route === 'transition' ? store.pendingTransitions.get(key)?.retry : store.providerEnds.get(key)?.retry;
  const pending = () => route === 'transition' ? store.hasTransition(key) : store.hasProviderEnd(key);
  await f3Wait(parked, 8000);
  // Parked under the lock with no request: slow retries keep failing without committing or warning again.
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.ok(parked(), 'still parked while the lock is held');
  await lock.release();
  await f3Wait(() => !pending(), 4000);
  const expected = route === 'transition' ? 'unknown' : 'terminal';
  assert.equal(store.journal(key).state, expected);
  assert.equal(new HubInterlockStore(store.file).journal(key).state, expected);
  if (route === 'provider result') assert.deepEqual(reports, ['terminal']);
  assert.equal(warnings.filter(line => line.includes('[hub-interlock]')).length, route === 'transition' ? 0 : 1);
});

test('SP-F3 M7 provider result retries yield while a worker holds the journal lock', async t => {
  const { store, adapter, calls } = fixture();
  assert.equal((await send(adapter, store)).status, 'admitted');
  const key = calls.admit[0].operationKey;
  const lock = await f3Lock(t, store.file);
  const attempts = [], write = store.markTerminal.bind(store);
  store.markTerminal = (...args) => {
    const start = performance.now();
    try { return write(...args); } finally { attempts.push(performance.now() - start); }
  };
  let last = performance.now(), longestGap = 0;
  const monitor = setInterval(() => {
    const now = performance.now();
    longestGap = Math.max(longestGap, now - last);
    last = now;
  }, 10);
  t.after(() => clearInterval(monitor));
  store.recordProviderResult(key, 'success', 'turn-1', () => {});
  assert.ok(attempts[0] >= 4000, JSON.stringify(attempts));
  last = performance.now();
  // Parked, or committed once a blocking retry outlasted the lock: either way the bound below reports each attempt.
  await f3Wait(() => store.providerEnds.get(key)?.retry || !store.hasProviderEnd(key), 20000);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(Math.max(longestGap, ...attempts.slice(1)) < 1000, JSON.stringify({ attempts, longestGap }));
  assert.equal(attempts.length, 6);
  await lock.release();
  assert.equal(store.providerEndPending(key), false);
  assert.deepEqual([store.journal(key).state, store.journal(key).nativeTurn], ['terminal', 'turn-1']);
});

for (const refusal of ['agent_forbidden', 'receipt_hub_conflict']) test(`SP-F3 M8 the receipt writer's ${refusal} is typed on the first answer, the repeat and the lookup`, async () => {
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const { pilotReceiptWriter } = require(path.join(out, 'backend/detachedSend'));
  const { store, adapter, calls } = fixture({ hub: { admit: request => ({ result: 'existing', operationKey: request.operationKey,
    state: 'terminal', version: 3, nativeTurn: 'copied-turn', outcome: 'success' }) } });
  const file = storeFile();
  provisionDetachedReceipts(file, 'frozen');
  const ledger = new DetachedReceipts(file, 'frozen', () => true);
  // The production refusals: graph authority gone (resolveAuthority), or a ledger row that holds another binding.
  const authority = () => { if (refusal === 'agent_forbidden') throw Error('agent_forbidden'); return { identity: 'binding' }; };
  if (refusal === 'receipt_hub_conflict') assert.equal(ledger.claim('op-1', WORK, 'other-binding', 'legacy-digest', 1), true);
  const writer = pilotReceiptWriter(authority, { identity: 'binding', revision: 1 }, ledger, WORK);
  const execution = { binding: 'binding', validate() {}, legacyDigest: 'legacy-digest', legacyRevision: 1, preserveReceipt: writer,
    dispatch: () => assert.fail('a copied receipt must not dispatch') };
  await assert.rejects(send(adapter, store, {}, execution), code(refusal));
  await assert.rejects(send(adapter, store, {}, execution), code(refusal));
  await assert.rejects(adapter.getDetachedReceipt({ type: 'getDetachedReceipt', operationId: 'op-1', sessionId: WORK,
    company: COMPANY, goal: 'task-1', key: 'work', agentToken: 'token-super' }, writer, ledger.lookup.bind(ledger)), code(refusal));
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 0]);
  const ledgerDb = new (require('node:sqlite').DatabaseSync)(file);
  try {
    const row = ledgerDb.prepare('SELECT binding, native FROM detached_send_v1 WHERE operation=?').get('op-1');
    assert.deepEqual(row && { ...row }, refusal === 'agent_forbidden' ? undefined : { binding: 'other-binding', native: null });
  } finally { ledgerDb.close(); }
});

// An `unknown` row of another worker, so the next send must look it up during reconcile before it reserves.
async function c1PriorUnknown(adapter, store, calls) {
  const result = await send(adapter, store, { operationId: 'prior', key: 'review', sessionId: REVIEW, expectedMode: 'plan' });
  assert.equal(result.status, 'dispatch-unknown');
  const prior = calls.admit[0].operationKey;
  assert.equal(store.journal(prior).state, 'unknown');
  return prior;
}

for (const refusal of ['agent_forbidden', 'receipt_hub_conflict']) test(`correction 1: overlapping repeats both get the writer's typed ${refusal}`, async () => {
  const { DetachedReceipts, provisionDetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const { pilotReceiptWriter } = require(path.join(out, 'backend/detachedSend'));
  let releaseSecond, lookups = 0;
  const { store, adapter, calls } = fixture({ hub: {
    admit: request => calls.admit.length === 1 ? { result: 'authorized', operationKey: 'wrong' }
      : { result: 'existing', operationKey: request.operationKey, state: 'terminal', version: 3, nativeTurn: 'copied-turn', outcome: 'success' },
    // The first request's lookup answers at once; the overlapping repeat's lookup waits until the first has settled.
    lookup: async key => {
      if (++lookups === 2) await new Promise(resolve => { releaseSecond = resolve; });
      return { operationKey: key, state: 'unknown-key' };
    },
  } });
  await c1PriorUnknown(adapter, store, calls);
  const file = storeFile();
  provisionDetachedReceipts(file, 'frozen');
  const ledger = new DetachedReceipts(file, 'frozen', () => true);
  const authority = () => { if (refusal === 'agent_forbidden') throw Error('agent_forbidden'); return { identity: 'binding' }; };
  if (refusal === 'receipt_hub_conflict') assert.equal(ledger.claim('op-1', WORK, 'other-binding', 'legacy-digest', 1), true);
  const execution = { binding: 'binding', validate() {}, legacyDigest: 'legacy-digest', legacyRevision: 1,
    preserveReceipt: pilotReceiptWriter(authority, { identity: 'binding', revision: 1 }, ledger, WORK),
    dispatch: () => assert.fail('a copied receipt must not dispatch') };
  const first = send(adapter, store, {}, execution).then(() => 'resolved', error => error.code);
  const second = send(adapter, store, {}, execution).then(() => 'resolved', error => error.code);
  assert.equal(await first, refusal);
  await f3Wait(() => releaseSecond);
  releaseSecond();
  assert.equal(await second, refusal);
  const key = calls.admit[1].operationKey;
  assert.deepEqual([calls.admit.filter(request => request.operationKey === key).length, calls.dispatch.length], [1, 0]);
});

test('correction 1: a lookup reply that arrives after the deadline while a timer callback holds the loop fails closed', async t => {
  const { Worker } = require('node:worker_threads');
  // The reply comes from another thread, like a socket read, and arrives while the loop is held past the deadline.
  const replier = new Worker("const { parentPort } = require('node:worker_threads');"
    + "parentPort.on('message', ms => setTimeout(() => parentPort.postMessage('reply'), ms));", { eval: true });
  t.after(() => replier.terminate());
  await new Promise(resolve => replier.once('online', resolve));
  const { store, adapter, calls, client } = fixture({ hub: { admit: () => ({ result: 'authorized', operationKey: 'wrong' }) } });
  const prior = await c1PriorUnknown(adapter, store, calls);
  let held = 0;
  client.prepareLookup = async key => () => {
    // Deadline 300 ms; a timer callback holds the loop from 100 to 700 ms; the reply arrives at 450 ms.
    setTimeout(() => { const until = performance.now() + 600; while (performance.now() < until) { /* hold the loop */ } held++; }, 100);
    replier.postMessage(450);
    return new Promise(resolve => replier.once('message', () => resolve({ operationKey: key, state: 'unknown-key' })));
  };
  await assert.rejects(send(adapter, store, { operationId: 'next' }), code('hub_unavailable'));
  assert.equal(held, 1);
  assert.equal(store.journal(prior).state, 'unknown');
  assert.deepEqual([calls.admit.length, calls.dispatch.length], [1, 0]);
});

test('correction 1: a parked admission waits for the parked provider end even after its own fault clears', async t => {
  const { store, adapter, calls } = fixture();
  const db = new (require('node:sqlite').DatabaseSync)(store.file);
  t.after(() => db.close());
  for (const state of ['admitted', 'terminal']) db.exec('CREATE TRIGGER c1_' + state
    + " BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='" + state + "' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
  await send(adapter, store, {}, { binding: 'test-binding', validate() {}, dispatch: async gate => {
    gate.commit('start', undefined, { selection: SELECTION });
    const proc = new (require('node:events').EventEmitter)();
    gate.observeProviderEnd(proc, () => true);
    gate.admitted('native-parked');
    gate.ended('success', 'native-parked');
    proc.emit('close');
  } });
  const key = calls.admit[0].operationKey;
  await f3Wait(() => store.pendingTransitions.get(key)?.retry && store.providerEnds.get(key)?.retry);
  let admittedWrites = 0;
  const markAdmitted = store.markAdmitted.bind(store);
  store.markAdmitted = (...args) => { admittedWrites++; return markAdmitted(...args); };
  db.exec('DROP TRIGGER c1_admitted');
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.deepEqual([store.journal(key).state, admittedWrites, store.hasTransition(key)], ['intent', 0, true]);
  db.exec('DROP TRIGGER c1_terminal');
  await f3Wait(() => !store.hasProviderEnd(key) && !store.hasTransition(key), 4000);
  assert.deepEqual([store.journal(key).nativeTurn, store.journal(key).outcome, admittedWrites], ['native-parked', 'success', 0]);
  assert.equal(calls.report.filter(fact => fact.operationKey === key && fact.state === 'terminal').length, 1);
  assert.equal(calls.report.filter(fact => fact.operationKey === key && fact.state === 'admitted').length, 0);
});
