const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { lanAddress } = require('./remote-test-helpers.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-scope-'));
const originalUserInfo = os.userInfo;
os.userInfo = () => ({ ...originalUserInfo(), homedir: dir });
Object.assign(process.env, {
  ARGUS_CONFIG: path.join(dir, 'config.json'),
  ARGUS_GRAPH_DB: path.join(dir, 'graph.sqlite'),
  ARGUS_AUTH_FILE: path.join(dir, 'auth.json'),
  ARGUS_STATS_DB: path.join(dir, 'stats.sqlite'),
  ARGUS_USAGE_POLL: '0',
});
const { startServer } = require('../out/backend/index');
const { acquireSessionEntry, destroyChannel, getOrCreateChannel } = require('../out/backend/channel');
const { agentGraphService } = require('../out/backend/agentGraphRequests');
const { attachClientHandlers } = require('../out/backend/session');

let server, graph;
const workspace = path.join(dir, 'workspace');
const work = `claude:${randomUUID()}`, review = `claude:${randomUUID()}`;
const coordinator = `claude:${randomUUID()}`, standalone = `claude:${randomUUID()}`;
const metadataOnly = `claude:${randomUUID()}`;
const goal = 'stock-check';

function node(id, role, company) {
  return { id, providerId: 'claude', role, company, goal, workspace, title: '', createdAt: 1, updatedAt: 1 };
}

function scope(role) {
  return {
    version: 1, goal: { title: 'Stock check', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
    reviewCycles: [], workers: { [role]: { role, sessionId: null, title: '', providerId: 'claude', workspace, profile: 'normal', model: '', effort: '' } },
  };
}

before(async () => {
  fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ defaultProvider: 'claude' }));
  server = await startServer({ port: 0 });
  graph = agentGraphService().store;
  assert.equal(graph.file, process.env.ARGUS_GRAPH_DB);
  for (const [company, role, child, parent] of [
    ['inventory', 'work', work, coordinator],
    ['shipping', 'review', review, `claude:${randomUUID()}`],
  ]) {
    const saved = graph.updateScope(company, goal, scope(role), 0);
    graph.bindWorker(company, goal, role, node(parent, 'coordinator', company), node(child, role, company), saved.revision);
  }
  graph.putNodes([node(standalone, 'work', 'inventory'), node(metadataOnly, 'coordinator', 'catalog')]);
  graph.updateScope('catalog', goal, { ...scope('work'), coordinatorConfiguration: { sessionId: metadataOnly } }, 0);
});

after(async () => {
  const closed = server && once(server.httpServer, 'close');
  server?.close();
  destroyChannel(workspace);
  if (closed) await closed;
  require('../out/backend/sessionStats').closeStatsDatabase();
  os.userInfo = originalUserInfo;
  fs.rmSync(dir, { recursive: true, force: true });
});

function token(sessionId) {
  return acquireSessionEntry(workspace, sessionId, server.port).state.agentScopeToken;
}

function request(query = '', headers = {}, { method = 'GET', host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host, port: server.port, path: `/agent/scope${query}`, method, headers, signal: AbortSignal.timeout(5000),
    }, async res => {
      try {
        let text = '';
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null, cache: res.headers['cache-control'] });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end();
  });
}

const bearer = value => ({ Authorization: `Bearer ${value}` });
const idQuery = id => `?sessionId=${encodeURIComponent(id)}`;
const verified = (sessionId, company, role) => ({ status: 'verified', sessionId, company, role, goal });

test('scope lookup ignores caller-supplied company and role and leaves the graph unchanged', async () => {
  const before = graph.snapshot();
  const agentToken = token(work);
  const reply = await request('?company=shipping&role=review&goal=elsewhere', bearer(agentToken));
  assert.deepEqual(reply, { status: 200, body: verified(work, 'inventory', 'work'), cache: 'no-store' });
  assert.deepEqual(graph.snapshot(), before);
});

test('registered review and work sessions resolve concurrently to their own company', async () => {
  const [a, b] = await Promise.all([request('', bearer(token(work))), request('', bearer(token(review)))]);
  assert.deepEqual(a.body, verified(work, 'inventory', 'work'));
  assert.deepEqual(b.body, verified(review, 'shipping', 'review'));
});

