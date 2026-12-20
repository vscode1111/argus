import { test, expect } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

test('antigravity live integration: session create, reply, approval, and clean exit', async ({ page }) => {
  test.setTimeout(90_000);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-agy-live-'));
  const wsDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  const prevEnv = {
    ARGUS_CONFIG: process.env.ARGUS_CONFIG,
    ARGUS_AUTH_FILE: process.env.ARGUS_AUTH_FILE,
    ARGUS_STATS_FILE: process.env.ARGUS_STATS_FILE,
    ARGUS_DAEMON_FILE: process.env.ARGUS_DAEMON_FILE,
    ARGUS_USAGE_POLL: process.env.ARGUS_USAGE_POLL,
  };
  process.env.ARGUS_CONFIG = path.join(tempDir, 'argus.json');
  process.env.ARGUS_AUTH_FILE = path.join(tempDir, 'auth.json');
  process.env.ARGUS_STATS_FILE = path.join(tempDir, 'stats.jsonl');
  process.env.ARGUS_DAEMON_FILE = path.join(tempDir, 'daemon.json');
  process.env.ARGUS_USAGE_POLL = '0';

  const { startServer } = require('../out/backend/index');
  const { resolveAntigravityBinary } = require('../out/backend/providers/executable');
  const server = await startServer({ port: 0 });
  const createdSessionIds: string[] = [];

  try {
    await page.goto(`/?dir=${encodeURIComponent(wsDir)}&backendPort=${server.port}&nonce=${encodeURIComponent(server.nonce)}`, { waitUntil: 'domcontentloaded' });
    const composer = page.getByPlaceholder('Ask Argus');
    await expect(composer).toBeVisible({ timeout: 10_000 });

    // Switch to Antigravity + Gemini Hydrogen (Low)
    await page.locator('.topRightActions').getByRole('button', { name: 'Choose provider and model' }).click();
    const dialog = page.getByRole('dialog', { name: 'Account' });
    await dialog.getByRole('button', { name: 'Provider' }).click();
    await dialog.getByRole('option', { name: 'Antigravity' }).click();
    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await expect(dialog.getByText('Gemini Hydrogen (Low)')).toBeVisible({ timeout: 25_000 });
    await dialog.getByText('Gemini Hydrogen (Low)').click();
    await dialog.getByRole('button', { name: 'Close' }).click();

    // Switch to Edit mode so terminal commands require permission
    const permBtn = page.getByRole('button', { name: 'Antigravity permissions' });
    await permBtn.click();
    await page.getByRole('listbox', { name: 'Antigravity permissions' }).getByRole('option', { name: /Edit/ }).click();

    // 1. Live reply
    await composer.fill('Reply with just the word OK.');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('OK', { exact: true }).last()).toBeVisible({ timeout: 30_000 });

    // Capture session id from URL for cleanup
    const urlSession = new URL(page.url()).searchParams.get('session');
    if (urlSession?.startsWith('antigravity:')) createdSessionIds.push(urlSession.slice('antigravity:'.length));
    expect(urlSession).toMatch(/^antigravity:/);

    // 2. Live permission request -> Decline -> turn finishes cleanly
    await composer.fill('Run `whoami` using your terminal tool.');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByRole('button', { name: 'Decline' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Decline' }).click();
    await expect(page.getByRole('button', { name: 'Decline' })).toHaveCount(0, { timeout: 15_000 });
    await expect(composer).toBeEnabled({ timeout: 20_000 });
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { require('../out/backend/channel').destroyChannel(wsDir); } catch {}
    server.close();
    const bin = resolveAntigravityBinary();
    for (const sid of createdSessionIds) {
      try { execFileSync(bin, ['conversations', 'clean', '-y', sid], { windowsHide: true, timeout: 10_000 }); } catch {}
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});
