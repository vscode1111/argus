// SP-S7 slice 1: goal-exact membership and the pure ordinary() predicate, on a real graph store and a real interlock store.
// SP-S7.2 also checks the ordinary Codex route and its final veto.
// Every refusal below changes exactly one condition of an otherwise ordinary session and asserts the positive control first.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-ordinary-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock, evidenceFromMembership, pilotScope } = require(path.join(out, 'backend/hubInterlock'));
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
const { SuperOwnership } = require(path.join(out, 'backend/superOwnership'));

after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const COMPANY = 'scub111g';
const PILOT_GOAL = 'pilot-goal';
let files = 0;
const doc = workers => ({ version: 1, goal: { title: 'g', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
  workers, reviewCycles: [] });
const worker = sessionId => ({ role: 'work', providerId: sessionId.startsWith('claude') ? 'claude' : 'codex', workspace: dir, title: '', profile: 'normal', model: '', effort: '', sessionId });
const node = (id, goal, company = COMPANY) => ({ id, role: 'work', company, goal, providerId: id.startsWith('claude') ? 'claude' : 'codex',
  workspace: dir, title: id, createdAt: 1, updatedAt: 1 });
const raw = (file, sql, ...args) => { const db = new DatabaseSync(file); try { return db.prepare(sql).run(...args); } finally { db.close(); } };

/** A graph, an interlock store with a bound pilot goal, and an interlock reading the real graph membership. */
function setup(options = {}) {
  const n = ++files;
  const graph = new AgentGraph(path.join(dir, `graph-${n}.sqlite`));
  const store = new HubInterlockStore(path.join(dir, `store-${n}.sqlite`));
  const pilot = `codex:pilot-worker-${n}`;
  store.recordFirst(pilot, 'plain');
  store.beginTransition(pilot, 'adopt', `adopt-${n}`, COMPANY);
  store.resolveTransition(pilot, `adopt-${n}`, 'commit', { bindingGeneration: 1,
    node: { role: 'work', nodeKey: 'worker', team: PILOT_GOAL, workspace: dir, parent: 'super' } });
  store.setCompanyMode(COMPANY, 'hub', 1);
  const interlock = new HubInterlock({ store, pilotCompany: COMPANY, membershipOf: id => graph.sessionMembership(id), ...options });
  /** Put `id` into `goal`: a node (first join only) and a scope worker slot of its own. */
  const join = (id, goal, company = COMPANY) => {
    if (!graph.snapshot().nodes.some(each => each.id === id)) graph.putNodes([node(id, goal, company)]);
    const current = graph.snapshot().scopes.find(scope => scope.company === company && scope.goal === goal);
    graph.updateScope(company, goal, doc({ ...current?.data?.workers, [`w-${id.replace(/\W/g, '')}`]: worker(id) }), current?.revision ?? 0);
  };
  return { graph, store, interlock, join, pilot, file: store.file };
}
/** A session in a live ordinary goal, proven ordinary first. */
function ordinarySession(id = 'codex:o-1') {
  const env = setup();
  env.join(id, 'ordinary-a');
  assert.equal(env.interlock.ordinary(id), true, 'positive control');
  return { ...env, id };
}

test('SP-S7.2 routes a known ordinary Codex start without changing its identity and rechecks at write', () => {
  const id = 'codex:ordinary-start';
  const env = setup({ evidenceOf: session => evidenceFromMembership(env.graph.sessionMembership(session)) });
  env.join(id, 'ordinary-start');
  env.join(id, 'another-ordinary-goal');
  const before = env.store.recordFirst(id, 'unknown', COMPANY);
  const state = { sessionId: id };
  const input = { text: 'Count receiving stock', mode: 'plan' };
  env.interlock.tagPrincipal(input, 'agent');
  const route = env.interlock.route(state, input, { active: false, ordinaryCodexStart: true });
  assert.equal(route.local, true);
  assert.doesNotThrow(() => route.veto());
  assert.deepEqual(env.store.identity(id), before);
  env.join(id, PILOT_GOAL);
  assert.throws(() => route.veto(), { code: 'hub_identity_changed' });
  assert.deepEqual(env.store.identity(id), before);
});

test('SP-S7.4 refuses to reclassify an ordinary Claude record after its version changes', t => {
  const id = 'claude:40d101ff-27ad-4cfb-b953-9121878db624';
  const env = setup({ evidenceOf: session => evidenceFromMembership(env.graph.sessionMembership(session)) });
  env.join(id, 'receiving-stock');
  const before = env.store.recordFirst(id, 'unknown', COMPANY);
  assert.equal(env.interlock.ordinary(id), true);

  const reclassify = env.store.reclassify.bind(env.store);
  let concurrent;
  t.mock.method(env.store, 'reclassify', (key, version, state, company) => {
    // Keep the record eligible so only the version check can reject the stale write.
    concurrent = reclassify(id, before.version, 'unknown', COMPANY);
    return reclassify(key, version, state, company);
  });

  assert.throws(() => env.interlock.classify(id), { message: 'hub_identity_changed' });
  assert.equal(concurrent.version, before.version + 1);
  assert.deepEqual(env.store.identity(id), concurrent);
});

test('SP-S7.4 an aborted import preserves the ordinary Claude record’s company fence', () => {
  const id = 'claude:a28011d1-97bd-4920-8715-17d13d9b8423';
  let hasMembership = true;
  const env = setup({ evidenceOf: session => hasMembership
    ? evidenceFromMembership(env.graph.sessionMembership(session)) : { kind: 'none' } });
  env.join(id, 'receiving-stock');
  const plain = env.interlock.classify(id);
  assert.deepEqual([plain.state, plain.company], ['plain', COMPANY]);

  env.store.setCompanyMode(COMPANY, 'frozen', 2);
  const { authority } = env.store.importSnapshot(id, COMPANY);
  env.store.beginImport(id, 'import-ordinary-claude', COMPANY, plain.version, 'local-idle', authority);
  const restored = env.store.resolveTransition(id, 'import-ordinary-claude', 'abort');
  assert.deepEqual([restored.state, restored.company], ['plain', COMPANY]);

  env.store.setCompanyMode(COMPANY, 'hub', 3);
  hasMembership = false;
  const current = env.interlock.classify(id);
  assert.deepEqual([current.state, current.company], ['unknown', COMPANY]);
  assert.deepEqual(env.interlock.classify(id), current);
});

test('S7.0 positive: a live member of an unbound goal in the pilot company is ordinary, with exact goals', () => {
  const { graph, id } = ordinarySession();
  assert.deepEqual(graph.sessionMembership(id).goals.map(g => [g.company, g.goal, g.archived]),
    [[COMPANY, 'ordinary-a', false], [COMPANY, 'ordinary-a', false]]);
});

test('S7.0 two live ordinary goals are ordinary', () => {
  const { interlock, join } = setup();
  join('codex:m-1', 'ordinary-a'); join('codex:m-1', 'ordinary-b');
  assert.equal(interlock.ordinary('codex:m-1'), true);
});

test('S7.0 refusal: one of two goals is a pilot goal (session itself not managed)', () => {
  const { interlock, join } = setup();
  join('codex:m-2', 'ordinary-a'); join('codex:m-2', PILOT_GOAL);
  assert.equal(interlock.ordinary('codex:m-2'), false);
});

test('S7.0 refusal: a member of a bound goal that holds no binding itself', () => {
  const { interlock, join } = setup();
  join('codex:p-1', PILOT_GOAL);
  assert.equal(interlock.ordinary('codex:p-1'), false);
});

test('S7.0 refusal: the managed pilot session, even when the graph names an ordinary goal', () => {
  const { interlock, join, pilot } = setup();
  join(pilot, 'ordinary-a');
  assert.equal(interlock.ordinary(pilot), false);
});

test('S7.0 refusal: a pending adopt, under both spellings of a Claude session', () => {
  const env = setup();
  const uuid = '3f2c1a9e-5b7d-4c3a-9e1f-2a4b6c8d0e1f', canonical = `claude:${uuid}`;
  env.join(canonical, 'ordinary-a');
  assert.equal(env.interlock.ordinary(canonical), true);
  assert.equal(env.interlock.ordinary(uuid), true, 'the bare spelling reaches the same record');
  env.store.recordFirst(canonical, 'plain');
  env.store.beginTransition(canonical, 'adopt', 'adopt-claude', COMPANY);
  assert.equal(env.store.identity(canonical).state, 'pending');
  assert.equal(env.interlock.ordinary(canonical), false);
  assert.equal(env.interlock.ordinary(uuid), false, 'the bare spelling must not skip the pending record');
});

test('S7.0 refusal: no membership, other company, mixed companies, no goals', () => {
  const { interlock, join, graph } = ordinarySession('codex:a-1');
  assert.equal(interlock.ordinary('codex:nobody'), false);
  join('codex:x-1', 'ordinary-x', 'other-company');
  assert.equal(interlock.ordinary('codex:x-1'), false);
  // Node in the pilot company, scope worker slot in another company.
  graph.putNodes([node('codex:mixed', 'ordinary-a')]);
  const current = graph.snapshot().scopes.find(scope => scope.company === 'other-company' && scope.goal === 'ordinary-x');
  graph.updateScope('other-company', 'ordinary-x', doc({ ...current.data.workers, w: worker('codex:mixed') }), current.revision);
  assert.equal(graph.sessionMembership('codex:mixed').companies.length, 2);
  assert.equal(interlock.ordinary('codex:mixed'), false);
  const empty = setup({ membershipOf: () => ({ companies: [COMPANY], archived: false, providerOwned: false, multipleScopes: false, goals: [] }) });
  assert.equal(empty.interlock.ordinary('codex:o-1'), false);
});

test('S7.0 refusal: archived membership, a mixed live and archived one, and a node-only member of an archived goal', () => {
  const env = ordinarySession('codex:a-2');
  env.join('codex:a-2', 'ordinary-b');
  env.graph.archiveScope(COMPANY, 'ordinary-b', () => null);
  assert.equal(env.graph.sessionMembership('codex:a-2').archived, true);
  assert.equal(env.interlock.ordinary('codex:a-2'), false, 'live goal a, archived goal b');
  env.graph.archiveScope(COMPANY, 'ordinary-a', () => null);
  assert.equal(env.interlock.ordinary('codex:a-2'), false, 'everything archived');
  // A node whose goal has an empty scope: ordinary while live, not once that scope is archived (its node stays behind).
  env.graph.putNodes([node('codex:n-1', 'node-goal')]);
  env.graph.updateScope(COMPANY, 'node-goal', doc({}), 0);
  assert.equal(env.graph.sessionMembership('codex:n-1').archived, false);
  assert.equal(env.interlock.ordinary('codex:n-1'), true, 'node-only member of a live goal');
  env.graph.archiveScope(COMPANY, 'node-goal', () => null);
  assert.equal(env.graph.sessionMembership('codex:n-1').archived, false, 'the legacy flag keeps its meaning');
  assert.equal(env.graph.sessionMembership('codex:n-1').goals[0].archived, true);
  assert.equal(env.interlock.ordinary('codex:n-1'), false);
});

test('S7.0 refusal: provider ownership on a live member', () => {
  const env = ordinarySession('codex:po-1');
  const ownership = new SuperOwnership(env.graph.file);
  raw(env.graph.file, 'INSERT INTO super_session_ownership VALUES (?, ?, ?, 0)', 'codex:po-1', 'gen-1', 'owner-1');
  assert.equal(env.graph.sessionMembership('codex:po-1').providerOwned, true);
  assert.equal(env.interlock.ordinary('codex:po-1'), false);
  void ownership;
});

test('SP-S7.1b registration-only membership supplies a company but cannot prove disjointness', async () => {
  let admissions = 0;
  const env = setup({
    evidenceOf: id => evidenceFromMembership(env.graph.sessionMembership(id)),
    hub: { admit: async () => { admissions++; throw Error('unexpected admission'); } },
  });
  const id = 'codex:ordinary-slot-without-node';
  raw(env.graph.file, 'INSERT INTO graph_super_registration_ordinary VALUES (?,?)', COMPANY, id);
  const membership = env.graph.sessionMembership(id);
  assert.deepEqual(membership.companies, [COMPANY]);
  assert.deepEqual(membership.goals, []);
  assert.equal(env.interlock.ordinary(id), false);
  env.store.recordFirst(id, 'unknown', COMPANY);
  const { createSessionState } = require(path.join(out, 'backend/sessionState'));
  const state = createSessionState(dir);
  state.sessionId = id;
  const input = { text: 'Check stock', mode: 'edit' };
  env.interlock.tagPrincipal(input, 'owner-ui');
  const refused = env.interlock.route(state, input, {});
  assert.equal(refused.local, false, 'an orphan slot must not qualify for the unbound local route');
  await assert.rejects(refused.admit(), { code: 'hub_identity_unknown' });
  assert.equal(admissions, 0);

  env.graph.putNodes([{ ...node(id, 'ordinary-goal'), role: 'orchestrator' }]);
  const permitted = env.interlock.route(state, input, {});
  assert.equal(permitted.local, true);
  assert.equal(permitted.unbound, true);
  assert.doesNotThrow(() => permitted.veto());
});

test('S7.0 refusal: a failing graph read', () => {
  const env = ordinarySession();
  let fail = false;
  const probe = new HubInterlock({ store: env.store, pilotCompany: COMPANY, membershipOf: id => { if (fail) throw Error('graph unreadable'); return env.graph.sessionMembership(id); } });
  assert.equal(probe.ordinary(env.id), true);
  fail = true;
  assert.equal(probe.ordinary(env.id), false);
});

// One record flag at a time on an otherwise ordinary member.
const flags = {
  'launch ID on a plain record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='plain', launch_id=? WHERE key=?", 'launch:l-1', id),
  'launch ID on an unknown record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='unknown', launch_id=? WHERE key=?", 'launch:l-2', id),
  'hidden plain record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='plain', hidden=1 WHERE key=?", id),
  'hidden unknown record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='unknown', hidden=1 WHERE key=?", id),
  'prior managed state on a plain record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='plain', prior_state='managed' WHERE key=?", id),
  'binding generation on an unknown record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='unknown', binding_generation=3 WHERE key=?", id),
  // A8-a merge fix 5: the retained fence of a settled import whose prior scope was not recorded.
  'retained fence on an unknown record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='unknown', prior_state='unknown' WHERE key=?", id),
};
for (const [name, change] of Object.entries(flags)) {
  test(`S7.0 refusal: ${name}`, () => {
    const env = ordinarySession('codex:f-1');
    env.store.recordFirst('codex:f-1', 'plain');
    assert.equal(env.interlock.ordinary('codex:f-1'), true, 'a clean plain record is ordinary');
    change(env.store, 'codex:f-1');
    assert.equal(env.interlock.ordinary('codex:f-1'), false);
  });
}

test('S7.0 refusal: a quarantined launch session after the real owner reveal keeps its launch ID', () => {
  const env = ordinarySession('codex:launched-1');
  env.store.quarantineLaunchSession('launch:l-9', 'codex:launched-1');
  assert.equal(env.interlock.ordinary('codex:launched-1'), false, 'hidden unknown');
  const revealed = env.store.ownerRevealLaunch('codex:launched-1', env.store.identity('codex:launched-1').version);
  assert.deepEqual([revealed.state, revealed.hidden, revealed.launchId], ['plain', false, 'launch:l-9']);
  assert.equal(env.interlock.ordinary('codex:launched-1'), false);
});

test('S7.0 refusal: durable lost state set under the same interlock', () => {
  const env = ordinarySession();
  raw(env.file, 'UPDATE hub_meta SET lost_state=1 WHERE id=1');
  assert.equal(env.store.lostState, false, 'the cached flag still says clear');
  assert.equal(env.interlock.ordinary(env.id), false);
});

test('S7.0 refusal: the store replaced under the same interlock (durable ID and marker)', () => {
  const durable = ordinarySession();
  raw(durable.file, "UPDATE hub_meta SET store_id='replacement-store' WHERE id=1");
  assert.equal(durable.interlock.ordinary(durable.id), false, 'durable store ID differs');
  const marker = ordinarySession('codex:o-2');
  fs.writeFileSync(`${marker.file}.store-id`, 'another-store\n');
  assert.equal(marker.interlock.ordinary(marker.id), false, 'marker differs');
});

test('S7.0 refusal: no pilot company configured', () => {
  const env = setup({ pilotCompany: undefined });
  env.join('codex:o-3', 'ordinary-a');
  assert.equal(env.interlock.ordinary('codex:o-3'), false);
});

test('S7.0 company evidence keeps its shape and only gains goals, including a mixed live and archived result', () => {
  const env = setup();
  env.join('codex:e-1', 'ordinary-a'); env.join('codex:e-1', 'ordinary-b');
  env.graph.archiveScope(COMPANY, 'ordinary-b', () => null);
  assert.deepEqual(evidenceFromMembership(env.graph.sessionMembership('codex:e-1')), { kind: 'company', company: COMPANY,
    goals: [{ company: COMPANY, goal: 'ordinary-a', archived: false }, { company: COMPANY, goal: 'ordinary-a', archived: false },
      { company: COMPANY, goal: 'ordinary-b', archived: true }] });
});

test('S7.0 pilotScope names the bound goal and the bound or managed sessions, and nothing else', () => {
  const { store, pilot } = setup();
  const scope = pilotScope(store, COMPANY);
  assert.deepEqual([scope.goal(COMPANY, PILOT_GOAL), scope.goal(COMPANY, 'ordinary-a'), scope.goal('other', PILOT_GOAL)], [true, false, false]);
  assert.deepEqual([scope.session(pilot), scope.session('codex:other'), scope.session(undefined)], [true, false, false]);
});

// Correction 2.
const insertBinding = (file, id, company, team, node) => raw(file,
  "INSERT INTO hub_binding(identity_key, company, team, node_key, role, workspace) VALUES (?, ?, ?, ?, 'work', ?)", id, company, team, node, dir);

for (const [name, company, team] of [['pilot company, unmatched team', COMPANY, 'unrelated-team'], ['another company', 'other-company', 'ordinary-a']]) {
  test(`S7.0 refusal: a same-session binding with a clean-looking unknown identity (${name})`, () => {
    const env = ordinarySession('codex:sb-1');
    env.store.recordFirst('codex:sb-1', 'unknown', COMPANY);
    assert.equal(env.interlock.ordinary('codex:sb-1'), true, 'a clean unknown record is ordinary');
    insertBinding(env.file, 'codex:sb-1', company, team, 'sb-node');
    assert.deepEqual([env.store.identity('codex:sb-1').state, env.store.identity('codex:sb-1').bindingGeneration], ['unknown', undefined]);
    assert.equal(env.interlock.ordinary('codex:sb-1'), false);
  });
}

test('S7.0 refusal: a team binding of another company never disqualifies by goal name alone', () => {
  const env = ordinarySession('codex:sb-2');
  env.store.recordFirst('codex:sb-3', 'unknown', COMPANY);
  insertBinding(env.file, 'codex:sb-3', 'other-company', 'ordinary-a', 'sb-node-3');
  assert.equal(env.interlock.ordinary('codex:sb-2'), true, 'only the pilot company teams count');
});

test('S7.0 snapshot: a peer commit between the identity and binding reads cannot produce a proof', () => {
  const env = setup();
  env.join('codex:control', 'ordinary-a');
  assert.equal(env.interlock.ordinary('codex:control'), true, 'positive control');
  env.join('codex:peer-1', PILOT_GOAL);
  env.store.recordFirst('codex:peer-1', 'plain');
  assert.equal(env.interlock.ordinary('codex:peer-1'), false, 'bound goal, clean identity');
  let armed = true, outcome;
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (armed && /FROM hub_binding/.test(sql) && /company=\? OR identity_key=\?/.test(sql)) {
      armed = false;
      // The peer makes the identity pending and retires the goal's last binding, on its own connection.
      const peer = new DatabaseSync(env.file);
      try {
        peer.exec('PRAGMA busy_timeout=0');
        peer.exec("UPDATE hub_identity SET state='pending', transition_id='t-peer', transition_kind='adopt' WHERE key='codex:peer-1'");
        peer.exec(`DELETE FROM hub_binding WHERE team='${PILOT_GOAL}'`);
        outcome = 'committed';
      } catch { outcome = 'blocked'; } finally { peer.close(); }
    }
    return prepare.call(this, sql);
  };
  try { assert.equal(env.interlock.ordinary('codex:peer-1'), false); } finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(armed, false, 'the peer ran between the phases');
  assert.equal(outcome, 'blocked', 'the read transaction holds the snapshot against the peer commit');
});

