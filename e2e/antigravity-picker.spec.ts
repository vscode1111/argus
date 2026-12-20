import { test, expect } from '@playwright/test';
import { waitForApp } from './helpers';

test('antigravity provider renders icon, models, and independent permission mode', async ({ page, context }) => {
  await waitForApp(page);
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'providerSelection', providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false },
    }));
  });

  const modelButton = page.locator('.topRightActions').getByRole('button', { name: 'Choose provider and model' });
  await expect(modelButton).toBeVisible();
  await expect(modelButton).toHaveText('gemini-4-neon-high');

  const permissions = page.getByRole('button', { name: 'Antigravity permissions' });
  await expect(permissions).toHaveText('Full');
  await permissions.click();

  const menu = page.getByRole('listbox', { name: 'Antigravity permissions' });
  await expect(menu).toBeVisible();
  await menu.getByRole('option', { name: /Plan/ }).click();
  await expect(permissions).toHaveText('Plan');

  // Switching to codex keeps codex permission independent
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'providerSelection', providerId: 'codex', model: 'gpt-6-luna', effort: '', thinking: true },
    }));
  });
  await expect(page.getByRole('button', { name: 'Codex permissions' })).toHaveText('Full');

  const next = await context.newPage();
  await waitForApp(next);
  await next.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'providerSelection', providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false },
    }));
  });
  await expect(next.getByRole('button', { name: 'Antigravity permissions' })).toHaveText('Plan');
  await next.close();
});
