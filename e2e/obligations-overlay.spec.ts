import { expect, test, type Page } from '@playwright/test';
import type { HubCompanySummary, HubGoalObservation, HubObligationCard } from '../src/shared/workdayObligations';
import { emit, failBackendXhrInPage, node, requests, setup, snapshot, sync } from './fixtures/agent-graph-ui';

const company = 'inventory';
const task = {
  id: 'stock-audit', company, text: 'Confirm stock counts', kind: 'request', state: 'open', goalKeys: ['stock', 'reports', 'missing'],
  taskRef: { id: 'INV-12', url: 'https://tracker.example/issue/INV-12' },
};
const upcoming: HubObligationCard = {
  id: 'order-check', company, text: 'Check new orders', kind: 'promise', state: 'open', goalKeys: [],
};
const upcomingSecond = { ...upcoming, id: 'carrier-check', text: 'Check carrier schedule' };
const ready: HubCompanySummary = {
  company, status: 'ready', groups: { inProgress: [task], upcoming: [upcoming, upcomingSecond], truncated: false },
};
const layoutKey = 'argus.obligationLayout';

async function respond(page: Page, summaries: HubCompanySummary[], after = '') {
  await expect.poll(async () => (await requests(page)).filter(message =>
    message.type === 'getWorkdayObligations').at(-1)?.requestId ?? '').toMatch(/^workday-/);
  await expect.poll(async () => (await requests(page)).filter(message =>
    message.type === 'getWorkdayObligations').at(-1)?.requestId).not.toBe(after);
  const { requestId } = (await requests(page)).filter(message => message.type === 'getWorkdayObligations').at(-1);
  await emit(page, { type: 'workdayObligations', requestId, ok: true, summaries });
  return requestId as string;
}

async function showOverlay(page: Page) {
  const dashboard = page.getByRole('main', { name: 'Agent dashboard' });
  if (!await dashboard.isVisible()) await page.getByRole('button', { name: 'Agent dashboard', exact: true }).click();
  await dashboard.getByRole('button', { name: 'Obligations', exact: true }).click();
  return dashboard.getByRole('region', { name: 'Obligations' });
}

test('H2 distinguishes scoped Hub evidence from runtime and legacy display', async ({ page }) => {
  const outbound = await failBackendXhrInPage(page);
  await setup(page, { mockConnection: true });
  const graph = snapshot();
  const binding = { storeId: graph.storeId, storeRevision: graph.storeRevision, revision: 1, receipt: null };
  graph.scopes.push(...['reports', 'handoff', 'orders', 'catalog'].map(goal => ({ ...graph.scopes[0], goal })));
  await sync(page, graph);
  const overlay = await showOverlay(page);
  await expect.poll(async () => (await requests(page)).some(message => message.type === 'getWorkdayObligations')).toBe(true);
  const requestId = (await requests(page)).filter(message => message.type === 'getWorkdayObligations').at(-1).requestId;
  const observedAt = '2026-12-01T12:00:00.000Z';
  const match = { id: '000000000000000000000001', state: 'done', userOverride: true, tracker: null } as const;
  const evidence: HubGoalObservation[] = [
    { company, goal: 'stock', scope: binding, freshness: 'fresh', status: 'unique', complete: true, observedAt, matches: [match] },
    { company, goal: 'reports', scope: binding, freshness: 'stale', status: 'missing', complete: true, observedAt, matches: [] },
    { company, goal: 'handoff', scope: binding, freshness: 'fresh', status: 'missing', complete: true, observedAt, matches: [] },
    { company, goal: 'orders', scope: binding, freshness: 'fresh', status: 'ambiguous', complete: true, observedAt,
      matches: [match, { ...match, id: '000000000000000000000002' }] },
    { company, goal: 'catalog', scope: binding, freshness: 'unavailable' },
  ];
  await emit(page, { type: 'workdayObligations', requestId, ok: true, summaries: [ready], goalObservations: evidence });
  const reconciliation = overlay.getByRole('region', { name: 'Hub goal reconciliation' });
  await expect(reconciliation.getByText(/Hub work state: done.*owner override/).first()).toBeVisible();
  await expect(reconciliation.getByText('Previously missing from Hub')).toBeVisible();
  await expect(reconciliation.getByText('Missing from Hub', { exact: true })).toBeVisible();
  await expect(reconciliation.getByText('Ambiguous Hub links')).toBeVisible();
  await expect(reconciliation.getByText('Hub evidence unavailable')).toBeVisible();
  await expect(reconciliation.getByText(/Stale Hub evidence/)).toBeVisible();
  await overlay.getByRole('button', { name: 'Confirm stock counts', exact: true }).click();
  await expect(overlay.getByRole('list', { name: 'Linked sessions' }).getByRole('button', { name: /Stock worker/ })).toBeVisible();
  await expect(page.getByRole('main', { name: 'Agent dashboard' }).getByRole('button', { name: /1 needs input/ })).toBeVisible();
  expect(outbound).toEqual([]);
});

