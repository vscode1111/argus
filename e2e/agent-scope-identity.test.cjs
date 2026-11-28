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
Object.assign(process.env, {
  ARGUS_CONFIG: path.join(dir, 'config.json'),
  ARGUS_GRAPH_DB: path.join(dir, 'graph.sqlite'),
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

after(() => {
  server?.close();
  destroyChannel(workspace);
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
