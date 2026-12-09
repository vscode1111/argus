import { test, expect } from '@playwright/test';
import { setup, sync, emit, node, snapshot, requests, completeResume } from './fixtures/agent-graph-ui';

async function openPreview(page: import('@playwright/test').Page, graph = snapshot()) {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page); await page.goto('/?mock=1&view=agents&agentFlow=1');
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'getAgentGraph').length).toBeGreaterThan(0);
  await sync(page, graph); await page.getByRole('button', { name: 'Diagram', exact: true }).click(); await expect(page.locator('[data-flow-agent]')).toHaveCount(graph.nodes.length);
}

test('dashboard group heading preserves UTF-8 punctuation', async ({ page }) => {
  await openPreview(page);
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect.poll(() => page.locator('td[data-label="Scope and parents"]').first().evaluate(element => [...element.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.textContent).join(''))).toBe('inventory · stock');
  await page.getByText('Filters', { exact: true }).click();
  await expect(page.getByText('3 matches · 0 context', { exact: true })).toBeVisible();
});

test('orchestrator role is displayed consistently', async ({ page }) => {
  const graph = snapshot(); graph.nodes[0].role = 'orchestrator';
  await openPreview(page, graph);
  await expect(page.locator('[data-flow-agent="parent"]')).toContainText('Orchestrator');
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(page.getByRole('row').filter({ has: page.locator('strong').filter({ hasText: 'Inventory coordinator' }) })).toContainText('orchestrator');
});

for (const scenario of ['reset-end', 'reset-cancel', 'keyboard-cancel', 'reparent-cancel', 'ordinary-cancel'] as const) {
  test(`touch transaction ${scenario}`, async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort()); await page.routeWebSocket(/.*/, () => {});
    await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
    const graph = snapshot(); graph.nodes.push({ ...node('sibling', 'Shipping'), goal: 'shipping' });
    await setup(page); await page.goto('/?mock=1&view=agents&agentFlow=1'); await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBeGreaterThan(0); await emit(page, { type: 'workspaceInfo', path: 'D:/inventory' }); await sync(page, graph); await page.getByRole('button', { name: 'Diagram', exact: true }).click(); await expect(page.locator('[data-flow-agent]')).toHaveCount(4);
    const touch = await page.context().newCDPSession(page);
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const goal = page.getByRole('region', { name: 'Experimental agent flow' }).getByText('stock', { exact: true }).locator('..');
    const handle = goal.getByText('stock', { exact: true });
    await page.locator('[data-flow-agent="child"]').focus(); await page.keyboard.press('Enter'); await page.getByRole('button', { name: 'Focus selected' }).click();
    const position = () => goal.evaluate(e => (e as HTMLElement).style.transform);
    const original = await position();
    if (scenario.startsWith('reset')) { await goal.focus(); await page.keyboard.press('Enter'); await page.keyboard.press('ArrowLeft'); await expect.poll(position).not.toBe(original); }
    const before = await position(), box = await handle.boundingBox(); expect(box).toBeTruthy();
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: box!.x + 5, y: box!.y + 5 }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: box!.x - 5, y: box!.y + 5 }] });
    await expect.poll(position).not.toBe(before);
    let expected = before;
    if (scenario.startsWith('reset')) { await page.getByRole('button', { name: 'Reset layout', exact: true }).click(); await expect.poll(position).toBe(original); expected = original; }
    if (scenario === 'keyboard-cancel') { await goal.focus(); await page.keyboard.press('Enter'); await page.keyboard.press('ArrowLeft'); await expect.poll(position).not.toBe(before); expected = await position(); }
    if (scenario === 'reparent-cancel') { const graph = snapshot(); await emit(page, { type: 'agentGraph', baseRevision: graph.revision, revision: { epoch: graph.revision.epoch, seq: 2 }, upsert: { nodes: [{ ...graph.nodes[2], goal: 'shipping' }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } }); await expect(page.getByRole('alert').filter({ hasText: 'layout' })).toBeVisible(); }
    await touch.send('Input.dispatchTouchEvent', { type: scenario === 'reset-end' ? 'touchEnd' : 'touchCancel', touchPoints: [] });
    await expect.poll(position).toBe(expected);
    if (scenario.startsWith('reset')) expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.includes('argus.agent-flow.positions')))).toHaveLength(0);
    if (scenario === 'keyboard-cancel') {
      const saved = await page.context().storageState(), browser = await (await import('@playwright/test')).chromium.launch({ channel: 'chrome', headless: true });
      try {
        const context = await browser.newContext({ storageState: saved, viewport: { width: 1024, height: 768 } }), reopened = await context.newPage();
        await reopened.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin ? route.continue() : route.abort()); await reopened.routeWebSocket(/.*/, () => {});
        await reopened.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
        await setup(reopened); await reopened.goto(page.url()); await expect.poll(async () => (await requests(reopened)).filter(m => m.type === 'getAgentGraph').length).toBeGreaterThan(0); await emit(reopened, { type: 'workspaceInfo', path: 'D:/inventory' }); await sync(reopened, graph); await reopened.getByRole('button', { name: 'Diagram', exact: true }).click();
        const restored = reopened.getByRole('region', { name: 'Experimental agent flow' }).getByText('stock', { exact: true }).locator('..');
        await expect.poll(() => restored.evaluate(e => (e as HTMLElement).style.transform)).toBe(expected);
      } finally { await browser.close(); }
    }
    await touch.detach();
  });
}

