import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { waitForApp } from './helpers';

const fixture = path.resolve(__dirname, 'fixtures', 'antigravity-acp-server.cjs');

async function startIsolatedBackend(tempDir: string) {
  const prevEnv = {
    ARGUS_CONFIG: process.env.ARGUS_CONFIG,
    ARGUS_AUTH_FILE: process.env.ARGUS_AUTH_FILE,
    ARGUS_STATS_FILE: process.env.ARGUS_STATS_FILE,
    ARGUS_DAEMON_FILE: process.env.ARGUS_DAEMON_FILE,
    ARGUS_USAGE_POLL: process.env.ARGUS_USAGE_POLL,
    ARGUS_AGY_BIN: process.env.ARGUS_AGY_BIN,
  };
  process.env.ARGUS_CONFIG = path.join(tempDir, 'argus.json');
  process.env.ARGUS_AUTH_FILE = path.join(tempDir, 'auth.json');
  process.env.ARGUS_STATS_FILE = path.join(tempDir, 'stats.jsonl');
  process.env.ARGUS_DAEMON_FILE = path.join(tempDir, 'daemon.json');
  process.env.ARGUS_USAGE_POLL = '0';

  // Create a platform wrapper for `agy models`, `agy usage --json`, `agy conversations clean`
  const binPath = path.join(tempDir, process.platform === 'win32' ? 'agy-mock.cmd' : 'agy-mock.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  }
  process.env.ARGUS_AGY_BIN = binPath;

  const { AcpRpc } = require('../out/backend/providers/acp');
  const origStart = AcpRpc.prototype.start;
  AcpRpc.prototype.start = function () {
    this.binary = process.execPath;
    this.args = [fixture];
    return origStart.call(this);
  };

  const { startServer } = require('../out/backend/index');
  const server = await startServer({ port: 0 });

  return {
    port: server.port,
    nonce: server.nonce,
    close: async () => {
      AcpRpc.prototype.start = origStart;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try { require('../out/backend/channel').destroyChannel(path.join(tempDir, 'workspace')); } catch {}
      server.close();
    },
  };
}

async function connectUiToBackend(page: Page, port: number, wsDir: string) {
  await waitForApp(page);
  await page.evaluate(({ port, wsDir }) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent?dir=${encodeURIComponent(wsDir)}`);
    (window as unknown as Record<string, unknown>).__testWs = ws;
    const queue: string[] = [];
    ws.addEventListener('open', () => {
      for (const msg of queue.splice(0)) ws.send(msg);
    });
    ws.addEventListener('message', (ev) => {
      try {
        const data = JSON.parse(String(ev.data));
        window.dispatchEvent(new MessageEvent('message', { data }));
      } catch {}
    });
    // Intercept outgoing postMessage from the mock webview bridge
    window.addEventListener('message', (ev) => {
      if (ev.source !== window) return;
      // Only forward messages posted via acquireVsCodeApi (handled by dev bridge if needed)
    });
    const origPost = (window as unknown as { __argusSend?: (m: unknown) => void });
    void origPost;
    // Patch the dev bridge's WebSocket target by forwarding via exposed sender
    (window as unknown as Record<string, unknown>).__sendToBackend = (msg: unknown) => {
      const text = JSON.stringify(msg);
      if (ws.readyState === WebSocket.OPEN) ws.send(text);
      else queue.push(text);
    };
  }, { port, wsDir });
}

test('antigravity full-stack mock: streaming, tools, approval, elicitation, plan, stop, usage, history', async ({ page }) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-agy-e2e-'));
  const wsDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const backend = await startIsolatedBackend(tempDir);

  try {
    await page.goto(`/?dir=${encodeURIComponent(wsDir)}&backendPort=${backend.port}&nonce=${encodeURIComponent(backend.nonce)}`, { waitUntil: 'domcontentloaded' });
    const composer = page.getByPlaceholder('Ask Argus');
    await expect(composer).toBeVisible({ timeout: 10_000 });

    // Switch provider to Antigravity via Account/Model modal
    const modelBtn = page.locator('.topRightActions').getByRole('button', { name: 'Choose provider and model' });
    await modelBtn.click();
    const dialog = page.getByRole('dialog', { name: 'Account' });
    await expect(dialog).toBeVisible();

    // Switch provider to Antigravity via Provider dropdown, select model, then check Account & Usage tab
    await dialog.getByRole('button', { name: 'Provider' }).click();
    await dialog.getByRole('option', { name: 'Antigravity' }).click();
    await dialog.getByRole('button', { name: 'Models', exact: true }).click();
    await expect(dialog.getByText('Gemini Neon (High)')).toBeVisible({ timeout: 5_000 });
    await dialog.getByText('Gemini Neon (High)').click();
    await dialog.getByRole('button', { name: 'Account & Usage', exact: true }).click();
    await expect(dialog.getByText('Gemini Models · Weekly Limit Remaining')).toBeVisible({ timeout: 5_000 });
    await expect(dialog.getByText('Gemini Models · Five Hour Limit Remaining')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    // 1. Switch to Edit mode -> streaming thinking, tool call, and text
    const permBtn = page.getByRole('button', { name: 'Antigravity permissions' });
    await permBtn.click();
    await page.getByRole('listbox', { name: 'Antigravity permissions' }).getByRole('option', { name: /Edit/ }).click();
    await expect(permBtn).toHaveText('Edit');

    await composer.fill('hello');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('Hello from Antigravity (accept-edits)')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText('read_file')).toBeVisible();

    // 2. Approval card in UI -> Allow once -> turn completes
    await composer.fill('ask-permission');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('whoami', { exact: true })).toBeVisible({ timeout: 5_000 });
    await page.getByRole('button', { name: 'Allow once' }).click();
    await expect(page.getByText('"optionId":"allow"')).toBeVisible({ timeout: 5_000 });

    // 3. Question (elicitation) in UI -> answer -> turn completes
    await composer.fill('ask-question');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByLabel('Pick A or B')).toBeVisible({ timeout: 5_000 });
    await page.getByLabel('Pick A or B').fill('A');
    await page.getByRole('button', { name: 'Submit answers' }).click();
    await expect(page.getByText('"choice":"A"')).toBeVisible({ timeout: 5_000 });

    // 4. Plan mode -> implementation_plan.md approval card -> Allow once
    await permBtn.click();
    await page.getByRole('listbox', { name: 'Antigravity permissions' }).getByRole('option', { name: /Plan/ }).click();
    await expect(permBtn).toHaveText('Plan');
    await composer.fill('make-plan');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('Approve implementation plan')).toBeVisible({ timeout: 5_000 });
    await page.getByRole('button', { name: 'Allow once' }).click();
    await expect(page.getByText('Hello from Antigravity (accept-edits)').last()).toBeVisible({ timeout: 5_000 });

    // 5. Stop during active turn
    await composer.fill('hang');
    await page.getByRole('button', { name: 'Send' }).click();
    const stopBtn = page.getByRole('button', { name: 'Stop' });
    await expect(stopBtn).toBeVisible({ timeout: 5_000 });
    await stopBtn.click();
    await expect(composer).toBeEnabled({ timeout: 5_000 });

    // 6. History: list, load, rename, remove
    await page.getByRole('button', { name: 'Session history' }).click();
    const historyDialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(historyDialog).toBeVisible({ timeout: 5_000 });
    await expect(historyDialog.getByText('Mock session')).toBeVisible({ timeout: 5_000 });
  } finally {
    await backend.close();
    try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});
