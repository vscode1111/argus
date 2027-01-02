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
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock, HubUnavailable, hubClientByCompany, DEFAULT_HUB_COMPANY } = require(path.join(out, 'backend/hubInterlock'));
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));

after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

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

test('MC-A1 store scope: only recorded authority rows other than legacy name a company, and lost state adds none', () => {
  const env = setup([]);
  assert.deepEqual(env.store.hubAuthorityCompanies(), []);
  env.store.setCompanyMode('beta', 'legacy', 1);
  assert.deepEqual(env.store.hubAuthorityCompanies(), []);
  env.store.setCompanyMode('beta', 'frozen', 2);
  env.store.setCompanyMode('alpha', 'hub', 1);
  assert.deepEqual(env.store.hubAuthorityCompanies(), ['alpha', 'beta']);
  assert.equal(env.store.journalCompany('no-such-key'), undefined);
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
  const journal = { 'op-a': 'alpha', 'op-b': 'beta' };
  const scope = ['alpha', 'beta'];
  const { hub } = hubClientByCompany({ journalCompany: key => journal[key] }, () => scope, serviceOf);
  const owner = (company, operationKey) => ({ operationKey, digest: 'd', identityKey: 'codex:x', company, principal: 'owner-ui', kind: 'start' });
  await hub.admit(owner('alpha', 'k1'));
  await hub.admit(owner('beta', 'k2'));
  await (await hub.prepareAdmission(owner('beta', 'k3')))();
  await hub.decide('t1', 'commit', 1, { company: 'beta', identityKey: 'codex:x', kind: 'adopt' });
  await hub.report({ operationKey: 'op-a', state: 'terminal', version: 1 });
  await hub.report({ operationKey: 'op-b', state: 'terminal', version: 1 });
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
  // A decision with no context and a fact with no journal row mean the default company, which is outside this scope.
  await refused(hub.decide('t2', 'commit', 1));
  await refused(hub.report({ operationKey: 'op-unjournaled', state: 'terminal', version: 1 }));
  await refused(hub.decide('t3', 'commit', 1, { company: 'gamma', identityKey: 'codex:x', kind: 'adopt' }));
  journal['op-g'] = 'gamma';
  await refused(hub.report({ operationKey: 'op-g', state: 'terminal', version: 1 }));
  assert.equal(seen.length, before);
  assert.ok(!opened.includes('gamma'), 'no connection is opened for a company outside the scope');
  // Narrow the scope: beta is refused at once, alpha is not.
  scope.splice(1, 1);
  await refused(hub.admit(owner('beta', 'k8')));
  await hub.admit(owner('alpha', 'k9'));
});

test('MC-A1 wiring: with no company named, today\'s calls still mean the default company', async () => {
  const seen = [];
  const service = company => ({
    admit: async request => { seen.push(['admit', company]); return { result: 'authorized', operationKey: request.operationKey, windowMs: 1 }; },
    decide: async transitionId => { seen.push(['decide', company]); return { transitionId, decision: 'commit' }; },
    report: async () => { seen.push(['report', company]); },
  });
  const { hub } = hubClientByCompany({ journalCompany: () => undefined }, () => [DEFAULT_HUB_COMPANY], service);
  await hub.admit({ operationKey: 'k', digest: 'd', identityKey: 'codex:x', company: DEFAULT_HUB_COMPANY, principal: 'owner-ui', kind: 'start' });
  await hub.decide('t', 'commit', 1);
  await hub.report({ operationKey: 'k', state: 'terminal', version: 1 });
  assert.deepEqual(seen, [['admit', DEFAULT_HUB_COMPANY], ['decide', DEFAULT_HUB_COMPANY], ['report', DEFAULT_HUB_COMPANY]]);
});