test('a retained scope token survives first assignment but expires on clear and replacement', { timeout: 5000 }, async t => {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send = text => { if (JSON.parse(text).type === 'clear') ws.emit('cleared'); };
  const channel = getOrCreateChannel(workspace, server.port);
  attachClientHandlers(ws, channel, '', { fresh: true });
  t.after(() => ws.emit('close'));
  const state = channel.getClientState(ws);
  const pending = state.agentScopeToken;
  const legacy = state.agentToken;
  assert.deepEqual((await request('', bearer(pending))).body, { status: 'unknown' });
  state.sessionId = work;
  assert.deepEqual((await request('', bearer(pending))).body, verified(work, 'inventory', 'work'));
  const cleared = once(ws, 'cleared');
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'send', text: '/clear' })));
  await cleared;
  assert.equal(state.sessionId, undefined);
  assert.equal((await request('', bearer(pending))).status, 401);
  state.sessionId = review;
  assert.equal((await request('', bearer(pending))).status, 401);
  const replacement = state.agentScopeToken;
  assert.deepEqual((await request('', bearer(replacement))).body, verified(review, 'shipping', 'review'));
  state.sessionId = work;
  assert.equal((await request('', bearer(replacement))).status, 401);
  assert.notEqual(state.agentScopeToken, pending);
  assert.deepEqual((await request('', bearer(state.agentScopeToken))).body, verified(work, 'inventory', 'work'));
  assert.equal(state.agentToken, legacy);
  assert.equal((await request('', bearer(legacy))).status, 401);
});

test('a registered coordinator resolves using its own scope bearer', async () => {
  assert.deepEqual((await request('', bearer(token(coordinator)))).body, verified(coordinator, 'inventory', 'orchestrator'));
});

test('cross-company supervisory links grant no company scope', async () => {
  graph.link(coordinator, review, 'reviews');
  try {
    const reply = await request('', bearer(token(coordinator)));
    assert.deepEqual(reply.body, verified(coordinator, 'inventory', 'orchestrator'));
  } finally {
    graph.unlink(coordinator, review, 'reviews');
  }
});

test('unregistered sessions return unknown even with a graph label or coordinator configuration', async () => {
  const missing = `claude:${randomUUID()}`;
  for (const id of [missing, metadataOnly, standalone]) {
    assert.deepEqual(await request('', bearer(token(id))), { status: 200, body: { status: 'unknown' }, cache: 'no-store' });
  }
});

test('wrong or missing credentials reveal no scope and cannot switch to ID lookup', async () => {
  const wrong = bearer(randomBytes(32).toString('hex'));
  const own = bearer(token(work));
  const nonce = await (await fetch(`http://127.0.0.1:${server.port}/nonce`)).text();
  assert.equal(nonce, server.nonce);
  for (const [query, headers] of [
    ['', {}], ['', wrong], [idQuery(work), {}], [idQuery(work), { 'X-Argus-Nonce': 'invalid' }],
    [idQuery(work), { 'X-Argus-Nonce': nonce }], [idQuery(work), { ...wrong, 'X-Argus-Nonce': nonce }],
  ]) {
    assert.deepEqual(await request(query, headers), { status: 401, body: { error: 'Agent scope authentication required' }, cache: 'no-store' });
  }
  assert.equal((await request(idQuery(review), own)).status, 400);
  assert.equal((await request(idQuery(''), { 'X-Argus-Nonce': nonce })).status, 401);
  assert.equal((await request('', own, { method: 'POST' })).status, 405);
});

test('scope is denied to a non-loopback peer even with valid credentials and a loopback Host', async t => {
  const host = await lanAddress(server.port);
  if (!host) return t.skip('No reachable non-loopback interface');
  const reply = await request('', { ...bearer(token(work)), Host: `localhost:${server.port}` }, { host });
  assert.deepEqual(reply, { status: 403, body: { error: 'Local agent scope access only' }, cache: 'no-store' });
});

test('browser origins and non-loopback Host headers are refused on a loopback connection', async () => {
  const headers = bearer(token(work));
  assert.equal((await request('', { ...headers, Origin: 'https://example.test' })).status, 403);
  assert.equal((await request('', { ...headers, Host: `example.test:${server.port}` })).status, 403);
});