test('S7.0 release policy: a committed owner release returns the session to ordinary, an aborted one and a bound sibling do not', () => {
  const env = setup();
  const adopt = (id, team, generation = 1) => {
    env.store.recordFirst(id, 'plain');
    env.store.beginTransition(id, 'adopt', `adopt-${id}`, COMPANY);
    env.store.resolveTransition(id, `adopt-${id}`, 'commit', { bindingGeneration: generation,
      node: { role: 'work', nodeKey: id.replace(/\W/g, ''), team, workspace: dir, parent: 'super' } });
  };
  adopt('codex:rel-1', 'rel-goal'); adopt('codex:rel-2', 'rel-goal');
  env.join('codex:rel-1', 'rel-goal'); env.join('codex:rel-2', 'rel-goal');
  // Freeze only around each release, so the refusals below are read in hub mode and not by the mode gate.
  assert.equal(env.interlock.ordinary('codex:rel-1'), false, 'managed');
  env.store.setCompanyMode(COMPANY, 'frozen', 2);
  env.store.releasePilotBinding('codex:rel-1', COMPANY);
  env.store.setCompanyMode(COMPANY, 'hub', 3);
  const released = env.store.identity('codex:rel-1');
  assert.deepEqual([released.state, released.bindingGeneration, released.priorState], ['plain', undefined, undefined]);
  assert.equal(env.interlock.ordinary('codex:rel-1'), false, 'the team is still bound by its sibling');
  env.store.setCompanyMode(COMPANY, 'frozen', 4);
  env.store.releasePilotBinding('codex:rel-2', COMPANY);
  assert.equal(env.interlock.ordinary('codex:rel-1'), false, 'frozen: the staged-import fence still applies after release');
  env.store.setCompanyMode(COMPANY, 'hub', 5);
  assert.equal(env.interlock.ordinary('codex:rel-1'), true, 'released, goal unbound: ordinary by policy');
  assert.equal(env.interlock.ordinary('codex:rel-2'), true);
  // An aborted release returns to managed with the managed prior state.
  adopt('codex:rel-3', 'rel-goal-3');
  env.join('codex:rel-3', 'rel-goal-3');
  env.store.beginTransition('codex:rel-3', 'release', 'release-3', COMPANY);
  env.store.resolveTransition('codex:rel-3', 'release-3', 'abort');
  assert.equal(env.store.identity('codex:rel-3').state, 'managed');
  assert.equal(env.interlock.ordinary('codex:rel-3'), false);
});

