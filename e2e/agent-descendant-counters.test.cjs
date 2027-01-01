const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..'), req = createRequire(path.join(repo, 'package.json'));

// The agents counter counts the whole subtree below the viewed session, each child card counts its
// own subtree, and a card that is not running but has a running descendant gets a light green tint.
// The webview is served from source on its own port like mcp-response-cards, so the suite never
// shares a dev server, and host messages are simulated.
let dir, server, browser, port;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-descendants-'));
  const { createServer } = await import(pathToFileURL(req.resolve('vite')).href);
  const react = (await import(pathToFileURL(req.resolve('@vitejs/plugin-react')).href)).default;
  const privateModules = path.resolve(process.env.ARGUS_PRIVATE_NODE_MODULES || path.join(repo, 'node_modules'));
  server = await createServer({ configFile: false, root: path.join(repo, 'webview'), plugins: [react()], resolve: { alias: { '@xyflow/react': path.join(privateModules, '@xyflow/react'), elkjs: path.join(privateModules, 'elkjs') } }, cacheDir: path.join(dir, 'vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  // Vite's listen() replaces port 0 with its dev default. Bind the HTTP server directly.
  await new Promise((resolve, reject) => {
    const http = server.httpServer;
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  port = server.httpServer.address().port;
  browser = await req('@playwright/test').chromium.launch({ executablePath: process.env.ARGUS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
});
after(async () => { await browser?.close(); await server?.close(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

function hostShim() {
  window.graphRequests = [];
  const dispatch = window.dispatchEvent.bind(window);
  window.dispatchEvent = event => event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event);
  let factory;
  Object.defineProperty(window, 'acquireVsCodeApi', { configurable: true, set(value) { factory = value; }, get() {
    return () => { const api = factory(); return { ...api, postMessage(message) {
      if (['getAgentGraph', 'getOrchestratorGoals', 'getWorkdayObligations', 'resumeSession'].includes(message.type)) { window.graphRequests.push(message); return; }
      return api.postMessage(message);
    } }; };
  } });
}

const node = (id, title, status, role = 'work') => ({ id, title, role, providerId: 'claude', workspace: 'D:/inventory', company: 'inventory', goal: 'stock',
  createdAt: 1, updatedAt: 1, live: true, status, pendingInteraction: null, selected: null, activeSelection: null, lastEventAt: 1, lastEventSummary: 'Turn finished' });
const edge = (id, from, to, kind = 'delegates') => ({ id, from, to, kind });
// coordinator -> picker (idle) -> packer (running) -> labeler (idle); coordinator -> counter (running) -> tally (running);
// a peer edge and a cycle back to picker must not change any count.
const graph = (packer = 'running') => ({ storeId: 'inventory', storeRevision: 1, revision: { epoch: 'inventory', seq: 1 },
  nodes: [node('coordinator', 'Inventory coordinator', 'idle', 'orchestrator'), node('picker', 'Shelf picker', 'idle'), node('packer', 'Box packer', packer),
    node('labeler', 'Label printer', 'idle'), node('counter', 'Stock counter', 'running'), node('tally', 'Tally clerk', 'running'), node('auditor', 'Peer auditor', 'running')],
  edges: [edge('a', 'coordinator', 'picker'), edge('b', 'picker', 'packer'), edge('c', 'packer', 'labeler'), edge('d', 'coordinator', 'counter'), edge('g', 'counter', 'tally'),
    edge('e', 'labeler', 'picker', 'reviews'), edge('f', 'picker', 'auditor', 'peer')],
  scopes: [] });

async function open(t) {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  t.after(() => page.close());
  await page.addInitScript(hostShim);
  const origin = `http://127.0.0.1:${port}`;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.goto(`${origin}/?mock=1`); await page.getByPlaceholder('Ask Argus').waitFor();
  const emit = (...values) => page.evaluate(list => { for (const data of list) window.dispatchEvent(new MessageEvent('message', { data })); }, values);
  await emit({ type: 'ws_status', connected: true }, { type: 'workspaceInfo', path: 'D:/inventory' });
  let query;
  for (let i = 0; i < 100 && !query; i++) { query = (await page.evaluate(() => window.graphRequests)).filter(m => m.type === 'getAgentGraph').at(-1); if (!query) await page.waitForTimeout(50); }
  assert.ok(query, 'the page asks for the agent graph');
  return { page, emit, query };
}

const background = card => card.evaluate((element, tint) => {
  const probe = document.createElement('span');
  element.append(probe);
  probe.style.backgroundColor = `color-mix(in srgb, var(--vscode-charts-green) ${tint}%, var(--tool-bg))`;
  const expected = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return { actual: getComputedStyle(element).backgroundColor, expected };
}, 14);

test('counters cover every descendant and a waiting card with a running descendant is tinted green', { timeout: 60000 }, async t => {
  const { page, emit, query } = await open(t);
  await emit({ type: 'agentGraph', requestId: query.requestId, ok: true, snapshot: graph() }, { type: 'sessionLoaded', id: 'coordinator', messages: [] });
  // picker, packer, labeler, counter, tally: the peer auditor is not below the coordinator.
  const toggle = page.getByRole('button', { name: 'Agents, 3 of 5 running' });
  await toggle.waitFor({ timeout: 5000 });
  assert.equal((await toggle.innerText()).replace(/\s+/g, ' ').trim().endsWith('3/5'), true);
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const panel = page.getByRole('region', { name: 'Linked sessions' });
  const picker = panel.getByRole('button', { name: /Shelf picker/ });
  const counter = panel.getByRole('button', { name: /Stock counter/ });
  await picker.waitFor();
  // Only direct children are cards; grandchildren are counted, not listed.
  assert.equal(await panel.getByRole('button', { name: /Box packer|Label printer|Tally clerk/ }).count(), 0);
  const pickerCount = picker.getByRole('img', { name: 'Subagents, 1 of 2 running' });
  assert.equal(await pickerCount.count(), 1);
  assert.match(await pickerCount.innerText(), /1\/2/);
  assert.equal(await picker.getAttribute('data-descendant-active'), '');
  const tinted = await background(picker);
  assert.equal(tinted.actual, tinted.expected, 'the waiting card uses the light green tint');
  // A running card counts its subtree too but keeps its own stronger running tint.
  assert.equal(await counter.getByRole('img', { name: 'Subagents, 1 of 1 running' }).count(), 1);
  assert.equal(await counter.getAttribute('data-descendant-active'), null);
  assert.notEqual((await background(counter)).actual, tinted.expected);

  // The packer finishes: the tint goes, the counters drop, and the picker reads like any idle card.
  await emit({ type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 1 }, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [node('packer', 'Box packer', 'idle')], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await page.getByRole('button', { name: 'Agents, 2 of 5 running' }).waitFor({ timeout: 5000 });
  await picker.getByRole('img', { name: 'Subagents, 0 of 2 running' }).waitFor({ timeout: 5000 });
  assert.equal(await picker.getAttribute('data-descendant-active'), null);
  assert.notEqual((await background(picker)).actual, tinted.expected);
});

test('a pending child asks the owner only while the viewed parent has no running turn', { timeout: 60000 }, async t => {
  const { expect } = req('@playwright/test');
  const { page, emit, query } = await open(t);
  const snapshot = graph();
  const [coordinator, picker] = snapshot.nodes;
  coordinator.status = 'running';
  picker.status = 'needs-input';
  picker.pendingInteraction = { kind: 'question', title: 'Stock count check' };
  await emit({ type: 'agentGraph', requestId: query.requestId, ok: true, snapshot },
    { type: 'sessionLoaded', id: 'coordinator', messages: [] });

  const toggle = page.getByRole('button', { name: /^Agents, / });
  await toggle.waitFor();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const card = page.getByRole('region', { name: 'Linked sessions' }).getByRole('button', { name: /Shelf picker/ });
  const pending = card.getByRole('img', { name: 'Answer a question', exact: true });
  const tooltip = page.getByRole('tooltip');
  await card.focus();
  await expect(pending).toHaveAttribute('aria-description', 'Waiting for the parent');
  await expect(tooltip).toHaveText('Waiting for the parent');
  assert.equal(await pending.getAttribute('data-owner-waiting'), null);

  const iconAppearance = () => pending.evaluate(element => {
    const style = getComputedStyle(element);
    return { glyph: element.querySelector('svg').innerHTML, color: style.color, background: style.backgroundColor };
  });
  const waitingForParent = await iconAppearance();
  let seq = 1;
  const update = (...nodes) => {
    const baseRevision = { epoch: 'inventory', seq: seq++ };
    return emit({ type: 'agentGraph', baseRevision, revision: { epoch: 'inventory', seq },
      upsert: { nodes, edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  };

  // Only the viewed parent's status changes. The child's open question does not get replaced.
  await update({ ...coordinator, status: 'idle' });
  await expect(pending).toHaveAttribute('aria-description', 'Waiting for you');
  await expect(tooltip).toHaveText('Waiting for you');
  assert.equal(await pending.getAttribute('data-owner-waiting'), '');
  const waitingForOwner = await iconAppearance();
  assert.notEqual(waitingForOwner.glyph, waitingForParent.glyph);
  assert.notEqual(waitingForOwner.color, waitingForParent.color);
  assert.notEqual(waitingForOwner.background, waitingForParent.background);

  const parentQuestion = { ...coordinator, status: 'needs-input',
    pendingInteraction: { kind: 'question', title: 'Confirm inventory', async: true },
    turn: { startedAt: 1, endedAt: null, inputTokens: 0, outputTokens: 0 } };
  await update(parentQuestion);
  await expect(tooltip).toHaveText('Waiting for the parent');
  await update({ ...parentQuestion, turn: { ...parentQuestion.turn, endedAt: 2 } });
  await expect(tooltip).toHaveText('Waiting for you');

  await update(coordinator);
  await expect(pending).toHaveAttribute('aria-description', 'Waiting for the parent');
  await expect(tooltip).toHaveText('Waiting for the parent');
  assert.deepEqual(await iconAppearance(), waitingForParent);
  await update({ ...picker, status: 'idle', pendingInteraction: null });
  await expect(pending).toHaveCount(0);
  await expect(tooltip).toHaveCount(0);
});