test('a missing store yields no scope and the lookup does not recreate it', async () => {
  const aside = path.join(dir, 'graph-aside.sqlite');
  fs.renameSync(graph.file, aside);
  try {
    assert.deepEqual(await request('', bearer(token(work))), {
      status: 503, body: { error: 'Agent scope unavailable' }, cache: 'no-store',
    });
    assert.equal(fs.existsSync(graph.file), false);
  } finally {
    fs.renameSync(aside, graph.file);
  }
});

test('duplicate scope assignments fail closed and deletion is observed by the next read', async () => {
  const original = graph.readScope('inventory', goal);
  const duplicate = graph.updateScope('catalog', 'stock-audit', original.data, 0);
  const headers = bearer(token(work));
  assert.deepEqual((await request('', headers)).body, { status: 'unknown' });
  assert.deepEqual((await request('', bearer(token(coordinator)))).body, { status: 'unknown' });
  graph.updateScope(duplicate.company, duplicate.goal, null, duplicate.revision);
  assert.deepEqual((await request('', headers)).body, verified(work, 'inventory', 'work'));
  assert.deepEqual((await request('', bearer(token(coordinator)))).body, verified(coordinator, 'inventory', 'orchestrator'));
  graph.updateScope(original.company, original.goal, null, original.revision);
  assert.deepEqual((await request('', headers)).body, { status: 'unknown' });
});

test('a coordinator needs a direct supervisory edge to a worker eligible for that scope', async () => {
  const parent = `claude:${randomUUID()}`, middle = `claude:${randomUUID()}`;
  const child = `claude:${randomUUID()}`, conflicting = `claude:${randomUUID()}`;
  const company = 'dispatch';
  graph.putNodes([node(parent, 'coordinator', company), node(middle, 'other', company),
    node(child, 'work', company), node(conflicting, 'review', company)]);
  const data = scope('work');
  data.workers.work.sessionId = conflicting;
  let saved = graph.updateScope(company, goal, data, 0);
  const headers = bearer(token(parent));
  graph.link(parent, conflicting, 'delegates');
  assert.deepEqual((await request('', bearer(token(conflicting)))).body, { status: 'unknown' });
  assert.deepEqual((await request('', headers)).body, { status: 'unknown' });

  saved = graph.updateScope(company, goal, null, saved.revision);
  data.workers.work.sessionId = child;
  graph.updateScope(company, goal, data, saved.revision);
  graph.link(parent, child, 'peer');
  assert.deepEqual((await request('', headers)).body, { status: 'unknown' });
  graph.link(parent, middle, 'delegates');
  graph.link(middle, child, 'delegates');
  assert.deepEqual((await request('', headers)).body, { status: 'unknown' });
  graph.link(parent, child, 'delegates');
  assert.deepEqual((await request('', headers)).body, verified(parent, company, 'orchestrator'));
});