test('frame counts follow filters and scope', async ({ page }) => {
  const graph = snapshot();
  const updated = [{ ...graph.nodes[0], status: 'running' }, { ...node('sibling', 'Sibling'), status: 'needs-input' }, { ...node('other-active', 'Other active'), company: 'delivery', goal: 'shipping', status: 'running' }, { ...node('other-input', 'Other input'), company: 'delivery', goal: 'shipping', status: 'needs-input' }];
  graph.nodes = [...graph.nodes.slice(1), ...updated]; graph.edges.push({ id: 'sibling-edge', from: 'parent', to: 'sibling', kind: 'delegates' });
  await openPreview(page, graph);
  const region = page.getByRole('region', { name: 'Experimental agent flow' });
  await expect(region.getByLabel('1 active, 2 needs input')).toHaveCount(2);
  await expect(region.getByLabel('1 active, 1 needs input')).toHaveCount(2);
  await page.getByText('Filters', { exact: true }).click(); await page.getByLabel('Status').selectOption('running');
  await expect(region.getByLabel('1 active, 0 needs input')).toHaveCount(4);
});

test('goal drag moves children and restores the scoped frame with 208 agents', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const touch = await page.context().newCDPSession(page); await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort()); await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  const graph = snapshot(); graph.nodes = [node('codex:parent', 'Coordinator', 'coordinator'), node('codex:child', 'Worker')].map(item => ({ ...item, providerId: 'codex' })); graph.edges = [{ id: 'edge', from: 'codex:parent', to: 'codex:child', kind: 'delegates' }];
  for (let i = 0; i < 206; i++) graph.nodes.push({ ...node(`codex:other-${i}`, `Task ${i}`), providerId: 'codex', goal: 'Other' });
  await setup(page); await page.goto('/?mock=1&view=agents&agentFlow=1'); await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBeGreaterThan(0); await emit(page, { type: 'workspaceInfo', path: 'D:/inventory' }); await sync(page, graph); await page.getByRole('button', { name: 'Diagram', exact: true }).click(); await expect(page.locator('[data-flow-agent]')).toHaveCount(208, { timeout: 30000 });
  const child = page.locator('[data-flow-agent="codex:child"]'); await child.focus(); await page.keyboard.press('Enter'); await page.getByRole('button', { name: 'Focus selected' }).click();
  const goal = page.getByRole('region', { name: 'Experimental agent flow' }).getByText('stock', { exact: true }).locator('..'), handle = goal.getByText('stock', { exact: true });
  const old = await goal.evaluate(e => (e as HTMLElement).style.transform), goalBefore = await goal.boundingBox(), edgeIds = await page.locator('.react-flow__edge').evaluateAll(es => es.map(e => e.getAttribute('data-id'))), rect = await handle.boundingBox(), childBefore = await child.boundingBox();
  await page.mouse.move(rect!.x + 10, rect!.y + 5); await page.mouse.down(); await page.mouse.move(rect!.x + 2, rect!.y + 5, { steps: 5 }); await page.mouse.up();
  await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).not.toBe(old); const mousePosition = await goal.evaluate(e => (e as HTMLElement).style.transform);
  const touchBox = await handle.boundingBox();
  expect(await page.evaluate(({x,y}) => document.elementFromPoint(x,y)?.textContent, {x: touchBox!.x + 5, y: touchBox!.y + 5})).toBe('stock');
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: touchBox!.x + 5, y: touchBox!.y + 5 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: touchBox!.x - 5, y: touchBox!.y + 5 }] });
  await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).not.toBe(mousePosition);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).toBe(mousePosition);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: touchBox!.x + 5, y: touchBox!.y + 5 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: touchBox!.x + 1, y: touchBox!.y + 5 }] });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: touchBox!.x - 5, y: touchBox!.y + 5 }] });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).not.toBe(mousePosition); await touch.detach();
  const moved = await goal.evaluate(e => (e as HTMLElement).style.transform), goalAfter = await goal.boundingBox(), childAfter = await child.boundingBox(); expect(childAfter!.x).not.toBe(childBefore!.x); expect(childAfter!.x - childBefore!.x).toBeCloseTo(goalAfter!.x - goalBefore!.x, 1); expect(childAfter!.y - childBefore!.y).toBeCloseTo(goalAfter!.y - goalBefore!.y, 1); expect(await page.locator('.react-flow__edge').evaluateAll(es => es.map(e => e.getAttribute('data-id')))).toEqual(edgeIds);
  await page.getByRole('button', { name: 'Full overview', exact: true }).click(); await page.getByRole('button', { name: 'Diagram', exact: true }).click(); await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).toBe(moved);
  await emit(page, { type: 'workspaceInfo', path: 'D:/dispatch' }); await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).toBe(old); await emit(page, { type: 'workspaceInfo', path: 'D:/inventory' }); await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).toBe(moved);
  await page.getByRole('button', { name: 'Reset layout', exact: true }).click(); await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).toBe(old);
  await goal.focus(); await page.keyboard.press('Enter'); await expect(goal).toHaveClass(/selected/); await page.keyboard.press('ArrowLeft'); await expect.poll(() => goal.evaluate(e => (e as HTMLElement).style.transform)).not.toBe(old); const keyboard = await goal.evaluate(e => (e as HTMLElement).style.transform);
  await page.keyboard.press('Escape'); await expect(goal).not.toBeFocused(); await goal.focus(); await page.keyboard.press('ArrowLeft'); expect(await goal.evaluate(e => (e as HTMLElement).style.transform)).toBe(keyboard);
});

