import { expect, test, type Page } from '@playwright/test';
import { waitForApp } from './helpers';

// A managed worker's commands reach a panel that is not the approval host as summaries without text or output
// (managedApproval.ts, summarizeCommandTool). They used to render as rows of bare shell icons.

const hidden = (id: string, extra: object = {}) => ({
  type: 'tool', call: { id, kind: 'command', name: 'commandExecution', input: {}, exitCode: 0, outcome: 'success', ...extra },
});

const load = (page: Page, blocks: object[], id = 'reply') => page.evaluate(([blocks, id]) => {
  window.dispatchEvent(new MessageEvent('message', { data: {
    type: 'sessionLoaded', id: 'hidden-session', before: 0,
    messages: [{ id, role: 'assistant', content: '', outcome: 'success', blocks }],
  } }));
}, [blocks, id] as const);

test('a run of hidden commands is one labelled row and a failed one keeps its own row', async ({ page }) => {
  await waitForApp(page);
  await load(page, [
    hidden('c1'), hidden('c2'), hidden('c3'),
    hidden('c4', { exitCode: 2, outcome: 'failure' }),
    hidden('c5'),
  ]);
  await expect(page.getByText('Commands', { exact: true })).toHaveCount(1);
  await expect(page.getByText('×3', { exact: true })).toBeVisible();
  await expect(page.getByText('hidden for a managed worker, exit 2', { exact: true })).toBeVisible();
  await expect(page.getByText('Command', { exact: true })).toHaveCount(2);
  await expect(page.locator('[class*="_toolCall_"][class*="_error_"]')).toHaveCount(1);
});

test('hidden commands split into history segments still form one row', async ({ page }) => {
  await waitForApp(page);
  await page.evaluate(() => {
    const messages = [0, 1, 2, 3].map(index => ({
      id: `reply:block:${index}`, role: 'assistant', content: '', outcome: index === 3 ? 'success' : undefined,
      blocks: [{ type: 'tool', call: { id: `c${index}`, kind: 'command', name: 'commandExecution', input: {}, exitCode: 0, outcome: 'success' } }],
    }));
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'sessionLoaded', id: 'hidden-session', before: 0, messages } }));
  });
  await expect(page.getByText('Commands', { exact: true })).toHaveCount(1);
  await expect(page.getByText('×4', { exact: true })).toBeVisible();
});

test('a visible command and a subagent activity keep their own text', async ({ page }) => {
  await waitForApp(page);
  await load(page, [
    { type: 'tool', call: { id: 'v1', kind: 'command', name: 'commandExecution', input: { command: 'git status' }, result: 'clean', exitCode: 0, outcome: 'success' } },
    { type: 'tool', call: { id: 's1', kind: 'subAgentActivity', name: 'subAgentActivity', input: { agentThreadId: '01a2b6ea', agentPath: '/root/inventory_1', activity: 'started' }, result: 'started' } },
  ]);
  await expect(page.getByRole('img', { name: 'Git' })).toBeVisible();
  await expect(page.getByText('hidden for a managed worker')).toHaveCount(0);
  await expect(page.getByText('Subagent', { exact: true })).toBeVisible();
  await expect(page.getByText('started /root/inventory_1', { exact: true })).toBeVisible();
  await expect(page.getByText('subAgentActivity', { exact: true })).toHaveCount(0);
});

test('a hidden command still running pulses until the turn ends', async ({ page }) => {
  await waitForApp(page);
  await page.evaluate(() => {
    const emit = (data: object) => window.dispatchEvent(new MessageEvent('message', { data }));
    emit({ type: 'thinking_start' });
    emit({ type: 'tool_start', call: { id: 'live-1', kind: 'command', name: 'commandExecution', input: {}, exitCode: null, outcome: 'unknown' } });
  });
  const name = page.getByText('Command', { exact: true });
  await expect(name).toHaveClass(/_toolNamePending_/);
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'tool_end',
    call: { id: 'live-1', kind: 'command', name: 'commandExecution', input: {}, exitCode: 0, outcome: 'success' } } })));
  await expect(name).not.toHaveClass(/_toolNamePending_/);
});