test('H2 revokes mounted evidence on owned scope changes and rejects late stale replies', async ({ page }) => {
  await failBackendXhrInPage(page);
  await setup(page, { mockConnection: true });
  const graph = snapshot();
  await sync(page, graph);
  const overlay = await showOverlay(page);
  let sequence = graph.revision.seq;
  let requestId = '';
  const send = async (freshness: 'fresh' | 'stale', storeRevision: number, scopeRevision: number, receipt: string | null = null) => {
    await expect.poll(async () => (await requests(page)).filter(message => message.type === 'getWorkdayObligations').at(-1)?.requestId ?? '').not.toBe(requestId);
    requestId = (await requests(page)).filter(message => message.type === 'getWorkdayObligations').at(-1).requestId;
    await emit(page, { type: 'workdayObligations', requestId, ok: true, summaries: [ready], goalObservations: [{
      company, goal: 'stock', scope: { storeId: graph.storeId, storeRevision, revision: scopeRevision, receipt },
      freshness, status: 'missing', observedAt: '2026-12-01T12:00:00.000Z', complete: true, matches: [],
    }] });
  };
  async function change(storeRevision: number, nextScope?: { revision: number; receipt: string | null }, storeId = graph.storeId) {
    const baseRevision = { ...graph.revision, seq: sequence++ };
    await emit(page, { type: 'agentGraph', baseRevision, revision: { ...graph.revision, seq: sequence }, storeId, storeRevision,
      upsert: { nodes: [], edges: [], scopes: nextScope ? [{ ...graph.scopes[0], ...nextScope }] : [] },
      remove: { nodes: [], edges: [], scopes: nextScope ? [] : [JSON.stringify([company, 'stock'])] },
    });
  }
  const region = overlay.getByRole('region', { name: 'Hub goal reconciliation' });
  await send('fresh', 1, 1);
  await expect(region.getByText('Missing from Hub', { exact: true })).toBeVisible();
  await change(2);
  await expect(region).toHaveCount(0);
  await change(3, { revision: 1, receipt: 'scope-replacement' });
  await overlay.getByRole('button', { name: 'Refresh obligations' }).click();
  await change(4, { revision: 2, receipt: 'scope-remap' });
  await send('stale', 3, 1, 'scope-replacement');
  // The legacy summary proves the late reply was consumed while its H2 evidence stays hidden.
  await expect(overlay.getByRole('button', { name: 'Confirm stock counts' })).toBeVisible();
  await expect(region).toHaveCount(0);
  await overlay.getByRole('button', { name: 'Refresh obligations' }).click();
  await send('fresh', 4, 2, 'scope-remap');
  await expect(region).toBeVisible();
  await change(4, { revision: 2, receipt: 'scope-remap' }, 'different-store');
  await expect(region).toHaveCount(0);
});

test('hub groups, task reference, and company-goal Work and Review sessions render in the dashboard', async ({ page }) => {
  await setup(page);
  const graph = snapshot();
  graph.nodes.push(
    { ...node('reports-review', 'Reports check', 'review'), goal: 'reports' },
    { ...node('registered-review', 'Registered review', 'review'), goal: 'initial-scope' },
    { ...node('foreign-review', 'Dispatch review', 'review'), company: 'dispatch' },
  );
  Object.assign(graph.scopes[0].data.workers, { review: { sessionId: 'registered-review' } });
  await sync(page, graph);
  const overlay = await showOverlay(page);
  await respond(page, [ready]);
  const inProgress = overlay.getByRole('region', { name: 'In progress' });
  await expect(inProgress).toContainText('inventory · request · open');
  await expect(inProgress.getByRole('link', { name: task.taskRef.id })).toHaveAttribute('href', task.taskRef.url);
  await expect(overlay.getByRole('region', { name: 'Upcoming' })).toContainText(upcoming.text);
  const title = inProgress.getByRole('button', { name: task.text, exact: true });
  await title.focus();
  await page.keyboard.press('Enter');
  await expect(inProgress.getByRole('list', { name: 'Linked sessions' }).getByRole('button')).toHaveText([
    'Work · Stock worker', 'Review · Reports check', 'Review · Registered review',
  ]);
  const dashboard = page.getByRole('main', { name: 'Agent dashboard' });
  await dashboard.getByLabel('Filters', { exact: true }).click();
  await dashboard.getByRole('combobox', { name: 'Company', exact: true }).selectOption('dispatch');
  await expect(overlay).toContainText('No hub summary for this company.');
  await dashboard.getByRole('combobox', { name: 'Company', exact: true }).selectOption('');
  await title.click();
  await inProgress.getByRole('button', { name: 'Review · Reports check' }).click();
  expect((await requests(page)).find(message => message.type === 'resumeSession')?.id).toBe('reports-review');
  await expect(dashboard).toHaveCount(0);
});