test('agent cards show provider and known active selection without unknown filler', async ({ page }) => {
  await openPreview(page); const card = page.locator('[data-flow-agent="child"]'); await expect(card).toContainText('claude'); await expect(card).not.toContainText(/unknown/i);
  const graph = snapshot(), updated = { ...graph.nodes[2], activeSelection: { providerId: 'claude', model: 'model-active', effort: 'high' }, selected: { providerId: 'claude', model: 'model-configured', effort: 'low' } };
  await emit(page, { type: 'agentGraph', baseRevision: graph.revision, revision: { epoch: graph.revision.epoch, seq: 2 }, upsert: { nodes: [updated], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(card).toContainText('model-active'); await expect(card).toContainText('high'); await expect(card).not.toContainText('model-configured');
  const fits = await card.evaluate(element => { const box = element.parentElement!.getBoundingClientRect(); return [...element.children].every(child => child.getBoundingClientRect().bottom <= box.bottom); }); expect(fits).toBeTruthy();
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: graph.revision.epoch, seq: 2 }, revision: { epoch: graph.revision.epoch, seq: 3 }, upsert: { nodes: [{ ...updated, activeSelection: { providerId: 'claude', model: 'unknown', effort: '' } }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(card).not.toContainText('model-active'); await expect(card).not.toContainText(/unknown/i);
});

test('legend Space preserves native activation', async ({ page }) => {
  await openPreview(page); const summary = page.getByText('Diagram legend', { exact: true });
  await summary.evaluate(element => { (element as HTMLElement & { clicks?: number }).clicks = 0; element.addEventListener('click', () => { (element as HTMLElement & { clicks: number }).clicks++; }); });
  await summary.focus(); await page.keyboard.press('Enter'); await expect(page.getByRole('region', { name: 'Diagram legend' })).toBeVisible();
  await page.keyboard.press('Space'); await expect(page.getByRole('region', { name: 'Diagram legend' })).toBeHidden();
  await page.keyboard.press('Space'); await expect(page.getByRole('region', { name: 'Diagram legend' })).toBeVisible();
  expect(await summary.evaluate(element => (element as HTMLElement & { clicks: number }).clicks)).toBe(3);
});

test('minimap content fits and is hit-testable in wide and narrow panels', async ({ page }) => {
  await openPreview(page);
  for (const width of [1024, 378]) {
    await page.setViewportSize({ width, height: 768 }); const map = page.locator('.react-flow__minimap'); await map.scrollIntoViewIfNeeded();
    const result = await map.evaluate(element => { const panel = element.getBoundingClientRect(), svg = element.querySelector('svg')!, rect = svg.getBoundingClientRect(); const nodes = [...svg.querySelectorAll('rect.react-flow__minimap-node')]; return { fits: rect.right <= panel.right && rect.bottom <= panel.bottom, count: nodes.length, covered: nodes.every(node => { const r = node.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2; return x >= rect.x && x <= rect.right && y >= rect.y && y <= rect.bottom && !!document.elementFromPoint(x, y)?.closest('.react-flow__minimap'); }) }; });
    expect(result.count).toBeGreaterThan(0); expect(result.fits).toBeTruthy(); expect(result.covered).toBeTruthy();
    const bounds = await map.boundingBox(), viewport = page.locator('.react-flow__viewport'), before = await viewport.getAttribute('style');
    await page.mouse.move(bounds!.x + 30, bounds!.y + 35); await page.mouse.down(); await page.mouse.move(bounds!.x + 50, bounds!.y + 45, { steps: 5 }); await page.mouse.up();
    await expect.poll(() => viewport.getAttribute('style')).not.toBe(before);
  }
});

test('explicit drag is scoped, restored and reset on a large graph', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  const graph = snapshot();
  graph.nodes = [node('codex:target', 'Target'), node('codex:neighbor', 'Neighbor'), node('codex:parent', 'Parent', 'coordinator')].map(item => ({ ...item, providerId: 'codex' }));
  graph.edges = [{ id: 'link', from: 'codex:parent', to: 'codex:target', kind: 'delegates' }];
  for (let i = 0; i < 205; i++) graph.nodes.push({ ...node(`codex:worker-${i}`, `Worker ${i}`), providerId: 'codex', goal: 'Other' });
  await setup(page); await page.goto('/?mock=1&view=agents&agentFlow=1');
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'getAgentGraph').length).toBeGreaterThan(0);
  await emit(page, { type: 'workspaceInfo', path: 'D:/inventory' });
  await sync(page, graph); await page.getByRole('button', { name: 'Diagram', exact: true }).click();
  await expect(page.locator('[data-flow-agent]')).toHaveCount(208, { timeout: 30000 });
  const target = page.locator('[data-flow-agent="codex:target"]'), frame = target.locator('..');
  await target.focus(); await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Focus selected' }).click();
  const original = await frame.getAttribute('style');
  const box = await target.boundingBox(); expect(box).toBeTruthy();
  await page.mouse.move(box!.x + 10, box!.y + 10); await page.mouse.down(); await page.mouse.move(box!.x - 20, box!.y + 10, { steps: 8 }); await page.mouse.up();
  await expect.poll(() => frame.getAttribute('style')).not.toBe(original);
  const moved = await frame.getAttribute('style');
  const records = await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('argus.agent-flow.positions')).map(key => ({ key, value: localStorage.getItem(key) })));
  expect(records).toHaveLength(1); expect(JSON.parse(records[0].value!)).toHaveLength(1);
  await page.getByRole('button', { name: 'Full overview', exact: true }).click(); await page.getByRole('button', { name: 'Diagram', exact: true }).click();
  await expect(page.locator('[data-flow-agent]')).toHaveCount(208, { timeout: 30000 });
  await expect(frame).toHaveAttribute('style', moved!);
  await emit(page, { type: 'workspaceInfo', path: 'D:/dispatch' });
  await expect(page.locator('[data-flow-agent]')).toHaveCount(208, { timeout: 30000 });
  await expect.poll(() => frame.getAttribute('style')).toBe(original);
  await page.getByRole('button', { name: 'Reset layout', exact: true }).click();
  expect(await page.evaluate(key => localStorage.getItem(key), records[0].key)).toBe(records[0].value);
  await emit(page, { type: 'workspaceInfo', path: 'D:/inventory' });
  await expect(page.locator('[data-flow-agent]')).toHaveCount(208, { timeout: 30000 });
  await expect(frame).toHaveAttribute('style', moved!);
  await page.getByRole('button', { name: 'Reset layout', exact: true }).click();
  await expect.poll(() => frame.getAttribute('style')).toBe(original);
  expect(await page.evaluate(key => localStorage.getItem(key), records[0].key)).toBeNull();
  await frame.focus(); await page.keyboard.press('Enter'); await expect(frame).toHaveClass(/selected/); await page.keyboard.press('ArrowLeft');
  await expect.poll(() => frame.getAttribute('style')).not.toBe(original);
  const keyboardPosition = await frame.evaluate(element => (element as HTMLElement).style.transform);
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), records[0].key)).not.toBeNull();
  await page.getByRole('button', { name: 'Full overview', exact: true }).click(); await page.getByRole('button', { name: 'Diagram', exact: true }).click();
  await expect.poll(() => frame.evaluate(element => (element as HTMLElement).style.transform)).toBe(keyboardPosition);
  await frame.focus(); await page.keyboard.press('Space'); await expect(frame).toHaveClass(/selected/); await page.keyboard.press('ArrowLeft');
  await expect.poll(() => frame.evaluate(element => (element as HTMLElement).style.transform)).not.toBe(keyboardPosition);
  await page.keyboard.press('Escape'); await expect(frame).not.toBeFocused(); await frame.focus();
  const afterEscape = await frame.evaluate(element => (element as HTMLElement).style.transform);
  await page.keyboard.press('ArrowLeft'); await expect(frame).not.toHaveClass(/selected/);
  expect(await frame.evaluate(element => (element as HTMLElement).style.transform)).toBe(afterEscape);
  await page.keyboard.press('Enter'); await page.keyboard.press('ArrowLeft');
  await expect.poll(() => frame.evaluate(element => (element as HTMLElement).style.transform)).not.toBe(afterEscape);
  await expect(page.locator('.react-flow__handle:visible')).toHaveCount(0);
});

