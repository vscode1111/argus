// SP-F4: the owner's recorded exit of one company from lost state, through the pilot operator and the store.
// The exit is a recorded authority row for the pilot company on a store that stays lost.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomBytes } = require('node:crypto');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-lost-state-exit-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
const noHub = path.join(dir, 'no-hub'); fs.mkdirSync(noHub);
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal', hubData: noHub }));
const ownerKey = randomBytes(32).toString('hex');
process.env.ARGUS_S3A_OWNER_KEY = ownerKey;
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const hubModule = require(path.join(out, 'backend/hubInterlock'));
const { HubInterlock, HubUnavailable, installHubInterlockForTest } = hubModule;
const { HubRefusal } = require(path.join(out, 'backend/hubService'));
const operatorModule = require(path.join(out, 'backend/hubPilotOperator'));
const { createHubPilotOperator } = operatorModule;
const { DatabaseSync } = require('node:sqlite');

after(() => {
  installHubInterlockForTest(undefined);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
let files = 0;
const COMPANY = 'scub111g';
const SELECTION = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
const QUOTE = 'The inventory store was restored by hand; reopen it frozen.';
const DATE = '2026-12-27';
const next = () => path.join(dir, `store-${++files}.sqlite`);

// What the Hub answers to `team.pilot-projection` in each of its modes (workday-hub src/hub-service.ts, serviceCall):
// pilot serves the projection (the supervisor and every node, never deleted); shadow refuses `pilot_mode_off`; off,
// and a build without the method, refuse `unknown_method`; an unreachable Hub is a transport failure.
const HUB = {
  pilot: async () => ({ company: COMPANY, super: { sessionId: 'codex:pilot-supervisor', bindingGeneration: 1 },
    teams: [{ state: 'open', bindings: [{ sessionId: 'codex:pilot-worker', bindingGeneration: 1 }] }], omitted: [] }),
  shadow: async () => { throw new HubRefusal('pilot_mode_off', 'pilot_mode_off'); },
  off: async () => { throw new HubRefusal('unknown_method', 'Unknown method'); },
  unreachable: async () => { throw new HubUnavailable(); },
};

function manage(store, id, company = COMPANY) {
  store.recordFirst(id, 'plain');
  store.beginTransition(id, 'adopt', `t-${id.replace(/\W/g, '')}`, company);
  store.resolveTransition(id, `t-${id.replace(/\W/g, '')}`, 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'edit' });
}
// A store recorded in hub mode, with a managed session and an unrelated acme session, replaced under its marker.
function lostStore({ mode = 'hub', prepare, replace } = {}) {
  const file = next();
  const before = new HubInterlockStore(file);
  before.setCompanyMode(COMPANY, mode, 3);
  manage(before, 'codex:managed-before-loss');
  prepare?.(before);
  if (replace) {
    const other = next();
    new HubInterlockStore(other);
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
    fs.copyFileSync(other, file);
  } else fs.writeFileSync(`${file}.store-id`, 'another-store\n');
  const store = new HubInterlockStore(file);
  assert.equal(store.lostState, true);
  return store;
}
// A frozen company whose store lost its marker and holds no local binding.
function bareLost(prepare) {
  const file = next();
  const prior = new HubInterlockStore(file);
  prior.setCompanyMode(COMPANY, 'frozen', 2);
  prepare?.(prior);
  fs.writeFileSync(`${file}.store-id`, 'gone\n');
  const store = new HubInterlockStore(file);
  assert.equal(store.lostState, true);
  return store;
}
const member = id => id.endsWith('member') ? { kind: 'company', company: COMPANY } : { kind: 'none' };
function operatorFor(store, deps = {}) {
  installHubInterlockForTest(new HubInterlock({ store, evidenceOf: member, pilotCompany: COMPANY }));
  const run = createHubPilotOperator({ states: () => [], ...deps });
  return (fields = {}) => run(JSON.stringify({ type: 's3aPilot', action: 'exit-lost-state', ownerKey, quote: QUOTE, quoteDate: DATE, ...fields }));
}
const owner = (deps = {}) => {
  const run = createHubPilotOperator({ states: () => [], ...deps });
  return (action, fields = {}) => run(JSON.stringify({ type: 's3aPilot', action, ownerKey, ...fields }));
};
const audit = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_lost_state_exit'").get()) return [];
    return db.prepare('SELECT company, previous_state, resulting_mode, quote, quote_date FROM hub_lost_state_exit').all().map(row => ({ ...row }));
  } finally { db.close(); }
};
const unchanged = (store, mode = 'hub') => {
  assert.equal(audit(store.file).length, 0);
  assert.equal(store.companyMode(COMPANY).mode, mode);
};
const live = (extra = {}) => ({ pendingInputs: 0, pendingBgTasks: new Set(), runtime: { active: true }, cliDone: true, ...extra });
function send(interlock, id, principal) {
  const input = { prompt: 'go' };
  if (principal) interlock.tagPrincipal(input, principal);
  const route = interlock.route({ sessionId: id, providerId: 'codex' }, input, {});
  if (!route.local) return 'admission';
  try { route.veto(); return 'local:clear'; } catch (error) { return `local:veto:${error.code}`; }
}
// SP-A6d correction 2: the same send carried through admission, naming the entry refusal and whether it is marked.
async function enter(interlock, id, principal) {
  const input = { prompt: 'go' };
  interlock.tagPrincipal(input, principal);
  const route = interlock.route({ sessionId: id, providerId: 'codex' }, input, {});
  if (route.local) return 'local';
  try { await route.admit(); return 'admitted'; }
  catch (error) { return `entry:${error.code}:${hubModule.markedAsFreeze(error) ? 'marked' : 'unmarked'}`; }
}

