import { test, expect } from '@playwright/test';
import { setup, sync, emit, node, snapshot, requests, failBackendXhrInPage } from './fixtures/agent-graph-ui';
import path from 'node:path';

const fixtureNow = Date.UTC(2026, 11, 6, 12);
function largeGraph() {
  const graph = snapshot();
  graph.nodes = graph.nodes.map((entry, index) => ({ ...entry, lastEventAt: fixtureNow - [15000, 240000, 7200000][index] }));
  for (let i = 0; i < 205; i++) {
    graph.nodes.push({ ...node(`item-${i}`, `Inventory task ${i}`), lastEventAt: fixtureNow - (i + 1) * 60000, company: i < 105 ? 'inventory' : 'dispatch', goal: i < 105 ? 'stock' : 'shipping', status: i === 0 ? 'needs-input' : i < 4 ? 'running' : 'idle', pendingInteraction: i === 0 ? { title: 'Choose stock' } : null } as any);
    graph.edges.push({ id: `link-${i}`, from: 'parent', to: `item-${i}`, kind: 'delegates' });
  }
  return graph;
}

let backendXhr: string[] = [];
test.afterEach(() => expect(backendXhr, 'cross-origin XHR reached a route handler and can block teardown').toEqual([]));
test.beforeEach(async ({ page }) => {
  backendXhr = await failBackendXhrInPage(page);
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.clock.setFixedTime(fixtureNow);
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  // The backend is unreachable here, so the bridge retries on its 1/2/4/8/10 s backoff and each
  // attempt dispatches ws_status disconnected. That clears the mocked graph and re-requests it,
  // which nothing answers; under load a retry lands mid-test and the dashboard empties. Keep the
  // simulated connection steady, as agent-flow-preview does.
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page);
});

test('a bridge reconnect attempt keeps the mocked dashboard', async ({ page }) => {
  let reconnects = 0;
  page.on('console', message => { if (message.text().startsWith('[argus-ws] reconnecting')) reconnects++; });
  await page.goto('/?mock=1&view=agents'); await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBeGreaterThan(0); await sync(page, largeGraph());
  const dashboard = page.getByRole('main', { name: 'Agent dashboard' });
  await expect(dashboard.getByRole('img', { name: '208 sessions', exact: true })).toBeVisible();
  const before = reconnects;
  await expect.poll(() => reconnects, { timeout: 12000 }).toBeGreaterThan(before);
  await expect(dashboard.getByRole('img', { name: '208 sessions', exact: true })).toBeVisible();
  expect((await requests(page)).filter(m => m.type === 'getAgentGraph')).toHaveLength(1);
});

test('direct tablet entry groups the large graph and exposes controls', async ({ page }) => {
  await page.goto('/?mock=1&view=agents'); await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBeGreaterThan(0); await sync(page, largeGraph());
  const dashboard = page.getByRole('main', { name: 'Agent dashboard' });
  await expect(dashboard.getByRole('region', { name: 'Grouped overview' })).toBeVisible();
  await expect(dashboard.getByRole('img', { name: '208 sessions', exact: true })).toBeVisible();
  await expect(dashboard.getByRole('button', { name: /needs input/i })).toBeVisible();
  if (process.env.ARGUS_DASHBOARD_CAPTURE) await page.screenshot({ path: path.join(process.env.ARGUS_DASHBOARD_CAPTURE, 'tablet-overview.png') });
  await dashboard.getByRole('region', { name: 'Grouped overview' }).getByText('inventory', { exact: true }).click();
  await expect(dashboard.getByRole('region', { name: 'Grouped overview' }).getByText('stock', { exact: true })).toBeVisible();
  await dashboard.getByLabel('Filters', { exact: true }).click();
  await expect(dashboard.getByRole('combobox', { name: 'Company' })).toBeVisible();
  await dashboard.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(dashboard.getByRole('table')).toBeVisible();
  await dashboard.getByRole('button', { name: 'Diagram', exact: true }).click();
  await expect(dashboard.getByRole('application', { name: 'Agent diagram' })).toBeVisible();
});

