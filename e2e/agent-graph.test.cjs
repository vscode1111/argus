const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const out = process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-contract-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph')); const file = path.join(dir, 'graph.sqlite');
  return { dir, file, graph: new AgentGraph(file), AgentGraph };
}
const node = (id, role = 'work') => ({ id, providerId: 'claude', role, workspace: 'D:/inventory', company: 'inventory', goal: 'stock', title: id, createdAt: 1, updatedAt: 1 });
const document = () => ({ version: 1, goal: { title: 'Inventory', status: 'done', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
  reviewCycles: [{ deliverable: 'report', count: 3 }], workers: { work: { role: 'work', providerId: 'claude', workspace: 'D:/inventory', title: 'Inventory worker', profile: 'normal', model: '', effort: '', sessionId: null } } });

function twoSupers(t) {
  const { graph, file, dir } = fixture(t);
  const pilot = 'claude:pilot-super', ordinary = 'claude:ordinary-super';
  graph.putNodes([node(pilot, 'orchestrator'), node(ordinary, 'orchestrator')]);
  graph.registerSuper('inventory', pilot, 'claude', 'D:/inventory');
  graph.registerSuper('inventory', ordinary, 'claude', 'D:/inventory', undefined, () => true);
  return { graph, file, dir, pilot, ordinary };
}

test('SP-S7.1b legacy re-registration moves the same session atomically into the company slot', t => {
  const { graph, file, pilot, ordinary } = twoSupers(t);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    const row = table => db.prepare('SELECT sessionId FROM ' + table).all().map(result => result.sessionId);
    db.exec("CREATE TRIGGER refuse_promotion BEFORE INSERT ON graph_super_registration BEGIN SELECT RAISE(ABORT,'fixture_promotion_refused'); END");
    assert.throws(() => graph.registerSuper('inventory', ordinary, 'claude', 'D:/inventory'), /fixture_promotion_refused/);
    assert.deepEqual(row('graph_super_registration'), [pilot]);
    assert.deepEqual(row('graph_super_registration_ordinary'), [ordinary]);
    db.exec('DROP TRIGGER refuse_promotion');

    graph.registerSuper('inventory', ordinary, 'claude', 'D:/inventory');
    assert.deepEqual(row('graph_super_registration'), [ordinary]);
    assert.deepEqual(row('graph_super_registration_ordinary'), []);
    assert.equal(graph.superTargets().get('inventory').id, ordinary);
    assert.equal(graph.isRegisteredSuper(pilot), false);
  } finally { db.close(); }
});

test('SP-S7.1b ordinary registration is included in transfer exclusion evidence', t => {
  const { graph, ordinary, pilot } = twoSupers(t);
  assert.deepEqual(graph.transferSnapshot().registrations, [
    { company: 'inventory', sessionId: pilot }, { company: 'inventory', sessionId: ordinary },
  ]);
});

test('SP-S7.1b stopped graph family inventories the ordinary slot', t => {
  const { dir, file } = twoSupers(t);
  fs.renameSync(file, path.join(dir, 'agent-graph.sqlite'));
  const { inspectGraphFamily } = require(path.join(out, 'backend/graphFamily'));
  const rows = inspectGraphFamily(dir).evidence.rows;
  assert.deepEqual([rows.graph_super_registration, rows.graph_super_registration_ordinary], [1, 1]);
});

test('SP-S7.1b experimental writer gate lists the ordinary registration table', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/backend/agentGraph.ts'), 'utf8');
  assert.match(source, /const EXPERIMENTAL_GATE_TABLES = \[[^\]]*'graph_super_registration_ordinary'/);
});

