import { test, expect, type Page } from '@playwright/test';
import { waitForApp } from './helpers';

// A send refused because a turn of an earlier daemon still runs offers to stop that process from the notice itself.
// The dev shim suppresses `killCliProcess`, so nothing real is stopped; its log shows what the panel sent.

const NOTICE = {
  type: 'providerNotice',
  error: true,
  message: 'A turn started before Argus restarted is still running (claude.exe, PID 4242)',
  previousTurn: { pid: 4242, startedAt: 1_700_000_000_000, name: 'claude.exe' },
};

const receive = (page: Page, data: unknown) => page.evaluate(payload => {
  window.dispatchEvent(new MessageEvent('message', { data: payload }));
}, data);

test.describe('notice about a turn left by an earlier daemon', () => {
  test.beforeEach(async ({ page }) => {
    await waitForApp(page);
    await receive(page, { type: 'ws_status', connected: true });
  });

  test('stops the process and asks to send the message again', async ({ page }) => {
    const sent: string[] = [];
    page.on('console', message => {
      if (message.text().includes('[mock] suppressed')) sent.push(message.text());
    });
    await receive(page, NOTICE);
    const notice = page.getByRole('status').filter({ hasText: 'PID 4242' });
    await expect(notice).toBeVisible();

    await notice.getByRole('button', { name: 'Stop previous turn' }).click();
    await expect.poll(() => sent.some(text => text.includes('killCliProcess'))).toBe(true);

    await receive(page, { type: 'cliProcessKilled', pid: 777, killed: true });
    await expect(notice).toBeVisible();

    await receive(page, { type: 'cliProcessKilled', pid: 4242, killed: true });
    await expect(page.getByText('The previous turn was stopped. Send your message again.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop previous turn' })).toHaveCount(0);
  });

  test('keeps the button when the process could not be stopped', async ({ page }) => {
    await receive(page, NOTICE);
    await receive(page, { type: 'cliProcessKilled', pid: 4242, killed: false, error: 'Access denied' });

    await expect(page.getByText('Could not stop the previous turn: Access denied')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop previous turn' })).toBeVisible();
  });

  test('an ordinary refusal has no stop button', async ({ page }) => {
    await receive(page, { type: 'providerNotice', error: true, message: 'Pilot operations could not be reconciled' });

    await expect(page.getByText('Pilot operations could not be reconciled')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop previous turn' })).toHaveCount(0);
  });
});