test('conversation entry focuses its branch and input indicator opens an actionable detail', async ({ page }) => {
  await sync(page, largeGraph()); await emit(page, { type: 'sessionId', id: 'child' });
  await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  const dashboard = page.getByRole('main', { name: 'Agent dashboard' });
  await expect(dashboard.getByRole('application', { name: 'Agent diagram' })).toBeVisible();
  await expect(dashboard.getByRole('button', { name: 'Full overview' })).toBeVisible();
  await expect(dashboard.locator('[data-node-id]')).toHaveCount(3);
  expect(parseInt((await dashboard.getByLabel('Diagram zoom').textContent()) || '0', 10)).toBeGreaterThanOrEqual(70);
  if (process.env.ARGUS_DASHBOARD_CAPTURE) await page.screenshot({ path: path.join(process.env.ARGUS_DASHBOARD_CAPTURE, 'tablet-focused.png') });
  await dashboard.getByLabel('Filters', { exact: true }).click();
  await dashboard.getByRole('combobox', { name: 'Status' }).selectOption('needs-input');
  await expect(dashboard.locator('[data-node-id="child"]')).toBeVisible();
  await expect(dashboard.locator('[data-node-id="item-0"]')).toHaveCount(0);
  await dashboard.getByRole('combobox', { name: 'Status' }).selectOption('idle');
  await expect(dashboard.locator('[data-node-id="child"]')).toHaveCount(0);
  await expect(dashboard.locator('[data-node-id="parent"]')).toBeVisible();
  await dashboard.getByRole('combobox', { name: 'Status' }).selectOption('');
  await dashboard.getByLabel('Filters', { exact: true }).click();
  const transform = await dashboard.locator('[data-node-id="child"]').getAttribute('transform');
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 1 }, revision: { epoch: 'inventory', seq: 2 }, upsert: { nodes: [{ ...largeGraph().nodes.find(n => n.id === 'child'), title: 'Stock worker revised' }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(dashboard.locator('[data-node-id="child"]')).toHaveAttribute('transform', transform!);
  const additions = Array.from({ length: 11 }, (_, i) => node(`new-${i}`, `New task ${i}`));
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 2 }, revision: { epoch: 'inventory', seq: 3 }, upsert: { nodes: additions, edges: additions.map((n, i) => ({ id: `new-edge-${i}`, from: 'child', to: n.id, kind: 'delegates' })), scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(dashboard.locator('[data-node-id]')).toHaveCount(14);
  await expect(dashboard.locator('[data-node-id="child"]')).toHaveAttribute('transform', transform!);
  await dashboard.locator('[data-node-id="child"]').click();
  await expect(dashboard.getByRole('region', { name: 'Session details' })).toBeVisible();
  await dashboard.getByRole('button', { name: 'Collapse Inventory coordinator' }).click();
  await dashboard.getByRole('button', { name: 'Collapse Quality coordinator' }).click();
  await expect(dashboard.getByRole('region', { name: 'Session details' })).toHaveCount(0);
  await page.evaluate(() => { (window as any).argusAgents = { open: async (target: any) => ({ inspect: async () => ({ sessionId: target.sessionId, workspace: target.workspace, target, selection: { providerId: target.providerId }, active: true, pendingInteraction: { id: 'stock-question', kind: 'question', title: 'Choose section', questions: [{ id: 'section', question: 'Which section?', options: ['North', 'South'], multiSelect: false }] } }), effect: async () => ({}), close() {} }), watch: async () => ({ ok: true, events: [], hasMore: false }) }; });
  await dashboard.getByRole('button', { name: /^\? \d+ needs input$/ }).click();
  await dashboard.getByRole('region', { name: 'Sessions needing input' }).getByRole('button', { name: /Stock worker revised/ }).click();
  await expect(dashboard.getByRole('region', { name: 'Session details' })).toBeVisible();
  await expect.poll(async () => dashboard.getByRole('region', { name: 'Session details' }).evaluate(el => el.getBoundingClientRect().top)).toBeLessThan(768);
  await dashboard.getByRole('radio', { name: 'North' }).check();
  await expect(dashboard.getByRole('button', { name: 'Submit answers' })).toBeEnabled();
  await dashboard.getByRole('button', { name: 'Full overview' }).click();
  await expect(dashboard.getByRole('region', { name: 'Grouped overview' })).toBeVisible();
});

test('dense focused branch keeps bodies apart and connectors positive', async ({ page }) => {
  const graph = largeGraph();
  for (let i = 0; i < 7; i++) { graph.nodes.push(node(`nested-${i}`, `Nested task ${i}`) as any); graph.edges.push({ id: `nested-link-${i}`, from: 'child', to: `nested-${i}`, kind: 'delegates' }); }
  await sync(page, graph); await emit(page, { type: 'sessionId', id: 'child' }); await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  const diagram = page.getByRole('application', { name: 'Agent diagram' });
  await expect(diagram.locator('[data-node-id]')).toHaveCount(10);
  const boxes = await diagram.locator('[data-node-id]').evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom }; }));
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(boxes[i].right <= boxes[j].left || boxes[j].right <= boxes[i].left || boxes[i].bottom <= boxes[j].top || boxes[j].bottom <= boxes[i].top).toBeTruthy();
  for (const length of await diagram.locator('[data-edge-length]').evaluateAll(edges => edges.map(edge => Number(edge.getAttribute('data-edge-length'))))) expect(length).toBeGreaterThan(0);
});

