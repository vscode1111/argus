import { test, expect, type Page } from '@playwright/test';
import { waitForApp } from './helpers';

// Android Chrome grants notification permission on a secure origin but forbids the page
// `Notification` constructor. A finished turn used to call it from a React effect, which
// unmounted the whole app: the user came back to a black page.
async function emit(page: Page, value: object) {
  await page.evaluate(value => new Promise<void>(resolve => { window.dispatchEvent(new MessageEvent('message', { data: value })); requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }), value);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const calls = { notify: 0 }; Object.assign(window, { notifyCalls: calls });
    const Forbidden = function () { calls.notify++; throw new TypeError("Failed to construct 'Notification': Illegal constructor."); } as unknown as typeof Notification;
    Object.defineProperty(Forbidden, 'permission', { value: 'granted' });
    Object.defineProperty(window, 'Notification', { value: Forbidden, configurable: true });
  });
  await waitForApp(page);
});

test('a finished turn keeps the app mounted when the notification constructor throws', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await emit(page, { type: 'settings', settings: { notifyOnComplete: true } });
  await emit(page, { type: 'thinking_start' });
  await emit(page, { type: 'text_chunk', text: 'Inventory report ready' });
  await emit(page, { type: 'done' });
  // The notification really was attempted, so the guard is what kept the page alive.
  expect(await page.evaluate(() => (window as unknown as { notifyCalls: { notify: number } }).notifyCalls.notify)).toBe(1);
  await expect(page.getByText('Inventory report ready')).toBeVisible();
  await expect(page.locator('textarea')).toBeVisible();
  expect(errors).toEqual([]);
});
