const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { privateQuestionServer } = require('./fixtures/private-question-server.cjs');
// A tokenless controller (no ARGUS_AGENT_TOKEN) names its parent by id only. The parent
// lives in another workspace than the worker it starts, and only its session record says which.
const parentId = 'codex:11111111-2222-7333-8444-555555555555';
const document = () => ({ version: 1, goal: { title: 'Inventory', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [], workers: {} });
const parentRecord = (cwd, id = parentId, providerId = 'codex') => ({ id, cwd, selection: { providerId, model: 'parent-model', effort: '', thinking: false }, title: 'Inventory parent', updatedAt: 1 });
const catalogFile = server => path.join(server.dir, 'argus-provider-sessions.json');
const writeCatalog = (server, records) => fs.writeFileSync(catalogFile(server), JSON.stringify(records));

async function request(client, message) {
  client.send(message);
  return client.wait(f => f.requestId === message.requestId);
}
// The controller sequence of a fresh worker, from a socket in the worker workspace (server.dir).
async function bindWorker(server, { parent = parentId, parentProviderId = 'codex', agentToken } = {}) {
  const client = await server.connect();
  const binding = { role: 'work', providerId: 'claude', workspace: server.dir, title: 'Inventory worker', profile: 'normal', model: '', effort: '', sessionId: null };
  const scope = { company: 'inventory', goal: 'stock' };
  assert.equal((await request(client, { type: 'updateAgentScope', requestId: 'goal', ...scope, expectedRevision: 0, data: document() })).ok, true);
  assert.equal((await request(client, { type: 'reserveAgentTurn', requestId: 'reserve', ...scope, key: 'worker', fresh: true, worker: binding, agentToken })).ok, true);
  assert.equal((await request(client, { type: 'configureSession', requestId: 'configure', providerId: 'claude', model: '', effort: '', agentToken })).selection.providerId, 'claude');
  assert.equal((await request(client, { type: 'linkAgents', requestId: 'register', parent, parentProviderId, child: null, ...scope, key: 'worker', expectedRevision: 1, worker: binding, agentToken })).pending, true);
  client.send({ type: 'send', text: 'Prepare inventory', agentToken });
  const registration = await client.wait(f => f.type === 'agentRegistration');
  assert.equal(registration.ok, true);
  await client.wait(f => f.type === 'done');
  return registration.sessionId;
}
async function bindUnderParent(t, records = () => [], options) {
  const server = await privateQuestionServer({ providerPreload: path.join(__dirname, 'fixtures/workspace-guard-spawn.cjs') });
  t.after(() => server.close());
  const research = path.join(server.dir, 'research'); fs.mkdirSync(research, { recursive: true });
  writeCatalog(server, records(server, research));
  const workerId = await bindWorker(server, options);
  return { server, research, workerId, graphFile: path.join(server.dir, 'graph.sqlite') };
}
async function graph(server) {
  const client = await server.connect();
  return (await request(client, { type: 'getAgentGraph', requestId: 'graph', company: 'inventory', goal: 'stock' })).snapshot;
}
// The parent the worker actually links to, through its delegates edge.
async function linkedParent(server, workerId) {
  const snapshot = await graph(server);
  const edge = snapshot.edges.find(e => e.kind === 'delegates' && e.to === workerId);
  assert.ok(edge, 'worker keeps its delegates edge');
  const parent = snapshot.nodes.find(node => node.id === edge.from);
  assert.ok(parent, 'linked parent node is present');
  return { parent, snapshot };
}
function storedNode(graphFile, id = parentId) {
  const db = new DatabaseSync(graphFile, { readOnly: true });
  try { return JSON.parse(db.prepare('SELECT payload FROM graph_nodes WHERE id=?').get(id).payload); } finally { db.close(); }
}
// What the webview does on a parent link or Escape: look up the parent's canonical workspace by id
// (findSession, the Session History lookup), then resume it on a socket in that workspace.
async function lookup(server, id = parentId) {
  const client = await server.connect();
  client.send({ type: 'findSession', id });
  const found = await client.wait(f => f.type === 'sessionFound' && f.query === id);
  return found.session?.id === id ? found.session.workspacePath : null;
}
async function reopen(server, workspace, id = parentId) {
  const client = await server.connect(workspace);
  client.send({ type: 'resumeSession', id, selectionRequestId: 'select-parent' });
  const frame = await client.wait(f => f.type === 'sessionLoaded' || f.type === 'providerNotice' && f.error, 8000);
  if (frame.type !== 'sessionLoaded') return frame.message;
  assert.equal(frame.id, id, 'loads the exact parent id');
  assert.equal(frame.selectionRequestId, 'select-parent');
  return 'opened';
}

test('returning from a worker opens a parent from another workspace in its own workspace', async t => {
  const { server, research, workerId, graphFile } = await bindUnderParent(t, (_server, research) => [parentRecord(research)]);
  const { parent } = await linkedParent(server, workerId);
  assert.equal(parent.id, parentId);
  assert.equal(await lookup(server), research);
  assert.equal(await reopen(server, research), 'opened');
  assert.match(await reopen(server, server.dir), /does not belong to this workspace/, 'session-to-workspace check stays in place');
  await server.stop();
  assert.equal(storedNode(graphFile).workspace, research, 'bind stores the parent in its recorded workspace');
});

test('a parent in the worker workspace still opens there', async t => {
  const { server, workerId } = await bindUnderParent(t, server => [parentRecord(server.dir)]);
  const { parent } = await linkedParent(server, workerId);
  assert.equal(parent.workspace, server.dir);
  assert.equal(await lookup(server), server.dir);
  assert.equal(await reopen(server, server.dir), 'opened');
});

test('an already persisted parent link with the worker workspace reopens in the parent workspace', async t => {
  const { server, research, workerId, graphFile } = await bindUnderParent(t, (_server, research) => [parentRecord(research)]);
  await server.stop();
  // Rewrite the stored parent as builds before the fix saved it: with the worker workspace.
  const db = new DatabaseSync(graphFile);
  try { db.prepare('UPDATE graph_nodes SET payload=? WHERE id=?').run(JSON.stringify({ ...storedNode(graphFile), workspace: server.dir }), parentId); } finally { db.close(); }
  await server.restart();
  const { parent } = await linkedParent(server, workerId);
  assert.equal(parent.workspace, server.dir, 'the graph keeps the stored identity');
  assert.equal(await lookup(server), research);
  assert.equal(await reopen(server, research), 'opened');
  await server.stop();
  assert.equal(storedNode(graphFile).workspace, server.dir, 'navigation leaves the stored node unchanged');
});

test('a parent record saved after the bind opens the parent without a graph change or restart', async t => {
  const { server, research, workerId } = await bindUnderParent(t);
  const before = await linkedParent(server, workerId);
  assert.equal(before.parent.workspace, server.dir, 'without a record the bind falls back to the worker workspace');
  assert.equal(await lookup(server), null, 'no record: the parent is unavailable');
  assert.match(await reopen(server, server.dir), /does not belong to this workspace/);
  writeCatalog(server, [parentRecord(research)]);
  assert.equal(await lookup(server), research);
  assert.equal(await reopen(server, research), 'opened');
  const after = await linkedParent(server, workerId);
  assert.equal(after.snapshot.storeRevision, before.snapshot.storeRevision, 'no graph mutation');
  assert.equal(after.parent.workspace, server.dir);
});

test('a tokenless non-Codex parent keeps the worker workspace even with a session record', async t => {
  const claudeParent = 'claude:11111111-2222-4333-8444-555555555555';
  const { server, graphFile } = await bindUnderParent(t, (_server, research) => [parentRecord(research, claudeParent, 'claude')], { parent: claudeParent, parentProviderId: 'claude' });
  await server.stop();
  assert.equal(storedNode(graphFile, claudeParent).workspace, server.dir);
});

test('a token-bearing Codex parent stays in its own live workspace over its session record', async t => {
  const server = await privateQuestionServer({ providerPreload: path.join(__dirname, 'fixtures/workspace-guard-spawn.cjs'), captureIdentity: true });
  t.after(() => server.close());
  const live = path.join(server.dir, 'research'), owner = await server.connect(live);
  assert.equal((await request(owner, { type: 'configureSession', requestId: 'parent-configure', providerId: 'codex', model: 'inventory-model', effort: 'low' })).selection.providerId, 'codex');
  owner.send({ type: 'send', text: 'Prepare inventory' });
  const id = (await owner.wait(f => f.type === 'sessionId')).id; await owner.wait(f => f.type === 'done');
  const token = server.spawns.find(f => f.type === 'identity' && f.id === id).agentToken;
  const records = JSON.parse(fs.readFileSync(catalogFile(server), 'utf8'));
  writeCatalog(server, records.map(record => record.id === id ? { ...record, cwd: path.join(server.dir, 'elsewhere') } : record));
  await bindWorker(server, { parent: id, agentToken: token });
  await server.stop();
  assert.equal(storedNode(path.join(server.dir, 'graph.sqlite'), id).workspace, live);
});

// The built webview against the private server: the parent chip, Retry and Escape look the parent
// up by id when followed, so a record saved after the bind works without a graph change or restart.
test('the parent chip and Escape open a Codex parent through its record, ignoring stale lookups', { timeout: 90000 }, async t => {
  const bundle = path.join(__dirname, '../media/webview.js');
  assert.ok(fs.existsSync(bundle), 'build the webview first (yarn build)');
  const { server, research, workerId } = await bindUnderParent(t);
  const { chromium } = require(require.resolve('@playwright/test', { paths: [path.join(__dirname, '..')] }));
  const browser = await chromium.launch({ executablePath: process.env.ARGUS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage(), base = `http://127.0.0.1:${server.info.port}`, loaded = [], held = [];
  let hold = false;
  // Proxy the page sockets so a lookup reply can be held back while the selection changes.
  await page.routeWebSocket(/\/agent\?/, socket => {
    const upstream = socket.connectToServer();
    socket.onMessage(message => upstream.send(message));
    upstream.onMessage(message => {
      const frame = JSON.parse(String(message));
      if (frame.type === 'sessionLoaded') loaded.push(frame.id);
      if (hold && frame.type === 'sessionFound') held.push(() => socket.send(message)); else socket.send(message);
    });
  });
  const until = async (check, label, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (!await check()) { assert.ok(Date.now() < end, label); await new Promise(resolve => setTimeout(resolve, 25)); }
  };
  const at = () => { const url = new URL(page.url()); return { dir: url.searchParams.get('dir'), session: url.searchParams.get('session') }; };
  const openWorker = async () => {
    await page.goto(`${base}/?${new URLSearchParams({ dir: server.dir, session: workerId })}`);
    await page.getByRole('group', { name: 'Parent sessions' }).getByRole('button').waitFor();
  };
  const storeRevision = async () => (await graph(server)).storeRevision;
  const revision = await storeRevision();

  await openWorker();
  await page.getByRole('group', { name: 'Parent sessions' }).getByRole('button').click();
  await page.getByRole('alert').filter({ hasText: 'Parent session is not available' }).waitFor({ timeout: 5000 });
  assert.deepEqual(at(), { dir: server.dir, session: workerId }, 'an unknown parent does not open in the worker workspace');
  writeCatalog(server, [parentRecord(research)]);
  await page.getByRole('button', { name: 'Retry parent session' }).click();
  await until(() => at().dir?.toLowerCase() === research.toLowerCase() && at().session === parentId && loaded.includes(parentId), 'Retry opens the parent in its recorded workspace');

  await openWorker(); loaded.length = 0;
  await page.keyboard.press('Escape');
  await until(() => at().dir?.toLowerCase() === research.toLowerCase() && loaded.at(-1) === parentId, 'Escape opens the parent in its recorded workspace');

  await openWorker(); loaded.length = 0; hold = true;
  await page.getByRole('group', { name: 'Parent sessions' }).getByRole('button').click();
  await until(() => held.length === 1, 'the parent lookup was sent');
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'sessionFound', query: 'codex:another', session: { id: 'codex:another', workspacePath: 'C:\\another' } } })));
  await page.getByRole('button', { name: 'New chat' }).click();
  await until(() => at().session !== workerId, 'the new chat replaced the worker selection');
  hold = false; held.splice(0).forEach(release => release());
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(at().dir, server.dir, 'a reply for an abandoned selection is ignored');
  assert.equal(loaded.includes(parentId), false);
  assert.equal(await storeRevision(), revision, 'navigation does not change the graph');
});

