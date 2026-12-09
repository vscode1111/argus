import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { waitForApp } from './helpers';

function send(page: Page, data: object) {
  return page.evaluate((d) => {
    window.dispatchEvent(new MessageEvent('message', { data: d }));
  }, data);
}

const NOW = Date.now();

test('a cold session link shows the loader until its matching replay arrives', async ({ page }) => {
  const id = '99999999-9999-4999-8999-999999999999';
  // The link keeps the old bare form; the server answers with the canonical claude: id.
  const canonical = 'claude:' + id;
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/agent(?:\?|$)/, route => {
    socket = route;
    route.onMessage(raw => {
      if (JSON.parse(String(raw)).type === 'webviewReady') route.send(JSON.stringify({
        type: 'sessionList', sessions: [{ id: canonical, title: 'Delivery history', updatedAt: NOW }], currentId: canonical,
      }));
    });
  });
  await page.goto(`/?mock=1&session=${id}`);
  await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();
  await expect.poll(() => !!socket).toBe(true);
  socket!.send(JSON.stringify({ type: 'sessionLoaded', id: 'other-history', messages: [{ id: 'other', role: 'user', content: 'Other delivery' }] }));
  await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();
  await expect(page.getByText('Other delivery', { exact: true })).toHaveCount(0);
  socket!.send(JSON.stringify({ type: 'sessionLoaded', id: canonical, before: 0, messages: [{ id: 'delivery', role: 'user', content: 'Delivery ready' }] }));
  await expect(page.getByRole('status', { name: 'Loading session' })).toHaveCount(0);
  await expect(page.getByText('Delivery ready', { exact: true })).toBeVisible();
});

const SESSIONS = [
  { id: '11111111-1111-1111-1111-111111111111', title: 'scub-newest-session', lastPrompt: 'do the newest thing', updatedAt: NOW - 60_000 },
  { id: '22222222-2222-2222-2222-222222222222', title: 'scub-current-session', lastPrompt: 'this is the live one', updatedAt: NOW - 3_600_000 },
  { id: '33333333-3333-3333-3333-333333333333', title: 'scub-oldest-session', lastPrompt: 'an older request', updatedAt: NOW - 2 * 86_400_000 },
];

// Open the modal via the history button. Under ?mock=1 the dev bridge drops the
// real listSessions request, so no server reply races the sessionList the caller
// injects next - the injected list is the only write and wins deterministically.
async function openModal(page: Page) {
  await page.getByRole('button', { name: 'Session history' }).click();
  await expect(page.getByRole('dialog', { name: 'Session History' })).toBeVisible();
}