test('archive migrates an existing store, moves just the scope, and restore advances the scope revision', t => {
  const { graph, file, AgentGraph } = fixture(t);
  const scope = graph.updateScope('inventory', 'stock', document(), 0);
  graph.bindWorker('inventory', 'stock', 'work', node('supervisor', 'coordinator'), node('worker'), scope.revision);
  const before = graph.snapshot();
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec('DROP TABLE graph_scope_archive');
  old.close();
  const upgraded = new AgentGraph(file);
  assert.deepEqual(upgraded.snapshot(), before);
  assert.deepEqual(upgraded.listArchivedScopes(), []);
  const receipt = upgraded.archiveScope('inventory', 'stock', () => 'supervisor');
  assert.equal(receipt.archivedBy, 'supervisor');
  assert.ok(receipt.archivedAt > 0);
  assert.deepEqual(upgraded.snapshot(), { ...before, storeRevision: before.storeRevision + 1, scopes: [] });
  assert.deepEqual(upgraded.listArchivedScopes('inventory'), [receipt]);
  assert.throws(() => upgraded.updateScope('inventory', 'stock', document(), 0), /graph_scope_archived_use_unarchive/);
  assert.throws(() => upgraded.importSnapshot({
    company: 'inventory', goal: 'stock', data: document(),
    nodes: [{ ...node('worker'), company: 'dispatch' }], receipt: '1'.repeat(64),
  }, () => {}), /graph_scope_archived_use_unarchive/);
  assert.equal(upgraded.snapshot().storeRevision, before.storeRevision + 1);
  assert.deepEqual(upgraded.listArchivedScopes(), [receipt]);
  const restored = upgraded.unarchiveScope('inventory', 'stock');
  assert.deepEqual(restored, { ...before.scopes[0], revision: before.scopes[0].revision + 1 });
  assert.deepEqual(upgraded.listArchivedScopes(), []);
  assert.throws(() => upgraded.unarchiveScope('inventory', 'stock'), /graph_scope_live_conflict/);
  assert.throws(() => upgraded.unarchiveScope('inventory', 'missing'), /graph_scope_archive_missing/);
});

test('restore preserves both tables when an archived worker or coordinator node was removed', t => {
  for (const missing of ['worker', 'supervisor']) {
    const { graph } = fixture(t);
    const data = document();
    data.coordinatorConfiguration = { sessionId: 'supervisor' };
    const scope = graph.updateScope('inventory', 'stock', data, 0);
    graph.bindWorker('inventory', 'stock', 'work', node('supervisor', 'coordinator'), node('worker'), scope.revision);
    graph.archiveScope('inventory', 'stock', () => null);
    graph.removeNode(missing);
    const before = graph.snapshot(), archive = graph.listArchivedScopes();
    assert.throws(() => graph.unarchiveScope('inventory', 'stock'), /graph_scope_restore_missing_node/);
    assert.deepEqual(graph.snapshot(), before);
    assert.deepEqual(graph.listArchivedScopes(), archive);
  }
});

test('archive frees a live slot and an over-capacity restore rolls back', t => {
  const { graph } = fixture(t);
  for (let i = 0; i < 128; i++) graph.updateScope('inventory', 'stock-' + i, document(), 0);
  assert.throws(() => graph.updateScope('inventory', 'overflow', document(), 0), /graph_limit/);
  graph.archiveScope('inventory', 'stock-0', () => null);
  graph.updateScope('inventory', 'overflow', document(), 0);
  const before = graph.snapshot(), archived = graph.listArchivedScopes();
  assert.throws(() => graph.unarchiveScope('inventory', 'stock-0'), /graph_limit/);
  assert.deepEqual(graph.snapshot(), before);
  assert.deepEqual(graph.listArchivedScopes(), archived);
  graph.archiveScope('inventory', 'overflow', () => null);
  assert.equal(graph.unarchiveScope('inventory', 'stock-0').goal, 'stock-0');
});

test('archive bounds both the row count and UTF-8 payload bytes atomically', t => {
  const { graph, file } = fixture(t);
  graph.updateScope('inventory', 'stock', document(), 0);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`WITH RECURSIVE entries(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM entries WHERE n < 1024)
      INSERT INTO graph_scope_archive SELECT 'inventory', 'old-' || n, '{}', 1, NULL FROM entries`);
    const before = graph.snapshot();
    assert.throws(() => graph.archiveScope('inventory', 'stock', () => null), /graph_scope_archive_limit/);
    assert.equal(graph.listArchivedScopes().length, 1024);
    db.exec('DELETE FROM graph_scope_archive');
    db.prepare('INSERT INTO graph_scope_archive VALUES (?, ?, ?, 1, NULL)').run('inventory', 'large', JSON.stringify('é'.repeat(4 * 1024 * 1024 - 1)));
    assert.throws(() => graph.archiveScope('inventory', 'stock', () => null), /graph_scope_archive_limit/);
    assert.deepEqual(graph.snapshot(), before);
    assert.equal(graph.listArchivedScopes().length, 1);
  } finally { db.close(); }
});