// In process: the graph service must not read the session catalog on graph changes, and a node's
// workspace stays the stored one, which its scope binding and the dashboard Inspect target
// (AgentNodeDetail: { sessionId: node.id, workspace: node.workspace, providerId }) also use.
test('an unrelated graph change reads no session catalog and keeps a mismatched worker with its binding', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-workspace-catalog-'));
  const files = { ARGUS_CONFIG: 'settings.json', ARGUS_GRAPH_DB: 'service.sqlite', ARGUS_STATS_FILE: 'stats.jsonl', ARGUS_STATS_DB: 'stats.sqlite' };
  const environment = Object.fromEntries(Object.keys(files).map(key => [key, process.env[key]]));
  for (const [key, file] of Object.entries(files)) process.env[key] = path.join(dir, file);
  const { AgentGraph } = require('../out/backend/agentGraph');
  const { AgentGraphService } = require('../out/backend/agentGraphRequests');
  const catalog = path.join(dir, 'argus-provider-sessions.json'), reads = [];
  const readFileSync = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => { if (path.resolve(String(file)) === catalog) reads.push(new Error().stack); return readFileSync(file, ...rest); };
  const store = new AgentGraph(path.join(dir, 'graph.sqlite'));
  let service;
  t.after(() => {
    service?.dispose(); fs.readFileSync = readFileSync; require('../out/backend/sessionStats').closeStatsDatabase();
    for (const [key, value] of Object.entries(environment)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const assigned = path.join(dir, 'assigned'), recorded = path.join(dir, 'recorded'), workerId = 'codex:22222222-3333-7444-8555-666666666666';
  const binding = { role: 'work', providerId: 'codex', workspace: assigned, title: 'Inventory worker', profile: 'normal', model: '', effort: '', sessionId: null };
  const node = (id, role, workspace) => ({ id, providerId: 'codex', role, title: role, company: 'inventory', goal: 'stock', workspace, createdAt: 1, updatedAt: 1 });
  const scope = store.updateScope('inventory', 'stock', { ...document(), workers: { worker: binding } }, 0);
  store.bindWorker('inventory', 'stock', 'worker', node(parentId, 'orchestrator', assigned), node(workerId, 'work', assigned), scope.revision);
  fs.writeFileSync(catalog, JSON.stringify([parentRecord(recorded, workerId)]));
  service = new AgentGraphService(store, () => [], async () => []);
  const socket = () => { const ws = new EventEmitter(); ws.readyState = 1; ws.bufferedAmount = 0; ws.frames = []; ws.send = text => ws.frames.push(JSON.parse(text)); return ws; };
  await service.get(socket(), 'graph', {}, true);
  const current = store.readScope('inventory', 'stock');
  store.updateScope('inventory', 'stock', { ...current.data, goal: { ...current.data.goal, title: 'Inventory revision' } }, current.revision);
  await new Promise(resolve => setTimeout(resolve, 80));
  const reader = socket(); await service.get(reader, 'read', {}, false);
  const { snapshot } = reader.frames.at(-1);
  assert.equal(snapshot.scopes[0].data.goal.title, 'Inventory revision');
  assert.deepEqual(reads, [], 'graph changes do not read the session catalog');
  const worker = snapshot.nodes.find(n => n.id === workerId), bound = snapshot.scopes[0].data.workers.worker;
  const inspectTarget = { sessionId: worker.id, workspace: worker.workspace, providerId: worker.providerId };
  assert.equal(bound.sessionId, workerId);
  assert.equal(worker.workspace, assigned);
  assert.equal(bound.workspace, assigned);
  assert.equal(inspectTarget.workspace, bound.workspace);
});
