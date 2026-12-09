import { test, expect } from '@playwright/test';
import { emit, setup, sync, snapshot, requests } from './fixtures/agent-graph-ui';

test('company goals header counts listed keys, active goals and unique bound sessions', async ({ page }) => {
  await setup(page);
  const graph = snapshot();
  const first = graph.scopes[0];
  graph.scopes.push({ ...first, goal: 'stock-retry', data: { ...first.data, goal: { ...first.data.goal, status: 'done' } } });
  first.data.workers = { ...first.data.workers };
  Object.assign(first.data.workers, {
    review: { ...first.data.workers.work, sessionId: 'reviewer', title: 'Stock review', role: 'review' },
    pending: { ...first.data.workers.work, sessionId: null, title: 'Pending review', role: 'review' },
  });
  await sync(page, graph);
  await page.getByRole('button', { name: 'Company goals' }).click();
  const dialog = page.getByRole('dialog', { name: 'Company goals' });
  const header = dialog.locator('[data-dialog-drag-handle]');
  const count = header.getByRole('status');
  await expect(dialog.getByRole('region', { name: 'inventory: Inventory delivery' })).toHaveCount(2);
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    await expect(count).toHaveText('2 goals · 1 active · 4 sessions');
    const refresh = header.getByRole('button', { name: 'Refresh goals' });
    expect((await count.boundingBox())!.x + (await count.boundingBox())!.width).toBeLessThan((await refresh.boundingBox())!.x);
    await expect(header.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
  }
  await emit(page, { type: 'agentGraph', baseRevision: graph.revision, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [JSON.stringify(['inventory', 'stock'])] } });
  await expect(count).toHaveText('1 goal · 0 active · 3 sessions');
});

test('company goals retain worker opening and pending-worker state on a narrow viewport', async ({ page }) => {
  await setup(page);
  const data = snapshot();
  Object.assign(data.scopes[0].data.workers, { pending: { title: 'Order worker', sessionId: null, workspace: 'D:/inventory', role: 'review' } });
  await sync(page, data); await page.setViewportSize({ width: 375, height: 700 });
  await page.getByRole('button', { name: 'Company goals' }).click();
  const dialog = page.getByRole('dialog', { name: 'Company goals' });
  await expect(dialog.getByRole('button', { name: /Stock worker/ })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: /Order worker/ })).toBeDisabled();
  await dialog.getByRole('button', { name: /Stock worker/ }).click();
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'resumeSession').at(-1)?.id).toBe('child');
  await expect(dialog).toBeHidden();
});

test('super registration preserves the goal coordinator link and session count', async ({ page }) => {
  await setup(page);
  const graph = snapshot();
  await sync(page, graph);
  await page.getByRole('button', { name: 'Company goals' }).click();
  const dialog = page.getByRole('dialog', { name: 'Company goals' });
  const coordinator = dialog.getByRole('button', { name: /Inventory coordinator/ });
  await expect(coordinator).toBeVisible();
  await expect(dialog.getByRole('status')).toHaveText('1 goal · 1 active · 3 sessions');
  await emit(page, { type: 'agentGraph', baseRevision: graph.revision, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [{ ...graph.nodes[0], role: 'super', title: 'Inventory supervisor' }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  const promoted = dialog.getByRole('button', { name: /Inventory supervisor/ });
  await expect(promoted).toBeVisible();
  await expect(dialog.getByRole('status')).toHaveText('1 goal · 1 active · 3 sessions');
  await promoted.click();
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'resumeSession').at(-1)?.id).toBe(graph.nodes[0].id);
});