test('SP-F4 the exit refuses a live or ending provider and local work outside the watch maps, naming what blocks it', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = lostStore({ mode: 'legacy' });
  let states = [];
  const exit = operatorFor(store, { states: () => states });
  const proc = new EventEmitter();
  store.observeProviderEnd('op:alive', proc, () => true);
  assert.equal((await exit()).code, 'hub_lost_state_provider_alive');
  proc.emit('close');
  store.endSupervision('op:alive');
  store.supervise('op:supervised', () => true);
  assert.equal((await exit()).code, 'hub_lost_state_provider_alive');
  store.endSupervision('op:supervised');
  // A fresh local conversation has no ID and no watch; so has a turn on a company that is recorded legacy.
  // The refusal names the conversations that block it, so an owner calling from inside one sees that it is the cause.
  states = [live({ sessionId: 'codex:owner-shell' }), live()];
  assert.deepEqual(await exit(), { ok: false, code: 'hub_lost_state_provider_alive',
    sessions: ['codex:owner-shell'], unidentified: 1, admissions: 0 });
  states = [];
  const real = store.transaction;
  store.transaction = () => { throw Error('fixture busy'); };
  const ending = new EventEmitter();
  store.observeProviderEnd('op:ending', ending, () => true);
  ending.emit('close');
  store.transaction = real;
  assert.equal((await exit()).code, 'hub_lost_state_end_pending');
  assert.equal(store.lostState, true);
  unchanged(store, 'legacy');
});

test('SP-F4 the exit refuses a wrong company, bad input and a store that is not lost', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = lostStore();
  const exit = operatorFor(store);
  assert.equal((await exit({ company: 'inventory' })).code, 'hub_company_mismatch');
  assert.equal((await exit({ quote: '  ' })).code, 'detached_settle_quote_required');
  assert.equal((await exit({ quoteDate: '2026-02-30' })).code, 'detached_settle_bad_date');
  assert.equal((await exit({ to: 'hub' })).code, 'hub_pilot_invalid_request');
  assert.equal((await exit({ ownerKey: undefined })).code, 'hub_pilot_owner_required');
  unchanged(store);
  assert.equal((await operatorFor(new HubInterlockStore(next()))()).code, 'hub_lost_state_not_set');
});

test('SP-F4 a second handle and a replaced database cannot repeat or redirect the exit', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = lostStore();
  const second = new HubInterlockStore(store.file);
  assert.equal(second.lostState, true);
  assert.equal((await operatorFor(store)()).ok, true);
  // The store is still lost; the second attempt is told the exit is already recorded, not that nothing is lost.
  assert.equal((await operatorFor(second, { projection: HUB.shadow })({ to: 'legacy' })).code, 'hub_lost_state_already_exited');
  assert.throws(() => second.ownerExitLostState(COMPANY, QUOTE, DATE), /hub_lost_state_already_exited/);
  assert.equal(audit(store.file).length, 1);
  assert.equal(store.companyMode(COMPANY).mode, 'frozen');

  const replaced = lostStore();
  const other = next();
  new HubInterlockStore(other);
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(replaced.file + suffix, { force: true });
  fs.copyFileSync(other, replaced.file);
  assert.equal((await operatorFor(replaced)()).code, 'hub_identity_unavailable');
  assert.equal(audit(replaced.file).length, 0);
  assert.equal(new HubInterlockStore(other).companyMode(COMPANY).mode, 'legacy');
});