test('reopening an existing graph indexes both foreign-key cascade lookups', t => {
  const { file, AgentGraph } = fixture(t);
  const { DatabaseSync } = require('node:sqlite');
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(`DROP INDEX IF EXISTS graph_edges_source_idx; DROP INDEX IF EXISTS graph_edges_target_idx;
      INSERT INTO graph_nodes VALUES ('dispatch', '{}'), ('delivery', '{}');
      INSERT INTO graph_edges VALUES ('route', 'dispatch', 'delivery', '{}');`);
  } finally { legacy.close(); }
  new AgentGraph(file);
  const db = new DatabaseSync(file);
  try {
    const plan = db.prepare('EXPLAIN QUERY PLAN DELETE FROM graph_nodes WHERE id = ?').all('delivery').map(row => row.detail);
    for (const column of ['source', 'target']) {
      assert.ok(plan.some(detail => detail.includes(`SEARCH graph_edges USING COVERING INDEX graph_edges_${column}_idx`)), plan.join('\n'));
    }
    assert.equal(db.prepare('SELECT id FROM graph_edges').get().id, 'route');
    db.prepare('DELETE FROM graph_nodes WHERE id = ?').run('delivery');
    assert.equal(db.prepare('SELECT id FROM graph_edges').get(), undefined);
  } finally { db.close(); }
});

test('worker sandbox mode validates, binds and round-trips with legacy compatibility', t => {
  const { graph, file, AgentGraph } = fixture(t);
  const { worker } = require(path.join(out, 'backend/agentGraphValidation'));
  assert.deepEqual(worker(document().workers.work), document().workers.work);
  for (const mode of ['edit', 'plan', 'full-access']) {
    const data = document(); data.workers.work.mode = mode;
    const scope = graph.updateScope('inventory', mode, data, 0);
    const bound = graph.bindWorker('inventory', mode, 'work', { ...node('parent-' + mode, 'coordinator'), goal: mode }, { ...node('child-' + mode), goal: mode }, scope.revision);
    assert.equal(bound.data.workers.work.mode, mode);
    assert.equal(new AgentGraph(file).readScope('inventory', mode).data.workers.work.mode, mode);
  }
  for (const mode of ['unsafe', '', null, 1]) assert.throws(() => worker({ ...document().workers.work, mode }), /invalid_graph_choice/);
});