test('company root navigation requires a unique live supervisory root', async ({ page }) => {
  await setup(page);
  const graph = snapshot();
  await sync(page, graph);
  const overlay = await showOverlay(page);
  await respond(page, [ready]);
  const region = overlay.getByRole('region', { name: company, exact: true });
  const root = node('supervisor', 'Inventory lead', 'super');
  const other = node('second-supervisor', 'Inventory alternate', 'super');
  let revision = graph.revision;
  const update = async (nodes: ReturnType<typeof node>[], remove: string[], edges: typeof graph.edges = []) => {
    const next = { ...revision, seq: revision.seq + 1 };
    await emit(page, { type: 'agentGraph', baseRevision: revision, revision: next,
      upsert: { nodes, edges, scopes: [] }, remove: { nodes: remove, edges: [], scopes: [] } });
    revision = next;
  };
  await expect(region).toContainText(task.text);
  await expect(region.getByRole('button', { name: /Inventory (lead|alternate)/ })).toHaveCount(0);
  await expect(region.getByText('provisional, untrusted', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await update([root, other], []);
  await expect(page.getByRole('table')).toContainText(other.title);
  await expect(region.getByRole('button', { name: /Inventory (lead|alternate)/ })).toHaveCount(0);
  await expect(region.getByText('provisional, untrusted', { exact: false })).toHaveCount(0);
  await expect(region).toContainText(task.text);
  const ordinary = { ...other, title: 'Receiving coordinator', ordinarySuper: true };
  await update([ordinary], [root.id]);
  await expect(page.getByRole('table')).toContainText(ordinary.title);
  await expect(region.getByRole('button', { name: /Receiving coordinator/ })).toHaveCount(0);
  await update([root], []);
  await expect(region.getByRole('button', { name: /Inventory lead/ })).toBeVisible();
  await update([], [other.id], [{ id: 'super-edge', from: 'parent', to: root.id, kind: 'delegates' }]);
  await expect(page.getByRole('table')).not.toContainText(other.title);
  await expect(region.getByRole('button', { name: root.title })).toHaveCount(0);
  const next = { ...revision, seq: revision.seq + 1 };
  await emit(page, { type: 'agentGraph', baseRevision: revision, revision: next,
    upsert: { nodes: [], edges: [], scopes: [] }, remove: { nodes: [], edges: ['super-edge'], scopes: [] } });
  const rootButton = region.getByRole('button', { name: `${root.title} (provisional, untrusted)`, exact: true });
  await expect(rootButton).toBeVisible();
  await expect(rootButton).toHaveAccessibleDescription('Unverified supervisory root. Operator enrollment is pending.');
  await rootButton.click();
  expect((await requests(page)).find(message => message.type === 'resumeSession')?.id).toBe(root.id);
});

test('drag ordering survives reload with fresh cards, and offline retry leaves agent views usable', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 900, height: 850 });
  await setup(page);
  await sync(page);
  let overlay = await showOverlay(page);
  await respond(page, [ready]);
  let group = overlay.getByRole('region', { name: 'Upcoming' });
  const handle = group.getByRole('button', { name: `Move ${upcomingSecond.text}` });
  await expect(handle).toBeVisible();
  const start = (await handle.boundingBox())!;
  const end = (await group.getByRole('button', { name: upcoming.text, exact: true }).boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 5 });
  await page.mouse.up();
  const items = () => group.locator('[data-obligation-card]');
  await expect(items().first()).toContainText(upcomingSecond.text);
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '{}'), layoutKey)).toEqual({
    'inventory:upcoming': [upcomingSecond.id, upcoming.id],
  });

  await page.reload();
  await expect.poll(async () => (await requests(page)).some(message => message.type === 'getAgentGraph')).toBe(true);
  await sync(page);
  overlay = await showOverlay(page);
  const requestId = await respond(page, [{ ...ready, groups: {
    ...ready.groups, upcoming: [upcoming, { ...upcomingSecond, text: 'Confirm updated carrier schedule' }],
  } }]);
  group = overlay.getByRole('region', { name: 'Upcoming' });
  await expect(items().first()).toContainText('Confirm updated carrier schedule');
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  const keyboardHandle = group.getByRole('button', { name: 'Move Confirm updated carrier schedule' });
  await keyboardHandle.focus();
  await keyboardHandle.press('ArrowDown');
  await expect(items().last()).toContainText('Confirm updated carrier schedule');
  await overlay.getByRole('button', { name: 'Refresh obligations' }).click();
  const offlineRequest = await respond(page, [{ company, status: 'offline' }], requestId);
  await expect(overlay).toContainText('Hub offline');
  await expect(overlay).not.toContainText(task.text);
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Agent sessions' })).toBeVisible();
  await overlay.getByRole('button', { name: 'Retry obligations' }).click();
  await respond(page, [ready], offlineRequest);
  await expect(overlay).toContainText(task.text);
  expect(errors).toEqual([]);
});
