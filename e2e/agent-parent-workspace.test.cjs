const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { privateQuestionServer } = require('./fixtures/private-question-server.cjs');
// A tokenless controller (no ARGUS_AGENT_TOKEN) names its parent by id only. The parent
// lives in another workspace than the worker it starts, and only its session record says which.
const parentId = 'codex:11111111-2222-7333-8444-555555555555';
const scope = () => ({ version: 1, goal: { title: 'Inventory', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [], workers: {} });
const record = cwd => ({ id: parentId, cwd, selection: { providerId: 'codex', model: 'parent-model', effort: '', thinking: false }, title: 'Inventory parent', updatedAt: 1 });

async function bindUnderParent(t, parentDir) {
  const server = await privateQuestionServer({ providerPreload: path.join(__dirname, 'fixtures/workspace-guard-spawn.cjs') }); t.after(() => server.close());
  const parentWorkspace = parentDir(server); fs.mkdirSync(parentWorkspace, { recursive: true });
  fs.writeFileSync(path.join(server.dir, 'argus-provider-sessions.json'), JSON.stringify([record(parentWorkspace)]));
  const client = await server.connect();
  const binding = { role: 'work', providerId: 'claude', workspace: server.dir, title: 'Inventory worker', profile: 'normal', model: '', effort: '', sessionId: null };
  client.send({ type: 'updateAgentScope', requestId: 'goal', company: 'inventory', goal: 'stock', expectedRevision: 0, data: scope() }); await client.wait(f => f.requestId === 'goal');
  client.send({ type: 'reserveAgentTurn', requestId: 'reserve', company: 'inventory', goal: 'stock', key: 'worker', fresh: true, worker: binding }); assert.equal((await client.wait(f => f.requestId === 'reserve')).ok, true);
  client.send({ type: 'configureSession', requestId: 'configure', providerId: 'claude', model: '', effort: '' }); await client.wait(f => f.requestId === 'configure');
  client.send({ type: 'linkAgents', requestId: 'register', parent: parentId, parentProviderId: 'codex', child: null, company: 'inventory', goal: 'stock', key: 'worker', expectedRevision: 1, worker: binding });
  assert.equal((await client.wait(f => f.requestId === 'register')).pending, true);
  client.send({ type: 'send', text: 'Prepare inventory' }); assert.equal((await client.wait(f => f.type === 'agentRegistration')).ok, true);
  await client.wait(f => f.type === 'done');
  return { server, parentWorkspace };
}
async function parentNode(server) {
  const client = await server.connect();
  client.send({ type: 'getAgentGraph', requestId: 'graph', company: 'inventory', goal: 'stock' });
  return (await client.wait(f => f.requestId === 'graph')).snapshot.nodes.find(node => node.id === parentId);
}
const graphFile = server => path.join(server.dir, 'graph.sqlite');
function storedParent(server) {
  const db = new DatabaseSync(graphFile(server), { readOnly: true });
  try { return JSON.parse(db.prepare('SELECT payload FROM graph_nodes WHERE id=?').get(parentId).payload); } finally { db.close(); }
}
// What the webview does on a parent link or Escape (App.tsx resumeWorkspaceSession): a socket in
// node.workspace, reached in place or by switchWorkspace without ?session=, then resumeSession.
async function reopen(server, workspace) {
  const client = await server.connect(workspace);
  client.send({ type: 'resumeSession', id: parentId });
  const frame = await client.wait(f => f.type === 'sessionLoaded' || f.type === 'providerNotice' && f.error);
  return frame.type === 'sessionLoaded' ? 'opened' : frame.message;
}

test('returning from a worker opens a parent from another workspace in its own workspace', async t => {
  const { server, parentWorkspace } = await bindUnderParent(t, server => path.join(server.dir, 'research'));
  const parent = await parentNode(server);
  assert.equal(await reopen(server, parent.workspace), 'opened');
  assert.equal(parent.workspace, parentWorkspace, 'parent node keeps the workspace of its session record');
  assert.match(await reopen(server, server.dir), /does not belong to this workspace/, 'session-to-workspace check stays in place');
  await server.stop();
  assert.equal(storedParent(server).workspace, parentWorkspace, 'bind stores the parent in its recorded workspace');
});

test('a parent in the worker workspace still opens there', async t => {
  const { server } = await bindUnderParent(t, server => server.dir);
  const parent = await parentNode(server);
  assert.equal(parent.workspace, server.dir);
  assert.equal(await reopen(server, parent.workspace), 'opened');
});

test('an already persisted parent link with the worker workspace reopens in the parent workspace', async t => {
  const { server, parentWorkspace } = await bindUnderParent(t, server => path.join(server.dir, 'research'));
  await server.stop();
  // Rewrite the stored parent as builds before the fix saved it: with the worker workspace.
  const db = new DatabaseSync(graphFile(server));
  try { db.prepare('UPDATE graph_nodes SET payload=? WHERE id=?').run(JSON.stringify({ ...storedParent(server), workspace: server.dir }), parentId); } finally { db.close(); }
  await server.restart();
  const parent = await parentNode(server);
  assert.equal(await reopen(server, parent.workspace), 'opened');
  assert.equal(parent.workspace, parentWorkspace, 'projection follows the session record, not the stale node');
  await server.stop();
  assert.equal(storedParent(server).workspace, server.dir, 'reading leaves the stored node unchanged');
});
