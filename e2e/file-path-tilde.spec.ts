import { test, expect, type Page } from '@playwright/test';
import { waitForApp } from './helpers';

/**
 * A home-relative path links whole. Reported: `~/.argus/push-subscriptions.json` in a code
 * span linked `/.argus/push-subscriptions.json`, and the preview opened ENOENT for a file
 * at the drive root. The host expands `~` (see e2e/tilde-path.test.cjs).
 */
function emitText(page: Page, text: string) {
  return page.evaluate((t) => {
    const fire = (data: object) => window.dispatchEvent(new MessageEvent('message', { data }));
    fire({ type: 'thinking_start' });
    fire({ type: 'text_chunk', text: t });
    fire({ type: 'done' });
  }, text);
}

test('tilde paths link whole in a code span and in prose; a tilde in prose is not a path', async ({ page }) => {
  await waitForApp(page);
  await emitText(page, 'Store `~/.inventory/stock.json`, prose ~/.inventory/notes.md, `~\\.inventory\\list.txt`; about ~5 crates, ~/ alone.');
  const links = page.locator('a.file-path-link');
  await expect(links).toHaveText(['~/.inventory/stock.json', '~/.inventory/notes.md', '~\\.inventory\\list.txt']);
});