test('SP-F4 the frozen exit records the previous state, keeps every other company and session fail closed, and survives a reopen', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = lostStore({ replace: true });
  const exit = operatorFor(store);
  assert.equal((await owner()('freeze')).code, 'hub_identity_unavailable');
  const result = await exit();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.status.lostState, true);
  assert.deepEqual({ mode: store.companyMode(COMPANY).mode, generation: store.companyMode(COMPANY).generation }, { mode: 'frozen', generation: 1 });
  assert.deepEqual(audit(store.file), [{ company: COMPANY, resulting_mode: 'frozen', quote: QUOTE, quote_date: DATE,
    previous_state: JSON.stringify({ lostState: true, mode: 'frozen', generation: 0, recorded: false }) }]);

  const reopened = new HubInterlockStore(store.file);
  assert.equal(reopened.lostStateExited(COMPANY), true);
  const evidence = { 'codex:member': { kind: 'company', company: COMPANY }, 'codex:acme-member': { kind: 'company', company: 'acme' } };
  const value = new HubInterlock({ store: reopened, evidenceOf: id => evidence[id] ?? { kind: 'none' }, pilotCompany: COMPANY });
  // The next send: a member of the frozen company, a company with no row, a formerly managed session and a stranger all stay unknown.
  for (const id of ['codex:member', 'codex:acme-member', 'codex:managed-before-loss', 'codex:never-seen']) {
    assert.equal(value.classify(id).state, 'unknown', id);
  }
  assert.equal(reopened.companyMode('acme').mode, 'frozen');
  assert.equal(reopened.companyMode(COMPANY).mode, 'frozen');
  // The ordinary owner transitions are open again for the exited company: legacy reaches the Hub proof (and its full
  // transition is the next tests' subject), while the lost-state gate no longer answers first.
  installHubInterlockForTest(value);
  assert.equal((await owner({ projection: HUB.pilot })('legacy')).code, 'hub_shadow_required');
});

test('SP-F4 legacy is accepted only on the Hub\'s authenticated pilot_mode_off; every other Hub answer refuses and points at shadow', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = bareLost();
  const file = store.file;
  for (const [mode, code, hubReply] of [
    ['pilot', 'hub_shadow_required', 'pilot'],
    ['off', 'hub_shadow_unverified', 'unknown_method'],
    ['unreachable', 'hub_shadow_unverified', 'no_answer'],
  ]) {
    assert.deepEqual(await operatorFor(store, { projection: HUB[mode] })({ to: 'legacy' }), { ok: false, code, hubReply }, mode);
  }
  const other = async () => { throw new HubRefusal('invalid_arguments', 'Invalid arguments'); };
  assert.equal((await operatorFor(store, { projection: other })({ to: 'legacy' })).code, 'hub_shadow_unverified');
  unchanged(store, 'frozen');
  const shadow = await operatorFor(store, { projection: HUB.shadow })({ to: 'legacy' });
  assert.equal(shadow.ok, true, JSON.stringify(shadow));
  assert.equal(store.companyMode(COMPANY).mode, 'legacy');
  assert.equal(audit(file)[0].previous_state, JSON.stringify({ lostState: true, mode: 'frozen', generation: 2, recorded: true }));
  const value = new HubInterlock({ store: new HubInterlockStore(file), evidenceOf: member, pilotCompany: COMPANY });
  assert.equal(value.classify('codex:member'), 'legacy');
  assert.equal(value.classify('codex:never-seen').state, 'unknown');

  // A local binding blocks legacy even when the Hub is in shadow.
  // It answers that before it asks the Hub, so a Hub still in pilot does not send the owner to shadow first.
  const withBinding = lostStore();
  let asked = 0;
  for (const mode of ['pilot', 'shadow']) {
    const projection = () => { asked++; return HUB[mode](); };
    assert.equal((await operatorFor(withBinding, { projection })({ to: 'legacy' })).code, 'hub_pilot_bindings_remaining', mode);
  }
  assert.equal(asked, 0);
  unchanged(withBinding);
  assert.equal((await operatorFor(withBinding)()).ok, true);
});

test('SP-F4 work that starts while the Hub lookup is pending, of any session or company, keeps the legacy exit from committing', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  for (const [name, arrive] of [
    ['identified session without membership', live({ sessionId: 'codex:plain-local' })],
    ['another company', live({ sessionId: 'codex:acme-session' })],
    ['stopping', live({ runtime: undefined, stopping: true })],
    ['pending input', live({ runtime: undefined, pendingInputs: 1 })],
  ]) {
    const store = bareLost();
    let states = [];
    let release;
    const lookup = new Promise((_, reject) => { release = () => reject(new HubRefusal('pilot_mode_off', 'pilot_mode_off')); });
    const exit = operatorFor(store, { states: () => states, projection: () => lookup });
    const pending = exit({ to: 'legacy' });
    states = [arrive];
    release();
    assert.equal((await pending).code, 'hub_lost_state_provider_alive', name);
    assert.equal(audit(store.file).length, 0, name);
    assert.equal(store.companyMode(COMPANY).mode, 'frozen', name);
  }
  // Already-live work of another company refuses the frozen exit too; a held admission does as well.
  const store = lostStore();
  assert.equal((await operatorFor(store, { states: () => [live({ sessionId: 'codex:acme-session' })] })()).code, 'hub_lost_state_provider_alive');
  const { duringGraphAdmission } = require(path.join(out, 'backend/graphDrain'));
  let finish;
  const admission = duringGraphAdmission(() => new Promise(resolve => { finish = resolve; }));
  // Released in finally, so a failed assertion cannot leave the admission held for the rest of the file.
  try { assert.equal((await operatorFor(store)()).admissions, 1); } finally { finish(); await admission; }
  unchanged(store);
  assert.equal((await operatorFor(store)()).ok, true);
});