// Correction 3.
const adoptInto = (store, id, team, generation = 1) => {
  store.recordFirst(id, 'plain');
  store.beginTransition(id, 'adopt', `adopt-${id}`, COMPANY);
  store.resolveTransition(id, `adopt-${id}`, 'commit', { bindingGeneration: generation,
    node: { role: 'work', nodeKey: id.replace(/\W/g, ''), team, workspace: dir, parent: 'super' } });
};

test('S7.0 mode: only hub accepts; frozen, legacy and lost state refuse', () => {
  const env = ordinarySession('codex:mode-1');
  env.store.setCompanyMode(COMPANY, 'frozen', 2);
  assert.equal(env.interlock.ordinary(env.id), false, 'frozen');
  env.store.setCompanyMode(COMPANY, 'hub', 3);
  assert.equal(env.interlock.ordinary(env.id), true, 'hub again');
  env.store.setCompanyMode(COMPANY, 'legacy', 4);
  assert.equal(env.interlock.ordinary(env.id), false, 'legacy');
  const none = setup();
  raw(none.file, 'DELETE FROM hub_company_authority');
  none.join('codex:mode-2', 'ordinary-a');
  assert.equal(none.interlock.ordinary('codex:mode-2'), false, 'no authority row reads as legacy');
  env.store.setCompanyMode(COMPANY, 'hub', 5);
  assert.equal(env.interlock.ordinary(env.id), true, 'control: hub again before lost state');
  raw(env.file, 'UPDATE hub_meta SET lost_state=1 WHERE id=1');
  assert.equal(env.interlock.ordinary(env.id), false, 'lost state');
});