test('tablet toolbar leaves a larger usable canvas and wraps on narrow screens', async ({ page }) => {
  await sync(page, largeGraph()); await emit(page, { type: 'sessionId', id: 'child' }); await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  const dashboard = page.getByRole('main', { name: 'Agent dashboard' }), canvas = dashboard.getByRole('application', { name: 'Agent diagram' });
  await expect(canvas).toBeVisible();
  for (const name of ['Back to conversation', 'Obligations', 'Company goals', 'Full overview', 'Table', 'Diagram', 'Zoom in', 'Zoom out', 'Fit all', 'Focus selected']) await expect(dashboard.getByRole('button', { name, exact: true })).toBeVisible();
  for (const name of ['Zoom in', 'Zoom out', 'Fit all', 'Focus selected', 'Diagram help and legend']) {
    const button = dashboard.getByRole('button', { name, exact: true });
    await expect(button).toHaveAttribute('title', name);
    await expect(button).toHaveText('');
    await expect(button.locator('svg[aria-hidden="true"]')).toBeVisible();
  }
  await expect(dashboard.getByLabel('Diagram zoom')).toHaveText(/^\d+%$/);
  const height = await canvas.evaluate(el => el.getBoundingClientRect().height);
  console.log(JSON.stringify({ case: 'tablet-canvas', baselineHeight: 460.796875, height, gained: height - 460.796875 }));
  expect(height).toBeGreaterThanOrEqual(541);
  const [searchBox, filtersBox, viewBox, pendingBox] = await Promise.all([dashboard.getByLabel('Search title').boundingBox(), dashboard.getByLabel('Filters', { exact: true }).boundingBox(), dashboard.getByRole('button', { name: 'Table', exact: true }).boundingBox(), dashboard.getByRole('button', { name: /^\? \d+ needs input$/ }).boundingBox()]);
  expect(Math.max(searchBox!.y, filtersBox!.y, viewBox!.y, pendingBox!.y) - Math.min(searchBox!.y, filtersBox!.y, viewBox!.y, pendingBox!.y)).toBeLessThan(8);
  const zoom = dashboard.getByRole('button', { name: 'Zoom in' });
  const [canvasBox, zoomBox] = await Promise.all([canvas.boundingBox(), zoom.boundingBox()]);
  expect(zoomBox!.y).toBeGreaterThanOrEqual(canvasBox!.y);
  expect(zoomBox!.y + zoomBox!.height).toBeLessThanOrEqual(canvasBox!.y + canvasBox!.height);
  await dashboard.locator('[data-node-id="child"]').click();
  await expect(dashboard.getByRole('region', { name: 'Session details' })).toBeVisible();
  await dashboard.getByRole('button', { name: 'Close details' }).click();
  const world = canvas.locator('[data-diagram-world]'), beforePan = await world.getAttribute('transform');
  await canvas.dispatchEvent('pointerdown', { pointerId: 9, pointerType: 'touch', button: 0, clientX: 550, clientY: 450 });
  await canvas.dispatchEvent('pointermove', { pointerId: 9, pointerType: 'touch', button: 0, clientX: 590, clientY: 470 });
  await canvas.dispatchEvent('pointerup', { pointerId: 9, pointerType: 'touch', button: 0, clientX: 590, clientY: 470 });
  await expect(world).not.toHaveAttribute('transform', beforePan!);
  await dashboard.getByRole('button', { name: 'Fit all', exact: true }).click();
  await dashboard.getByRole('button', { name: 'Diagram help and legend' }).focus(); await page.keyboard.press('Enter');
  await expect(dashboard.getByLabel('Diagram legend')).toBeVisible();
  await page.keyboard.press('Enter'); await expect(dashboard.getByLabel('Diagram legend')).toHaveCount(0);
  const beforeZoom = await dashboard.getByLabel('Diagram zoom').textContent(); await zoom.click(); await expect(dashboard.getByLabel('Diagram zoom')).not.toHaveText(beforeZoom!);
  await page.setViewportSize({ width: 600, height: 768 });
  expect(await dashboard.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  await expect(dashboard.getByRole('button', { name: 'Table', exact: true })).toBeVisible();
  await expect(dashboard.getByRole('button', { name: 'Diagram help and legend' })).toBeVisible();
  await dashboard.getByRole('button', { name: 'Back to conversation' }).click(); await expect(page.getByPlaceholder('Ask Argus')).toBeVisible();
});