test('SP-F4 after a frozen exit the ordinary legacy action needs the Hub in shadow', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = lostStore({ replace: true });
  assert.equal((await operatorFor(store)()).ok, true);
  for (const [mode, code] of [['pilot', 'hub_shadow_required'], ['off', 'hub_shadow_unverified'], ['unreachable', 'hub_shadow_unverified']]) {
    assert.equal((await owner({ projection: HUB[mode] })('legacy')).code, code, mode);
  }
  assert.equal(store.companyMode(COMPANY).mode, 'frozen');
  const control = await owner({ projection: HUB.shadow })('legacy');
  assert.equal(control.ok, true, JSON.stringify(control));
  assert.equal(store.companyMode(COMPANY).mode, 'legacy');
});

test('SP-F4 an outstanding journal row: the frozen exit goes through, settle-journal works after it, legacy waits for the row', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const held = prior => {
    prior.reserve('op:held', 'codex:managed-before-loss', 'digest', { pid: process.pid, instance: 'fixture' });
    prior.claimIntent('op:held', () => undefined);
  };
  const store = lostStore({ prepare: held });
  const exit = await operatorFor(store, { projection: HUB.shadow })();
  assert.equal(exit.ok, true, JSON.stringify(exit));
  assert.equal(store.companyMode(COMPANY).mode, 'frozen');
  const call = owner({ projection: HUB.shadow });
  assert.equal((await call('legacy')).code, 'hub_transition_outstanding');
  const settled = await call('settle-journal', { operationId: 'op:held', quote: QUOTE, quoteDate: DATE });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(store.journal('op:held').outcome, 'owner_lost');
  // The row is finished locally and waits for the Hub's acknowledgement; legacy keeps waiting with it.
  assert.equal((await call('legacy')).code, 'hub_transition_outstanding');
  assert.equal(store.companyMode(COMPANY).mode, 'frozen');

  // The direct legacy target keeps its refusal and names the row.
  const direct = lostStore({ prepare: held });
  const refused = await operatorFor(direct, { projection: HUB.shadow })({ to: 'legacy' });
  assert.deepEqual({ code: refused.code, keys: refused.outstanding?.map(row => row.operationKey), journalRows: refused.journalRows },
    { code: 'hub_transition_outstanding', keys: ['op:held'], journalRows: 1 });
  unchanged(direct);

  // A row whose identity has no company holds legacy on both routes, and the refusal counts it; the frozen exit passes.
  const stranger = bareLost(prior => prior.reserve('op:stranger', 'codex:stranger', 'digest', { pid: process.pid, instance: 'fixture' }));
  const strangerRefusal = await operatorFor(stranger, { projection: HUB.shadow })({ to: 'legacy' });
  assert.deepEqual([strangerRefusal.code, strangerRefusal.outstanding, strangerRefusal.journalRows], ['hub_transition_outstanding', [], 1]);
  assert.equal((await operatorFor(stranger)()).ok, true);
  const ordinary = await owner({ projection: HUB.shadow })('legacy');
  assert.deepEqual([ordinary.code, ordinary.journalRows], ['hub_transition_outstanding', 1]);
  assert.equal(stranger.companyMode(COMPANY).mode, 'frozen');
});

test('SP-F4 a later loss after an exit is a new loss: the old audit stays, the exit does not carry over, and a new exit works', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = lostStore({ replace: true });
  assert.equal((await operatorFor(store)()).ok, true);
  const image = next();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(image + suffix, { force: true });
  const raw = new DatabaseSync(store.file);
  raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  raw.close();
  fs.copyFileSync(store.file, image);
  // Restore the older exited image under a different marker.
  fs.writeFileSync(`${image}.store-id`, 'restored-elsewhere\n');
  const restored = new HubInterlockStore(image);
  assert.equal(restored.lostState, true);
  assert.equal(restored.lostStateExited(COMPANY), false);
  assert.equal(audit(image).length, 1);
  installHubInterlockForTest(new HubInterlock({ store: restored, evidenceOf: () => ({ kind: 'none' }) }));
  assert.equal((await owner()('freeze')).code, 'hub_identity_unavailable');
  const again = await operatorFor(restored)();
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(audit(image).length, 2);
  assert.equal(restored.lostStateExited(COMPANY), true);

  // A file replaced beneath an open handle carries another store's audit and no longer counts.
  const open = lostStore({ replace: true });
  assert.equal((await operatorFor(open)()).ok, true);
  assert.equal(open.lostStateExited(COMPANY), true);
  const foreign = next();
  const donor = new HubInterlockStore(foreign);
  donor.setCompanyMode(COMPANY, 'frozen', 1);
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(open.file + suffix, { force: true });
  fs.copyFileSync(foreign, open.file);
  assert.equal(open.lostStateExited(COMPANY), false);
});

