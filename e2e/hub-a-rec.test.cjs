// A-REC: store-wide lost-state recovery. Dead turns are finished for every company and for rows that carry none; a row that carries
// no company is settled after a loss by an owner who exited a company, and never when it carries another company; the lapsed
// capacity tickets of other processes are swept on a schedule. Every row fails when its guard is removed (tmp\report.md).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-a-rec-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'switch-off.sqlite');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { HubInterlockStore, UNITS_PER_OPERATION } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock } = require(path.join(out, 'backend/hubInterlock'));
const { recoverDeadTurns } = require(path.join(out, 'backend/hubDeadTurns'));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

let files = 0;
const storeFile = () => path.join(dir, `arec-${++files}.sqlite`);
const SELECTION = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
const SELF = { pid: process.pid, instance: 'self' };
const OTHER = { pid: 900_001, instance: 'other' };
const CLI = n => ({ pid: 900_100 + n, startedAt: 5_000, name: 'codex.exe' });
const QUOTE = 'The inventory store was restored by hand; settle the open turn.';
const DATE = '2027-01-02';

function manage(store, id, company) {
  store.recordFirst(id, 'plain');
  if (!company) return;
  const t = `t-${id.replace(/\W/g, '')}`;
  store.beginTransition(id, 'adopt', t, company);
  store.resolveTransition(id, t, 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'edit',
    node: { nodeKey: 'super', role: 'super', workspace: 'D:/w/s' } });
}
// One open turn of a daemon that is gone, with its provider process recorded.
function openTurn(store, opKey, identity, n) {
  store.reserve(opKey, identity, `digest-${opKey}`, OTHER);
  store.claimIntent(opKey, () => undefined);
  store.markAdmitted(opKey);
  store.recordProvider(opKey, CLI(n));
}
const emptyTable = async () => ({ at: 9e15, all: new Map(), clis: [] });
const state = (store, opKey) => store.journal(opKey).state;

// --- store-wide dead-turn recovery ---------------------------------------------------------------------------------------------------
function twoCompaniesAndOne() {
  const store = new HubInterlockStore(storeFile());
  store.setCompanyMode('acme', 'hub', 1); store.setCompanyMode('beta', 'hub', 1);
  manage(store, 'codex:acme-super', 'acme'); manage(store, 'codex:beta-super', 'beta'); manage(store, 'codex:plain');
  openTurn(store, 'op:acme', 'codex:acme-super', 1); openTurn(store, 'op:beta', 'codex:beta-super', 2); openTurn(store, 'op:none', 'codex:plain', 3);
  return store;
}
test('startup recovery finishes the dead turns of every company and of rows that carry none', async () => {
  const store = twoCompaniesAndOne();
  const interlock = new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }), pilotCompany: 'acme', hubCompanies: () => ['beta'],
    reconcilePilot: async () => {}, readProcesses: emptyTable, ticketSweepMs: 0 });
  await interlock.recoverPilotAtStartup();
  for (const opKey of ['op:acme', 'op:beta', 'op:none']) assert.deepEqual([state(store, opKey), store.journal(opKey).outcome], ['terminal', 'owner_lost'], opKey);
});
test('a row whose provider still runs, or whose daemon is this one, is left alone by the store-wide recovery', async () => {
  const store = twoCompaniesAndOne();
  const running = CLI(2);
  const table = { at: 9e15, all: new Map([[running.pid, { ppid: 0, cpuSeconds: 0, cpuPercent: null, memBytes: 0, command: '', ...running }]]), clis: [] };
  const turns = await recoverDeadTurns(store, undefined, async () => table);
  assert.deepEqual(turns.map(turn => turn.opKey), ['op:beta']);
  assert.deepEqual([state(store, 'op:acme'), state(store, 'op:beta'), state(store, 'op:none')], ['terminal', 'admitted', 'terminal']);
});
test('a company named still recovers only its own rows', async () => {
  const store = twoCompaniesAndOne();
  await recoverDeadTurns(store, 'acme', emptyTable);
  assert.deepEqual([state(store, 'op:acme'), state(store, 'op:beta'), state(store, 'op:none')], ['terminal', 'admitted', 'admitted']);
});

