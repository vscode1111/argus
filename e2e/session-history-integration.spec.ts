import { test, expect, type Page } from './provider-fixtures';
import { waitForApp } from './helpers';

// Sends a prompt and waits for the turn to complete (Stop button appears, then
// disappears when streaming ends).
async function sendAndWait(page: Page, text: string) {
  const textarea = page.getByPlaceholder('Ask Argus');
  await textarea.fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
  const stopBtn = page.getByRole('button', { name: 'Stop' });
  await expect(stopBtn).toBeVisible({ timeout: 15_000 });
  await expect(stopBtn).toHaveCount(0, { timeout: 90_000 });
}

test.describe('session history (integration)', () => {
  test.beforeEach(async ({ page }) => {
    await waitForApp(page);
    // New chat isolates this test in its own channel entry so a concurrent
    // worker can't overwrite s.sessionId in the shared default entry.
    await page.getByRole('button', { name: 'New chat' }).click();
  });

  test('creates a session, lists it, resumes it, and continues context', { tag: ["@shared"] }, async ({ page }) => {
    // This checks two real provider turns plus a history scan and replay. The
    // project's 60-second single-turn budget can expire during the second turn.
    test.setTimeout(120_000);
    // 1. Establish a fact in a fresh session. The unique city name lets us prove later
    //    that the resumed session still carries the earlier context.
    await sendAndWait(page, 'Remember this fictional city name for later: scub-harbor-7731. Reply with just "OK".');

    // 2. Open the history modal; the dev server (cwd = repo root) lists the real
    //    transcripts for this project, including the session we just created.
    await page.getByRole('button', { name: 'Session history' }).click();
    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog).toBeVisible();
    await expect(page.getByText('Loading...')).toHaveCount(0, { timeout: 20_000 });

    // At least one session exists, and the live one is highlighted (green row).
    await expect(dialog.getByRole('button', { name: 'Delete session' }).first()).toBeVisible({ timeout: 10_000 });
    await expect(dialog.locator('[class*="rowCurrent"]')).toBeVisible({ timeout: 10_000 });

    // 3. Resume the current session: the modal closes and the stored conversation
    //    is replayed back into the message list.
    await dialog.locator('[class*="rowCurrent"]').click();
    await expect(dialog).toHaveCount(0);
    // Scope to the replayed message bubbles: the resumed session's title also
    // renders the city name in the header rename button, which would otherwise make
    // a bare getByText match two elements (strict-mode violation).
    // The click first shows an inert preview of the cached conversation while the
    // server replays it, and the composer stays inert until the replay is confirmed.
    // Text typed then is dropped, so wait for the replayed transcript itself.
    await expect(page.locator('.sessionPreview')).toHaveCount(0, { timeout: 10_000 });
    await expect(
      page.locator('.transcriptRegion [class*="messageContent"]').filter({ hasText: 'scub-harbor-7731' }).first()
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[inert]').filter({ has: page.getByPlaceholder('Ask Argus') })).toHaveCount(0);

    // 4. Continue the conversation. Because resume spawns the CLI with
    //    `--resume <sessionId>`, the model must still know the earlier city name.
    await sendAndWait(page, 'What fictional city name did I ask you to remember? Reply with just the name.');

    // The latest assistant message recalls the city name from the resumed context.
    await expect(page.getByText('scub-harbor-7731').last()).toBeVisible({ timeout: 10_000 });
    const messages = page.locator('[class*="assistant"]');
    await expect(messages.last()).toContainText('scub-harbor-7731', { timeout: 10_000 });
  });

  test('renames a session and the new title survives a backend re-list', { tag: ["@shared"] }, async ({ page }) => {
    // 1. Create a real session so a transcript exists to rename.
    await sendAndWait(page, 'Reply with just "OK".');

    // 2. Open the history modal and rename the current (live) session.
    await page.getByRole('button', { name: 'Session history' }).click();
    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog).toBeVisible();
    await expect(page.getByText('Loading...')).toHaveCount(0, { timeout: 20_000 });

    const newTitle = `scub-renamed-${Date.now()}`;
    const currentRow = dialog.locator('[class*="rowCurrent"]');
    await expect(currentRow).toBeVisible({ timeout: 10_000 });
    await currentRow.getByRole('button', { name: 'Rename session' }).click();

    const input = dialog.getByRole('textbox', { name: 'Rename session' });
    await expect(input).toBeVisible();
    await input.fill(newTitle);
    await input.press('Enter');

    // Optimistic update: the renamed title shows immediately.
    await expect(dialog.getByText(newTitle)).toBeVisible({ timeout: 10_000 });

    // 3. Close and reopen the modal so the list is rebuilt from disk. The server
    //    appended a fresh `ai-title` line, so listSessions() must read it back -
    //    proving the rename persisted, not just the in-memory optimistic update.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await page.getByRole('button', { name: 'Session history' }).click();
    const dialog2 = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog2).toBeVisible();
    await expect(page.getByText('Loading...')).toHaveCount(0, { timeout: 20_000 });
    await expect(dialog2.getByText(newTitle)).toBeVisible({ timeout: 10_000 });
  });

  test('renames the current session inline from the header and it persists', { tag: ["@shared"] }, async ({ page }) => {
    // 1. Create a real session. When the turn finishes the app re-fetches the
    //    session list, which populates the header title (and its current id), so
    //    the clickable rename button appears.
    await sendAndWait(page, 'Reply with just "OK".');

    // The header title doubles as the rename button (its accessible name is the
    // title text, so we target it by its global class, not by role/name).
    const nameBtn = page.locator('button.sessionNameBtn');
    await expect(nameBtn).toBeVisible({ timeout: 20_000 });
    // The session ID makes the button visible before the asynchronous list supplies
    // its title. Wait for that title before testing whether Escape preserves it.
    await expect(nameBtn).not.toHaveText('Untitled', { timeout: 20_000 });
    const original = (await nameBtn.textContent())?.trim() ?? '';

    // 2. Escape must cancel: open the inline editor, type, press Escape, and the
    //    title is left untouched.
    await nameBtn.click();
    const editor = page.locator('input.sessionNameInput');
    await expect(editor).toBeVisible();
    await editor.fill('scub-should-not-stick');
    await editor.press('Escape');
    await expect(page.locator('input.sessionNameInput')).toHaveCount(0);
    await expect(nameBtn).toHaveText(original);

    // 3. Commit a new title from the header with Enter.
    const newTitle = `scub-header-renamed-${Date.now()}`;
    await nameBtn.click();
    const editor2 = page.locator('input.sessionNameInput');
    await expect(editor2).toBeVisible();
    await editor2.fill(newTitle);
    await editor2.press('Enter');

    // Optimistic: the header label updates immediately to the new title.
    await expect(page.locator('input.sessionNameInput')).toHaveCount(0);
    await expect(page.locator('button.sessionNameBtn')).toHaveText(newTitle, { timeout: 10_000 });

    // 4. Prove it persisted to disk: open the history modal (rebuilt from the
    //    transcript files) and confirm the renamed current session is listed.
    await page.getByRole('button', { name: 'Session history' }).click();
    const dialog = page.getByRole('dialog', { name: 'Session History' });
    await expect(dialog).toBeVisible();
    await expect(page.getByText('Loading...')).toHaveCount(0, { timeout: 20_000 });
    await expect(dialog.getByText(newTitle)).toBeVisible({ timeout: 10_000 });
  });
});