test('SP-F4 after the exit a send is verified at admission and at the frame, with the pilot company set as in production', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const lost = bareLost();
  // The owner noticed the loss because a member was refused; that attempt recorded it unknown.
  assert.equal(send(new HubInterlock({ store: lost, evidenceOf: member, pilotCompany: COMPANY }), 'codex:tried-member', 'owner-ui'), 'admission');
  assert.equal((await operatorFor(lost, { projection: HUB.shadow })({ to: 'legacy' })).ok, true);
  const successor = new HubInterlock({ store: new HubInterlockStore(lost.file), evidenceOf: member, pilotCompany: COMPANY });
  assert.equal(send(successor, 'codex:uncached-member', 'owner-ui'), 'local:clear');
  // SP-A6d (closes I2): the member tried during the loss keeps its unknown record and takes the local path under legacy.
  assert.equal(send(successor, 'codex:tried-member', 'owner-ui'), 'local:clear');
  assert.equal(send(successor, 'codex:never-seen', 'owner-ui'), 'admission');

  // The store-wide flag still closes the unbound route: an owner send to a member the Hub does not bind, after a
  // frozen exit and an ordinary return to hub, goes to admission. On a store that was never lost it is local.
  const unbound = store => {
    store.setCompanyMode(COMPANY, 'hub', store.companyMode(COMPANY).generation + 1);
    return send(new HubInterlock({ store, evidenceOf: member, pilotCompany: COMPANY }), 'codex:orchestrator-member', 'owner-ui');
  };
  const exited = bareLost();
  assert.equal((await operatorFor(exited)()).ok, true);
  assert.equal(unbound(exited), 'admission');
  assert.equal(unbound(new HubInterlockStore(next())), 'local:clear');

  const frozenFile = next();
  new HubInterlockStore(frozenFile).setCompanyMode(COMPANY, 'frozen', 2);
  const control = new HubInterlock({ store: new HubInterlockStore(frozenFile), evidenceOf: member, pilotCompany: COMPANY });
  assert.notEqual(send(control, 'codex:frozen-member', 'owner-ui'), 'local:clear');
});

test('SP-F4 the store stays lost after the exit: a graph command of another company still answers hub_identity_unavailable', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const { handleAgentCommand } = require(path.join(out, 'backend/agentCommands'));
  const ask = async (type, company) => {
    const sent = [];
    const ws = { readyState: 1, send: text => sent.push(JSON.parse(text)), on() {}, once() {}, removeListener() {} };
    // A graph store the commands can read, so a fixture fault cannot produce the pinned code through the catch-all.
    const graph = { snapshot: () => ({ nodes: [] }) };
    let handled;
    try { handled = await handleAgentCommand(ws, { getClientState: () => ({}) }, { type, requestId: 'r1', company, goal: 'other-goal', parent: 'codex:acme-a', child: 'codex:acme-b' }, graph, () => {}); }
    catch (error) { handled = `threw:${error.message}`; }
    return sent[0]?.error?.code ?? `handled:${handled}`;
  };
  const store = bareLost();
  assert.equal((await operatorFor(store)()).ok, true);
  installHubInterlockForTest(new HubInterlock({ store: new HubInterlockStore(store.file), evidenceOf: member, pilotCompany: COMPANY }));
  // Pinned on purpose: ending the lost state store-wide is its own owner decision, not part of this exit.
  for (const type of ['reserveAgentTurn', 'linkAgents']) assert.equal(await ask(type, 'acme'), 'hub_identity_unavailable', type);
  // Control: a healthy store with the pilot company frozen, as after the exit, answers both differently.
  const healthy = new HubInterlockStore(next());
  healthy.setCompanyMode(COMPANY, 'frozen', 3);
  installHubInterlockForTest(new HubInterlock({ store: healthy, evidenceOf: member, pilotCompany: COMPANY }));
  for (const type of ['reserveAgentTurn', 'linkAgents']) assert.notEqual(await ask(type, 'acme'), 'hub_identity_unavailable', type);
});

test('SP-F4 the production default of the Hub proof refuses when the configured Hub cannot be reached', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = bareLost();
  const defaults = { projection: undefined };
  assert.deepEqual(await operatorFor(store, defaults)({ to: 'legacy' }), { ok: false, code: 'hub_shadow_unverified', hubReply: 'no_answer' });
  unchanged(store, 'frozen');
  assert.equal((await operatorFor(store, defaults)()).ok, true);
  assert.deepEqual(await owner(defaults)('legacy'), { ok: false, code: 'hub_shadow_unverified', hubReply: 'no_answer' });
  assert.equal(store.companyMode(COMPANY).mode, 'frozen');
});

