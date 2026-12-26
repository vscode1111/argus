import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const fixture = path.resolve(__dirname, 'fixtures', 'antigravity-acp-server.cjs');
test.use({ actionTimeout: 5000, navigationTimeout: 10000 });
// Each disposable backend binds a process-wide graph store, so use a distinct worker fixture.
const preparationTest = test.extend<{}, { fixturePrefix: string }>({
  fixturePrefix: ['argus-agy-preparation-', { scope: 'worker' }],
});

async function startIsolatedBackend(tempDir: string) {
  const prevEnv = {
    ARGUS_CONFIG: process.env.ARGUS_CONFIG,
    ARGUS_AUTH_FILE: process.env.ARGUS_AUTH_FILE,
    ARGUS_STATS_FILE: process.env.ARGUS_STATS_FILE,
    ARGUS_DAEMON_FILE: process.env.ARGUS_DAEMON_FILE,
    ARGUS_USAGE_POLL: process.env.ARGUS_USAGE_POLL,
    ARGUS_AGY_BIN: process.env.ARGUS_AGY_BIN,
    ARGUS_CODEX_BIN: process.env.ARGUS_CODEX_BIN,
    ARGUS_AGY_TEST_CLEANED_FILE: process.env.ARGUS_AGY_TEST_CLEANED_FILE,
  };
  require('./fixtures/runtime-home.cjs')(tempDir);
  process.env.ARGUS_CONFIG = path.join(tempDir, 'argus.json');
  process.env.ARGUS_AUTH_FILE = path.join(tempDir, 'auth.json');
  process.env.ARGUS_STATS_FILE = path.join(tempDir, 'stats.jsonl');
  process.env.ARGUS_DAEMON_FILE = path.join(tempDir, 'daemon.json');
  process.env.ARGUS_USAGE_POLL = '0';

  // Preserve the adapter's argv while routing only this fixture's CLI calls to the mock.
  process.env.ARGUS_AGY_BIN = process.execPath;
  process.env.ARGUS_CODEX_BIN = path.join(tempDir, 'unused-codex.exe');
  process.env.ARGUS_AGY_TEST_CLEANED_FILE = path.join(tempDir, 'cleaned-conversation');

  const childProcess = require('node:child_process');
  const originalExec = childProcess.execFile;
  const originalSpawn = childProcess.spawn;
  const nativeArgs: string[][] = [];
  const pids = new Set<number>();
  const childClosures: Promise<unknown>[] = [];
  const { retireAndClean, trackFixtureServer } = require('./fixtures/antigravity-retirement.cjs');
  const nativeCommands: string[][] = [];
  const mockExec = (binary: string, args: string[], options: object, callback: (...values: unknown[]) => void) => {
    if (binary === process.execPath && ['models', 'usage', 'conversations'].includes(args[0])) {
      nativeCommands.push([...args]);
      return originalExec(binary, [fixture, ...args], options, callback);
    }
    return originalExec(binary, args, options, callback);
  };
  Object.defineProperty(mockExec, promisify.custom, { value: (binary: string, args: string[], options: object) =>
    new Promise((resolve, reject) => mockExec(binary, args, options, (error, stdout, stderr) =>
      error ? reject(error) : resolve({ stdout, stderr }))) });
  childProcess.execFile = mockExec;
  childProcess.spawn = (binary: string, args: string[], options: object) => {
    if (binary === process.execPath && args[0] === 'acp') {
      nativeArgs.push([...args]);
      const child = originalSpawn(binary, [fixture, ...args], options);
      if (child.pid) pids.add(child.pid);
      childClosures.push(new Promise(resolve => child.once('close', resolve)));
      return child;
    }
    return originalSpawn(binary, args, options);
  };

  const { startServer } = require('../out/backend/index');
  const server = await startServer({ port: 0 });
  const closeServer = trackFixtureServer(server);

  return {
    port: server.port,
    nonce: server.nonce,
    nativeArgs,
    nativeCommands,
    close: async () => {
      const channel = require('../out/backend/channel') as typeof import('../src/backend/channel');
      const workspace = path.join(tempDir, 'workspace');
      const runtimes = channel.listAgentStates().filter(state => state.workspaceDir === workspace)
        .map(state => state.runtime).filter(Boolean);
      try {
        await closeServer();
        await retireAndClean(runtimes, pids, async () => { await Promise.all(childClosures); });
      }
      finally {
        channel.destroyChannel(workspace);
        require('../out/backend/sessionStats').closeStatsDatabase();
        require('../out/backend/accessLog').closeAccessLog();
        childProcess.execFile = originalExec;
        childProcess.spawn = originalSpawn;
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    },
  };
}

async function withBackend(page: Page, run: (backend: Awaited<ReturnType<typeof startIsolatedBackend>>) => Promise<void>, prefix = 'argus-agy-e2e-') {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const wsDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const backend = await startIsolatedBackend(tempDir);
  let failure: unknown;

  try {
    await page.goto(`/?dir=${encodeURIComponent(wsDir)}&backendPort=${backend.port}&nonce=${encodeURIComponent(backend.nonce)}`, { waitUntil: 'domcontentloaded' });
    await run(backend);
  } catch (error) {
    failure = error;
  } finally {
    const errors = failure === undefined ? [] : [failure];
    try { await page.close(); } catch (error) { errors.push(error); }
    try { await backend.close(); } catch (error) { errors.push(error); }
    const { removeFixtures } = require('./fixtures/remove-fixtures.cjs');
    await removeFixtures([tempDir], errors);
  }
}

async function chooseAntigravity(page: Page) {
  await page.locator('.topRightActions').getByRole('button', { name: 'Choose provider and model' }).click();
  const dialog = page.getByRole('dialog', { name: 'Account' });
  await dialog.getByRole('button', { name: 'Provider' }).click();
  await dialog.getByRole('option', { name: 'Antigravity' }).click();
  return dialog;
}

test('antigravity full-stack mock: streaming, tools, approval, withheld capabilities, stop, usage, history', async ({ page }) => {
  const id = 'antigravity:11111111-1111-4111-8111-000000000001';
  let deleteConfirmed = false;
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/agent') return;
    let deleting = false;
    socket.on('framesent', ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.type === 'deleteSession' && message.id === id) deleting = true;
    });
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (deleting && message.type === 'sessionList' && !message.currentId &&
          !message.sessions.some((row: { id: string }) => row.id === id)) deleteConfirmed = true;
    });
  });
  await withBackend(page, async backend => {
    const composer = page.getByPlaceholder('Ask Argus');
    await expect(composer).toBeVisible({ timeout: 10_000 });

    // Switch provider to Antigravity via Account/Model modal
    const dialog = await chooseAntigravity(page);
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
    await page.getByRole('button', { name: 'Session history' }).click();
    const emptyHistory = page.getByRole('dialog', { name: 'Session History' });
    await expect(emptyHistory.getByText('No sessions in this workspace.')).toBeVisible();
    await expect(emptyHistory.locator(`[data-session-id="${id}"]`)).toHaveCount(0);
    await emptyHistory.getByRole('button', { name: 'Close' }).click();
    await expect(composer).toHaveValue('hello');
    expect(new URL(page.url()).searchParams.get('session')).toBeNull();
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('Hello from Antigravity (accept-edits)')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText('read_file')).toBeVisible();

    // 2. Approval card in UI -> Allow once -> turn completes
    await composer.fill('ask-permission');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('whoami', { exact: true })).toBeVisible({ timeout: 5_000 });
    await page.getByRole('button', { name: 'Allow once' }).click();
    await expect(page.getByText('"optionId":"allow"')).toBeVisible({ timeout: 5_000 });

    // 3. Unverified elicitation does not create an answer form.
    await composer.fill('ask-question');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('Fixture elicitation rejected', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Pick A or B')).toHaveCount(0);

    // 4. Plan is withheld until pre-execution enforcement is verified.
    await permBtn.click();
    await expect(page.getByRole('listbox', { name: 'Antigravity permissions' }).getByRole('option', { name: /Plan/ })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // 5. Stop during active turn
    await composer.fill('hang');
    await page.getByRole('button', { name: 'Send' }).click();
    const stopBtn = page.getByRole('button', { name: 'Stop' });
    await expect(stopBtn).toBeVisible({ timeout: 5_000 });
    await composer.fill('Keep the busy draft');
    await composer.press('Enter');
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
    await expect(composer).toHaveValue('Keep the busy draft');
    await stopBtn.click();
    await expect(stopBtn).toHaveCount(0);
    await expect(composer).toHaveValue('Keep the busy draft');

    const launchesBeforeFull = backend.nativeArgs.length;
    await permBtn.click();
    await page.getByRole('listbox', { name: 'Antigravity permissions' }).getByRole('option', { name: /Full/ }).click();
    await composer.fill('full access inventory');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.poll(() => backend.nativeArgs.length).toBeGreaterThan(launchesBeforeFull);
    expect(backend.nativeArgs.at(-1)).toEqual(['acp', '--process-per-session', '--dangerously-skip-permissions']);

    await expect(page.getByText('Hello from Antigravity (default)', { exact: true })).toBeVisible();
    await expect(stopBtn).toHaveCount(0);

    // 6. History: list, rename, load, and remove the exact owned conversation.
    await page.getByRole('button', { name: 'Session history' }).click();
    const historyDialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(historyDialog).toBeVisible({ timeout: 5_000 });
    const row = historyDialog.locator(`[data-session-id="${id}"]`);
    await expect(row).toBeVisible({ timeout: 5_000 });
    await row.getByRole('button', { name: 'Rename session' }).click();
    const rename = row.getByRole('textbox', { name: 'Rename session' });
    await rename.fill('Inventory history');
    await rename.press('Enter');
    await expect(row).toContainText('Inventory history');
    await row.click();
    await expect.poll(() => new URL(page.url()).searchParams.get('session')).toBe(id);
    await expect(page.getByText('replayed', { exact: true })).toBeVisible({ timeout: 5_000 });
    await page.getByRole('button', { name: 'Session history' }).click();
    const reopened = page.getByRole('dialog', { name: 'Session History' });
    await reopened.locator(`[data-session-id="${id}"]`).getByRole('button', { name: 'Delete session' }).click();
    await expect.poll(() => deleteConfirmed).toBe(true);
    await expect.poll(() => backend.nativeCommands.some(args => args.join(' ') ===
      'conversations clean -y 11111111-1111-4111-8111-000000000001')).toBe(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByText('replayed', { exact: true })).toHaveCount(0);
    await composer.fill('Fresh inventory after deletion');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('Hello from Antigravity (default)', { exact: true })).toBeVisible();
  });
});

