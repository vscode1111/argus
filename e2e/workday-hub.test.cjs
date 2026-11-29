const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const { fetchWorkdayObligations } = require('../out/backend/workdayHub');
const { privateQuestionServer } = require('./fixtures/private-question-server.cjs');

const company = 'inventory';
const taskUrl = 'https://tracker.example/issue/INV-12';
const example = {
  id: 'stock-audit', company, text: 'Confirm stock counts', kind: 'request', state: 'open',
  goalKeys: ['stock'], taskRef: { system: 'other', id: 'INV-12', url: taskUrl },
  notes: [{ text: 'Discussion details' }], progress: 'in-progress',
};
const expected = {
  id: example.id, company, text: example.text, kind: example.kind, state: example.state,
  goalKeys: example.goalKeys, taskRef: { id: example.taskRef.id, url: taskUrl },
};
const summary = { items: [example], inProgress: [example], upcoming: [], truncated: false };

async function startHub(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  return { origin, close, port: server.address().port };
}

test('both standard and nonstandard HTTP origins satisfy the producer Host rule', async t => {
  let listeningPort;
  const hub = await startHub(t, (req, res) => {
    if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${listeningPort}`) return res.writeHead(403).end();
    res.end(JSON.stringify(summary));
  });
  listeningPort = hub.port;
  assert.equal((await fetchWorkdayObligations(company, hub.origin)).status, 'ready');

  // Route the standard-port case to the ephemeral listener without taking port 80.
  // The expected Host still follows the producer's rule for the logical listen port.
  listeningPort = 80;
  const get = http.get;
  const routed = t.mock.method(http, 'get', (url, options, callback) => {
    assert.equal(url.port, '');
    return get(url, { ...options, port: hub.port }, callback);
  });
  assert.equal((await fetchWorkdayObligations(company, 'http://127.0.0.1')).status, 'ready');
  assert.equal(routed.mock.callCount(), 1);
});

function setHubEnvironment(t, hub, companies) {
  const saved = process.env.ARGUS_WORKDAY_HUB_URL;
  const savedCompanies = process.env.ARGUS_WORKDAY_HUB_COMPANIES;
  process.env.ARGUS_WORKDAY_HUB_URL = hub.origin;
  if (companies === undefined) delete process.env.ARGUS_WORKDAY_HUB_COMPANIES;
  else process.env.ARGUS_WORKDAY_HUB_COMPANIES = companies;
  t.after(() => {
    if (saved === undefined) delete process.env.ARGUS_WORKDAY_HUB_URL;
    else process.env.ARGUS_WORKDAY_HUB_URL = saved;
    if (savedCompanies === undefined) delete process.env.ARGUS_WORKDAY_HUB_COMPANIES;
    else process.env.ARGUS_WORKDAY_HUB_COMPANIES = savedCompanies;
  });
}

test('established dashboard socket reads the hub summary fresh, by exact company, with no domain writes', async t => {
  const reads = [];
  let reply = summary;
  const hub = await startHub(t, (req, res) => {
    reads.push({ method: req.method, url: req.url });
    res.end(JSON.stringify(reply));
  });
  setHubEnvironment(t, hub);

  const argus = await privateQuestionServer();
  t.after(() => argus.close());
  const dashboard = await argus.connect();
  const observer = await argus.connect();
  dashboard.send({ type: 'getProviders' });
  const { providerId } = await dashboard.wait(frame => frame.type === 'providerSelection');
  const node = (id, role) => ({ id, providerId, role, title: 'Inventory', company, goal: 'stock',
    workspace: argus.dir, createdAt: 1, updatedAt: 1 });
  dashboard.send({ type: 'linkAgents', requestId: 'graph', parent: 'inventory-parent', child: 'inventory-worker',
    kind: 'delegates', nodes: [node('inventory-parent', 'coordinator'), node('inventory-worker', 'work')] });
  assert.equal((await dashboard.wait(frame => frame.requestId === 'graph')).ok, true);
  const request = async (requestId, more = {}) => {
    dashboard.send({ type: 'getWorkdayObligations', requestId, ...more });
    const frame = await dashboard.wait(frame => frame.requestId === requestId);
    assert.equal(frame.type, 'workdayObligations');
    return frame;
  };
  assert.deepEqual(await request('agent', { agentToken: 'invalid' }), { type: 'workdayObligations', requestId: 'agent', ok: false });
  assert.deepEqual((await request('first', { company: 'dispatch' })).summaries, [{
    company, status: 'ready', groups: { inProgress: [expected], upcoming: [], truncated: false },
  }]);
  reply = { ...summary, inProgress: [], upcoming: [example], truncated: true };
  assert.deepEqual((await request('updated')).summaries, [{
    company, status: 'ready', groups: { inProgress: [], upcoming: [expected], truncated: true },
  }]);
  assert.deepEqual(reads, Array.from({ length: 2 }, () => ({ method: 'GET', url: '/api/obligations?company=' + company })));

  await hub.close();
  assert.deepEqual((await request('after-stop')).summaries, [{ company, status: 'offline' }]);
  assert.equal(observer.frames.some(frame => frame.type === 'workdayObligations'), false);
  dashboard.send({ type: 'getServerInfo' });
  assert.equal((await dashboard.wait(frame => frame.type === 'serverInfo')).capabilities.agentGraph.version, 1);
});

test('a stalled hub body hits the deadline, including after headers are received', { timeout: 5000 }, async t => {
  let connected = false;
  const hub = await startHub(t, (_, res) => {
    connected = true;
    res.write('{"upcoming":[');
  });
  assert.deepEqual(await fetchWorkdayObligations(company, hub.origin), { company, status: 'offline' });
  assert.equal(connected, true);
});

test('the client rejects non-loopback configuration and redirects and strips unsafe task links', async t => {
  let redirectsFollowed = 0;
  const hub = await startHub(t, (req, res) => {
    if (req.url === '/other') {
      redirectsFollowed++;
      return res.end(JSON.stringify(summary));
    }
    if (req.url?.endsWith('=redirect')) return res.writeHead(302, { Location: '/other' }).end();
    if (req.url?.endsWith('=other-company')) return res.end(JSON.stringify(summary));
    res.end(JSON.stringify({ ...summary, inProgress: [{ ...example, taskRef: { id: 'INV-12', url: 'javascript:void(0)' } }] }));
  });
  assert.deepEqual(await fetchWorkdayObligations(company, 'http://192.0.2.1'), { company, status: 'unavailable' }); // leak-check: allow
  assert.deepEqual(await fetchWorkdayObligations('redirect', hub.origin), { company: 'redirect', status: 'offline' });
  assert.equal(redirectsFollowed, 0);
  assert.deepEqual(await fetchWorkdayObligations('other-company', hub.origin), { company: 'other-company', status: 'offline' });
  const result = await fetchWorkdayObligations(company, hub.origin);
  assert.deepEqual(result.groups.inProgress[0].taskRef, { id: example.taskRef.id });
});

test('real dashboard retries malformed HTTP responses and filters configured companies without graph nodes', async t => {
  const { chromium, expect } = require('@playwright/test');
  const second = { ...example, id: 'delivery-audit', company: 'dispatch', text: 'Check delivery windows' };
  let body = '[';
  let status = 200;
  const hub = await startHub(t, (req, res) => {
    const card = req.url?.endsWith('=dispatch') ? second : example;
    res.writeHead(status).end(body ?? JSON.stringify({ ...summary, inProgress: [card] }));
  });
  setHubEnvironment(t, hub, `${company},${second.company}`);
  const argus = await privateQuestionServer();
  t.after(() => argus.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const replies = [];
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    const message = JSON.parse(String(payload));
    if (message.type === 'workdayObligations') replies.push(message);
  }));
  await page.goto(`http://127.0.0.1:${argus.info.port}/?view=agents`);
  const dashboard = page.getByRole('main', { name: 'Agent dashboard' });
  await dashboard.getByRole('button', { name: 'Obligations', exact: true }).click();
  const inventory = dashboard.getByRole('region', { name: company, exact: true });
  const retry = dashboard.getByRole('button', { name: 'Retry obligations' });
  await expect(inventory).toContainText('Hub offline');
  body = JSON.stringify({ ...summary, upcoming: null });
  await retry.click();
  await expect.poll(() => replies.length).toBe(2);
  assert.deepEqual(replies[1].summaries, ['dispatch', company].map(company => ({ company, status: 'offline' })));
  await expect(inventory).toContainText('Hub offline');
  status = 403;
  await retry.click();
  await expect(inventory).toContainText('Hub summary unavailable.');
  await expect(inventory).not.toContainText('Hub offline');

  status = 200;
  body = null;
  await retry.click();
  await expect(inventory).toContainText(example.text);
  await expect(dashboard).toContainText('No agents yet.');
  const filter = dashboard.getByRole('combobox', { name: 'Company', exact: true });
  await expect(filter.getByRole('option')).toHaveText(['All companies', second.company, company]);
  await filter.selectOption(second.company);
  await expect(dashboard.getByRole('region', { name: second.company, exact: true })).toContainText(second.text);
  await expect(inventory).toHaveCount(0);
  await filter.selectOption(company);
  await expect(inventory).toContainText(example.text);
  await dashboard.getByRole('button', { name: 'Obligations', exact: true }).click();
  await expect(filter).toHaveValue('');
  await expect(filter.getByRole('option')).toHaveCount(1);
});