test('SP-F4 an import on an exited lost store starts from unknown, so an aborted import leaves no plain record', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = bareLost();
  assert.equal((await operatorFor(store)()).ok, true);
  const start = operatorModule.importStart(store, 'codex:import-member');
  assert.deepEqual([start.state, start.company], ['unknown', COMPANY]);
  store.beginTransition('codex:import-member', 'import', 'import-aborted', COMPANY);
  assert.equal(store.resolveTransition('codex:import-member', 'import-aborted', 'abort').state, 'unknown');
  // A store that was never lost keeps the plain start.
  assert.equal(operatorModule.importStart(new HubInterlockStore(next()), 'codex:import-member').state, 'plain');
});

// SP-A6d with SP-F4c (backlog 2026-12-28): a member routed during the pilot, a freeze or a lost store keeps a visible
// `unknown` record. Under `legacy` it takes the local path like an untouched member, while the company still reads
// `legacy` at the frame. Hub mode, the freeze and records bound to a launch keep their checks.
test('SP-A6d an ordinary rollback: a member tried in hub and while frozen takes the local path under legacy like an untouched member', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = new HubInterlockStore(next());
  store.setCompanyMode(COMPANY, 'hub', 1);
  const interlock = new HubInterlock({ store, evidenceOf: member, pilotCompany: COMPANY });
  assert.equal(send(interlock, 'codex:pilot-member', 'owner-ui'), 'local:clear', 'hub mode: the unbound exception');
  store.setCompanyMode(COMPANY, 'frozen', 2);
  assert.equal(send(interlock, 'codex:pilot-member', 'owner-ui'), 'admission', 'frozen');
  store.quarantineLaunchSession('launch:a6d', 'codex:launch-member');
  store.setCompanyMode(COMPANY, 'legacy', 3);
  assert.equal(store.identity('codex:pilot-member').state, 'unknown');
  assert.equal(send(interlock, 'codex:pilot-member', 'owner-ui'), 'local:clear', 'the tried member under legacy');
  assert.equal(send(interlock, 'codex:untouched-member', 'owner-ui'), 'local:clear', 'an untouched member under legacy');
  assert.notEqual(send(interlock, 'codex:launch-member', 'owner-ui'), 'local:clear', 'a record bound to a launch under legacy');
  // The frame reads the company again: a freeze between the route and the frame refuses the write.
  const route = interlock.route({ sessionId: 'codex:pilot-member', providerId: 'codex' }, { prompt: 'go' }, {});
  assert.equal(route.local, true);
  store.setCompanyMode(COMPANY, 'frozen', 4);
  assert.throws(() => route.veto(), error => error.code === 'hub_identity_changed', 'the frame passed a frozen company');
  assert.equal(send(interlock, 'codex:pilot-member', 'owner-ui'), 'admission', 'frozen again');
  store.setCompanyMode(COMPANY, 'hub', 5);
  assert.equal(send(interlock, 'codex:pilot-member', 'owner-ui'), 'local:clear', 'hub mode again: the unbound exception');
});

test('SP-A6d an import aborted on a lost store, then legacy: the member takes the local path', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = bareLost();
  assert.equal((await operatorFor(store)()).ok, true);
  operatorModule.importStart(store, 'codex:import-member');
  store.beginTransition('codex:import-member', 'import', 'import-aborted', COMPANY);
  assert.equal(store.resolveTransition('codex:import-member', 'import-aborted', 'abort').state, 'unknown');
  assert.equal((await owner({ projection: HUB.shadow })('legacy')).ok, true);
  const successor = new HubInterlock({ store: new HubInterlockStore(store.file), evidenceOf: member, pilotCompany: COMPANY });
  assert.equal(send(successor, 'codex:import-member', 'owner-ui'), 'local:clear', 'the member of the aborted import');
  assert.equal(send(successor, 'codex:uncached-member', 'owner-ui'), 'local:clear', 'an untouched member');
});