test('archive admission checks authority and worker activity before removing identity', async () => {
  const { handleAgentCommand } = require('../out/backend/agentCommands');
  const { notifyAgentGraph } = require('../out/backend/agentGraphLive');
  const { hasQueuedAgentPush } = require('../out/backend/agentDelivery');
  const stateFor = id => acquireSessionEntry(workspace, id, server.port).state;
  const workState = stateFor(work), parentState = stateFor(coordinator), foreign = stateFor(review);
  const existing = graph.readScope('inventory', goal);
  if (!existing.data) {
    const data = scope('work');
    data.workers.work.sessionId = work;
    graph.updateScope('inventory', goal, data, existing.revision);
  }
  const cmd = async (type, company, key, options = {}) => {
    let response;
    const ws = { readyState: 1, send(value) { response = JSON.parse(value); } };
    await handleAgentCommand(ws, {}, { type, requestId: 'retire', company, goal: key, ...options }, graph, () => {});
    return response;
  };
  const archive = (options, key = goal) => cmd('archiveAgentScope', 'inventory', key, options);
  const getError = async (options, key) => (await archive(options, key)).error?.code;
  const headers = bearer(workState.agentScopeToken);
  assert.deepEqual((await request('', headers)).body, verified(work, 'inventory', 'work'));
  assert.equal(await getError({ agentToken: foreign.agentScopeToken }), 'graph_scope_archive_forbidden');
  assert.equal(await getError({ agentToken: workState.agentScopeToken }), 'graph_scope_archive_forbidden');
  assert.equal(await getError({ agentToken: 'invalid' }), 'agent_forbidden');
  assert.equal(await getError({ expectedStatus: 'done' }), 'graph_scope_archive_status_changed');
  workState.runtime = { active: true };
  assert.equal(await getError({ agentToken: parentState.agentScopeToken }), 'graph_scope_archive_worker_busy');
  workState.runtime = undefined;
  workState.interaction = { id: 'pending', kind: 'question', title: 'Inventory question' };
  assert.equal(await getError({}), 'graph_scope_archive_worker_busy');
  workState.interaction = undefined;
  notifyAgentGraph(workState, { type: 'done' });
  assert.equal(hasQueuedAgentPush(new Set([work])), true);
  assert.equal(await getError({}), 'graph_scope_archive_push_pending');
  graph.setUserStopped(coordinator, true);
  assert.equal(hasQueuedAgentPush(new Set([work])), false);
  const retired = await archive({ agentToken: parentState.agentScopeToken });
  assert.equal(retired.ok, true);
  assert.equal(retired.archived.archivedBy, coordinator);
  assert.deepEqual((await request('?company=shipping&goal=elsewhere', headers)).body, { status: 'unknown' });
  assert.equal(graph.snapshot().nodes.some(node => node.id === work), true);
  assert.equal((await cmd('unarchiveAgentScope', 'inventory', goal, { agentToken: foreign.agentScopeToken })).error.code, 'graph_scope_archive_forbidden');
  assert.equal((await cmd('unarchiveAgentScope', 'inventory', goal, { agentToken: parentState.agentScopeToken })).ok, true);
  assert.deepEqual((await request('', headers)).body, verified(work, 'inventory', 'work'));
  const restored = graph.readScope('inventory', goal);
  restored.data.goal.status = 'done';
  graph.updateScope('inventory', goal, restored.data, restored.revision);
  assert.equal(await getError({ agentToken: workState.agentScopeToken }), 'graph_scope_archive_forbidden');
  assert.equal(await getError({ agentToken: parentState.agentScopeToken, expectedStatus: 'done' }), 'graph_scope_archive_operator_required');
  assert.equal((await archive({ agentToken: parentState.agentScopeToken })).ok, true);
  assert.equal((await cmd('unarchiveAgentScope', 'inventory', goal)).ok, true);
  assert.equal((await archive({})).ok, true);
  assert.equal((await cmd('unarchiveAgentScope', 'inventory', goal)).ok, true);
  const active = graph.readScope('inventory', goal);
  active.data.goal.status = 'active';
  graph.updateScope('inventory', goal, active.data, active.revision);
  assert.equal((await archive({})).ok, true);
  assert.equal((await cmd('unarchiveAgentScope', 'inventory', goal)).ok, true);

  const before = graph.snapshot(), retiredBefore = graph.listArchivedScopes();
  const oldScopeCredential = parentState.agentScopeToken;
  const controlCredential = parentState.agentToken;
  const replacement = before.edges.find(edge => edge.to === review && edge.kind !== 'peer').from;
  try {
    parentState.sessionId = replacement;
    assert.notEqual(parentState.agentScopeToken, oldScopeCredential);
    assert.equal(parentState.agentToken, controlCredential);
    assert.deepEqual((await request('', bearer(parentState.agentScopeToken))).body, verified(replacement, 'shipping', 'orchestrator'));
    for (const credential of [oldScopeCredential, controlCredential]) {
      const options = { agentToken: credential };
      assert.equal((await cmd('archiveAgentScope', 'shipping', goal, options)).error.code, 'agent_forbidden');
      assert.equal((await cmd('unarchiveAgentScope', 'shipping', goal, options)).error.code, 'agent_forbidden');
      assert.equal((await cmd('listArchivedAgentScopes', 'shipping', goal, options)).error.code, 'graph_scope_archive_operator_required');
    }
  } finally { parentState.sessionId = coordinator; }
  assert.deepEqual(graph.snapshot(), before);
  assert.deepEqual(graph.listArchivedScopes(), retiredBefore);

  const parent = `claude:${randomUUID()}`, first = `claude:${randomUUID()}`, second = `claude:${randomUUID()}`;
  const retry = 'stock-retry';
  graph.putNodes([node(parent, 'coordinator', 'inventory'), ...[[first, 'work'], [second, 'review']]
    .map(([id, role]) => ({ ...node(id, role, 'inventory'), goal: retry }))]);
  const data = scope('work');
  data.workers.work.sessionId = first;
  data.workers.review = { ...scope('review').workers.review, sessionId: second };
  data.coordinatorConfiguration = { sessionId: parent };
  data.goal.status = 'done';
  graph.updateScope('inventory', retry, data, 0);
  graph.link(parent, first, 'delegates');
  const parentCredential = token(parent);
  assert.equal(await getError({ agentToken: parentCredential }, retry), 'graph_scope_archive_forbidden');
  graph.link(parent, second, 'reviews');
  assert.equal((await archive({ agentToken: parentCredential }, retry)).ok, true);
  assert.equal((await cmd('unarchiveAgentScope', 'inventory', retry, { agentToken: parentCredential })).ok, true);

  const exactGoal = 'stock-exact-primary', exactParent = `claude:${randomUUID()}`, exactWorker = `claude:${randomUUID()}`;
  graph.putNodes([{ ...node(exactParent, 'coordinator', 'inventory'), goal: exactGoal }, { ...node(exactWorker, 'work', 'inventory'), goal: exactGoal }]);
  const exactData = scope('work');
  exactData.workers.work.sessionId = exactWorker;
  exactData.coordinatorConfiguration = { sessionId: exactParent };
  graph.updateScope('inventory', exactGoal, exactData, 0);
  graph.link(exactParent, exactWorker, 'delegates');

  const taskGoal = 'stock-delegated';
  const supervisor = node(`claude:${randomUUID()}`, 'orchestrator', 'inventory');
  const task = { ...node(`claude:${randomUUID()}`, 'orchestrator', 'inventory'), goal: taskGoal };
  const taskReview = { ...node(`claude:${randomUUID()}`, 'review', 'inventory'), goal: taskGoal };
  graph.putNodes([supervisor, taskReview]);
  graph.registerSuper('inventory', supervisor.id, supervisor.providerId, supervisor.workspace);
  const taskData = scope('review');
  const taskBinding = { ...taskData.workers.review, role: 'orchestrator' };
  taskData.workers = {};
  const initialTask = graph.updateScope('inventory', taskGoal, taskData, 0);
  const boundTask = graph.bindTaskOrchestrator('inventory', taskGoal, 'task', supervisor, task, taskBinding, initialTask.revision);
  boundTask.data.workers.review = { ...scope('review').workers.review, sessionId: taskReview.id };
  boundTask.data.orchestratorConfiguration = { sessionId: task.id };
  graph.updateScope('inventory', taskGoal, boundTask.data, boundTask.revision);
  graph.link(task.id, taskReview.id, 'reviews');

  const { DatabaseSync } = require('node:sqlite');
  const archiveRows = () => {
    const db = new DatabaseSync(graph.file, { readOnly: true });
    try { return db.prepare('SELECT * FROM graph_scope_archive ORDER BY company, goal').all(); }
    finally { db.close(); }
  };
  for (const [target, actor, child, role = 'work'] of [
    [goal, parentState.agentScopeToken, work],
    [retry, parentCredential, first],
    [exactGoal, token(exactParent), exactWorker],
    [taskGoal, token(task.id), taskReview.id, 'review'],
  ]) {
    const duplicate = scope(role);
    duplicate.workers[role].sessionId = child;
    const alias = `${target}-duplicate`;
    graph.updateScope('inventory', alias, duplicate, 0);
    const rejectWithoutMove = async type => {
      const before = graph.snapshot(), archived = archiveRows();
      const response = await cmd(type, 'inventory', target, { agentToken: actor });
      assert.equal(response.error?.code, 'graph_scope_archive_forbidden', `${type} of ${target} with a competing ${role} claim`);
      assert.deepEqual(graph.snapshot(), before);
      assert.deepEqual(archiveRows(), archived);
    };
    await rejectWithoutMove('archiveAgentScope');
    assert.equal((await archive({}, alias)).ok, true);
    await rejectWithoutMove('archiveAgentScope');
    assert.equal((await archive({}, target)).ok, true);
    await rejectWithoutMove('unarchiveAgentScope');
    assert.equal((await cmd('unarchiveAgentScope', 'inventory', alias)).ok, true);
    await rejectWithoutMove('unarchiveAgentScope');
    const liveAlias = graph.readScope('inventory', alias);
    graph.updateScope('inventory', alias, null, liveAlias.revision);
    assert.equal((await cmd('unarchiveAgentScope', 'inventory', target, { agentToken: actor })).ok, true);
    assert.equal((await archive({ agentToken: actor }, target)).ok, true);
    assert.equal((await cmd('unarchiveAgentScope', 'inventory', target, { agentToken: actor })).ok, true);
  }

  const configured = scope('work');
  configured.coordinatorConfiguration = { sessionId: `claude:${randomUUID()}` };
  graph.updateScope('inventory', 'before-workers', configured, 0);
  assert.equal((await archive({}, 'before-workers')).ok, true);
  const preWorker = await cmd('unarchiveAgentScope', 'inventory', 'before-workers');
  assert.equal(preWorker.ok, true);
  assert.deepEqual(preWorker.scope.data, { ...configured, orchestratorConfiguration: configured.coordinatorConfiguration });
});

