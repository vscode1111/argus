import { test, expect } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

test.skip(process.env.ARGUS_AGY_LIVE_TEST !== '1', 'Live Antigravity tests require explicit opt-in');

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

  require('./fixtures/runtime-home.cjs')(tempDir, { pinAgy: false });
  const { startServer } = require('../out/backend/index');
  const { resolveAntigravityBinary } = require('../out/backend/providers/executable');
  const server = await startServer({ port: 0 });
  const createdSessionIds = new Set<string>();
  const processIds = new Set<number>();
  const { retireAndClean, trackFixtureServer } = require('./fixtures/antigravity-retirement.cjs');
  const closeServer = trackFixtureServer(server);
  const { removeFixtures } = require('./fixtures/remove-fixtures.cjs');
  const terminalSessions: string[] = [];
  const bin = resolveAntigravityBinary();
  const cp = require('node:child_process');
  const originalSpawn = cp.spawn;
  cp.spawn = (binary: string, args: string[], options: { cwd?: string }) => {
    const child = originalSpawn(binary, args, options);
    if (binary === bin && args[0] === 'acp' && options.cwd === wsDir && child.pid) processIds.add(child.pid);
    return child;
  };
  const channel = require('../out/backend/channel');
  page.on('websocket', socket => {
    const url = new URL(socket.url());
    if (url.pathname !== '/agent') return;
    let attached = url.searchParams.get('session');
    socket.on('framereceived', event => {
      try {
        const frame = JSON.parse(String(event.payload));
        const id = frame.type === 'sessionId' && typeof frame.id === 'string' ? frame.id : '';
        if (/^antigravity:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
          attached = id;
          createdSessionIds.add(id.slice('antigravity:'.length));
        }
        if (frame.type === 'done' && !frame.interrupted && attached) terminalSessions.push(attached);
      } catch { /* Non-JSON frames cannot identify a created session. */ }
    });
  });
  let failure: unknown;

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
    await expect.poll(() => createdSessionIds.size, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => processIds.size, { timeout: 5000 }).toBeGreaterThan(0);
    await expect(page.getByText('OK', { exact: true }).last()).toBeVisible({ timeout: 30_000 });

    const urlSession = new URL(page.url()).searchParams.get('session');
    expect(urlSession).toMatch(/^antigravity:/);
    await expect.poll(() => terminalSessions.filter(id => id === urlSession).length).toBe(1);
    // 2. Live permission request -> Decline -> turn finishes cleanly
    await composer.fill('Run `whoami` using your terminal tool.');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByRole('button', { name: 'Decline' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Decline' }).click();
    await expect(page.getByRole('button', { name: 'Decline' })).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => terminalSessions.filter(id => id === urlSession).length, { timeout: 20_000 }).toBe(2);
  } catch (error) {
    failure = error;
  } finally {
    const cleanupErrors: unknown[] = [];
    const runtimes = channel.listAgentStates().filter((state: { workspaceDir: string }) => state.workspaceDir === wsDir)
      .map((state: { runtime?: unknown }) => state.runtime).filter(Boolean);
    try { await page.close(); } catch (error) { cleanupErrors.push(error); }
    let serverClosed = false;
    try { await closeServer(); serverClosed = true; } catch (error) { cleanupErrors.push(error); }
    try {
      await retireAndClean(runtimes, processIds, async () => {
        if (!serverClosed) throw Error('Fixture server did not close before native cleanup');
        if (createdSessionIds.size && !processIds.size) throw Error('No recorded provider PID for native cleanup');
        for (const sid of createdSessionIds) {
          execFileSync(bin, ['conversations', 'clean', '-y', sid], { windowsHide: true, timeout: 10_000, shell: false });
          const conversation = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', `${sid}.db`);
          if (fs.existsSync(conversation)) throw Error(`Fixture conversation ${sid} still exists`);
        }
      });
    } catch (error) { cleanupErrors.push(error); }
    cp.spawn = originalSpawn;
    try {
      channel.destroyChannel(wsDir);
      require('../out/backend/sessionStats').closeStatsDatabase();
      require('../out/backend/accessLog').closeAccessLog();
    } catch (error) { cleanupErrors.push(error); }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await removeFixtures([tempDir], [...(failure === undefined ? [] : [failure]), ...cleanupErrors]);
  }
});