// SP-A6d correction 1 (supervisor decision 2026-12-28): one predicate for the legacy frame, the admission mark and the
// Stop decision. A leftover record counts as untouched when it is visible, unknown and names no launch, every live scope
// of the session is in one company (any number of scopes), the record names that company or none, and that company reads
// `legacy` now. Each term below changes an outcome.
const agentClient = { ui: false, agentToken: 'agent-token' }, scriptClient = { ui: false };
test('SP-A6d a member of two live scopes tried in hub mode takes the local path and can be stopped under legacy like an untouched one', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = new HubInterlockStore(next());
  store.setCompanyMode(COMPANY, 'hub', 1);
  const twoScopes = () => ({ kind: 'company', company: COMPANY, multipleScopes: true });
  const interlock = new HubInterlock({ store, evidenceOf: twoScopes, pilotCompany: COMPANY });
  assert.equal(send(interlock, 'codex:two-scope-member', 'owner-ui'), 'admission', 'hub mode: no unbound exception for two scopes');
  assert.equal(store.identity('codex:two-scope-member').state, 'unknown');
  store.setCompanyMode(COMPANY, 'frozen', 2);
  store.setCompanyMode(COMPANY, 'legacy', 3);
  assert.equal(send(interlock, 'codex:two-scope-untouched', 'owner-ui'), 'local:clear', 'an untouched member of two scopes');
  assert.equal(send(interlock, 'codex:two-scope-member', 'owner-ui'), 'local:clear', 'the tried member of two scopes');
  for (const client of [agentClient, scriptClient]) {
    assert.deepEqual(interlock.stopDecision({ sessionId: 'codex:two-scope-member' }, client), { allowed: true }, 'Stop of the tried member');
  }
});

test('SP-A6d Stop, /clear and the force-error kill by a non-owner client treat the leftover record as untouched under legacy only', async t => {
  t.after(() => installHubInterlockForTest(undefined));
  const store = new HubInterlockStore(next());
  store.setCompanyMode(COMPANY, 'hub', 1);
  const interlock = new HubInterlock({ store, evidenceOf: member, pilotCompany: COMPANY });
  assert.equal(send(interlock, 'codex:stop-member', 'owner-ui'), 'local:clear');
  // In hub mode the record is unbound work of the pilot company: a delegated Stop needs a grant, a script is refused.
  assert.deepEqual(interlock.stopDecision({ sessionId: 'codex:stop-member' }, agentClient), { allowed: false, code: 'hub_grant_required' });
  assert.deepEqual(interlock.stopDecision({ sessionId: 'codex:stop-member' }, scriptClient), { allowed: false, code: 'hub_stop_forbidden' });
  store.setCompanyMode(COMPANY, 'frozen', 2);
  store.setCompanyMode(COMPANY, 'legacy', 3);
  for (const id of ['codex:untouched-member', 'codex:stop-member']) {
    for (const client of [agentClient, scriptClient]) assert.deepEqual(interlock.stopDecision({ sessionId: id }, client), { allowed: true }, id);
  }
  store.setCompanyMode(COMPANY, 'frozen', 4);
  assert.deepEqual(interlock.stopDecision({ sessionId: 'codex:stop-member' }, agentClient), { allowed: false, code: 'hub_grant_required' }, 'frozen again');
});

test('SP-A6d a visible unknown record that names a launch is refused at the entry under legacy, unmarked', async () => {
  const store = new HubInterlockStore(next());
  const quarantined = store.quarantineLaunchSession('launch:a6d-visible', 'codex:revealed-member');
  const revealed = store.ownerRevealLaunch('codex:revealed-member', quarantined.version);
  const record = store.reclassify('codex:revealed-member', revealed.version, 'unknown', COMPANY);
  assert.deepEqual([record.state, record.hidden, record.launchId], ['unknown', false, 'launch:a6d-visible']);
  store.setCompanyMode(COMPANY, 'legacy', 1);
  const interlock = new HubInterlock({ store, evidenceOf: member, pilotCompany: COMPANY });
  assert.equal(await enter(interlock, 'codex:revealed-member', 'owner-ui'), 'entry:hub_identity_unknown:unmarked');
  assert.deepEqual(interlock.stopDecision({ sessionId: 'codex:revealed-member' }, agentClient), { allowed: false, code: 'hub_grant_required' });
});

test('SP-A6d an unknown record that names no company passes under legacy; one that names another company is refused at the entry', async () => {
  const store = new HubInterlockStore(next());
  store.recordFirst('codex:nameless-member', 'unknown');
  store.setCompanyMode(COMPANY, 'hub', 1);
  const pilot = new HubInterlock({ store, evidenceOf: member, pilotCompany: COMPANY });
  assert.equal(send(pilot, 'codex:moved-member', 'owner-ui'), 'local:clear', 'hub mode: the unbound exception');
  store.setCompanyMode(COMPANY, 'legacy', 2);
  store.setCompanyMode('acme', 'legacy', 1);
  assert.equal(send(pilot, 'codex:nameless-member', 'owner-ui'), 'local:clear', 'a record with no company');
  // The session now belongs to acme only, while its record names the pilot company.
  const moved = new HubInterlock({ store, evidenceOf: () => ({ kind: 'company', company: 'acme' }), pilotCompany: COMPANY });
  assert.equal(send(moved, 'codex:acme-untouched', 'owner-ui'), 'local:clear', 'an untouched acme member');
  assert.equal(await enter(moved, 'codex:moved-member', 'owner-ui'), 'entry:hub_identity_unknown:unmarked', 'a record of another company');
});