test('the pinned caller-scope client does not fall through to another live goal after archive', async t => {
  const { makeCerts } = require('./remote-test-helpers.cjs');
  const { getCallerScope } = require('../scripts/agent-scope.cjs');
  const { serveAgentScope } = require('../out/backend/agentIdentity');
  const certDir = fs.mkdtempSync(path.join(dir, 'scope-tls-'));
  const certs = makeCerts(certDir);
  if (!certs) return t.skip('OpenSSL unavailable');
  const tls = require('node:https').createServer(certs, serveAgentScope);
  tls.listen(0, '127.0.0.1');
  await once(tls, 'listening');
  t.after(() => new Promise(resolve => tls.close(resolve)));
  const endpoint = { port: tls.address().port, certificate: certs.cert };
  const headers = token(review);
  assert.deepEqual(await getCallerScope(endpoint, headers), verified(review, 'shipping', 'review'));
  const other = graph.readScope('shipping', goal);
  graph.updateScope('shipping', 'retired-alias', other.data, 0);
  assert.deepEqual(await getCallerScope(endpoint, headers), { status: 'unknown' });
  graph.archiveScope('shipping', 'retired-alias', () => null);
  assert.deepEqual(await getCallerScope(endpoint, headers), { status: 'unknown' });
  assert.ok(graph.readScope('shipping', goal));
  assert.equal(graph.snapshot().nodes.some(node => node.id === review), true);

  const current = graph.readScope('inventory', goal);
  const secondWorker = `claude:${randomUUID()}`;
  graph.putNodes([node(secondWorker, 'review', 'inventory')]);
  const secondBinding = scope('review').workers.review;
  current.data.workers.review = { ...secondBinding, sessionId: secondWorker };
  graph.updateScope('inventory', goal, current.data, current.revision);
  graph.link(coordinator, secondWorker, 'reviews');
  const historical = scope('work');
  historical.workers.work.sessionId = coordinator;
  graph.updateScope('inventory', 'historical-binding', historical, 0);

  const coordinatorToken = token(coordinator);
  assert.deepEqual((await request('', bearer(coordinatorToken))).body, { status: 'unknown' });
  const { DatabaseSync } = require('node:sqlite');
  const prepare = DatabaseSync.prototype.prepare;
  let archiveReads = 0;
  t.mock.method(DatabaseSync.prototype, 'prepare', function(sql) {
    if (sql.includes('json_each(payload')) archiveReads++;
    return prepare.call(this, sql);
  });
  graph.archiveScope('inventory', 'historical-binding', () => null);
  assert.deepEqual((await request('', bearer(coordinatorToken))).body, { status: 'unknown' });
  assert.deepEqual(await getCallerScope(endpoint, coordinatorToken), { status: 'unknown' });
  assert.equal(archiveReads, 2, 'one archived-membership query per request');
  graph.unarchiveScope('inventory', 'historical-binding');
  const stale = graph.readScope('inventory', 'historical-binding');
  graph.updateScope('inventory', 'historical-binding', null, stale.revision);
  archiveReads = 0;
  assert.deepEqual(await getCallerScope(endpoint, coordinatorToken), verified(coordinator, 'inventory', 'orchestrator'));
  assert.equal(archiveReads, 1, 'a coordinator with two eligible children still reads the archive once');
});
