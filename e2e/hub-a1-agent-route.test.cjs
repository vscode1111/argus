// A1: the agent route, the caller key, the capacity ticket and the digest seal. Every gate is closed unless a test opens it, so the first
// rows pin the live defaults. Each row fails when its guard is removed (see the mutants in tmp\report.md).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-a1-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'switch-off.sqlite');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { HubInterlockStore, UNITS_PER_OPERATION } = require(path.join(out, 'backend/hubInterlockStore'));
const hub = require(path.join(out, 'backend/hubInterlock'));
const { HubInterlock, HubStartRefused, HubWriteRefused, HubUnavailable, hubClientByCompany } = hub;
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

let files = 0;
const storeFile = () => path.join(dir, `a1-${++files}.sqlite`);
const SELECTION = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
const OWNER = { pid: process.pid, instance: 'a1' };
const opKeyOf = callerKey => 'op:' + createHash('sha256').update(callerKey).digest('hex').slice(0, 48);

function manage(store, key, node, mode, company = 'acme') {
  store.recordFirst(key, 'plain'); const id = 't-' + key.replace(/[^A-Za-z0-9]/g, '');
  store.beginTransition(key, 'adopt', id, company);
  store.resolveTransition(key, id, 'commit', { bindingGeneration: 7, selection: SELECTION, mode, node });
}
function world({ capacity, forward, resolveCaller, now, ticketTtlMs } = {}) {
  const store = new HubInterlockStore(storeFile(), capacity);
  store.setCompanyMode('acme', 'hub', 1);
  manage(store, 'codex:super1', { nodeKey: 'super', role: 'super', workspace: 'D:/w/s' }, 'full-access');
  manage(store, 'codex:work1', { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w/w', parent: 'super' }, 'edit');
  manage(store, 'codex:other1', { nodeKey: 'super', role: 'super', workspace: 'D:/w/o' }, 'full-access', 'beta');
  const admits = [];
  const client = { admit: async request => { admits.push(request); return { result: 'authorized', operationKey: request.operationKey, windowMs: 30000, bindingGeneration: request.bindingGeneration }; },
    decide: () => Promise.reject(new HubUnavailable()), report: async () => {} };
  const interlock = new HubInterlock({ store, hub: client, evidenceOf: () => ({ kind: 'none' }), pilotCompany: 'acme', reconcilePilot: async () => {},
    ...(forward && { forward }), ...(resolveCaller && { resolveCaller }), ...(now && { now }), ...(ticketTtlMs && { ticketTtlMs }) });
  return { store, admits, interlock };
}
function stateOf(sessionId) { const state = createSessionState(dir); state.sessionId = sessionId; state.selection = { ...SELECTION }; return state; }
function send(interlock, { sessionId = 'codex:work1', principal = 'agent', token = 'tok-super', text = 'go', key = 'call-1', mode = 'edit' } = {}) {
  const input = { text, mode }; interlock.tagPrincipal(input, principal, token);
  return interlock.admit(stateOf(sessionId), input, { active: false, admission: { operationKey: key } });
}
const code = expected => error => (error instanceof HubStartRefused || error instanceof HubWriteRefused) && error.code === expected;
const SUPER_TOKEN = token => token === 'tok-super' ? 'codex:super1' : token === 'tok-other' ? 'codex:other1' : undefined;

// --- the capacity ticket and the digest seal, in the store ----------------------------------------------------------------------------
test('a ticket holds room for three records, an unsealed ticket expires and releases it', () => {
  const store = new HubInterlockStore(storeFile(), UNITS_PER_OPERATION);
  let at = 1000; store.clock = () => at;
  store.openTicket('k1', 'L1', 'agent', at, 5000);
  assert.throws(() => store.openTicket('k2', 'L2', 'agent', at, 5000), /hub_journal_pressure/, 'the first ticket holds the only room');
  assert.throws(() => store.reserve('k3', 'codex:x', 'd', OWNER), /hub_journal_pressure/, 'a plain reserve sees the held room');
  at = 6000;
  assert.equal(store.openTicket('k2', 'L2', 'agent', at, 5000).opKey, 'k2', 'after expiry the room is free again');
});
test('a ticket is sealed once: the same digest replays, another is a conflict, and the digest is never overwritten', () => {
  const store = new HubInterlockStore(storeFile());
  store.openTicket('k1', 'L1', 'agent', 0, 5000);
  assert.equal(store.ticketOf('k1').digest, undefined, 'no digest before the final input exists');
  assert.equal(store.sealTicket('k1', 'd1', 1).digest, 'd1');
  assert.equal(store.sealTicket('k1', 'd1', 2).digest, 'd1');
  assert.throws(() => store.sealTicket('k1', 'd2', 3), /hub_idempotency_conflict/);
  assert.equal(store.ticketOf('k1').digest, 'd1');
  assert.throws(() => store.sealTicket('missing', 'd', 1), /hub_ticket_unknown/);
});
test('a live replay keeps its expiry; a lapsed ticket is reopened with the room re-checked and its digest kept; another launch or principal is a conflict', () => {
  const store = new HubInterlockStore(storeFile(), 2 * UNITS_PER_OPERATION);
  let at = 0; store.clock = () => at;
  const first = store.openTicket('k1', 'L1', 'agent', 0, 5000);
  assert.equal(store.openTicket('k1', 'L1', 'agent', 4000, 5000).expiresAt, first.expiresAt, 'a live replay keeps the original expiry');
  store.sealTicket('k1', 'dk', 1);
  assert.throws(() => store.sealTicket('k1', 'd', 5000), /hub_idempotency_conflict|hub_ticket_expired/);
  const reopened = store.openTicket('k1', 'L1', 'agent', 5000, 5000);
  assert.equal(reopened.digest, 'dk', 'the sealed digest survives the reopening');
  assert.ok(reopened.expiresAt > first.expiresAt);
  at = 5000; assert.throws(() => store.reserve('k1', 'codex:x', 'other', OWNER), /hub_idempotency_conflict/, 'a different digest stays refused');
  store.openTicket('kfull1', 'F1', 'agent', 99999, 60000); store.openTicket('kfull2', 'F2', 'agent', 99999, 60000);
  assert.throws(() => store.openTicket('k1', 'L1', 'agent', 99999, 5000), /hub_journal_pressure/, 'a lapsed ticket needs room again');
  store.releaseTicket('kfull1'); store.releaseTicket('kfull2');
  const unsealed = store.openTicket('ku', 'LU', 'agent', 0, 5000);
  assert.throws(() => store.sealTicket('ku', 'd', 5000), /hub_ticket_expired/);
  assert.equal(store.openTicket('ku', 'LU', 'agent', 5000, 5000).digest, undefined, 'an expired unsealed ticket can be opened again and sealed');
  assert.equal(unsealed.opKey, 'ku');
  store.releaseTicket('k1'); store.releaseTicket('ku');
  const other = store.openTicket('k2', 'L2', 'agent', 0, 5000);
  assert.throws(() => store.openTicket('k2', 'L-other', 'agent', 1, 5000), /hub_idempotency_conflict/);
  assert.throws(() => store.openTicket('k2', 'L2', 'owner-ui', 1, 5000), /hub_idempotency_conflict/);
  assert.equal(other.launchId, 'L2');
});
test('the journal row takes the ticket over: the sealed digest must match, and the room is not counted twice', () => {
  const store = new HubInterlockStore(storeFile(), UNITS_PER_OPERATION);
  store.openTicket('k1', 'L1', 'agent', 0, 5000);
  let at = 1; store.clock = () => at;
  assert.throws(() => store.reserve('k1', 'codex:x', 'd1', OWNER), /hub_ticket_unsealed/);
  store.sealTicket('k1', 'd1', 1);
  at = 2; assert.throws(() => store.reserve('k1', 'codex:x', 'other', OWNER), /hub_idempotency_conflict/, 'restart with the same key and changed content is refused');
  store.releaseTicket('k1');
  at = 6000; store.openTicket('k9', 'L9', 'agent', at, 5000); store.sealTicket('k9', 'd9', at);
  at = 6001; assert.equal(store.reserve('k9', 'codex:x', 'd9', OWNER).created, true, 'capacity for one operation is enough');
  assert.equal(store.ticketOf('k9'), undefined, 'the ticket is gone once the row exists');
});

// --- the interlock: closed by default, open per gate -------------------------------------------------------------------------------
test('live defaults: with no forward gates an agent start carries no caller key and opens no ticket', async () => {
  const { store, admits, interlock } = world();
  let opened = 0; const open = store.openTicket.bind(store); store.openTicket = (...args) => { opened++; return open(...args); };
  await send(interlock);
  assert.equal(admits.length, 1);
  assert.equal(admits[0].callerKey, undefined);
  assert.equal(opened, 0, 'no ticket is opened while the forward gates are closed');
});
test('the agent route needs an authenticated caller of the same company, and refuses before any Hub call', async () => {
  const { admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  await assert.rejects(send(interlock, { token: 'tok-unknown' }), code('hub_caller_unauthenticated'));
  await assert.rejects(send(interlock, { token: 'tok-other', key: 'call-2' }), code('hub_caller_unauthenticated'), 'a caller of another company');
  assert.equal(admits.length, 0);
  const noResolver = world({ forward: { agent: () => true } });
  await assert.rejects(send(noResolver.interlock), code('hub_caller_unauthenticated'), 'no resolver, no caller');
  assert.equal(noResolver.admits.length, 0);
});
test('an authenticated agent start carries the caller key and goes through a sealed ticket that the journal row takes over', async () => {
  const { store, admits, interlock } = world({ forward: { agent: company => company === 'acme' }, resolveCaller: SUPER_TOKEN });
  await send(interlock);
  assert.equal(admits[0].callerKey, 'codex:super1');
  assert.equal(admits[0].principal, 'agent');
  assert.equal(store.ticketOf(admits[0].operationKey), undefined, 'the ticket became the journal row');
  assert.equal(store.journal(admits[0].operationKey).state, 'reserved');
});
test('journal pressure refuses a ticketed start with zero Hub calls', async () => {
  const { admits, interlock, store } = world({ capacity: UNITS_PER_OPERATION, forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  store.openTicket('held', 'L', 'agent', store.clock(), 60000);
  await assert.rejects(send(interlock), code('hub_journal_pressure'));
  assert.equal(admits.length, 0);
});
test('a key whose ticket was sealed with other content is refused, and a sealed-equal or unsealed ticket proceeds', async () => {
  const { store, admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  const key = opKeyOf('call-1'), now = store.clock();
  store.openTicket(key, key, 'agent:codex:super1', now, 60000); store.sealTicket(key, 'not-this-input', now);
  await assert.rejects(send(interlock), code('hub_idempotency_conflict'));
  assert.equal(admits.length, 0);
  assert.equal(store.ticketOf(key).digest, 'not-this-input', 'the seal was not overwritten');
  const open = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  open.store.openTicket(opKeyOf('call-1'), opKeyOf('call-1'), 'agent:codex:super1', open.store.clock(), 60000);
  await send(open.interlock);
  assert.equal(open.admits.length, 1, 'a preflight ticket without a digest is sealed by the final send');
});
test('a lapsed unsealed preflight ticket does not burn the key: the send opens it again', async () => {
  let clock = 1000;
  const { store, admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN, ticketTtlMs: 500 });
  store.clock = () => clock;
  const key = opKeyOf('call-1');
  store.openTicket(key, key, 'agent:codex:super1', clock, 500);
  clock += 600;
  await send(interlock);
  assert.equal(admits.length, 1);
});
test('the owner forward start of a Work binding is refused unless its gate is open; the super is not gated', async () => {
  const closed = world({ forward: { owner: () => false } });
  await assert.rejects(send(closed.interlock, { principal: 'owner-ui', token: undefined }), code('hub_owner_forward_closed'));
  assert.equal(closed.admits.length, 0);
  await send(closed.interlock, { principal: 'owner-ui', token: undefined, sessionId: 'codex:super1', key: 'call-2', mode: 'full-access' });
  assert.equal(closed.admits.length, 1, 'a super start is not affected');
  const open = world({ forward: { owner: (company, role) => company === 'acme' && role === 'work' } });
  await send(open.interlock, { principal: 'owner-ui', token: undefined });
  assert.equal(open.admits.length, 1);
  const none = world();
  await send(none.interlock, { principal: 'owner-ui', token: undefined });
  assert.equal(none.admits.length, 1, 'without forward gates the live path is unchanged');
});
test('the routing client sends an agent start only with a caller key, for a company whose gate is open and in scope', async () => {
  const calls = [];
  const service = company => ({ admit: async request => { calls.push([company, request.principal]); return { result: 'refused', code: 'x' }; } });
  const request = over => ({ operationKey: 'k', digest: 'd', identityKey: 'codex:w', principal: 'agent', kind: 'start', company: 'acme', callerKey: 'codex:super1', ...over });
  const build = forwardAgent => hubClientByCompany(() => ['acme'], service, forwardAgent).hub;
  await assert.rejects(build(undefined).admit(request()), HubUnavailable);
  await assert.rejects(build(() => false).admit(request()), HubUnavailable);
  await assert.rejects(build(() => true).admit(request({ callerKey: undefined })), HubUnavailable, 'no caller key, no route');
  await assert.rejects(build(() => true).admit(request({ company: 'beta' })), HubUnavailable, 'a company outside the scope');
  assert.equal(calls.length, 0);
  await build(company => company === 'acme').admit(request());
  await build(() => true).admit(request({ principal: 'owner-ui', callerKey: undefined }));
  assert.deepEqual(calls, [['acme', 'agent'], ['acme', 'owner-ui']]);
});
test('the deadline is checked at the last frame: a start written after its window is refused', async () => {
  let clock = 0;
  const { interlock, admits } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN, now: () => clock });
  const gate = await send(interlock);
  assert.equal(admits[0].callerKey, 'codex:super1', 'the start went through the forward agent route (red on the base)');
  clock = 40000;
  assert.throws(() => gate.commit('start'), error => error instanceof HubWriteRefused && error.code === 'hub_window_passed');
});
test('a fresh launch is refused as before unless its gate is open, and then it is ticketed under its launch ID', async () => {
  const closed = world();
  const state = stateOf(undefined); closed.interlock.beginLaunch(state, 'acme');
  const input = { text: 'first', mode: 'edit' }; closed.interlock.tagPrincipal(input, 'owner-ui');
  await assert.rejects(closed.interlock.admit(state, input, { active: false, admission: { operationKey: 'launch-1' } }), code('hub_s3b_only'));
  const open = world({ forward: { launch: () => true } });
  const launching = stateOf(undefined); const launch = open.interlock.beginLaunch(launching, 'acme');
  const first = { text: 'first', mode: 'edit' }; open.interlock.tagPrincipal(first, 'owner-ui');
  await open.interlock.admit(launching, first, { active: false, admission: { operationKey: 'launch-1' } });
  assert.equal(open.admits.length, 1);
  assert.equal(open.admits[0].launchId, launch, 'the request names the launch');
  assert.equal(open.store.ticketOf(open.admits[0].operationKey), undefined, 'ticket taken over by the journal row');
});

// --- correction 1 ---------------------------------------------------------------------------------------------------------------------
test('F1: the interlock stamps tickets on the store wall clock, not on its own clock, so both reservation paths share one room', async () => {
  const { store, interlock } = world({ capacity: 2 * UNITS_PER_OPERATION, forward: { agent: () => true }, resolveCaller: SUPER_TOKEN, now: () => 5e8 });
  const stamped = []; const open = store.openTicket.bind(store);
  store.openTicket = (...args) => { stamped.push(args[3]); return open(...args); };
  await send(interlock);
  assert.equal(stamped.length, 1);
  assert.ok(Math.abs(stamped[0] - Date.now()) < 60000, 'the ticket time is the wall clock although the interlock clock reads 5e8');
  // a preflight ticket holds its room against a detached-style reserve (no clock argument) on the same store
  store.releaseTicket(opKeyOf('call-9'));
  store.openTicket(opKeyOf('call-9'), opKeyOf('call-9'), 'agent', store.clock(), 60000);
  assert.throws(() => store.reserve('detached-2', 'codex:work1', 'd', OWNER), /hub_journal_pressure/, 'the ticket and the first row fill the store; the detached path sees the ticket');
});
test('F1: a second store instance on the same file sees a ticket and its expiry, and startup drops tickets of dead owners and lapsed tickets', async () => {
  const file = storeFile();
  const a = new HubInterlockStore(file, UNITS_PER_OPERATION), b = new HubInterlockStore(file, UNITS_PER_OPERATION);
  b.clock = () => performance.now() + 5e11;
  a.openTicket('k1', 'L1', 'agent', a.clock(), 60000, { pid: 4242424, instance: 'gone' });
  assert.throws(() => b.reserve('other', 'codex:x', 'd', OWNER), /hub_journal_pressure/, 'the second instance sees the held room');
  assert.equal(a.purgeTickets(OWNER, pid => pid === process.pid), 1, 'the ticket of a dead process is dropped');
  assert.equal(b.reserve('other', 'codex:x', 'd', OWNER).created, true);
  const c = new HubInterlockStore(storeFile(), UNITS_PER_OPERATION);
  c.openTicket('live', 'L', 'agent', c.clock(), 60000, { pid: 4242425, instance: 'alive' });
  assert.equal(c.purgeTickets(OWNER, () => true), 0, 'a live owner keeps its ticket');
  const lapsed = new HubInterlockStore(storeFile(), UNITS_PER_OPERATION);
  lapsed.openTicket('old', 'L', 'agent', lapsed.clock() - 90000, 1000, OWNER);
  assert.equal(lapsed.purgeTickets(OWNER, () => true), 1, 'an expired ticket is purged');
  // the interlock does it at start
  const held = new HubInterlockStore(storeFile(), UNITS_PER_OPERATION);
  held.openTicket('dead', 'L', 'agent', held.clock(), 60000, { pid: 4242426, instance: 'gone' });
  new HubInterlock({ store: held, hub: { admit: async () => { throw new HubUnavailable(); }, decide: () => Promise.reject(new HubUnavailable()), report: async () => {} },
    evidenceOf: () => ({ kind: 'none' }), alive: () => false });
  assert.equal(held.ticketOf('dead'), undefined, 'the interlock purges at startup');
});
test('F2: a local refusal after the seal leaves the key retryable with the same content', async () => {
  let clock = 1000;
  const { store, admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN, ticketTtlMs: 500 });
  store.clock = () => clock;
  let frozen = true; const real = store.pilotRefusal.bind(store);
  store.pilotRefusal = (db, expected) => frozen ? 'hub_company_frozen' : real(db, expected);
  await assert.rejects(send(interlock), code('hub_company_frozen'));
  assert.equal(admits.length, 0);
  assert.equal(store.ticketOf(opKeyOf('call-1')), undefined, 'the refused start released its ticket');
  frozen = false; clock += 5000;
  await send(interlock);
  assert.equal(admits.length, 1, 'the same key and content starts once the refusal is gone');
});
test('F3: a caller key supplied in the message is ignored; only the token names the caller', async () => {
  const { admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  const input = { text: 'go', mode: 'edit', callerKey: 'codex:other1', agentCaller: 'codex:other1' }; interlock.tagPrincipal(input, 'agent', 'tok-super');
  await interlock.admit(stateOf('codex:work1'), input, { active: false, admission: { operationKey: 'call-1', callerKey: 'codex:other1' } });
  assert.equal(admits[0].callerKey, 'codex:super1');
  const spoof = { text: 'go', mode: 'edit', callerKey: 'codex:super1' }; interlock.tagPrincipal(spoof, 'agent', 'tok-unknown');
  await assert.rejects(interlock.admit(stateOf('codex:work1'), spoof, { active: false, admission: { operationKey: 'call-2' } }), code('hub_caller_unauthenticated'));
});
test('F4: a key whose journal row exists opens no ticket and gets its stored disposition, also when it loses the race', async () => {
  const { store, admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  let opened = 0; const open = store.openTicket.bind(store); store.openTicket = (...args) => { opened++; return open(...args); };
  await send(interlock);
  assert.equal(opened, 1);
  await assert.rejects(send(interlock), code('hub_operation_in_progress'));
  assert.equal(opened, 1, 'the replay opened no ticket');
  const read = store.journal.bind(store); let calls = 0;
  store.journal = key => (calls++ === 0 ? undefined : read(key));
  await assert.rejects(send(interlock), code('hub_operation_in_progress'), 'a replay that lost the race gets the stored disposition, not a content conflict');
  assert.equal(admits.length, 1);
});
test('F5: the owner gate fails closed when the node cannot be read', async () => {
  const closed = world({ forward: { owner: () => true } });
  closed.interlock.callerNode = () => undefined;
  await assert.rejects(send(closed.interlock, { principal: 'owner-ui', token: undefined }), code('hub_owner_forward_closed'));
  assert.equal(closed.admits.length, 0);
});
test('N2: a ticket is scoped to the caller, so another agent holding the same key cannot seal it', async () => {
  const { store, admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  const key = opKeyOf('call-1');
  store.openTicket(key, key, 'agent:codex:work1', store.clock(), 60000);
  await assert.rejects(send(interlock), code('hub_idempotency_conflict'));
  assert.equal(admits.length, 0);
});

// --- the wire contract of the H1 Hub branch, read only: its own request schemas, never a daemon or a live Hub ---------------------------
const { spawnSync } = require('node:child_process');
const H1_BUILD = process.env.HUB_H1_BUILD || 'D:/_Projects/_tools/workday-hub-worktrees/h1/.build/src';
test('PIN: the agent admit request Argus builds passes the H1 Hub admit schema, and the schema still refuses an agent start without a caller key', { skip: !fs.existsSync(path.join(H1_BUILD, 'hub-service.js')) && 'H1 Hub build absent' }, () => {
  const svc = require(path.join(out, 'backend/hubService'));
  const agent = { operationKey: 'k', digest: 'd', identityKey: 'codex:work1', bindingGeneration: 7, principal: 'agent', kind: 'start', callerKey: 'codex:super1', company: 'acme', expectedMode: 'edit' };
  const launch = { ...agent, launchId: 'launch:abc' };
  const cases = [['admit', svc.admitArgs('acme', agent)], ['admit', svc.admitArgs('acme', launch)], ['admit', { ...svc.admitArgs('acme', agent), callerKey: undefined }]];
  const script = `const p=require('node:path');const {pathToFileURL}=require('node:url');
let d='';process.stdin.on('data',c=>d+=c).on('end',async()=>{const m=await import(pathToFileURL(p.join(process.argv[1],'hub-service.js')).href);
process.stdout.write(JSON.stringify(JSON.parse(d).map(([method,args])=>{const e=m.serviceMethods[method];if(!e)return 'no_method';return e.schema.safeParse(args).success?'ok':'refused'})));});`;
  const res = spawnSync(process.execPath, ['-e', script, H1_BUILD], { input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), ['ok', 'ok', 'refused']);
});