test.describe('session history', () => {
  test.beforeEach(async ({ page }) => {
    await waitForApp(page);
  });

  test('a session list cannot finish a pending switch before its transcript arrives', async ({ page }) => {
    const current = { id: '44444444-4444-4444-4444-444444444444', title: 'Current conversation', updatedAt: NOW };
    const chosen = { id: '55555555-5555-5555-5555-555555555555', title: 'Chosen conversation', updatedAt: NOW - 1000 };
    const selections: string[] = [];
    await page.routeWebSocket(/\/agent(?:\?|$)/, route => {
      route.onMessage(raw => {
        const request = JSON.parse(String(raw));
        if (request.type === 'resumeSession' && request.id === chosen.id) selections.push(request.selectionRequestId);
      });
    });
    await page.goto('/');
    await page.clock.install();
    await send(page, { type: 'sessionLoaded', id: current.id, messages: [{ id: 'current-message', role: 'user', content: 'Current request' }] });
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: [current, chosen], currentId: current.id });
    await page.getByRole('dialog', { name: 'Session History' }).locator(`[data-session-id="${chosen.id}"]`).click();
    await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();
    await expect.poll(() => selections.length).toBe(1);

    await send(page, { type: 'sessionList', sessions: [current, chosen], currentId: chosen.id });
    await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();
    await expect(page.getByText('Current request')).toBeVisible();

    await send(page, { type: 'sessionLoaded', id: current.id, messages: [{ id: 'stale-message', role: 'user', content: 'Stale replay' }] });
    await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();
    await expect(page.getByText('Stale replay')).toHaveCount(0);

    await page.clock.fastForward(30_000);
    await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry loading' })).toBeVisible();
    await page.getByRole('button', { name: 'Retry loading' }).click();
    await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry loading' })).toHaveCount(0);
    await expect.poll(() => selections.length).toBe(2);
    expect(selections[1]).not.toBe(selections[0]);

    await send(page, { type: 'sessionLoaded', id: chosen.id, selectionRequestId: selections[0], messages: [] });
    await expect(page.getByRole('status', { name: 'Loading session' })).toBeVisible();

    await send(page, { type: 'sessionLoaded', id: chosen.id, selectionRequestId: selections[1], messages: [{ id: 'chosen-message', role: 'user', content: 'Chosen request' }] });
    await expect(page.getByRole('status', { name: 'Loading session' })).toHaveCount(0);
    await expect(page.getByText('Chosen request')).toBeVisible();
    await expect(page.getByText('Current request')).toHaveCount(0);
  });

  test('history listing restores a live conversation when the server reports another current session', async ({ page }) => {
    const current = { id: '66666666-6666-4666-8666-666666666666', title: 'Current review', updatedAt: NOW };
    const previous = { id: '77777777-7777-4777-8777-777777777777', title: 'Previous review', updatedAt: NOW - 1000 };
    const requests: string[] = [];
    page.on('console', message => {
      if (message.text().includes('[mock] suppressed resumeSession')) requests.push(message.text());
    });

    await send(page, { type: 'sessionLoaded', id: current.id, messages: [{ id: 'current-request', role: 'user', content: 'Review the current changes' }] });
    await send(page, { type: 'sessionList', sessions: [current, previous], currentId: current.id });
    await expect(page.locator('button.sessionNameBtn')).toHaveText(current.title);
    await send(page, { type: 'thinking_start' });
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: [current, previous], currentId: previous.id });
    await send(page, { type: 'sessionList', sessions: [current, previous], currentId: previous.id });

    await expect(page.locator('button.sessionNameBtn')).toHaveText(current.title);
    await expect(page.getByText('Review the current changes')).toBeVisible();
    await expect.poll(() => requests.length).toBe(1);
  });

  test('history button opens the modal and lists sessions with the current one marked', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    // One delete button per row -> a stable row count.
    await expect(dialog.getByRole('button', { name: 'Delete session' })).toHaveCount(3);

    await expect(dialog.getByText('scub-newest-session')).toBeVisible();
    await expect(dialog.getByText('scub-current-session')).toBeVisible();
    await expect(dialog.getByText('scub-oldest-session')).toBeVisible();

    // The live session row is highlighted (green background) rather than badged.
    await expect(dialog.locator('[class*="rowCurrent"]')).toHaveCount(1);
  });

  test('delegated sessions show a robot marker in both tabs without changing their titles', async ({ page }) => {
    await openModal(page);
    const delegated = { ...SESSIONS[0], title: 'scub-worker', lastPrompt: '🤖 scub-work', delegated: true };
    await send(page, { type: 'sessionList', sessions: [delegated, SESSIONS[1]] });
    const dialog = page.getByRole('dialog', { name: 'Session History' });
    const workerRow = dialog.locator(`[data-session-id="${delegated.id}"]`);
    await expect(workerRow.getByLabel('Delegated session')).toHaveText('🤖');
    await expect(dialog.locator(`[data-session-id="${SESSIONS[1].id}"]`).getByLabel('Delegated session')).toHaveCount(0);
    await workerRow.getByRole('button', { name: 'Rename session' }).click();
    await expect(dialog.getByRole('textbox', { name: 'Rename session' })).toHaveValue('scub-worker');
    await dialog.getByRole('textbox', { name: 'Rename session' }).press('Escape');

    await dialog.getByRole('tab', { name: 'All workspaces' }).click();
    await send(page, { type: 'allSessionList', sessions: [
      { ...delegated, workspacePath: 'd:\\scub-work', workspaceName: 'scub-work' },
      { ...SESSIONS[1], workspacePath: 'd:\\scub-work', workspaceName: 'scub-work' },
    ] });
    await expect(dialog.locator(`[data-session-id="${delegated.id}"]`).getByLabel('Delegated session')).toHaveText('🤖');
    await expect(dialog.locator(`[data-session-id="${SESSIONS[1].id}"]`).getByLabel('Delegated session')).toHaveCount(0);
  });

  test('search filters sessions by title and prompt', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await dialog.getByRole('textbox', { name: 'Search sessions' }).fill('oldest');

    await expect(dialog.getByRole('button', { name: 'Delete session' })).toHaveCount(1);
    await expect(dialog.getByText('scub-oldest-session')).toBeVisible();
    await expect(dialog.getByText('scub-newest-session')).toHaveCount(0);
  });

  test('search matches a session id with or without its provider prefix', async ({ page }) => {
    const codex = { id: 'codex:01a1a020-d45d-74d1-9c2e-d3305e12f87a', title: 'scub-codex-research', lastPrompt: '', updatedAt: NOW - 30_000 };
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: [codex, ...SESSIONS] });
    const dialog = page.getByRole('dialog', { name: 'Session History' });
    const search = dialog.getByRole('textbox', { name: 'Search sessions' });
    const rows = dialog.locator('[data-session-id]');

    await search.fill(codex.id);
    await expect(rows).toHaveCount(1);
    await expect(dialog.getByText('scub-codex-research')).toBeVisible();

    await search.fill('01A1A020-D45D');
    await expect(rows).toHaveCount(1);

    await search.fill('33333333-3333-3333');
    await expect(rows).toHaveCount(1);
    await expect(dialog.getByText('scub-oldest-session')).toBeVisible();

    // Control: a short fragment is an ordinary word, not an id, so hex ids do not match it.
    await search.fill('1111');
    await expect(rows).toHaveCount(0);
  });

  test('a pasted id older than the global list is resolved by the server', async ({ page }) => {
    const suppressed: string[] = [];
    page.on('console', m => { const t = m.text(); if (t.startsWith('[mock] suppressed')) suppressed.push(t); });
    const old = { id: 'codex:01a1a020-d45d-74d1-9c2e-d3305e12f87a', title: 'scub-old-codex', lastPrompt: '', updatedAt: NOW - 90 * 86_400_000, lines: 12, workspacePath: 'd:\\scub-old', workspaceName: 'scub-old' };
    await openModal(page);
    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await dialog.getByRole('tab', { name: 'All workspaces' }).click();
    const search = dialog.getByRole('textbox', { name: 'Search all sessions' });

    // Control: an id already in the loaded list needs no lookup, even when it is pasted
    // before that list arrives. The list is a plain message event, which React renders at
    // a lower priority than typing, so the query can briefly render against an empty list;
    // pasting first makes that state certain. A lookup sent here would also make the count
    // below 2 instead of 1.
    await search.fill(SESSIONS[0].id);
    await expect(dialog.getByText('Loading...')).toBeVisible();
    await send(page, { type: 'allSessionList', sessions: SESSIONS.map(s => ({ ...s, workspacePath: 'd:\\scub-work', workspaceName: 'scub-work' })) });
    await expect(dialog.locator(`[data-session-id="${SESSIONS[0].id}"]`)).toBeVisible();
    await expect.poll(() => suppressed.filter(t => t.includes('findSession')).length).toBe(0);

    await search.fill(old.id);
    await expect(dialog.getByText('Looking up session...')).toBeVisible();
    await expect.poll(() => suppressed.filter(t => t.includes('findSession')).length).toBe(1);
    await send(page, { type: 'sessionFound', query: old.id, session: old });
    await expect(dialog.locator(`[data-session-id="${old.id}"]`)).toBeVisible();
    await expect(dialog.getByText('scub-old-codex')).toBeVisible();

    // An id the server does not know ends the lookup with the ordinary empty state.
    const unknown = 'codex:01a1a020-0000-0000-0000-000000000000';
    await search.fill(unknown);
    await expect(dialog.getByText('Looking up session...')).toBeVisible();
    await send(page, { type: 'sessionFound', query: unknown, session: null });
    await expect(dialog.getByText('No matching sessions.')).toBeVisible();
  });

  test('a missing workspace match can search all workspaces with the same query', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await dialog.getByRole('textbox', { name: 'Search sessions' }).fill('scub-elsewhere');
    await dialog.getByRole('button', { name: 'Search all workspaces' }).click();
    await expect(dialog.getByRole('tab', { name: 'All workspaces' })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByRole('textbox', { name: 'Search all sessions' })).toHaveValue('scub-elsewhere');

    await send(page, { type: 'allSessionList', sessions: [
      { ...SESSIONS[0], title: 'scub-elsewhere-session', lines: 2, workspacePath: 'd:\\_Projects\\scub-elsewhere', workspaceName: 'scub-elsewhere' },
    ] });
    await expect(dialog.getByText('scub-elsewhere-session')).toBeVisible();
  });

  test('delete optimistically removes a row', async ({ page }) => {
    await openModal(page);
    // A fake (non-existent) session id: the dev server validates the UUID and
    // finds no file, so the real deleteSession is a no-op and nothing real is lost.
    const fake = { id: '00000000-0000-0000-0000-000000000099', title: 'scub-delete-me', lastPrompt: 'remove me', updatedAt: NOW - 5_000 };
    await send(page, { type: 'sessionList', sessions: [fake], currentId: undefined });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog.getByText('scub-delete-me')).toBeVisible();

    await dialog.getByRole('button', { name: 'Delete session' }).click();
    await expect(dialog.getByText('scub-delete-me')).toHaveCount(0);
  });

  test('sessionLoaded replays a conversation into the message list', async ({ page }) => {
    // The reducer handles sessionLoaded at the App level (independent of the modal).
    await send(page, {
      type: 'sessionLoaded',
      id: SESSIONS[1].id,
      messages: [
        { id: 'replay-1', role: 'user', content: 'scub-replay-question' },
        { id: 'replay-2', role: 'assistant', content: 'scub-replay-answer', blocks: [{ type: 'text', text: 'scub-replay-answer' }], outcome: 'success' },
      ],
    });

    await expect(page.getByText('scub-replay-question')).toBeVisible();
    await expect(page.getByText('scub-replay-answer')).toBeVisible();
  });

  test('rename: pencil opens an inline editor and commits a new title on Enter', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog.getByText('scub-newest-session')).toBeVisible();

    // Pencil on the first row opens the inline editor prefilled with the title.
    await dialog.getByRole('button', { name: 'Rename session' }).first().click();
    const input = dialog.getByRole('textbox', { name: 'Rename session' });
    await expect(input).toHaveValue('scub-newest-session');

    // Edit and commit with Enter.
    await input.fill('scub-renamed-session');
    await input.press('Enter');

    // Editor closes; the row shows the new title optimistically.
    await expect(dialog.getByRole('textbox', { name: 'Rename session' })).toHaveCount(0);
    await expect(dialog.getByText('scub-renamed-session')).toBeVisible();
    await expect(dialog.getByText('scub-newest-session')).toHaveCount(0);
  });

  test('rename: Escape cancels the edit without changing the title or closing the modal', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await dialog.getByRole('button', { name: 'Rename session' }).first().click();
    const input = dialog.getByRole('textbox', { name: 'Rename session' });
    await input.fill('scub-should-not-stick');
    await input.press('Escape');

    // Editor closes, title unchanged, and the modal stays open.
    await expect(dialog.getByRole('textbox', { name: 'Rename session' })).toHaveCount(0);
    await expect(dialog.getByText('scub-newest-session')).toBeVisible();
    await expect(dialog.getByText('scub-should-not-stick')).toHaveCount(0);
    await expect(dialog).toBeVisible();
  });

  test('refresh button re-fetches the session list', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog.getByText('scub-newest-session')).toBeVisible();

    // Clicking refresh re-requests the list; simulate a fresh server reply with
    // a different set and assert the modal re-renders it.
    await dialog.getByRole('button', { name: 'Refresh sessions' }).click();
    await send(page, {
      type: 'sessionList',
      sessions: [{ id: '44444444-4444-4444-4444-444444444444', title: 'scub-refreshed-session', lastPrompt: 'fresh', updatedAt: NOW }],
      currentId: undefined,
    });

    await expect(dialog.getByText('scub-refreshed-session')).toBeVisible();
    await expect(dialog.getByText('scub-newest-session')).toHaveCount(0);
  });

  test('reopening paints the cached list without a refetch', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog.getByText('scub-newest-session')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Reopen with nothing injected. listSessions is suppressed under ?mock=1, so
    // rows can only come from the module-level cache - a modal that refetched
    // would sit on "Loading..." forever.
    await openModal(page);
    await expect(dialog.getByText('scub-newest-session')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete session' })).toHaveCount(3);
    await expect(dialog.getByText('Loading...')).toHaveCount(0);
    // The current-session highlight is cached with the rows.
    await expect(dialog.locator('[class*="rowCurrent"]')).toHaveCount(1);
  });

  test('an optimistic delete survives a close and reopen', async ({ page }) => {
    const suppressedDeletes: string[] = [];
    page.on('console', message => {
      if (message.text().includes('[mock] suppressed deleteSession')) suppressedDeletes.push(message.text());
    });
    await openModal(page);
    const fake = { id: '00000000-0000-0000-0000-000000000098', title: 'Archived maintenance request', lastPrompt: 'remove me', updatedAt: NOW - 5_000 };
    await send(page, { type: 'sessionList', sessions: [...SESSIONS, fake], currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await dialog.getByRole('textbox', { name: 'Search sessions' }).fill(fake.title);
    await dialog.getByRole('button', { name: 'Delete session' }).click();
    await expect.poll(() => suppressedDeletes.length).toBe(1);
    await expect(dialog.getByText(fake.title)).toHaveCount(0);

    await page.keyboard.press('Escape');
    await openModal(page);

    // The write-through keeps the deleted row out of the cache; the other rows stay.
    await expect(dialog.getByText('scub-newest-session')).toBeVisible();
    await expect(dialog.getByText(fake.title)).toHaveCount(0);
  });

  test('the All workspaces tab is cached across a reopen', async ({ page }) => {
    await openModal(page);
    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await dialog.getByRole('tab', { name: 'All workspaces' }).click();
    await send(page, {
      type: 'allSessionList',
      sessions: [{ ...SESSIONS[0], lines: 12, workspacePath: 'd:\\_Projects\\scub-elsewhere', workspaceName: 'scub-elsewhere' }],
      currentId: undefined,
    });
    await expect(dialog.getByText('scub-elsewhere')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // The tab selection is restored from the dialog store, and its rows from the
    // cache - listAllSessions is suppressed under ?mock=1, so nothing refills it.
    await openModal(page);
    await expect(dialog.getByRole('tab', { name: 'All workspaces' })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByText('scub-elsewhere')).toBeVisible();
    await expect(dialog.getByText('Loading...')).toHaveCount(0);
  });

  test('a session with a running turn is marked, in both tabs, until it finishes', async ({ page }) => {
    await openModal(page);
    await send(page, { type: 'sessionList', sessions: SESSIONS, currentId: SESSIONS[1].id });

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    const marks = dialog.getByRole('img', { name: /working now/i });
    await expect(dialog.getByText('scub-oldest-session')).toBeVisible();
    // Nothing is running until the server says so.
    await expect(marks).toHaveCount(0);

    // A turn starts in the oldest session (in another workspace, i.e. another panel).
    await send(page, {
      type: 'activeSessions',
      sessions: [{ id: SESSIONS[2].id, workspacePath: 'd:\\_Projects\\scub-elsewhere', startedAt: NOW }],
    });
    await expect(marks).toHaveCount(1);
    await expect(dialog.locator('[class*="rowTitle"]', { hasText: 'scub-oldest-session' })
      .getByRole('img', { name: /working now/i })).toHaveCount(1);

    // The same set marks the global tab, which lists sessions from every workspace.
    await dialog.getByRole('tab', { name: 'All workspaces' }).click();
    await send(page, {
      type: 'allSessionList',
      sessions: SESSIONS.map(s => ({ ...s, lines: 3, workspacePath: 'd:\\_Projects\\scub-elsewhere', workspaceName: 'scub-elsewhere' })),
      currentId: undefined,
    });
    await expect(dialog.locator('[class*="rowTitle"]', { hasText: 'scub-oldest-session' })
      .getByRole('img', { name: /working now/i })).toHaveCount(1);
    await expect(marks).toHaveCount(1);

    // The turn finishes: the server pushes a set without it and the mark clears.
    await send(page, { type: 'activeSessions', sessions: [] });
    await expect(marks).toHaveCount(0);
  });

  test('working sessions precede idle sessions in both history tabs', async ({ page }) => {
    const rows = [
      { id: '11111111-1111-1111-1111-111111111111', title: 'Recent idle', lastPrompt: 'Recent work', updatedAt: NOW - 60_000, lines: 3 },
      { id: '22222222-2222-2222-2222-222222222222', title: 'Older working', lastPrompt: 'Long task', updatedAt: NOW - 3_600_000, lines: 3 },
      { id: '33333333-3333-3333-3333-333333333333', title: 'Oldest idle', lastPrompt: 'Earlier work', updatedAt: NOW - 86_400_000, lines: 3 },
    ];
    const order = async () => page.getByRole('dialog', { name: 'Session History' })
      .locator('[data-session-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-session-id')));

    await openModal(page);
    await send(page, { type: 'sessionList', sessions: rows });
    await expect.poll(order).toEqual(rows.map(row => row.id));

    await send(page, { type: 'activeSessions', sessions: [{ id: rows[1].id, workspacePath: 'd:\\work', startedAt: NOW }] });
    await expect(page.getByRole('dialog', { name: 'Session History' })
      .locator(`[data-session-id="${rows[1].id}"]`).getByRole('img', { name: /working now/i })).toHaveCount(1);
    await expect.poll(order).toEqual([rows[1].id, rows[0].id, rows[2].id]);

    await send(page, { type: 'activeSessions', sessions: [rows[1], rows[2]].map(row => ({ id: row.id, workspacePath: 'd:\\work', startedAt: NOW })) });
    await expect.poll(order).toEqual([rows[1].id, rows[2].id, rows[0].id]);

    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await dialog.getByRole('tab', { name: 'All workspaces' }).click();
    await send(page, { type: 'allSessionList', sessions: rows.map(row => ({ ...row, workspacePath: 'd:\\work', workspaceName: 'work' })) });
    await expect.poll(order).toEqual([rows[1].id, rows[2].id, rows[0].id]);

    await send(page, { type: 'activeSessions', sessions: [] });
    await expect.poll(order).toEqual(rows.map(row => row.id));
  });

  test('Escape closes the modal', async ({ page }) => {
    await openModal(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Session History' })).toHaveCount(0);
  });
});