test('S7.0 neighbour: a co-member of a pending import is refused until the decision, then by its binding; abort frees it', () => {
  const env = setup();
  env.join('codex:w', 'team-b'); env.join('codex:r', 'team-b'); env.join('codex:far', 'ordinary-far');
  for (const id of ['codex:w', 'codex:r', 'codex:far']) assert.equal(env.interlock.ordinary(id), true, `control ${id}`);
  env.store.recordFirst('codex:w', 'plain');
  env.store.beginTransition('codex:w', 'import', 'import-w', COMPANY);
  assert.equal(env.store.identity('codex:w').state, 'pending');
  assert.equal(env.store.companyBindings(COMPANY).some(b => b.team === 'team-b'), false, 'no binding row yet');
  assert.equal(env.interlock.ordinary('codex:w'), false, 'the pending session itself');
  assert.equal(env.interlock.ordinary('codex:r'), false, 'its co-member');
  assert.equal(env.interlock.ordinary('codex:far'), true, 'an unrelated goal');
  env.store.resolveTransition('codex:w', 'import-w', 'commit', { bindingGeneration: 2,
    node: { role: 'work', nodeKey: 'w', team: 'team-b', workspace: dir, parent: 'super' } });
  assert.equal(env.interlock.ordinary('codex:r'), false, 'committed: the team row binds the goal');
  // A second import that is aborted returns its co-member to ordinary.
  env.join('codex:w2', 'team-c'); env.join('codex:r2', 'team-c');
  env.store.recordFirst('codex:w2', 'plain');
  env.store.beginTransition('codex:w2', 'import', 'import-w2', COMPANY);
  assert.equal(env.interlock.ordinary('codex:r2'), false);
  env.store.resolveTransition('codex:w2', 'import-w2', 'abort');
  assert.equal(env.interlock.ordinary('codex:r2'), true, 'aborted');
});

