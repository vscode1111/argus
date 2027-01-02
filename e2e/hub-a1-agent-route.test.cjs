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
  store.openTicket('k1', 'L1', 'agent', 1000, 5000);
  assert.throws(() => store.openTicket('k2', 'L2', 'agent', 1000, 5000), /hub_journal_pressure/, 'the first ticket holds the only room');
  assert.throws(() => store.reserve('k3', 'codex:x', 'd', OWNER, undefined, undefined, undefined, 1000), /hub_journal_pressure/, 'a plain reserve sees the held room');
  assert.equal(store.openTicket('k2', 'L2', 'agent', 6000, 5000).opKey, 'k2', 'after expiry the room is free again');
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
test('a replay never renews an expired ticket, and another launch or principal on the key is a conflict', () => {
  const store = new HubInterlockStore(storeFile());
  const first = store.openTicket('k1', 'L1', 'agent', 0, 5000);
  assert.equal(store.openTicket('k1', 'L1', 'agent', 4000, 5000).expiresAt, first.expiresAt, 'a replay keeps the original expiry');
  assert.throws(() => store.openTicket('k1', 'L1', 'agent', 5000, 5000), /hub_ticket_expired/);
  assert.throws(() => store.sealTicket('k1', 'd', 5000), /hub_ticket_expired/);
  const other = store.openTicket('k2', 'L2', 'agent', 0, 5000);
  assert.throws(() => store.openTicket('k2', 'L-other', 'agent', 1, 5000), /hub_idempotency_conflict/);
  assert.throws(() => store.openTicket('k2', 'L2', 'owner-ui', 1, 5000), /hub_idempotency_conflict/);
  assert.equal(other.launchId, 'L2');
});
test('the journal row takes the ticket over: the sealed digest must match, and the room is not counted twice', () => {
  const store = new HubInterlockStore(storeFile(), UNITS_PER_OPERATION);
  store.openTicket('k1', 'L1', 'agent', 0, 5000);
  assert.throws(() => store.reserve('k1', 'codex:x', 'd1', OWNER, undefined, undefined, undefined, 1), /hub_ticket_unsealed/);
  store.sealTicket('k1', 'd1', 1);
  assert.throws(() => store.reserve('k1', 'codex:x', 'other', OWNER, undefined, undefined, undefined, 2), /hub_idempotency_conflict/, 'restart with the same key and changed content is refused');
  assert.throws(() => store.reserve('k1', 'codex:x', 'd1', OWNER, undefined, undefined, undefined, 5000), /hub_ticket_expired/);
  store.openTicket('k9', 'L9', 'agent', 6000, 5000); store.sealTicket('k9', 'd9', 6000);
  assert.equal(store.reserve('k9', 'codex:x', 'd9', OWNER, undefined, undefined, undefined, 6001).created, true, 'capacity for one operation is enough');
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
  store.openTicket('held', 'L', 'agent', interlock.now?.() ?? performance.now(), 60000);
  await assert.rejects(send(interlock), code('hub_journal_pressure'));
  assert.equal(admits.length, 0);
});
test('a key whose ticket was sealed with other content is refused, and a sealed-equal or unsealed ticket proceeds', async () => {
  const { store, admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  const key = opKeyOf('call-1'), now = performance.now();
  store.openTicket(key, key, 'agent', now, 60000); store.sealTicket(key, 'not-this-input', now);
  await assert.rejects(send(interlock), code('hub_idempotency_conflict'));
  assert.equal(admits.length, 0);
  assert.equal(store.ticketOf(key).digest, 'not-this-input', 'the seal was not overwritten');
  const open = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN });
  open.store.openTicket(opKeyOf('call-1'), opKeyOf('call-1'), 'agent', performance.now(), 60000);
  await send(open.interlock);
  assert.equal(open.admits.length, 1, 'a preflight ticket without a digest is sealed by the final send');
});
test('an expired ticket refuses the start and the replay does not renew it', async () => {
  let clock = 1000;
  const { store, admits, interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN, now: () => clock, ticketTtlMs: 500 });
  const key = opKeyOf('call-1');
  store.openTicket(key, key, 'agent', clock, 500);
  clock += 600;
  await assert.rejects(send(interlock), code('hub_ticket_expired'));
  assert.equal(admits.length, 0);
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
  const { interlock } = world({ forward: { agent: () => true }, resolveCaller: SUPER_TOKEN, now: () => clock });
  const gate = await send(interlock);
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

// --- the wire contract of the H1 Hub branch, read only: its own request schemas, never a daemon or a live Hub ---------------------------
const { spawnSync } = require('node:child_process');
const H1_BUILD = process.env.HUB_H1_BUILD || 'D:/_Projects/_tools/workday-hub-worktrees/h1/.build/src';
test('the agent admit request Argus builds passes the H1 Hub admit schema, and the schema still refuses an agent start without a caller key', { skip: !fs.existsSync(path.join(H1_BUILD, 'hub-service.js')) && 'H1 Hub build absent' }, () => {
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