// --- a journal row that carries no company -----------------------------------------------------------------------------------------------
let lastFile;
function lost(prepare) {
  const file = storeFile(); lastFile = file;
  const before = new HubInterlockStore(file);
  before.setCompanyMode('acme', 'hub', 1); before.setCompanyMode('beta', 'hub', 1);
  manage(before, 'codex:acme-super', 'acme'); manage(before, 'codex:beta-super', 'beta'); manage(before, 'codex:plain');
  prepare(before);
  fs.writeFileSync(`${file}.store-id`, 'another-store\n');
  const store = new HubInterlockStore(file);
  assert.equal(store.lostState, true);
  return store;
}
const openRows = store => { openTurn(store, 'op:none', 'codex:plain', 1); openTurn(store, 'op:beta', 'codex:beta-super', 2); };
test('a row that carries no company is settled after a loss only by an owner who exited a company, and is then pinned to it', () => {
  const store = lost(openRows);
  assert.throws(() => store.settleJournal('acme', 'op:none', QUOTE, DATE), /hub_journal_settle_unavailable/, 'no exit yet');
  store.ownerExitLostState('acme', QUOTE, DATE, 'frozen');
  assert.equal(store.settleJournal('acme', 'op:none', QUOTE, DATE).state, 'terminal');
  assert.deepEqual(store.unsettled('acme').map(row => row.opKey), ['op:none'], 'the row now carries acme');
  assert.throws(() => store.settleJournal('beta', 'op:none', QUOTE, DATE), /hub_journal_settle_unavailable/, 'a settled row is not settled again');
});
test('a row that carries another company is never settled by a company that did not write it', () => {
  const store = lost(openRows);
  store.ownerExitLostState('acme', QUOTE, DATE, 'frozen');
  assert.throws(() => store.settleJournal('acme', 'op:beta', QUOTE, DATE), /hub_journal_settle_unavailable/);
  assert.equal(state(store, 'op:beta'), 'admitted');
});
test('a store that is not lost never settles a row that carries no company', () => {
  const store = new HubInterlockStore(storeFile());
  store.setCompanyMode('acme', 'hub', 1); manage(store, 'codex:plain');
  openTurn(store, 'op:none', 'codex:plain', 1);
  assert.throws(() => store.settleJournal('acme', 'op:none', QUOTE, DATE), /hub_journal_settle_unavailable/);
  assert.equal(state(store, 'op:none'), 'admitted');
});
test('an exit recorded for a store that no longer records a loss cannot settle a row that carries no company', () => {
  const store = lost(openRows);
  store.ownerExitLostState('acme', QUOTE, DATE, 'frozen');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(lastFile);
  try { raw.exec('UPDATE hub_meta SET lost_state=0'); } finally { raw.close(); }
  assert.throws(() => store.settleJournal('acme', 'op:none', QUOTE, DATE), /hub_journal_settle_unavailable/);
  assert.equal(state(store, 'op:none'), 'admitted');
});
test('a row that carries no company is refused while more than one company is configured, and settled again with one', () => {
  const store = lost(openRows);
  store.ownerExitLostState('acme', QUOTE, DATE, 'frozen');
  store.companyCount = () => 2;
  assert.throws(() => store.settleJournal('acme', 'op:none', QUOTE, DATE), /hub_journal_settle_unavailable/);
  assert.equal(state(store, 'op:none'), 'admitted');
  store.companyCount = () => 1;
  assert.equal(store.settleJournal('acme', 'op:none', QUOTE, DATE).state, 'terminal');
});
test('the interlock reports every configured company to the store', () => {
  const store = new HubInterlockStore(storeFile());
  new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }), pilotCompany: 'acme', hubCompanies: () => ['beta', 'acme'],
    reconcilePilot: async () => {}, readProcesses: emptyTable, ticketSweepMs: 0 });
  assert.equal(store.companyCount(), 2);
});
test('a handle on a replaced file whose store ID differs cannot settle a row that carries no company, though an exit is live', () => {
  const store = lost(openRows);
  store.ownerExitLostState('acme', QUOTE, DATE, 'frozen');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(lastFile);
  try { raw.exec("UPDATE hub_meta SET store_id='replaced-file'"); } finally { raw.close(); }
  assert.throws(() => store.settleJournal('acme', 'op:none', QUOTE, DATE), /hub_journal_settle_unavailable/);
  assert.equal(state(store, 'op:none'), 'admitted');
});
test('a company that has not exited cannot settle a row after a loss even when another company has', () => {
  const store = lost(openRows);
  store.ownerExitLostState('acme', QUOTE, DATE, 'frozen');
  assert.throws(() => store.settleJournal('beta', 'op:none', QUOTE, DATE), /hub_journal_settle_unavailable/);
  assert.equal(state(store, 'op:none'), 'admitted');
});