test('S7.0 neighbour: a managed co-member without a binding row also binds the goal', () => {
  const env = setup();
  env.join('codex:mw', 'team-d'); env.join('codex:mr', 'team-d');
  assert.equal(env.interlock.ordinary('codex:mr'), true, 'control');
  env.store.recordFirst('codex:mw', 'plain');
  env.store.beginTransition('codex:mw', 'adopt', 'adopt-mw', COMPANY);
  env.store.resolveTransition('codex:mw', 'adopt-mw', 'commit', { bindingGeneration: 1 });
  assert.deepEqual([env.store.identity('codex:mw').state, env.store.companyBindings(COMPANY).some(b => b.identityKey === 'codex:mw')], ['managed', false]);
  assert.equal(env.interlock.ordinary('codex:mr'), false);
});

test('S7.0 refusal: a session hidden only in memory because its launch quarantine write failed', () => {
  const env = ordinarySession('codex:hid-1');
  env.interlock.unboundSessions.set('codex:hid-1', 'launch:unreachable');
  assert.equal(env.interlock.isHidden('codex:hid-1'), true);
  assert.equal(env.interlock.ordinary('codex:hid-1'), false);
});

test('S7.0 read-only: a memory-only quarantine with a valid pending launch is refused without retrying the bind', () => {
  const env = ordinarySession('codex:hid-2');
  env.store.beginTransition('launch:l-ok', 'launch', 'l-ok', COMPANY);
  env.interlock.unboundSessions.set('codex:hid-2', 'launch:l-ok');
  const before = JSON.stringify([env.store.identity('codex:hid-2') ?? null, env.store.identity('launch:l-ok')]);
  assert.equal(env.interlock.ordinary('codex:hid-2'), false);
  assert.equal(JSON.stringify([env.store.identity('codex:hid-2') ?? null, env.store.identity('launch:l-ok')]), before, 'no identity written');
  assert.deepEqual([...env.interlock.unboundSessions], [['codex:hid-2', 'launch:l-ok']]);
  assert.deepEqual([...env.interlock.boundLaunches], []);
  // Control: the recovery-aware reader would have bound it, so the fixture is a recoverable condition.
  env.interlock.isHidden('codex:hid-2');
  assert.deepEqual([...env.interlock.boundLaunches], [['launch:l-ok', 'codex:hid-2']]);
});

