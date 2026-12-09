const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { AgentGraph } = require(path.join(process.env.ARGUS_TEST_OUT, 'backend/agentGraph'));
const { previewTransfer } = require(path.join(process.env.ARGUS_TEST_OUT, 'backend/agentTransferPreview'));
const { initializeTransferAuthority } = require(path.join(process.env.ARGUS_TEST_OUT, 'backend/agentTransferAuthority'));
const { initializeTransferLedger, withTransferLedger } = require(path.join(process.env.ARGUS_TEST_OUT, 'backend/agentTransferLedger'));

test('malformed selectors have the same error for empty and populated scopes', () => {
  const { previewTransfer } = require(path.join(process.env.ARGUS_TEST_OUT, 'backend/agentTransferPreview'));
  const source = 'claude:11111111-1111-4111-8111-111111111111';
  const target = 'claude:22222222-2222-4222-8222-222222222222';
  const node = id => ({ id, role: 'orchestrator', providerId: 'claude', workspace: 'D:/inventory', company: 'inventory', goal: 'stock' });
  const input = { company: 'inventory', goal: 'stock', source: { id: source, providerId: 'claude', workspace: 'D:/inventory' }, target: { id: target, providerId: 'claude', workspace: 'D:/inventory' }, storeId: 'fixture', storeRevision: 1, scopeRevision: 1 };
  for (const workers of [{}, { work: { role: 'work', sessionId: null } }, { work: { role: 'work', sessionId: 'claude:33333333-3333-4333-8333-333333333333' } }]) {
    const snapshot = { graph: { storeId: 'fixture', storeRevision: 1, nodes: [node(source), node(target)], edges: [], scopes: [{ company: 'inventory', goal: 'stock', revision: 1, data: { goal: { status: 'active' }, orchestratorConfiguration: { sessionId: source }, workers } }] }, archivedIds: [], registrations: [] };
    for (const [selection, error] of [[null, /invalid_graph_string/], ['', /invalid_graph_string/], ['bad/key', /invalid_graph_name/], ['missing', /graph_transfer_binding_conflict/]]) {
      assert.throws(() => previewTransfer(snapshot, { ...input, selection }), error);
    }
  }
});

test('selected worker moves while an unassigned worker and another parent remain unchanged', t => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP, 'selected-transfer-'));
  const file = path.join(dir, 'graph.sqlite');
  const graph = new AgentGraph(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const source = 'claude:11111111-1111-4111-8111-111111111111';
  const target = 'claude:22222222-2222-4222-8222-222222222222';
  const other = 'claude:33333333-3333-4333-8333-333333333333';
  const worker = 'claude:44444444-4444-4444-8444-444444444444';
  const node = (id, role) => ({ id, role, providerId: 'claude', workspace: 'D:/inventory', company: 'inventory', goal: 'stock', title: role, createdAt: 1, updatedAt: 1 });
  const binding = (sessionId, role) => ({ sessionId, role, providerId: 'claude', workspace: 'D:/inventory', title: role, profile: 'normal', model: '', effort: '' });
  graph.putNodes([node(source, 'orchestrator'), node(target, 'orchestrator'), node(other, 'orchestrator'), node(worker, 'work')]);
  graph.updateScope('inventory', 'stock', { version: 1, goal: { title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [], orchestratorConfiguration: { sessionId: source }, workers: { work: binding(worker, 'work'), review: binding(null, 'review') } }, 0);
  graph.link(source, worker, 'delegates');
  graph.link(other, worker, 'reviews');
  initializeTransferAuthority(db);
  initializeTransferLedger(db);
  db.prepare('INSERT INTO graph_transfer_authority VALUES(?,?,?,?,?)').run('inventory', 'stock', worker, source, 1);
  withTransferLedger(db, tx => tx.createRoute({ id: 'route', scope: 'inventory/stock', worker, recipient: source, generation: '1', questions: true, errors: true, turnEnd: true, toolFailure: false, stopped: false, cooldown: 0 }));
  const before = graph.snapshot();
  const input = { company: 'inventory', goal: 'stock', source: { id: source, providerId: 'claude', workspace: 'D:/inventory' }, target: { id: target, providerId: 'claude', workspace: 'D:/inventory' }, selection: 'work', storeId: before.storeId, storeRevision: before.storeRevision, scopeRevision: before.scopes[0].revision };
  assert.throws(() => previewTransfer(graph.transferSnapshot(), { ...input, selection: 'review' }), /graph_transfer_binding_conflict/);
  assert.throws(() => previewTransfer(graph.transferSnapshot(), { ...input, selection: 'all' }), /graph_transfer_binding_conflict/);
  const plan = previewTransfer(graph.transferSnapshot(), input);
  const responsibilities = [{ workerId: worker, generation: 1 }];
  const receipt = { operationId: 'selected-move', storeId: input.storeId, storeRevision: input.storeRevision, company: input.company, goal: input.goal, scopeRevision: input.scopeRevision, requestJson: JSON.stringify({ input, digest: plan.digest, responsibilities }) };
  const result = graph.transferTransaction(input, plan.digest, receipt, responsibilities);
  const after = graph.snapshot();
  assert.equal(result.replayed, false);
  assert.deepEqual(after.scopes, before.scopes);
  assert.equal(after.edges.some(edge => edge.from === source && edge.to === worker), false);
  assert.equal(after.edges.some(edge => edge.from === target && edge.to === worker), true);
  assert.deepEqual(after.edges.find(edge => edge.from === other), before.edges.find(edge => edge.from === other));
  assert.deepEqual({ ...db.prepare('SELECT owner, generation FROM graph_transfer_authority WHERE responsibility=?').get(worker) }, { owner: target, generation: 2 });
  assert.equal(db.prepare('SELECT recipient FROM transfer_report_routes WHERE worker=?').get(worker).recipient, target);
  assert.deepEqual(graph.transferTransaction(input, plan.digest, receipt, responsibilities), { replayed: true, result: result.result });
  assert.throws(() => graph.transferTransaction(input, plan.digest, { ...receipt, operationId: 'competing-move' }, responsibilities), /revision_conflict/);
  assert.deepEqual(graph.snapshot(), after);
});