// --- the scheduled sweep of lapsed tickets of other processes ------------------------------------------------------------------------
test('the sweep removes a lapsed ticket of another process and a ticket of a dead process, and keeps the rest', () => {
  const store = new HubInterlockStore(storeFile(), 10 * UNITS_PER_OPERATION);
  let at = 1000; store.clock = () => at;
  store.openTicket('k-lapsed', 'L1', 'agent', at, 5000, OTHER);
  store.openTicket('k-dead', 'L2', 'agent', at, 50_000, { pid: 900_002, instance: 'dead' });
  store.openTicket('k-live', 'L3', 'agent', at, 50_000, { pid: 900_003, instance: 'live' });
  store.openTicket('k-own', 'L4', 'agent', at, 5000, SELF);
  at = 10_000;
  assert.equal(store.purgeForeignTickets(SELF, pid => pid !== 900_002), 2);
  assert.deepEqual(['k-lapsed', 'k-dead', 'k-live', 'k-own'].map(k => store.ticketOf(k) !== undefined), [false, false, true, true]);
});
test('a lapsed ticket of another process refuses a new launch of its key until the sweep removes it', () => {
  const store = new HubInterlockStore(storeFile(), 10 * UNITS_PER_OPERATION);
  let at = 1000; store.clock = () => at;
  store.openTicket('k1', 'L-old', 'agent', at, 5000, OTHER);
  at = 10_000;
  assert.throws(() => store.openTicket('k1', 'L-new', 'agent', at, 5000, SELF), /hub_idempotency_conflict/);
  store.purgeForeignTickets(SELF, () => true);
  assert.equal(store.openTicket('k1', 'L-new', 'agent', at, 5000, SELF).launchId, 'L-new');
});
test('the sweep keeps a lapsed ticket that shares only the pid, or only the instance, with this process', () => {
  const store = new HubInterlockStore(storeFile(), 10 * UNITS_PER_OPERATION);
  let at = 1000; store.clock = () => at;
  store.openTicket('k-pid', 'L1', 'agent', at, 5000, { pid: SELF.pid, instance: 'elsewhere' });
  store.openTicket('k-inst', 'L2', 'agent', at, 5000, { pid: 900_005, instance: SELF.instance });
  at = 10_000;
  assert.equal(store.purgeForeignTickets(SELF, () => true), 0);
  assert.deepEqual(['k-pid', 'k-inst'].map(k => store.ticketOf(k) !== undefined), [true, true]);
});
test('a failing sweep is counted and reported once, never silent', () => {
  const store = new HubInterlockStore(storeFile());
  const interlock = new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }), pilotCompany: 'acme',
    reconcilePilot: async () => {}, readProcesses: emptyTable, ticketSweepMs: 0 });
  store.purgeForeignTickets = () => { throw Error('busy store'); };
  const seen = []; const original = console.error; console.error = (...a) => seen.push(a.join(' '));
  try { assert.equal(interlock.sweepTickets(), 0); assert.equal(interlock.sweepTickets(), 0); } finally { console.error = original; }
  assert.equal(interlock.sweepFailures, 2);
  assert.deepEqual(seen, ['hub ticket sweep failed: busy store']);
});
test('the interlock sweeps on its own schedule, and a zero interval turns the sweep off', async () => {
  const sweeping = new HubInterlockStore(storeFile()), idle = new HubInterlockStore(storeFile());
  let at = 1000; for (const store of [sweeping, idle]) store.clock = () => at;
  const make = (store, ticketSweepMs) => new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }), pilotCompany: 'acme', reconcilePilot: async () => {}, ticketSweepMs });
  const on = make(sweeping, 20), off = make(idle, 0);
  try {
    for (const store of [sweeping, idle]) store.openTicket('k1', 'L1', 'agent', at, 5000, OTHER);
    at = 10_000;
    const deadline = Date.now() + 3000;
    while (sweeping.ticketOf('k1') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sweeping.ticketOf('k1'), undefined, 'the schedule removed it');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.notEqual(idle.ticketOf('k1'), undefined, 'no schedule, no sweep');
  } finally { on.stopTicketSweep(); off.stopTicketSweep(); }
});