test('SP-A6d a freeze after a legacy route refuses a leftover record where no pilot mode check applies', () => {
  const store = new HubInterlockStore(next());
  store.setCompanyMode('acme', 'hub', 1);
  const interlock = new HubInterlock({ store, evidenceOf: () => ({ kind: 'company', company: 'acme' }) });
  assert.equal(send(interlock, 'codex:acme-member', 'owner-ui'), 'local:clear', 'hub mode: the unbound exception');
  store.setCompanyMode('acme', 'legacy', 2);
  const route = interlock.route({ sessionId: 'codex:acme-member', providerId: 'codex' }, { prompt: 'go' }, {});
  assert.equal(route.local, true);
  store.setCompanyMode('acme', 'frozen', 3);
  assert.throws(() => route.veto(), error => error.code === 'hub_identity_changed', 'the write passed the frame of a frozen company');
});

test('SP-F4 on the real Hub build: legacy is refused while the Hub is in pilot and accepted once it is in shadow', {
  skip: !process.env.HUB_S3A_BUILD_DIR && 'Set HUB_S3A_BUILD_DIR to a verified S3a Hub build',
}, async t => {
  const build = path.resolve(process.env.HUB_S3A_BUILD_DIR);
  const { Ledger } = require(path.join(build, 'ledger.js'));
  const { startDaemon } = require(path.join(build, 'daemon.js'));
  const { readArgusGraph } = require(path.join(build, 'argus-graph.js'));
  const { writeArgusGraph } = require(path.resolve(build, '../test/fixtures/argus-graph.js'));
  const { HubServiceClient, serviceHub } = require(path.join(out, 'backend/hubService'));
  const data = fs.mkdtempSync(path.join(dir, 'real-hub-'));
  const ledgerPath = path.join(data, 'test-ledger.sqlite');
  const graphPath = path.join(data, 'graph.sqlite');
  const superId = 'codex:pilot-supervisor', workId = 'codex:pilot-worker';
  writeArgusGraph(graphPath, { company: COMPANY, supers: { [COMPANY]: superId },
    scopes: [{ goal: 'inventory', workers: { work: { role: 'work', providerId: 'codex', sessionId: workId,
      mode: 'edit', workspace: data, model: SELECTION.model, effort: SELECTION.effort } } }],
    edges: [{ from: superId, to: workId, kind: 'delegates' }] });
  new Ledger(ledgerPath, false, { create: true }).close();
  const key = randomBytes(32);
  const daemon = await startDaemon({ data, ledgerPath, port: 0, registry: () => [COMPANY], keys: async () => key });
  const client = new HubServiceClient({ data, keys: async () => key, callTimeoutMs: 2000 });
  t.after(async () => { installHubInterlockForTest(undefined); client.close(); await daemon.close(); });
  const graph = readArgusGraph(graphPath);
  const confirmation = { quote: 'Use the disposable inventory team.', quoteDate: '2026-12-18' };
  const hub = daemon.ledger.orchestration;
  hub.teams.registerSuper(COMPANY, { sessionId: superId, provider: 'codex', workspace: data, mode: 'edit',
    model: SELECTION.model, effort: SELECTION.effort, thinking: SELECTION.thinking }, confirmation, graph);
  const obligation = daemon.ledger.addObligation({ company: COMPANY, text: 'Inspect stock' }).id;
  assert.equal(daemon.ledger.linkObligationGoal({ id: obligation, company: COMPANY, goal: 'inventory' }), true);
  hub.teams.confirmTeam(COMPANY, { obligationId: obligation, goal: 'inventory' }, confirmation, graph);
  hub.teams.importBinding(COMPANY, { obligationId: obligation, workerKey: 'work' }, confirmation, graph);
  hub.setMode(COMPANY, 'pilot', confirmation);
  const api = serviceHub(client, { company: COMPANY });
  const projection = () => api.pilotProjection();

  const store = bareLost();
  assert.deepEqual(await operatorFor(store, { projection })({ to: 'legacy' }), { ok: false, code: 'hub_shadow_required', hubReply: 'pilot' });
  unchanged(store, 'frozen');
  // The runbook's rollback order: the Hub goes to shadow first, then Argus to legacy.
  hub.setPilot(COMPANY, false, confirmation);
  assert.equal(hub.mode(COMPANY), 'shadow');
  const accepted = await operatorFor(store, { projection })({ to: 'legacy' });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(store.companyMode(COMPANY).mode, 'legacy');
  // With the Hub off nothing proves the company left pilot.
  hub.setMode(COMPANY, 'off', confirmation);
  const offStore = bareLost();
  assert.equal((await operatorFor(offStore)()).ok, true);
  assert.deepEqual(await owner({ projection })('legacy'), { ok: false, code: 'hub_shadow_unverified', hubReply: 'unknown_method' });
});