test('snapshot import keeps worker sandbox mode', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  const root = path.join(dir, 'source'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  fs.writeFileSync(path.join(root, 'work.json'), JSON.stringify({ company: 'inventory', goal: 'stock', key: 'work', ...document().workers.work, mode: 'plan' }));
  const candidate = readAgentImport({ root, company: 'inventory', goal: 'stock' });
  assert.equal(candidate.data.workers.work.mode, 'plan');
  commitAgentImport(graph, candidate, () => false);
  assert.equal(graph.readScope('inventory', 'stock').data.workers.work.mode, 'plan');
});
test('S2-I1 actual checkpoint locks reject live/unreadable flat and nested sources and are rechecked', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  for (const nested of [false, true]) {
    const root = path.join(dir, nested ? 'nested' : 'flat'); fs.mkdirSync(root); const folder = nested ? path.join(root, 'stock') : root; if (nested) fs.mkdirSync(folder);
    fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
    fs.writeFileSync(path.join(folder, 'work.json'), JSON.stringify({ company: 'inventory', goal: 'stock', key: 'work', ...document().workers.work, sessionId: 'a' }));
    const options = { root, company: 'inventory', goal: 'stock' }, lock = path.join(folder, 'work.json.turn.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid })); assert.throws(() => readAgentImport(options), /lock/); fs.unlinkSync(lock);
    fs.writeFileSync(lock, '{}'); const open = fs.openSync;
    fs.openSync = function(file, ...args) { if (file === lock) throw Object.assign(Error('unreadable'), { code: 'EACCES' }); return open.call(this, file, ...args); };
    try { assert.throws(() => readAgentImport(options), /lock/); } finally { fs.openSync = open; fs.unlinkSync(lock); }
    fs.writeFileSync(lock, '{}'); assert.throws(() => readAgentImport(options), /lock/); fs.unlinkSync(lock);
    const candidate = readAgentImport(options);
    assert.throws(() => commitAgentImport(graph, candidate, () => { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid })); return false; }), /lock|changed/);
    assert.equal(graph.snapshot().scopes.length, 0);
    fs.unlinkSync(lock); const content = JSON.stringify({ pid: 734343 }); fs.writeFileSync(lock, content); const kill = process.kill;
    process.kill = function(pid, signal) { if (pid === 734343 && signal === 0) throw Object.assign(Error('gone'), { code: 'ESRCH' }); return kill.call(this, pid, signal); };
    try { readAgentImport(options); assert.equal(fs.readFileSync(lock, 'utf8'), content); } finally { process.kill = kill; }
  }
});
test('S2-I2 legitimate reserved-word worker keys are preserved rather than silently excluded', t => {
  const { dir } = fixture(t); const { readAgentImport } = require(path.join(out, 'backend/agentGraphImport')); const root = path.join(dir, 'source'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  const keys = ['auth-work', 'response-review', 'daemon-work'];
  for (const key of keys) fs.writeFileSync(path.join(root, key + '.json'), JSON.stringify({ company: 'inventory', goal: 'stock', key, ...document().workers.work }));
  assert.deepEqual(Object.keys(readAgentImport({ root, company: 'inventory', goal: 'stock' }).data.workers).sort(), keys.sort());
});
test('S2-I2 ambiguous incomplete worker source cannot gain ownership', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport')); const root = path.join(dir, 'source'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  fs.writeFileSync(path.join(root, 'auth-work.json'), '{}');
  assert.throws(() => commitAgentImport(graph, readAgentImport({ root, company: 'inventory', goal: 'stock' }), () => false), /mapping|ambiguous/);
  assert.equal(graph.snapshot().scopes.length, 0);
});
test('graph persists canonical peers, multiple parents, union DAG and transactional rollback', t => {
  const { graph, file, AgentGraph } = fixture(t); graph.putNodes(['a', 'b', 'c'].map(id => node(id)));
  const peer = graph.link('b', 'a', 'peer'); assert.equal(graph.link('a', 'b', 'peer').id, peer.id);
  graph.link('a', 'c', 'delegates'); graph.link('b', 'c', 'reviews');
  const before = graph.snapshot(); assert.throws(() => graph.link('c', 'a', 'reviews'), /cycle/);
  assert.deepEqual(graph.snapshot(), before); assert.throws(() => graph.link('a', 'a', 'peer'), /self/);
  graph.unlink('a', 'c', 'reviews'); assert.equal(graph.snapshot().edges.length, 3);
  graph.unlink('a', 'c', 'delegates'); assert.equal(graph.snapshot().edges.length, 2);
  assert.deepEqual(new AgentGraph(file).snapshot(), graph.snapshot());
  assert.throws(() => graph.putNodes([node('d'), { ...node('a'), role: 'review' }]), /conflict/);
  assert.equal(graph.snapshot().nodes.some(n => n.id === 'd'), false);
});
for (const stopped of [true, false]) {
  test(`worker registration preserves the parent's stored userStopped=${stopped}`, t => {
    const { graph } = fixture(t);
    const parent = { ...node('supervisor', 'coordinator'), goal: 'previous-stock' };
    const child = node('inventory-worker');
    graph.putNodes([parent]);
    graph.setUserStopped(parent.id, true);
    graph.setUserStopped(parent.id, stopped);

    const scope = graph.updateScope(child.company, child.goal, document(), 0);
    const storedParent = graph.snapshot().nodes.find(entry => entry.id === parent.id);
    assert.equal(storedParent.userStopped, stopped);
    assert.throws(() => graph.putNodes([storedParent]), /invalid_graph_field/);
    assert.throws(() => graph.bindWorker(child.company, child.goal, 'work',
      { ...storedParent, goal: child.goal }, child, scope.revision), /graph_node_conflict/);

    const bound = graph.bindWorker(child.company, child.goal, 'work', storedParent, child, scope.revision);
    assert.equal(bound.revision, scope.revision + 1);
    assert.equal(bound.data.workers.work.sessionId, child.id);
    const saved = graph.snapshot();
    assert.deepEqual(saved.nodes.find(entry => entry.id === parent.id), storedParent);
    assert.deepEqual(saved.edges.map(({ from, to, kind }) => ({ from, to, kind })),
      [{ from: parent.id, to: child.id, kind: 'delegates' }]);
  });
}
test('scope metadata roundtrip, CAS, profile/review/worker invariants and durable deletion authority', t => {
  const { graph, file, AgentGraph } = fixture(t), data = document();
  const saved = graph.updateScope('inventory', 'stock', data, 0); assert.equal(saved.revision, 1);
  assert.deepEqual(new AgentGraph(file).readScope('inventory', 'stock').data, data);
  assert.throws(() => graph.updateScope('inventory', 'stock', data, 0), /revision/);
  assert.throws(() => graph.updateScope('inventory', 'stock', { ...data, reviewCycles: [{ deliverable: 'report', count: 4 }] }, 1), /invalid/);
  assert.throws(() => graph.updateScope('inventory', 'stock', { ...data, goal: { ...data.goal, profile: 'important' } }, 1), /profile/);
  const gone = graph.updateScope('inventory', 'stock', null, 1); assert.equal(gone.owned, true); assert.equal(gone.data, null);
  assert.equal(new AgentGraph(file).readScope('inventory', 'stock').owned, true);
});
test('snapshot importer is explicit, validated, transactional and receipt-idempotent after deletion', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  const root = path.join(dir, 'source'); fs.mkdirSync(root);
  const data = document(); fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...data.goal, reviewCycles: data.reviewCycles }));
  fs.mkdirSync(path.join(root, 'stock')); fs.writeFileSync(path.join(root, 'stock/work.json'), JSON.stringify({ company: 'inventory', goal: 'stock', key: 'work', ...data.workers.work, sessionId: 'a' }));
  const options = { root, company: 'inventory', goal: 'stock' }, candidate = readAgentImport(options);
  assert.throws(() => commitAgentImport(graph, candidate, () => true), /active/); assert.equal(graph.snapshot().nodes.length, 0);
  assert.equal(commitAgentImport(graph, candidate, () => false).alreadyImported, false);
  const saved = graph.readScope('inventory', 'stock'); graph.updateScope('inventory', 'stock', null, saved.revision);
  assert.equal(commitAgentImport(graph, candidate, () => false).alreadyImported, true);
  assert.equal(graph.readScope('inventory', 'stock').data, null);
  fs.appendFileSync(path.join(root, 'stock.goal.json'), ' ');
  assert.throws(() => commitAgentImport(graph, readAgentImport(options), () => false), /owned/);
});
test('import rejects locks, conflicting duplicates, changed snapshots and escapes without source mutation', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  const root = path.join(dir, 'source'); fs.mkdirSync(root); const file = path.join(root, 'stock.goal.json');
  fs.writeFileSync(file, JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  const options = { root, company: 'inventory', goal: 'stock' }, old = readAgentImport(options);
  fs.writeFileSync(file, JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal, title: 'Changed' }));
  assert.throws(() => commitAgentImport(graph, old, () => false), /changed/); assert.equal(graph.snapshot().scopes.length, 0);
  fs.mkdirSync(path.join(root, 'stock')); fs.writeFileSync(path.join(root, 'stock/stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  assert.throws(() => readAgentImport(options), /conflict/); fs.unlinkSync(path.join(root, 'stock/stock.goal.json'));
  fs.writeFileSync(path.join(root, 'stock/work.turn.lock'), JSON.stringify({ pid: process.pid }));
  assert.throws(() => readAgentImport(options), /lock/); assert.equal(fs.existsSync(file), true);
});
test('an import candidate cannot substitute metadata after its source fingerprint was checked', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  const root = path.join(dir, 'source'); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  const candidate = readAgentImport({ root, company: 'inventory', goal: 'stock' }); candidate.data.goal.title = 'Substituted';
  commitAgentImport(graph, candidate, () => false);
  assert.equal(graph.readScope('inventory', 'stock').data.goal.title, 'Inventory');
});
test('three-node mixed cycles and referenced-node deletion are transactional', t => {
  const { graph } = fixture(t); graph.putNodes(['a', 'b', 'c'].map(id => node(id)));
  graph.link('a', 'b', 'delegates'); graph.link('b', 'c', 'reviews'); const before = graph.snapshot();
  assert.throws(() => graph.link('c', 'a', 'delegates'), /cycle/); assert.deepEqual(graph.snapshot(), before);
  const data = document(); data.workers.work.sessionId = 'c'; graph.updateScope('inventory', 'stock', data, 0);
  assert.throws(() => graph.removeNode('c'), /referenced/); graph.removeNode('b');
  assert.equal(graph.snapshot().edges.length, 0); assert.equal(graph.snapshot().nodes.length, 2);
});
test('configuration metadata and immutable worker keys survive reopen and concurrent CAS', t => {
  const { graph, file, AgentGraph } = fixture(t); graph.putNodes([node('a')]); const data = document(); data.workers.work.sessionId = 'a';
  data.coordinatorConfiguration = { operationId: 'selection', sourceTurnId: 'source', activeTurnId: 'active', sessionId: 'supervisor', status: 'queued',
    selection: { providerId: 'claude', model: '', effort: 'high', thinking: true }, profileRevision: 1, verifiedAt: 3 };
  graph.updateScope('inventory', 'stock', data, 0); const concurrent = new AgentGraph(file);
  const { coordinatorConfiguration, ...canonicalData } = data;
  assert.deepEqual(concurrent.readScope('inventory', 'stock').data, { ...canonicalData, orchestratorConfiguration: coordinatorConfiguration });
  const next = JSON.parse(JSON.stringify(data)); next.goal.profile = 'important'; next.goal.profileRevision = 2;
  graph.updateScope('inventory', 'stock', next, 1); assert.throws(() => concurrent.updateScope('inventory', 'stock', next, 1), /revision/);
  const changed = JSON.parse(JSON.stringify(next)); changed.workers.work.role = 'review'; assert.throws(() => graph.updateScope('inventory', 'stock', changed, 2), /worker_conflict/);
  const duplicate = JSON.parse(JSON.stringify(next)); duplicate.workers.second = duplicate.workers.work; assert.throws(() => graph.updateScope('inventory', 'stock', duplicate, 2), /duplicate_session/);
  const membership = JSON.parse(JSON.stringify(data)); graph.updateScope('inventory', 'other', membership, 0);
  assert.equal(graph.snapshot().scopes.filter(s => s.data.workers.work).length, 2, 'same key across goals remains explicit and ambiguous to an unscoped consumer');
});
test('legacy and canonical scope configuration persist and import as canonical', t => {
  const { graph, file, dir, AgentGraph } = fixture(t); const { readAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  const config = { operationId: 'selection', status: 'queued', sessionId: 'supervisor' };
  for (const [index, key] of ['coordinatorConfiguration', 'orchestratorConfiguration'].entries()) {
    const data = { ...document(), [key]: config }, goal = `stock${index}`;
    graph.updateScope('inventory', goal, data, 0);
    const saved = new AgentGraph(file).readScope('inventory', goal).data;
    assert.deepEqual(saved.orchestratorConfiguration, config); assert.equal(Object.hasOwn(saved, 'coordinatorConfiguration'), false);
    const root = path.join(dir, `source${index}`); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, `${goal}.goal.json`), JSON.stringify({ company: 'inventory', goal, ...data.goal, [key]: { ...config, continuation: 'ignored' } }));
    const imported = readAgentImport({ root, company: 'inventory', goal }).data;
    assert.deepEqual(imported.orchestratorConfiguration, config); assert.equal(Object.hasOwn(imported, 'coordinatorConfiguration'), false);
  }
});
test('import allowlists exclude auxiliary files, source symlinks/oversize and unverifiable locks reject', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  const root = path.join(dir, 'source'); fs.mkdirSync(root); const file = path.join(root, 'stock.goal.json');
  const goal = { company: 'inventory', goal: 'stock', ...document().goal, coordinatorConfiguration: { operationId: 'selection', status: 'queued', continuation: '' } };
  fs.writeFileSync(file, JSON.stringify(goal)); fs.writeFileSync(path.join(root, 'work.log'), ''); fs.writeFileSync(path.join(root, 'work.prompt.txt'), '');
  fs.mkdirSync(path.join(root, 'stock')); const lock = path.join(root, 'stock/work.turn.lock'); fs.writeFileSync(lock, '{}');
  const options = { root, company: 'inventory', goal: 'stock' }; assert.throws(() => readAgentImport(options), /lock/); fs.unlinkSync(lock);
  const candidate = readAgentImport(options); assert.equal('continuation' in candidate.data.orchestratorConfiguration, false);
  commitAgentImport(graph, candidate, () => false); assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(goal));
  fs.writeFileSync(path.join(root, 'large.json'), ' '.repeat(65537)); assert.throws(() => readAgentImport(options), /limit/);
  fs.unlinkSync(path.join(root, 'large.json')); fs.rmdirSync(path.join(root, 'stock'));
  const outside = path.join(dir, 'outside'); fs.mkdirSync(outside); fs.symlinkSync(outside, path.join(root, 'stock'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readAgentImport(options), /containment/);
});
test('final import recheck follows target activity validation', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport'));
  const root = path.join(dir, 'source'); fs.mkdirSync(root); const file = path.join(root, 'stock.goal.json');
  fs.writeFileSync(file, JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  fs.writeFileSync(path.join(root, 'work.json'), JSON.stringify({ company: 'inventory', goal: 'stock', key: 'work', ...document().workers.work, sessionId: 'a' }));
  const candidate = readAgentImport({ root, company: 'inventory', goal: 'stock' });
  assert.throws(() => commitAgentImport(graph, candidate, () => { fs.appendFileSync(file, ' '); return false; }), /changed/);
  assert.equal(graph.snapshot().scopes.length, 0);
});
test('Windows workspace spelling does not turn an idempotent node into a conflicting identity', t => {
  const { graph } = fixture(t); graph.putNodes([node('a')]);
  graph.putNodes([{ ...node('a'), workspace: 'd:\\INVENTORY' }]); assert.equal(graph.snapshot().nodes.length, 1);
});
test('ambiguous exact auxiliary JSON is not read or silently used to claim ownership', t => {
  const { dir } = fixture(t); const { readAgentImport } = require(path.join(out, 'backend/agentGraphImport')); const root = path.join(dir, 'source'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  fs.writeFileSync(path.join(root, 'auth.json'), ''); fs.writeFileSync(path.join(root, 'token.json'), '');
  const open = fs.openSync; fs.openSync = function(file, ...args) { if (['auth.json', 'token.json'].includes(path.basename(file))) assert.fail('auxiliary contents read'); return open.call(this, file, ...args); };
  try { assert.throws(() => readAgentImport({ root, company: 'inventory', goal: 'stock' }), /ambiguous/); } finally { fs.openSync = open; }
});
test('a definitely dead lock is tolerated without deletion or modification', t => {
  const { graph, dir } = fixture(t); const { readAgentImport, commitAgentImport } = require(path.join(out, 'backend/agentGraphImport')); const root = path.join(dir, 'source'); fs.mkdirSync(root); fs.mkdirSync(path.join(root, 'stock'));
  fs.writeFileSync(path.join(root, 'stock.goal.json'), JSON.stringify({ company: 'inventory', goal: 'stock', ...document().goal }));
  const file = path.join(root, 'stock/work.turn.lock'), bytes = JSON.stringify({ pid: 734343 }); fs.writeFileSync(file, bytes);
  const kill = process.kill; process.kill = function(pid, signal) { if (pid === 734343 && signal === 0) throw Object.assign(Error('gone'), { code: 'ESRCH' }); return kill.call(this, pid, signal); };
  try { commitAgentImport(graph, readAgentImport({ root, company: 'inventory', goal: 'stock' }), () => false); assert.equal(fs.readFileSync(file, 'utf8'), bytes); }
  finally { process.kill = kill; }
});