// Correction 5: before the first graph use and after the authority file is gone, the proof refuses and creates nothing.
test('S7.0 read-only: a cold graph store is refused, not created or initialized', () => {
  const requests = require(path.join(out, 'backend/agentGraphRequests'));
  assert.equal(requests.initializedAgentGraphService?.(), undefined, 'precondition: no graph service in this process yet');
  const cold = fs.mkdtempSync(path.join(dir, 'cold-graph-'));
  const store = new HubInterlockStore(path.join(dir, `store-cold-${++files}.sqlite`));
  store.setCompanyMode(COMPANY, 'hub', 1);
  const interlock = new HubInterlock({ store, pilotCompany: COMPANY });
  process.env.ARGUS_GRAPH_DB = path.join(cold, 'graph', 'agent-graph.sqlite');
  try { assert.equal(interlock.ordinary('codex:cold-1'), false); } finally { delete process.env.ARGUS_GRAPH_DB; }
  assert.deepEqual(fs.readdirSync(cold), [], 'no graph directory or file created');
});

test('S7.0 read-only: a missing authority file with its marker retained is refused without recreating it', () => {
  const env = ordinarySession('codex:gone-1');
  fs.rmSync(env.store.file);
  assert.equal(fs.existsSync(env.store.file + '.store-id'), true, 'marker retained');
  const before = fs.readdirSync(dir).sort();
  assert.equal(env.interlock.ordinary(env.id), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'no empty authority file left behind');
});

