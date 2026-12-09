const { test } = require('node:test');
const assert = require('node:assert/strict');
require('tsx/cjs/api').register();
const { graphNode, scopeDocument } = require('../src/backend/agentGraphValidation.ts');
const { AgentGraph } = require('../src/backend/agentGraph.ts');
const { readAgentImport, commitAgentImport } = require('../src/backend/agentGraphImport.ts');
const fs = require('node:fs'), path = require('node:path');
function scratch(prefix) {
  const parent = path.join(__dirname, '../tmp'); fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, prefix));
}

test('legacy and current orchestrator graph payloads normalize to the same canonical form', () => {
  const node = { id: 'codex:fixture', providerId: 'codex', role: 'coordinator', title: 'Lead', company: 'inventory', goal: 'stock', workspace: 'D:/inventory', createdAt: 1, updatedAt: 1 };
  assert.deepEqual(graphNode(node), graphNode({ ...node, role: 'orchestrator' }));
  assert.equal(graphNode(node).role, 'orchestrator');
  const data = { version: 1, goal: { title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [], workers: {} };
  const config = { sessionId: 'codex:fixture', status: 'queued' };
  const legacy = scopeDocument({ ...data, coordinatorConfiguration: config });
  assert.deepEqual(legacy, scopeDocument({ ...data, orchestratorConfiguration: config }));
  assert.deepEqual(legacy.orchestratorConfiguration, config);
  assert.equal(Object.hasOwn(legacy, 'coordinatorConfiguration'), false);
  assert.throws(() => scopeDocument({ ...data, orchestratorConfiguration: null }), /invalid_graph_record/);
  assert.throws(() => scopeDocument({ ...data, coordinatorConfiguration: config, orchestratorConfiguration: { sessionId: 'codex:other' } }), /invalid_graph_scope/);
});

test('graph import rejects supplied malformed configuration before ownership is committed', t => {
  const dir = scratch('role-import-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source'); fs.mkdirSync(source);
  const file = path.join(source, 'stock.goal.json');
  const goal = { company: 'inventory', goal: 'stock', title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1, reviewCycles: [] };
  const write = value => fs.writeFileSync(file, JSON.stringify({ ...goal, ...value }));
  const options = { root: source, company: 'inventory', goal: 'stock' };
  const graph = new AgentGraph(path.join(dir, 'graph.sqlite')), before = graph.snapshot();
  for (const key of ['orchestratorConfiguration', 'coordinatorConfiguration']) {
    for (const invalid of [null, false, 0, '', [], { status: 'invalid' }]) {
      write({ [key]: invalid });
      assert.throws(() => readAgentImport(options), /invalid_graph/, `${key} must reject ${JSON.stringify(invalid)}`);
      assert.deepEqual(graph.snapshot(), before); assert.deepEqual(graph.listArchivedScopes(), []);
    }
    write({ [key]: { status: 'queued' } });
    assert.deepEqual(readAgentImport(options).data.orchestratorConfiguration, { status: 'queued' });
  }
  write({ orchestratorConfiguration: { status: 'queued' }, coordinatorConfiguration: { status: 'queued' } });
  assert.deepEqual(readAgentImport(options).data.orchestratorConfiguration, { status: 'queued' });
  for (const aliases of [
    { orchestratorConfiguration: null, coordinatorConfiguration: { status: 'queued' } },
    { orchestratorConfiguration: { status: 'queued' }, coordinatorConfiguration: null },
    { orchestratorConfiguration: null, coordinatorConfiguration: null },
    { orchestratorConfiguration: { status: 'queued' }, coordinatorConfiguration: { status: 'failed' } },
  ]) {
    write(aliases); assert.throws(() => readAgentImport(options), /invalid_graph|graph_import_conflict/);
    assert.deepEqual(graph.snapshot(), before);
  }
  write({}); const candidate = readAgentImport(options);
  assert.equal(candidate.data.orchestratorConfiguration, undefined);
  write({ orchestratorConfiguration: null });
  assert.throws(() => commitAgentImport(graph, candidate, () => false), /invalid_graph/);
  assert.deepEqual(graph.snapshot(), before); assert.equal(graph.readScope('inventory', 'stock'), undefined);
  assert.deepEqual(graph.listArchivedScopes(), []);
});

test('legacy persisted scopes and archived scopes retain identity and rewrite canonically', t => {
  const dir = scratch('role-rename-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'graph.sqlite'), graph = new AgentGraph(file);
  const id = 'codex:fixture', node = { id, providerId: 'codex', role: 'coordinator', title: 'Lead', company: 'inventory', goal: 'stock', workspace: 'D:/inventory', createdAt: 1, updatedAt: 1 };
  const data = { version: 1, goal: { title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [], workers: {}, coordinatorConfiguration: { sessionId: id } };
  const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(file);
  db.prepare('INSERT INTO graph_nodes VALUES (?, ?)').run(id, JSON.stringify(node));
  db.prepare('INSERT INTO graph_scopes VALUES (?, ?, ?)').run('inventory', 'stock', JSON.stringify({ company: 'inventory', goal: 'stock', owned: true, revision: 1, receipt: null, data }));
  db.close();
  assert.equal(graph.snapshot().nodes[0].role, 'orchestrator');
  assert.equal(graph.readScope('inventory', 'stock').data.orchestratorConfiguration.sessionId, id);
  graph.archiveScope('inventory', 'stock', () => id);
  const archive = new DatabaseSync(file), row = archive.prepare('SELECT payload FROM graph_scope_archive').get();
  const oldArchive = JSON.parse(row.payload); oldArchive.data.coordinatorConfiguration = oldArchive.data.orchestratorConfiguration; delete oldArchive.data.orchestratorConfiguration;
  archive.prepare('UPDATE graph_scope_archive SET payload=?').run(JSON.stringify(oldArchive)); archive.close();
  assert.equal(graph.unarchiveScope('inventory', 'stock').data.orchestratorConfiguration.sessionId, id);
  const { AgentGraphService } = require('../src/backend/agentGraphRequests.ts');
  const service = new AgentGraphService(graph, () => [], async () => []); t.after(() => service.dispose());
  const wire = service.filter({ ...graph.snapshot(), revision: { epoch: 'fixture', seq: 1 } }).scopes[0];
  assert.deepEqual(wire.data.coordinatorConfiguration, wire.data.orchestratorConfiguration);
  const { orchestratorConfiguration, ...legacyData } = wire.data;
  graph.updateScope('inventory', 'stock', legacyData, wire.revision);
  const stored = new DatabaseSync(file), restored = JSON.parse(stored.prepare('SELECT payload FROM graph_scopes').get().payload); stored.close();
  assert.equal(restored.data.orchestratorConfiguration.sessionId, id);
  assert.equal(Object.hasOwn(restored.data, 'coordinatorConfiguration'), false);
});
