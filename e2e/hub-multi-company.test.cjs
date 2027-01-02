// MC-A1: several companies in the Argus interlock. The Hub scope is a predicate over companies (read from the store in
// production), not one constant. A two-company fixture: `alpha` is in Hub scope, `beta` is a plain company. Each test
// is checked in both directions, so a guard that leaks alpha into beta, or beta into alpha, fails.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-multi-company-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_USAGE_POLL = '0';
process.env.ARGUS_HUB_DATA = path.join(dir, 'hub-data'); // the real service cache reads this; no daemon is contacted
process.env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'switch-off.sqlite');
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const hubModule = require(path.join(out, 'backend/hubInterlock'));
const { HubInterlock, HubUnavailable, HubWriteRefused, hubClientByCompany, hubPilotService, DEFAULT_HUB_COMPANY, installHubInterlockForTest, hubInterlockEnabled } = hubModule;
const { CodexSession } = require(path.join(out, 'backend/providers/codex'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));

const live = [];
after(() => {
  installHubInterlockForTest(undefined);
  for (const runtime of live) { try { runtime.dispose(); } catch { /* fake transport */ } }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

let files = 0;
const doc = workers => ({ version: 1, goal: { title: 'g', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
  workers, reviewCycles: [] });
const worker = sessionId => ({ role: 'work', providerId: 'codex', workspace: dir, title: '', profile: 'normal', model: '', effort: '', sessionId });
const node = (id, goal, company) => ({ id, role: 'work', company, goal, providerId: 'codex', workspace: dir, title: id, createdAt: 1, updatedAt: 1 });

/** A graph and an interlock store. `scope` is the Hub scope handed to the interlock. */
function setup(scope, options = {}) {
  const n = ++files;
  const graph = new AgentGraph(path.join(dir, `graph-${n}.sqlite`));
  const store = new HubInterlockStore(path.join(dir, `store-${n}.sqlite`));
  const interlock = new HubInterlock({ store, hubCompanies: () => scope, membershipOf: id => graph.sessionMembership(id), ...options });
  const join = (id, goal, company) => {
    if (!graph.snapshot().nodes.some(each => each.id === id)) graph.putNodes([node(id, goal, company)]);
    const current = graph.snapshot().scopes.find(each => each.company === company && each.goal === goal);
    graph.updateScope(company, goal, doc({ ...current?.data?.workers, [`w-${id.replace(/\W/g, '')}`]: worker(id) }), current?.revision ?? 0);
  };
  return { graph, store, interlock, join };
}

test('MC-A1: the predicate names exactly the companies of the scope, and never an absent company', () => {
  const { interlock } = setup(['alpha']);
  assert.deepEqual([interlock.isHubCompany('alpha'), interlock.isHubCompany('beta'), interlock.isHubCompany(undefined), interlock.isHubCompany('')],
    [true, false, false, false]);
  const both = setup(['alpha', 'beta']).interlock;
  assert.deepEqual([both.isHubCompany('alpha'), both.isHubCompany('beta'), both.isHubCompany('gamma')], [true, true, false]);
  // The fixed-company form keeps working beside the predicate.
  const fixed = new HubInterlock({ store: setup([]).store, pilotCompany: 'alpha' });
  assert.deepEqual([fixed.isHubCompany('alpha'), fixed.isHubCompany('beta')], [true, false]);
  // The scope is read when asked: a company joining it later is seen without a new interlock.
  const scope = new Set(['alpha']);
  const live = setup(scope).interlock;
  assert.equal(live.isHubCompany('beta'), false);
  scope.add('beta');
  assert.equal(live.isHubCompany('beta'), true);
});

test('MC-A1 ordinary proof: a session of a Hub company is ordinary in its own company, and a plain company never is', () => {
  const env = setup(['alpha']);
  env.store.setCompanyMode('alpha', 'hub', 1);
  env.store.setCompanyMode('beta', 'hub', 1);
  env.join('codex:a-1', 'goal-a', 'alpha');
  env.join('codex:b-1', 'goal-b', 'beta');
  assert.equal(env.interlock.ordinary('codex:a-1'), true, 'alpha is in scope');
  // beta has a hub row in the store, yet it is not in the interlock's scope: the scope decides, not the row alone.
  assert.equal(env.interlock.ordinary('codex:b-1'), false, 'beta is not in scope');
  // A session that belongs to goals of both companies is never ordinary.
  env.join('codex:a-1', 'goal-b', 'beta');
  assert.equal(env.interlock.ordinary('codex:a-1'), false, 'two companies');
  // Widening the scope gives beta the same proof, and alpha keeps its own.
  const wide = setup(['alpha', 'beta']);
  wide.store.setCompanyMode('alpha', 'hub', 1);
  wide.store.setCompanyMode('beta', 'hub', 1);
  wide.join('codex:a-2', 'goal-a', 'alpha');
  wide.join('codex:b-2', 'goal-b', 'beta');
  assert.deepEqual([wide.interlock.ordinary('codex:a-2'), wide.interlock.ordinary('codex:b-2')], [true, true]);
});

test('MC-A1 + S7.3: the captured ordinary proof is per company, with that company\'s own mode generation', () => {
  const env = setup(['alpha', 'beta']);
  env.store.setCompanyMode('alpha', 'hub', 3);
  env.store.setCompanyMode('beta', 'hub', 5);
  env.join('codex:a-owner', 'goal-a', 'alpha'); env.join('codex:a-target', 'goal-a2', 'alpha');
  env.join('codex:b-owner', 'goal-b', 'beta'); env.join('codex:b-target', 'goal-b2', 'beta');
  const alpha = env.interlock.ordinaryDelegation('codex:a-owner', 'codex:a-target');
  const beta = env.interlock.ordinaryDelegation('codex:b-owner', 'codex:b-target');
  assert.ok(alpha && beta, 'each company gets a proof');
  assert.equal(JSON.parse(alpha.proof).company, 'alpha');
  assert.equal(JSON.parse(alpha.proof).generation, 3);
  assert.equal(JSON.parse(beta.proof).company, 'beta');
  assert.equal(JSON.parse(beta.proof).generation, 5, 'the generation is the company\'s own, not the first company\'s');
  assert.equal(env.interlock.ordinaryDelegation('codex:a-owner', 'codex:b-target'), undefined, 'an owner and a target of two companies are never one proof');
  // A freeze of one company refuses only its own captured proof.
  env.store.setCompanyMode('beta', 'frozen', 6);
  assert.doesNotThrow(() => alpha.check());
  assert.throws(() => beta.check(), error => error instanceof HubWriteRefused);
  // A company outside the scope has no proof, and pilotManaged reads the scope, not one fixed company.
  const narrow = setup(['alpha']);
  narrow.store.setCompanyMode('beta', 'hub', 1);
  narrow.join('codex:b2-owner', 'goal-b', 'beta'); narrow.join('codex:b2-target', 'goal-b2', 'beta');
  assert.equal(narrow.interlock.ordinaryDelegation('codex:b2-owner', 'codex:b2-target'), undefined);
  const managed = setup(['alpha', 'beta']);
  managed.store.setCompanyMode('beta', 'hub', 1);
  managed.store.recordFirst('codex:b3', 'plain', 'beta');
  managed.store.beginTransition('codex:b3', 'adopt', 'adopt-b3', 'beta');
  assert.equal(managed.interlock.pilotManaged('codex:b3'), true, 'a pending adopt in beta is management evidence');
  assert.equal(setup(['alpha']).interlock.pilotManaged('codex:b3'), false);
});

test('MC-A1 + S7.3: a delegation between two companies is refused even at equal generations', () => {
  const env = setup(['alpha', 'beta']);
  env.store.setCompanyMode('alpha', 'hub', 4);
  env.store.setCompanyMode('beta', 'hub', 4);
  env.join('codex:x-owner', 'goal-a', 'alpha'); env.join('codex:x-target', 'goal-b', 'beta');
  assert.equal(env.interlock.ordinaryDelegation('codex:x-owner', 'codex:x-target'), undefined);
  env.join('codex:y-owner', 'goal-a', 'alpha'); env.join('codex:y-target', 'goal-a2', 'alpha');
  assert.ok(env.interlock.ordinaryDelegation('codex:y-owner', 'codex:y-target'), 'control: the same company at the same generation');
});

test('MC-A1 + S7.3: management evidence of a session is read in its own company of the scope', () => {
  const env = setup(['alpha', 'beta']);
  env.store.setCompanyMode('beta', 'hub', 1);
  env.join('codex:m-a', 'goal-m', 'beta'); env.join('codex:m-b', 'goal-m', 'beta');
  assert.equal(env.interlock.pilotManaged('codex:m-a'), false);
  env.store.recordFirst('codex:m-b', 'plain', 'beta');
  env.store.beginTransition('codex:m-b', 'adopt', 'adopt-m-b', 'beta');
  assert.equal(env.interlock.pilotManaged('codex:m-a'), true, 'a co-member with an adopt in flight in beta');
});

test('MC-A1 + S7.3: a delegated route needs a Hub scope, and takes the local path inside one', () => {
  const delegated = interlock => {
    const state = createSessionState(dir);
    state.sessionId = 'codex:route-target';
    const input = { text: 'x', mode: 'edit' };
    const delegation = { owner: 'codex:route-owner', target: 'codex:route-target', proof: 'p', check() {} };
    return interlock.route(state, input, { active: false, admission: { detached: true, ordinaryDelegation: delegation } });
  };
  assert.equal(delegated(setup(['alpha']).interlock).local, true);
  assert.throws(() => delegated(new HubInterlock({ store: setup([]).store })), error => error.code === 'hub_identity_changed');
});

test('MC-A1 classify: a frozen Hub company keeps its plain record, and a company outside the scope does not', () => {
  const evidence = company => ({ kind: 'company', company });
  const run = (scope, company) => {
    const env = setup(scope, { evidenceOf: () => evidence(company) });
    env.store.recordFirst(`codex:${company}-plain`, 'plain', company);
    env.store.setCompanyMode(company, 'frozen', 1);
    return { state: env.interlock.classify(`codex:${company}-plain`).state, store: env.store };
  };
  assert.equal(run(['alpha'], 'alpha').state, 'plain', 'in scope and frozen: the record stands');
  assert.equal(run(['alpha'], 'beta').state, 'unknown', 'out of scope: company evidence reclassifies the plain record');
  assert.equal(run(['alpha', 'beta'], 'beta').state, 'plain', 'widened scope: the same record stands');
});

test('MC-A1 injection authority: only a company in the scope has pilot authority, each by its own mode and generation', () => {
  const env = setup(['alpha', 'gamma']);
  env.store.setCompanyMode('alpha', 'hub', 3);
  env.store.setCompanyMode('beta', 'hub', 5);
  env.store.setCompanyMode('gamma', 'frozen', 2);
  const record = company => ({ key: `codex:${company}`, state: 'managed', version: 1, hidden: false, company });
  assert.deepEqual(env.interlock.pilotInjectAuthority(record('alpha')), { generation: 3 });
  assert.deepEqual(env.interlock.pilotInjectAuthority(record('alpha'), 2), { code: 'hub_company_frozen' });
  assert.deepEqual(env.interlock.pilotInjectAuthority(record('beta')), {}, 'beta is outside the scope');
  assert.deepEqual(env.interlock.pilotInjectAuthority(record('gamma')), { code: 'hub_company_frozen' });
  assert.deepEqual(env.interlock.pilotInjectAuthority({ ...record('alpha'), company: undefined }), {});
  // A generation captured at admission outlives the scope: beta left it (or never was in it) and must refuse, not pass.
  assert.deepEqual(env.interlock.pilotInjectAuthority(record('beta'), 5), { code: 'hub_company_frozen' });
  assert.deepEqual(env.interlock.pilotInjectAuthority({ ...record('beta'), company: undefined }, 5), { code: 'hub_company_frozen' });
});

test('MC-A1 startup recovery: each company of the scope that is not legacy is reconciled under its own name', async () => {
  const calls = [];
  const env = setup(['alpha', 'beta', 'gamma', 'epsilon'], { reconcilePilot: async company => { calls.push(company); } });
  env.store.setCompanyMode('alpha', 'hub', 1);
  env.store.setCompanyMode('beta', 'frozen', 1);
  env.store.setCompanyMode('gamma', 'legacy', 1);
  env.store.setCompanyMode('delta', 'hub', 1);
  await env.interlock.recoverPilotAtStartup();
  assert.deepEqual(calls, ['alpha', 'beta'], 'gamma is legacy, epsilon has no row, delta is out of scope');
  const none = [];
  const empty = setup([], { reconcilePilot: async company => { none.push(company); } });
  empty.store.setCompanyMode('alpha', 'hub', 1);
  await empty.interlock.recoverPilotAtStartup();
  assert.deepEqual(none, []);
});

test('MC-A1 startup recovery: one company\'s refusal never stops the recovery of the next, and is still reported', async () => {
  const failing = async (order, broken) => {
    const calls = [];
    const adapters = Object.fromEntries(order.map(company => [company, async () => {
      calls.push(company);
      if (broken.includes(company)) throw Object.assign(Error(`hub_dispatch_pending:${company}`), { code: 'hub_dispatch_pending' });
    }]));
    const env = setup(order, { reconcilePilot: company => adapters[company]() });
    for (const company of order) env.store.setCompanyMode(company, 'hub', 1);
    let failure;
    await env.interlock.recoverPilotAtStartup().catch(error => { failure = error; });
    return { calls, failure };
  };
  const first = await failing(['alpha', 'beta'], ['alpha']);
  assert.deepEqual(first.calls, ['alpha', 'beta'], 'beta is reconciled although alpha is pending');
  assert.equal(first.failure?.message, 'hub_dispatch_pending:alpha', 'the failure is still reported');
  const second = await failing(['alpha', 'beta'], ['beta']);
  assert.deepEqual(second.calls, ['alpha', 'beta']);
  assert.equal(second.failure?.message, 'hub_dispatch_pending:beta');
  const both = await failing(['alpha', 'beta'], ['alpha', 'beta']);
  assert.deepEqual(both.calls, ['alpha', 'beta']);
  assert.equal(both.failure?.message, 'hub_dispatch_pending:alpha', 'the first failure is the one reported');
  const healthy = await failing(['alpha', 'beta'], []);
  assert.deepEqual([healthy.calls, healthy.failure], [['alpha', 'beta'], undefined]);
});

test('MC-A1 startup recovery: a failing company-mode read for one company does not stop the next', async () => {
  const calls = [];
  const env = setup(['alpha', 'beta'], { reconcilePilot: async company => { calls.push(company); } });
  env.store.setCompanyMode('alpha', 'hub', 1);
  env.store.setCompanyMode('beta', 'hub', 1);
  const original = env.store.companyMode.bind(env.store);
  let reads = 0;
  env.store.companyMode = company => { if (++reads === 1) throw Error('mode_read_failed'); return original(company); };
  await assert.rejects(env.interlock.recoverPilotAtStartup(), /mode_read_failed/);
  assert.deepEqual(calls, ['beta'], 'beta is still reconciled, and the first failure is reported');
});

test('MC-A1 startup recovery: without a Hub client an unreadable first company does not use up the store-wide retry', async () => {
  const env = setup(['alpha', 'beta']);
  env.store.setCompanyMode('alpha', 'hub', 1);
  env.store.setCompanyMode('beta', 'hub', 1);
  const original = env.store.companyMode.bind(env.store);
  let reads = 0, retries = 0;
  env.store.companyMode = company => { if (++reads === 1) throw Error('mode_read_failed'); return original(company); };
  env.store.retryTransitions = () => { retries++; };
  await assert.rejects(env.interlock.recoverPilotAtStartup(), /mode_read_failed/);
  assert.equal(retries, 1, 'the healthy second company still triggers the one retry');
  // And a healthy pair retries once, not twice.
  const healthy = setup(['alpha', 'beta']);
  healthy.store.setCompanyMode('alpha', 'hub', 1);
  healthy.store.setCompanyMode('beta', 'hub', 1);
  let again = 0;
  healthy.store.retryTransitions = () => { again++; };
  await healthy.interlock.recoverPilotAtStartup();
  assert.equal(again, 1);
});

test('MC-A1 store scope: only recorded authority rows other than legacy name a company, and lost state adds none', () => {
  const env = setup([]);
  assert.deepEqual(env.store.hubAuthorityCompanies(), []);
  env.store.setCompanyMode('beta', 'legacy', 1);
  assert.deepEqual(env.store.hubAuthorityCompanies(), []);
  env.store.setCompanyMode('beta', 'frozen', 2);
  env.store.setCompanyMode('alpha', 'hub', 1);
  assert.deepEqual(env.store.hubAuthorityCompanies(), ['alpha', 'beta']);
});

test('MC-A1 store scope: the fail-fast scope read refuses at once on a locked ledger', () => {
  const env = setup([]);
  env.store.setCompanyMode('beta', 'hub', 1);
  const { DatabaseSync } = require('node:sqlite');
  const locker = new DatabaseSync(env.store.file);
  locker.exec('BEGIN EXCLUSIVE');
  try {
    const started = Date.now();
    assert.throws(() => env.store.hubAuthorityCompanies({ failFast: true }), /locked|busy/i);
    assert.ok(Date.now() - started < 1000, 'no busy wait');
  } finally { locker.exec('ROLLBACK'); locker.close(); }
  assert.deepEqual(env.store.hubAuthorityCompanies({ failFast: true }), ['beta']);
});

test('MC-A1 store scope: a store in lost state adds no company to the scope, although it reports every company frozen', () => {
  const file = path.join(dir, `store-lost-${++files}.sqlite`);
  fs.writeFileSync(`${file}.store-id`, 'lost-store-marker');
  const lost = new HubInterlockStore(file);
  assert.equal(lost.lostState, true);
  assert.equal(lost.companyMode('beta').mode, 'frozen', 'control: the fail-closed mode is reported for a company with no row');
  assert.deepEqual(lost.hubAuthorityCompanies(), []);
  const interlock = new HubInterlock({ store: lost, hubCompanies: () => [DEFAULT_HUB_COMPANY, ...lost.hubAuthorityCompanies()] });
  assert.deepEqual([interlock.isHubCompany('beta'), interlock.isHubCompany(DEFAULT_HUB_COMPANY)], [false, true]);
});

test('MC-A1 wiring: every Hub call goes to the connection of its own company, and any other company is refused', async () => {
  const seen = [];
  const service = company => ({
    prepareAdmission: async request => { seen.push(['prepare', company, request.operationKey]); return async () => ({ result: 'authorized', operationKey: request.operationKey, windowMs: 1 }); },
    admit: async request => { seen.push(['admit', company, request.operationKey]); return { result: 'authorized', operationKey: request.operationKey, windowMs: 1 }; },
    decide: async (transitionId) => { seen.push(['decide', company, transitionId]); return { transitionId, decision: 'commit' }; },
    report: async fact => { seen.push(['report', company, fact.operationKey]); },
  });
  const opened = [];
  const serviceOf = company => { opened.push(company); return service(company); };
  const scope = ['alpha', 'beta'];
  const { hub } = hubClientByCompany(() => scope, serviceOf);
  const owner = (company, operationKey) => ({ operationKey, digest: 'd', identityKey: 'codex:x', company, principal: 'owner-ui', kind: 'start' });
  await hub.admit(owner('alpha', 'k1'));
  await hub.admit(owner('beta', 'k2'));
  await (await hub.prepareAdmission(owner('beta', 'k3')))();
  await hub.decide('t1', 'commit', 1, { company: 'beta', identityKey: 'codex:x', kind: 'adopt' });
  await hub.report({ operationKey: 'op-a', state: 'terminal', version: 1, company: 'alpha' });
  await hub.report({ operationKey: 'op-b', state: 'terminal', version: 1, company: 'beta' });
  assert.deepEqual(seen, [
    ['admit', 'alpha', 'k1'], ['admit', 'beta', 'k2'], ['prepare', 'beta', 'k3'],
    ['decide', 'beta', 't1'], ['report', 'alpha', 'op-a'], ['report', 'beta', 'op-b'],
  ]);
  // A company outside the scope, a principal that is not the owner, and a request that names no company: refused, no call.
  const before = seen.length;
  const refused = promise => assert.rejects(promise, error => error instanceof HubUnavailable);
  await refused(hub.admit(owner('gamma', 'k4')));
  await refused(hub.admit({ ...owner('alpha', 'k5'), principal: 'agent' }));
  await refused(hub.admit(owner(undefined, 'k6')));
  await refused(hub.prepareAdmission(owner('gamma', 'k7')));
  // No default company stands in for a missing one: a decision with no context and a fact that names no company
  // are refused, even when the default company is in the scope.
  scope.push(DEFAULT_HUB_COMPANY);
  await refused(hub.decide('t2', 'commit', 1));
  await refused(hub.report({ operationKey: 'op-unnamed', state: 'terminal', version: 1 }));
  await refused(hub.decide('t3', 'commit', 1, { company: 'gamma', identityKey: 'codex:x', kind: 'adopt' }));
  await refused(hub.report({ operationKey: 'op-g', state: 'terminal', version: 1, company: 'gamma' }));
  scope.pop();
  assert.equal(seen.length, before);
  assert.ok(!opened.includes('gamma') && !opened.includes(DEFAULT_HUB_COMPANY), 'no connection is opened for a company outside the scope');
  // Narrow the scope: beta is refused at once, alpha is not.
  scope.splice(1, 1);
  await refused(hub.admit(owner('beta', 'k8')));
  await hub.admit(owner('alpha', 'k9'));
});

test('MC-A1 wiring: the default company, named, is routed like any other', async () => {
  const seen = [];
  const service = company => ({
    admit: async request => { seen.push(['admit', company]); return { result: 'authorized', operationKey: request.operationKey, windowMs: 1 }; },
    decide: async transitionId => { seen.push(['decide', company]); return { transitionId, decision: 'commit' }; },
    report: async () => { seen.push(['report', company]); },
  });
  const { hub } = hubClientByCompany(() => [DEFAULT_HUB_COMPANY], service);
  await hub.admit({ operationKey: 'k', digest: 'd', identityKey: 'codex:x', company: DEFAULT_HUB_COMPANY, principal: 'owner-ui', kind: 'start' });
  await hub.decide('t', 'commit', 1, { company: DEFAULT_HUB_COMPANY, identityKey: 'codex:x', kind: 'adopt' });
  await hub.report({ operationKey: 'k', state: 'terminal', version: 1, company: DEFAULT_HUB_COMPANY });
  assert.deepEqual(seen, [['admit', DEFAULT_HUB_COMPANY], ['decide', DEFAULT_HUB_COMPANY], ['report', DEFAULT_HUB_COMPANY]]);
});

test('MC-A1 production cache: the real service connection is kept per company, and one company never gets another\'s', () => {
  const a = hubPilotService('alpha');
  const b = hubPilotService('beta');
  assert.ok(a && b, 'the service is built from the selected data directory');
  assert.notEqual(a, b);
  assert.equal(hubPilotService('alpha'), a, 'A, B, A: alpha gets its own connection back');
  assert.equal(hubPilotService('beta'), b);
  assert.equal(hubPilotService(), hubPilotService(DEFAULT_HUB_COMPANY), 'no argument is the default company');
  assert.notEqual(hubPilotService(), a);
  // The connections the production wiring hands out are these.
  const { apiFor } = hubClientByCompany(() => ['alpha', 'beta'], hubPilotService);
  assert.deepEqual([apiFor('alpha') === a, apiFor('beta') === b, apiFor('gamma')], [true, true, undefined]);
});

// Codex over a scripted transport, as the production interlock tests drive it (request() runs beforeWrite right before the frame).
let conversation = 0;
function codexSession(sessionId) {
  const state = createSessionState(dir);
  state.selection = { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true };
  const events = [], calls = [], atFrame = {};
  const threadId = sessionId.slice('codex:'.length);
  let turn = 0;
  const rpc = {
    pid: 4242, disposed: false, start: () => Promise.resolve(),
    async request(method, params, beforeWrite, afterWrite, onResult) {
      atFrame[method]?.();
      beforeWrite?.();
      calls.push({ method, params });
      afterWrite?.();
      const result = method === 'thread/start' || method === 'thread/resume' ? { thread: { id: threadId } }
        : method === 'turn/start' ? { turn: { id: `mc-turn-${++turn}-${++conversation}` } } : {};
      onResult?.(result);
      return result;
    },
    dispose() { this.disposed = true; }, respond() {}, reject() {},
  };
  const runtime = new CodexSession(state, rpc, async () => {});
  state.runtime = runtime; live.push(runtime);
  state.broadcast = text => { if (hubInterlockEnabled()) hubModule.observeHubBroadcast(state, text); events.push(JSON.parse(text)); };
  state.sessionId = sessionId; runtime.threadId = threadId;
  const complete = () => rpc.onMessage('turn/completed', { threadId, turn: { id: runtime.activeTurnId, status: 'completed' } });
  return { state, runtime, rpc, events, calls, atFrame, complete, steers: () => calls.filter(call => call.method === 'turn/steer').length };
}
const ownerSend = text => { const input = { text, mode: 'edit' }; hubModule.tagHubPrincipal(input, 'owner-ui'); return input; };
function manage(store, sessionId, company) {
  store.recordFirst(sessionId, 'plain');
  store.beginTransition(sessionId, 'adopt', `adopt-${sessionId}`, company);
  store.resolveTransition(sessionId, `adopt-${sessionId}`, 'commit',
    { bindingGeneration: 7, selection: { providerId: 'codex', model: 'm-1', effort: 'medium', thinking: true }, mode: 'edit' });
  store.setCompanyMode(company, 'hub', 1);
}
async function until(predicate, ms = 3000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) assert.fail('condition timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
/** Hub services that record what they are given, one per company. */
function recordingServices(reply = value => value) {
  const log = { admits: [], facts: [] };
  const serviceOf = company => ({
    prepareAdmission: async request => async () => { log.admits.push({ company, request }); return reply({ result: 'authorized', operationKey: request.operationKey, windowMs: 30000, bindingGeneration: request.bindingGeneration }); },
    admit: async request => { log.admits.push({ company, request }); return reply({ result: 'authorized', operationKey: request.operationKey, windowMs: 30000, bindingGeneration: request.bindingGeneration }); },
    decide: async () => { throw new HubUnavailable(); },
    report: async fact => { log.facts.push({ company, fact }); },
  });
  return { log, serviceOf };
}

test('MC-A1 final gate: a steer prepared for a company that then leaves the Hub scope is refused at the frame', async () => {
  const scope = ['alpha', 'beta'];
  const store = new HubInterlockStore(path.join(dir, `store-gate-${++files}.sqlite`));
  const { serviceOf } = recordingServices();
  const { hub } = hubClientByCompany(() => scope, serviceOf);
  installHubInterlockForTest(new HubInterlock({ store, hub, hubCompanies: () => scope, evidenceOf: () => ({ kind: 'none' }) }));
  manage(store, 'codex:mc-gate-b', 'beta');
  manage(store, 'codex:mc-gate-a', 'alpha');
  const beta = codexSession('codex:mc-gate-b');
  await beta.runtime.send(ownerSend('managed start'));
  beta.atFrame['turn/steer'] = () => { delete beta.atFrame['turn/steer']; scope.splice(scope.indexOf('beta'), 1); };
  await assert.rejects(beta.runtime.send(ownerSend('owner steer')), error => error instanceof HubWriteRefused && error.code === 'hub_company_frozen');
  assert.deepEqual([beta.steers(), beta.events.filter(event => event.type === 'user_inject').length], [0, 0], 'nothing was written');
  // Control: the same steer of a company that stays in scope is written.
  const alpha = codexSession('codex:mc-gate-a');
  await alpha.runtime.send(ownerSend('managed start'));
  await alpha.runtime.send(ownerSend('owner steer'));
  assert.equal(alpha.steers(), 1);
});

test('MC-A1 facts: every fact of a managed write reaches the service of its own company, stamped by the gate', async () => {
  const scope = ['alpha', 'beta'];
  const store = new HubInterlockStore(path.join(dir, `store-facts-${++files}.sqlite`));
  const { log, serviceOf } = recordingServices();
  const { hub } = hubClientByCompany(() => scope, serviceOf);
  installHubInterlockForTest(new HubInterlock({ store, hub, hubCompanies: () => scope, evidenceOf: () => ({ kind: 'none' }) }));
  manage(store, 'codex:mc-facts-a', 'alpha');
  manage(store, 'codex:mc-facts-b', 'beta');
  for (const [id, text] of [['codex:mc-facts-a', 'from alpha'], ['codex:mc-facts-b', 'from beta']]) {
    const session = codexSession(id);
    await session.runtime.send(ownerSend(text));
    session.complete();
  }
  await until(() => log.facts.filter(each => each.fact.state === 'terminal').length === 2);
  const stated = company => log.facts.filter(each => each.company === company).map(each => [each.fact.state, each.fact.company]);
  assert.deepEqual(stated('alpha'), [['admitted', 'alpha'], ['terminal', 'alpha']]);
  assert.deepEqual(stated('beta'), [['admitted', 'beta'], ['terminal', 'beta']]);
  assert.deepEqual(log.admits.map(each => [each.company, each.request.company]), [['alpha', 'alpha'], ['beta', 'beta']]);
});

test('MC-A1 facts: an abandoned reservation is reported under the company of its write, and one with no company is not sent anywhere', async () => {
  const scope = ['alpha', 'beta'];
  const store = new HubInterlockStore(path.join(dir, `store-abandon-${++files}.sqlite`));
  const { log, serviceOf } = recordingServices();
  const { hub } = hubClientByCompany(() => scope, serviceOf);
  const interlock = new HubInterlock({ store, hub, hubCompanies: () => scope });
  const owner = { pid: process.pid, instance: 'mc-test' };
  store.reserve('op-mc-1', 'codex:mc-abandon', 'digest-1', owner);
  store.reserve('op-mc-2', 'codex:mc-abandon', 'digest-2', owner);
  assert.equal(interlock.abandon('op-mc-1', 'hub_not_written', 'beta'), true);
  await until(() => log.facts.length === 1);
  assert.deepEqual(log.facts.map(each => [each.company, each.fact.operationKey, each.fact.state, each.fact.company]), [['beta', 'op-mc-1', 'abandoned', 'beta']]);
  assert.equal(interlock.abandon('op-mc-2', 'hub_not_written'), true);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(log.facts.length, 1, 'a fact that names no company reaches no service; the journal keeps it');
});

test('MC-A1 facts: routing a report reads no store, so a locked journal cannot stall the caller', async () => {
  const scope = ['beta'];
  const store = new HubInterlockStore(path.join(dir, `store-noread-${++files}.sqlite`));
  const { log, serviceOf } = recordingServices();
  const { hub } = hubClientByCompany(() => scope, serviceOf);
  const interlock = new HubInterlock({ store, hub, hubCompanies: () => scope });
  let reads = 0;
  for (const name of ['read', 'transaction']) {
    const original = store[name];
    store[name] = function (...args) { reads++; return original.apply(this, args); };
  }
  interlock.report({ operationKey: 'op-noread', state: 'terminal', version: 1, company: 'beta' });
  assert.equal(reads, 0, 'no store read on the report path');
  await until(() => log.facts.length === 1);
});

test('MC-A1 facts: every abandonment path of a managed start names its company', async () => {
  const run = async (name, reply, act) => {
    const scope = ['beta'];
    const store = new HubInterlockStore(path.join(dir, `store-path-${++files}.sqlite`));
    const { log, serviceOf } = recordingServices(reply);
    const { hub } = hubClientByCompany(() => scope, serviceOf);
    const interlock = new HubInterlock({ store, hub, hubCompanies: () => scope, evidenceOf: () => ({ kind: 'none' }) });
    installHubInterlockForTest(interlock);
    manage(store, `codex:mc-path-${name}`, 'beta');
    const { state } = codexSession(`codex:mc-path-${name}`);
    await act(interlock, state);
    await until(() => log.facts.length >= 1);
    return log.facts.map(each => [each.company, each.fact.state, each.fact.outcome, each.fact.company]);
  };
  const gateOf = (interlock, state) => interlock.admit(state, ownerSend('x'), { active: false });
  assert.deepEqual(await run('close', undefined, async (interlock, state) => (await gateOf(interlock, state)).close()),
    [['beta', 'abandoned', 'hub_not_written', 'beta']], 'the gate closed without writing');
  assert.deepEqual(await run('refuse', undefined, async (interlock, state) => {
    const gate = await gateOf(interlock, state);
    hubModule.cancelHubStart(state);
    assert.throws(() => gate.check('start'), error => error instanceof HubWriteRefused && error.code === 'hub_cancelled');
  }), [['beta', 'abandoned', 'hub_cancelled', 'beta']], 'the owner stopped it before the frame');
  assert.deepEqual(await run('revoke', undefined, async (interlock, state) => {
    const gate = await gateOf(interlock, state);
    assert.throws(() => gate.commit('start', () => { throw Error('admission_refused'); }), /admission_refused/);
  }), [['beta', 'abandoned', 'admission_refused', 'beta']], 'the write was refused after the intent was claimed');
  assert.deepEqual(await run('window', reply => ({ ...reply, windowMs: 1 }), async (interlock, state) => {
    await assert.rejects(gateOf(interlock, state), error => error.code === 'hub_window_passed');
  }), [['beta', 'abandoned', 'hub_window_passed', 'beta']], 'the window was too short');
  assert.deepEqual(await run('binding', reply => ({ ...reply, bindingGeneration: 999 }), async (interlock, state) => {
    await assert.rejects(gateOf(interlock, state), error => error.code === 'hub_binding_changed');
  }), [['beta', 'abandoned', 'hub_binding_changed', 'beta']], 'the Hub authorized another binding');
});