test('S7.0 production default: membership comes from the live graph service when no reader is injected', () => {
  const { agentGraphService } = require(path.join(out, 'backend/agentGraphRequests'));
  const service = agentGraphService();
  after(() => service.dispose());
  const store = new HubInterlockStore(path.join(dir, `store-default-${++files}.sqlite`));
  store.setCompanyMode(COMPANY, 'hub', 1);
  const interlock = new HubInterlock({ store, pilotCompany: COMPANY });
  const id = `codex:default-${files}`;
  service.store.putNodes([node(id, 'default-goal')]);
  service.store.updateScope(COMPANY, 'default-goal', doc({ w: worker(id) }), 0);
  assert.equal(interlock.ordinary(id), true);
  assert.equal(interlock.ordinary('codex:default-nobody'), false);
});

for (const [name, change] of Object.entries({
  'prior managed state on an unknown record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='unknown', prior_state='managed' WHERE key=?", id),
  'binding generation on a plain record': (store, id) => raw(store.file, "UPDATE hub_identity SET state='plain', binding_generation=3 WHERE key=?", id),
})) {
  test(`S7.0 refusal: ${name}`, () => {
    const env = ordinarySession('codex:f-2');
    env.store.recordFirst('codex:f-2', 'plain');
    assert.equal(env.interlock.ordinary('codex:f-2'), true);
    change(env.store, 'codex:f-2');
    assert.equal(env.interlock.ordinary('codex:f-2'), false);
  });
}
