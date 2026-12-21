import { test, expect } from '@playwright/test';
import { waitForApp } from './helpers';

test('a saved Plan preserves the draft until the user chooses a permission mode', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('argus.antigravityPermissionMode', 'plan'));
  await waitForApp(page);
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', {
    data: { type: 'providerSelection', providerId: 'antigravity', model: '', effort: '', thinking: false },
  })));
  const permissions = page.getByRole('button', { name: 'Antigravity permissions' });
  const composer = page.getByPlaceholder('Ask Argus');
  await expect(permissions).toHaveText('Plan unavailable');
  await composer.fill('Preserve the planning draft');
  await page.locator('input[type=file]').setInputFiles({
    name: 'draft.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG2kAAAAASUVORK5CYII=', 'base64'),
  });
  await expect(page.getByRole('button', { name: 'Remove attachment 1' })).toBeVisible();
  await composer.press('Enter');
  await expect(composer).toHaveValue('Preserve the planning draft');
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await permissions.click();
  await page.getByRole('option', { name: /Edit/ }).click();
  await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
  await expect(composer).toHaveValue('Preserve the planning draft');
  await expect(page.getByRole('button', { name: 'Remove attachment 1' })).toBeVisible();
});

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
  await expect(menu.getByRole('option', { name: /Plan/ })).toHaveCount(0);
  await menu.getByRole('option', { name: /Edit/ }).click();
  await expect(permissions).toHaveText('Edit');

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
  await expect(next.getByRole('button', { name: 'Antigravity permissions' })).toHaveText('Edit');
  await next.close();
});