test('preview shows status, directional traffic and accessible legend with reduced motion', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page); await page.goto('/?mock=1&view=agents&agentFlow=1');
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'getAgentGraph').length).toBeGreaterThan(0);
  const graph = snapshot(); graph.nodes = graph.nodes.map(item => ({ ...item, lastEventAt: Date.now() - 240000 })); graph.nodes[0].status = 'running';
  (graph.edges[0] as any).forward = { summary: 'Check stock', time: Date.now() - 1000, awaitingReply: true };
  (graph.edges[0] as any).reverse = { summary: 'Which aisle?', time: Date.now() - 2000, awaitingReply: true };
  for (let i = 0; i < 205; i++) graph.nodes.push({ ...node(`parity-${i}`, `Warehouse task ${i}`), lastEventAt: Date.now() - 60000 });
  await sync(page, graph); await page.getByRole('button', { name: 'Diagram', exact: true }).click();
  await expect(page.locator('[data-flow-agent]')).toHaveCount(208, { timeout: 30000 });
  await expect(page.locator('[data-flow-agent="parent"]')).toHaveAttribute('data-flow-status', 'running');
  await expect(page.locator('[data-flow-traffic="a-forward"]')).toHaveAttribute('data-waiting', 'true');
  await expect(page.locator('[data-flow-traffic="a-reverse"]')).toHaveAttribute('data-waiting', 'true');
  await expect(page.locator('[data-flow-traffic="a-forward"]')).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(await page.locator('[data-flow-traffic="a-forward"]').evaluate(element => getComputedStyle(element).animationName)).not.toBe('none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.react-flow__minimap')).toBeVisible();
  await page.getByText('Diagram legend', { exact: true }).focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Diagram legend' })).toContainText('Needs input');
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => { const colors = theme === 'light' ? ['#ffffff', '#24292d', '#f1f3f5', '#b00020'] : ['#1e1e1e', '#eeeeee', '#292929', '#f48771']; for (const [key, value] of Object.entries({ '--vscode-editor-background': colors[0], '--vscode-editor-foreground': colors[1], '--vscode-sideBar-background': colors[2], '--vscode-errorForeground': colors[3] })) document.documentElement.style.setProperty(key, value); }, theme);
    for (const direction of ['forward', 'reverse']) {
      const contrast = await page.locator(`[data-flow-traffic="a-${direction}"]`).evaluate(element => { const rgb = (color: string) => { const ctx = document.createElement('canvas').getContext('2d')!; ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); }; const lum = (color: string) => rgb(color).map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }).reduce((a, b, i) => a + b * [.2126, .7152, .0722][i], 0); const a = lum(getComputedStyle(element).stroke), b = lum(getComputedStyle(document.querySelector('[aria-label="Experimental agent flow"]')!).backgroundColor); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); });
      expect(contrast).toBeGreaterThanOrEqual(3);
    }
    if (process.env.ARGUS_DASHBOARD_CAPTURE) await page.screenshot({ path: `${process.env.ARGUS_DASHBOARD_CAPTURE}/flow-parity-${theme}.png` });
  }
  const prior = await page.locator('[data-flow-agent="parent"]').locator('..').getAttribute('style');
  await emit(page, { type: 'agentGraph', baseRevision: graph.revision, revision: { epoch: graph.revision.epoch, seq: 2 }, upsert: { nodes: [{ ...graph.nodes[0], status: 'error' }], edges: [{ ...graph.edges[0], forward: { summary: 'Old update', time: Date.now() - 30000, awaitingReply: false }, reverse: { summary: 'Awaiting reply', time: Date.now() - 30000, awaitingReply: true } }], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(page.locator('[data-flow-agent="parent"]')).toHaveAttribute('data-flow-status', 'error');
  expect(await page.locator('[data-flow-agent="parent"]').locator('..').getAttribute('style')).toBe(prior);
  await expect(page.locator('[data-flow-traffic="a-forward"]')).toHaveCount(0);
  await expect(page.locator('[data-flow-traffic="a-reverse"]')).toHaveAttribute('data-recent', 'false');
});

test('private flow preview lays out grouped agents and labelled links', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page);
  await page.goto('/?mock=1&view=agents&agentFlow=1');
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'getAgentGraph').length).toBeGreaterThan(0);
  const graph = snapshot();
  graph.nodes = graph.nodes.map(item => ({ ...item, lastEventAt: Date.now() - 240000 }));
  for (let i = 0; i < 205; i++) {
    graph.nodes.push({ ...node(`preview-${i}`, `Inventory task ${i}`), lastEventAt: Date.now() - (i + 1) * 60000, company: 'Harbor', goal: i < 103 ? 'Stock' : 'Shipping' });
    graph.edges.push({ id: `preview-link-${i}`, from: 'parent', to: `preview-${i}`, kind: 'delegates' });
  }
  await sync(page, graph);
  const start = Date.now();
  await page.getByRole('button', { name: 'Diagram', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Experimental agent flow' })).toBeVisible();
  await expect(page.locator('[data-flow-agent]')).toHaveCount(208, { timeout: 30000 });
  await expect(page.getByRole('region', { name: 'Experimental agent flow' }).getByText('Harbor', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Experimental agent flow' }).getByText('Stock', { exact: true })).toBeVisible();
  const agent = page.locator('[data-flow-agent="preview-0"]');
  const originalPosition = await agent.locator('..').getAttribute('style');
  await emit(page, { type: 'agentGraph', baseRevision: graph.revision, revision: { epoch: graph.revision.epoch, seq: 2 }, upsert: { nodes: [{ ...graph.nodes.find(item => item.id === 'preview-0')!, status: 'running' }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(agent).toContainText('Running');
  expect(await agent.locator('..').getAttribute('style')).toBe(originalPosition);
  const before = await agent.boundingBox();
  const added = { ...node('preview-extra', 'Extra inventory'), company: 'Harbor', goal: 'Stock' };
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: graph.revision.epoch, seq: 2 }, revision: { epoch: graph.revision.epoch, seq: 3 }, upsert: { nodes: [added], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(page.locator('[data-flow-agent="preview-extra"]')).toBeAttached();
  const afterAdd = await agent.boundingBox();
  expect([afterAdd?.x, afterAdd?.y]).toEqual([before?.x, before?.y]);
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: graph.revision.epoch, seq: 3 }, revision: { epoch: graph.revision.epoch, seq: 4 }, upsert: { nodes: [], edges: [], scopes: [] }, remove: { nodes: ['preview-extra'], edges: [], scopes: [] } });
  await expect(page.locator('[data-flow-agent="preview-extra"]')).toHaveCount(0);
  const afterRemove = await agent.boundingBox();
  expect([afterRemove?.x, afterRemove?.y]).toEqual([before?.x, before?.y]);
  const moved = { ...graph.nodes.find(item => item.id === 'preview-0')!, company: 'Elsewhere' };
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: graph.revision.epoch, seq: 4 }, revision: { epoch: graph.revision.epoch, seq: 5 }, upsert: { nodes: [moved], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(page.getByRole('alert')).toContainText('layout');
  await expect(agent).toBeVisible();
  await expect(agent.locator('..')).not.toHaveAttribute('tabindex', '0');
  await agent.dispatchEvent('pointerdown', { pointerType: 'touch', bubbles: true });
  await agent.dispatchEvent('pointerup', { pointerType: 'touch', bubbles: true });
  await expect(agent).toHaveAttribute('aria-disabled', 'true');
  await agent.dispatchEvent('click');
  await expect(page.getByRole('region', { name: 'Session details' })).toHaveCount(0);
  const reset = page.getByRole('button', { name: 'Reset layout' });
  await reset.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(agent).toBeVisible();
  await expect(agent).toHaveAttribute('aria-disabled', 'false');
  await agent.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Session details' })).toContainText('Inventory task 0');
  await page.getByRole('button', { name: 'Close details' }).click();
  console.log(`FLOW_RENDER_MS=${Date.now() - start}`);
  if (process.env.ARGUS_DASHBOARD_CAPTURE) await page.screenshot({ path: `${process.env.ARGUS_DASHBOARD_CAPTURE}/flow-preview.png` });
  await page.getByRole('searchbox', { name: 'Search title' }).fill('Stock worker');
  await expect(page.locator('[data-flow-agent]')).toHaveCount(3);
  await page.locator('.react-flow__controls-fitview').click();
  await expect(page.locator('.react-flow__edge-text').first()).toHaveText(/delegates|reviews|peer/);
  await expect(page.locator('.react-flow__handle:visible')).toHaveCount(0);
  await page.getByText(/Hidden relationships \(/).focus();
  await page.getByText(/Hidden relationships \(/).press('Enter');
  await expect(page.getByRole('button', { name: /Inspect hidden link Inventory coordinator to Inventory task 0/ })).toBeVisible();
  await page.getByRole('button', { name: /Inspect hidden link Inventory coordinator to Inventory task 0/ }).click();
  await expect(page.getByRole('region', { name: 'Link details' })).toBeVisible();
});

test('current session opens focused with a visible relationship', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page);
  await page.evaluate(() => history.replaceState({}, '', '/?mock=1&agentFlow=1'));
  const graph = snapshot();
  graph.nodes = graph.nodes.map(item => ({ ...item, lastEventAt: Date.now() - 240000 }));
  for (let i = 0; i < 205; i++) { graph.nodes.push({ ...node(`focus-${i}`, `Warehouse task ${i}`), status: i === 0 ? 'running' : i === 1 ? 'needs-input' : 'idle', lastEventAt: Date.now() - 60000 }); graph.edges.push({ id: `focus-link-${i}`, from: 'parent', to: `focus-${i}`, kind: 'delegates' }); }
  graph.edges.push({ id: 'reverse-peer', from: 'child', to: 'parent', kind: 'peer' });
  await sync(page, graph);
  await emit(page, { type: 'sessionId', id: 'child' });
  await page.evaluate(() => { const url = new URL(location.href); url.searchParams.set('agentFlow', '1'); history.replaceState({}, '', url); });
  await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  const target = page.locator('[data-flow-agent="child"]');
  await expect(target).toBeVisible();
  await expect(page.locator('.react-flow__edge-text').first()).toBeVisible();
  await expect(page.locator('[data-flow-agent]')).toHaveCount(3);
  await expect(page.getByText('205 sibling sessions (1 running, 1 needs input)', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Experimental agent flow' }).getByLabel('1 active, 2 needs input')).toHaveCount(2);
  const parentBox = await page.locator('[data-flow-agent="parent"]').boundingBox();
  const initialCanvas = await page.getByRole('region', { name: 'Experimental agent flow' }).boundingBox();
  expect(parentBox!.x).toBeGreaterThanOrEqual(initialCanvas!.x);
  expect(parentBox!.y).toBeGreaterThanOrEqual(initialCanvas!.y);
  expect(parentBox!.x + parentBox!.width).toBeLessThanOrEqual(initialCanvas!.x + initialCanvas!.width);
  expect(parentBox!.y + parentBox!.height).toBeLessThanOrEqual(initialCanvas!.y + initialCanvas!.height);
  const edges = page.locator('.react-flow__edge');
  const boxes = await edges.evaluateAll(items => items.filter(item => ['a', 'b', 'c', 'reverse-peer'].includes(JSON.parse(item.getAttribute('data-id') || '[]')[1])).map(item => { const box = item.querySelector('.react-flow__edge-text')!.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height }; }));
  expect(boxes).toHaveLength(4);
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(boxes[i].x + boxes[i].width <= boxes[j].x || boxes[j].x + boxes[j].width <= boxes[i].x || boxes[i].y + boxes[i].height <= boxes[j].y || boxes[j].y + boxes[j].height <= boxes[i].y).toBeTruthy();
  const backgroundBoxes = await edges.evaluateAll(items => items.filter(item => ['a', 'b', 'c', 'reverse-peer'].includes(JSON.parse(item.getAttribute('data-id') || '[]')[1])).map(item => { const box = item.querySelector('.react-flow__edge-textbg')!.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height }; }));
  expect(backgroundBoxes).toHaveLength(4);
  for (let i = 0; i < backgroundBoxes.length; i++) for (let j = i + 1; j < backgroundBoxes.length; j++) expect(backgroundBoxes[i].x + backgroundBoxes[i].width <= backgroundBoxes[j].x || backgroundBoxes[j].x + backgroundBoxes[j].width <= backgroundBoxes[i].x || backgroundBoxes[i].y + backgroundBoxes[i].height <= backgroundBoxes[j].y || backgroundBoxes[j].y + backgroundBoxes[j].height <= backgroundBoxes[i].y).toBeTruthy();
  const box = await target.boundingBox(), canvas = await page.getByRole('region', { name: 'Experimental agent flow' }).boundingBox();
  expect(Math.abs((box!.x + box!.width / 2) - (canvas!.x + canvas!.width / 2))).toBeLessThan(160);
  const focusButton = page.getByRole('button', { name: 'Focus selected' });
  await expect(focusButton).toBeDisabled();
  await target.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Session details' })).toContainText('Stock worker');
  await expect(focusButton).toBeEnabled();
  await page.locator('.react-flow__pane').dispatchEvent('pointerdown', { pointerType: 'touch', pointerId: 22, clientX: 700, clientY: 600, bubbles: true });
  await page.locator('.react-flow__pane').dispatchEvent('pointermove', { pointerType: 'touch', pointerId: 22, clientX: 850, clientY: 700, bubbles: true });
  await page.locator('.react-flow__pane').dispatchEvent('pointerup', { pointerType: 'touch', pointerId: 22, clientX: 850, clientY: 700, bubbles: true });
  const beforePan = await target.boundingBox();
  await page.mouse.move(900, 500); await page.mouse.down(); await page.mouse.move(740, 450, { steps: 5 }); await page.mouse.up();
  await expect.poll(async () => Math.abs((await target.boundingBox())!.x - beforePan!.x)).toBeGreaterThan(40);
  await focusButton.focus(); await page.keyboard.press('Enter');
  await expect.poll(async () => { const r = await target.boundingBox(), c = await page.getByRole('region', { name: 'Experimental agent flow' }).boundingBox(); return !!r && !!c && Math.abs((r.x + r.width / 2) - (c.x + c.width / 2)) < 160; }).toBe(true);
  if (process.env.ARGUS_DASHBOARD_CAPTURE) await page.screenshot({ path: `${process.env.ARGUS_DASHBOARD_CAPTURE}/flow-focused.png` });
  await page.getByText('205 sibling sessions (1 running, 1 needs input)', { exact: true }).click();
  await expect(page.getByRole('region', { name: 'Sibling sessions' }).getByRole('button')).toHaveCount(205);
  await expect(page.getByRole('button', { name: 'Focus sibling Warehouse task 0', exact: true })).toContainText('Running');
  await expect(page.getByRole('button', { name: 'Focus sibling Warehouse task 1', exact: true })).toContainText('Needs input');
  await page.getByRole('button', { name: 'Focus sibling Warehouse task 1', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Session details' })).toContainText('focus-1');
  await page.getByRole('button', { name: 'Open session', exact: true }).click();
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'resumeSession').at(-1)?.id).toBe('focus-1');
  await completeResume(page, 'focus-1');
  await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search title' }).fill('Warehouse task 0');
  await expect(page.getByRole('region', { name: 'Session details' })).toHaveCount(0);
  await expect(focusButton).toBeDisabled();
  await expect(page.locator('[data-flow-agent=\"focus-0\"]')).toBeAttached();
  await page.getByRole('searchbox', { name: 'Search title' }).clear();
  await page.getByRole('button', { name: 'Full overview' }).click();
  await expect(page.getByRole('region', { name: 'Experimental agent flow' })).toHaveCount(0);
});

test('keyboard focus survives capture-phase click suppression after pan', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { window.addEventListener('click', event => { if (event.detail === 0 && (event.target as HTMLElement)?.textContent === 'Focus selected') { event.preventDefault(); event.stopImmediatePropagation(); } }, true); const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page); await page.evaluate(() => history.replaceState({}, '', '/?mock=1&agentFlow=1'));
  const graph = snapshot(); for (let i = 0; i < 205; i++) { graph.nodes.push(node(`sibling-${i}`, `Warehouse task ${i}`)); graph.edges.push({ id: `sibling-link-${i}`, from: 'parent', to: `sibling-${i}`, kind: 'delegates' }); }
  await sync(page, graph); await emit(page, { type: 'sessionId', id: 'child' });
  await page.evaluate(() => { const url = new URL(location.href); url.searchParams.set('agentFlow', '1'); history.replaceState({}, '', url); });
  await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  const target = page.locator('[data-flow-agent="child"]'); await expect(target).toBeVisible();
  await target.focus(); await page.keyboard.press('Enter');
  const focus = page.getByRole('button', { name: 'Focus selected' }); await expect(focus).toBeEnabled();
  const before = await target.boundingBox(); await page.mouse.move(900, 500); await page.mouse.down(); await page.mouse.move(740, 450, { steps: 5 }); await page.mouse.up();
  await expect.poll(async () => Math.abs((await target.boundingBox())!.x - before!.x)).toBeGreaterThan(40);
  await focus.focus(); await page.keyboard.press('Enter');
  await expect.poll(async () => { const r = await target.boundingBox(), c = await page.getByRole('region', { name: 'Experimental agent flow' }).boundingBox(); return !!r && !!c && Math.abs(r.x + r.width / 2 - c.x - c.width / 2) < 10; }).toBe(true);
  await page.mouse.move(900, 500); await page.mouse.down(); await page.mouse.move(740, 450, { steps: 5 }); await page.mouse.up();
  await focus.focus(); await page.keyboard.press('Space');
  await expect.poll(async () => { const r = await target.boundingBox(), c = await page.getByRole('region', { name: 'Experimental agent flow' }).boundingBox(); return !!r && !!c && Math.abs(r.x + r.width / 2 - c.x - c.width / 2) < 10; }).toBe(true);
  await page.mouse.move(900, 500); await page.mouse.down(); await page.mouse.move(740, 450, { steps: 5 }); await page.mouse.up();
  await focus.click();
  await expect.poll(async () => { const r = await target.boundingBox(), c = await page.getByRole('region', { name: 'Experimental agent flow' }).boundingBox(); return !!r && !!c && Math.abs(r.x + r.width / 2 - c.x - c.width / 2) < 10; }).toBe(true);
});

test('focused edges initialize even when node resize notifications are missing', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const NativeObserver = window.ResizeObserver; window.ResizeObserver = class extends NativeObserver { constructor(callback: ResizeObserverCallback) { super((entries, observer) => { const remaining = entries.filter(entry => !entry.target.classList.contains('react-flow__node')); if (remaining.length) callback(remaining, observer); }); } }; const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page);
  await page.evaluate(() => history.replaceState({}, '', '/?mock=1&agentFlow=1'));
  const graph = snapshot();
  for (let i = 0; i < 205; i++) { graph.nodes.push(node(`blocked-${i}`, `Warehouse task ${i}`)); graph.edges.push({ id: `blocked-link-${i}`, from: 'parent', to: `blocked-${i}`, kind: 'delegates' }); }
  graph.edges.push({ id: 'reverse-peer', from: 'child', to: 'parent', kind: 'peer' });
  await sync(page, graph); await emit(page, { type: 'sessionId', id: 'child' });
  await page.evaluate(() => { const url = new URL(location.href); url.searchParams.set('agentFlow', '1'); history.replaceState({}, '', url); });
  await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  await expect(page.locator('[data-flow-agent]')).toHaveCount(3);
  await expect(page.locator('.react-flow__edge-text')).toHaveCount(4);
  await expect(page.getByText('205 sibling sessions (0 running, 0 needs input)', { exact: true })).toBeVisible();
  await emit(page, { type: 'agentGraph', baseRevision: graph.revision, revision: { epoch: graph.revision.epoch, seq: 2 }, upsert: { nodes: [{ ...graph.nodes.find(item => item.id === 'parent')!, status: 'running' }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(page.locator('[data-flow-agent="parent"]')).toContainText('Running');
  await expect(page.locator('.react-flow__edge-text')).toHaveCount(4);
  await page.waitForTimeout(1200);
  await expect(page.locator('.react-flow__edge-text')).toHaveCount(4);
});

test('explicit focus reveals the selected card in the browser viewport after scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin || page.url() === 'about:blank' ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => { const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event instanceof MessageEvent && event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); setInterval(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected: true } })), 100); });
  await setup(page); await page.goto('/?mock=1&view=agents&agentFlow=1');
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'getAgentGraph').length).toBeGreaterThan(0);
  const graph = snapshot(); for (let i = 0; i < 205; i++) graph.nodes.push(node(`focus-worker-${i}`, `Warehouse task ${i}`));
  await sync(page, graph); await page.getByRole('button', { name: 'Table', exact: true }).click();
  await page.getByRole('button', { name: 'Inspect Stock worker' }).click();
  const focus = page.getByRole('button', { name: 'Focus in diagram' }); await focus.scrollIntoViewIfNeeded(); await focus.click();
  const target = page.locator('[data-flow-agent="child"]'); await expect(target).toBeVisible();
  await expect.poll(async () => { const r = await target.boundingBox(); return !!r && r.y < 768 && r.y + r.height > 0 && r.x < 1024 && r.x + r.width > 0; }).toBe(true);
});

test.afterEach(async ({ page, context }, testInfo) => {
  const t0 = Date.now();
  const evalP = page.evaluate(() => ({ vis: document.visibilityState, focus: document.hasFocus(), active: document.activeElement?.tagName + '.' + (document.activeElement as HTMLElement)?.className })).catch(e => 'evalErr ' + String(e).slice(0, 80));
  const evalR = await Promise.race([evalP, new Promise(r => setTimeout(() => r('eval>3s'), 3000))]);
  const t1 = Date.now();
  let shot = 'ok'; try { await page.screenshot({ timeout: 5000, caret: 'initial' }); } catch (e) { shot = 'ERR ' + String(e).split('\n')[0].slice(0, 120); }
  console.log(`[AFTER] ${testInfo.title} evalMs=${t1 - t0} eval=${JSON.stringify(evalR)} shotMs=${Date.now() - t1} ${shot} pages=${context.pages().length}`);
});