preparationTest('preparing Antigravity blocks a second submission and preserves its draft', async ({ page, fixturePrefix }) => {
  await withBackend(page, async () => {
    const dialog = await chooseAntigravity(page);
    await dialog.getByRole('button', { name: 'Close' }).click();
    const { AcpRpc } = require('../out/backend/providers/acp') as typeof import('../src/backend/providers/acp');
    const request = AcpRpc.prototype.request;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let creationHeld = false;
    let refuseMode = false;
    const prompts: unknown[] = [];
    AcpRpc.prototype.request = async function (method, params, options) {
      if (method === 'session/new') {
        const result = await request.call(this, method, params, options);
        creationHeld = true;
        await held;
        return result;
      }
      if (method === 'session/set_mode' && refuseMode) throw Error('Fixture refused to set mode');
      if (method === 'session/prompt') return request.call(this, method, params, {
        ...options,
        afterWrite: () => { prompts.push(params?.prompt); options?.afterWrite?.(); },
      });
      return request.call(this, method, params, options);
    };
    try {
      const composer = page.getByPlaceholder('Ask Argus');
      const send = page.getByRole('button', { name: 'Send' });
      await composer.fill('First inventory');
      await send.click();
      await expect.poll(() => creationHeld).toBe(true);
      await composer.fill('');
      await page.locator('input[type=file]').setInputFiles({ name: 'review.png', mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG2kAAAAASUVORK5CYII=', 'base64') });
      const image = page.getByRole('button', { name: 'Remove attachment 1' });
      await expect(image).toBeVisible();
      await composer.press('Enter');
      await expect(image).toBeVisible();
      await expect(send).toBeDisabled();
      expect(prompts).toEqual([]);
      release();
      await expect(page.getByText(/Hello from Antigravity/)).toBeVisible();
      await expect(image).toBeVisible();
      expect(prompts).toEqual([[{ type: 'text', text: 'First inventory' }]]);

      refuseMode = true;
      await composer.fill('Preserve the refused review');
      await send.click();
      await expect(page.getByText('Fixture refused to set mode', { exact: true })).toBeVisible();
      await expect(composer).toHaveValue('Preserve the refused review');
      await expect(image).toBeVisible();
      await expect(send).toBeEnabled();
      expect(prompts).toHaveLength(1);
    } finally {
      release();
      AcpRpc.prototype.request = request;
    }
  }, fixturePrefix);
});

for (const finishBeforeSwitch of [false, true]) {
  const navigationTest = test.extend<{}, { fixturePrefix: string }>({
    fixturePrefix: [`argus-agy-switch-${finishBeforeSwitch}-`, { scope: 'worker' }],
  });
  navigationTest(`the next send stays in the resumed chat when switching ${finishBeforeSwitch ? 'after completion' : 'during preparation'}`, async ({ page, fixturePrefix }) => {
      await withBackend(page, async () => {
        const dialog = await chooseAntigravity(page);
        await dialog.getByRole('button', { name: 'Close' }).click();
        const { AcpRpc } = require('../out/backend/providers/acp') as typeof import('../src/backend/providers/acp');
        const { listAgentStates } = require('../out/backend/channel') as typeof import('../src/backend/channel');
        const request = AcpRpc.prototype.request;
        const first = '11111111-1111-4111-8111-000000000001';
        const second = '11111111-1111-4111-8111-000000000002';
        const firstId = `antigravity:${first}`;
        const secondId = `antigravity:${second}`;
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let creations = 0;
        let secondHeld = false;
        const prompts: { id: unknown; content: unknown }[] = [];
        AcpRpc.prototype.request = async function (method, params, options) {
          if (method === 'session/new') {
            const creation = ++creations;
            const result = await request.call(this, method, params, options);
            if (creation === 2) {
              secondHeld = true;
              await held;
              return { ...result, sessionId: second };
            }
            return result;
          }
          if (method === 'session/prompt') return request.call(this, method, params, {
            ...options,
            afterWrite: () => {
              prompts.push({ id: params?.sessionId, content: params?.prompt });
              options?.afterWrite?.();
            },
          });
          return request.call(this, method, params, options);
        };
        const composer = page.getByPlaceholder('Ask Argus');
        const send = page.getByRole('button', { name: 'Send' });
        const complete = (id: string) => listAgentStates().some(state => state.sessionId === id && state.runtime && !state.runtime.active);
        try {
          await composer.fill('Start the first review');
          await send.click();
          await expect.poll(() => complete(firstId)).toBe(true);
          await page.getByRole('button', { name: 'New chat' }).click();
          await expect(page.getByText(/Hello from Antigravity/)).toHaveCount(0);
          await composer.fill('Start the second review');
          await send.click();
          await expect.poll(() => secondHeld).toBe(true);
          if (finishBeforeSwitch) {
            release();
            await expect.poll(() => complete(secondId)).toBe(true);
          }

          await page.getByRole('button', { name: 'Session history' }).click();
          const history = page.getByRole('dialog', { name: 'Session History' });
          await history.locator(`[data-session-id="${firstId}"]`).click();
          await expect(page.getByRole('status', { name: 'Loading session' })).toHaveCount(0);
          await expect(page.getByText('replayed', { exact: true })).toBeVisible();
          await composer.fill('Continue only the first review');
          release();
          await expect.poll(() => complete(secondId)).toBe(true);
          await expect(composer).toHaveValue('Continue only the first review');
          await expect(send).toBeEnabled();
          await send.click();
          await expect.poll(() => prompts.length).toBe(3);
          await expect.poll(() => complete(firstId)).toBe(true);
          expect(prompts).toEqual([
            { id: first, content: [{ type: 'text', text: 'Start the first review' }] },
            { id: second, content: [{ type: 'text', text: 'Start the second review' }] },
            { id: first, content: [{ type: 'text', text: 'Continue only the first review' }] },
          ]);
        } finally {
          release();
          AcpRpc.prototype.request = request;
        }
      }, fixturePrefix);
  });
}
