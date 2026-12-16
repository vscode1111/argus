const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

module.exports = async (t, assets, hostHome) => {
  const browser = await chromium.launch({ env: { ...process.env, ...hostHome },
    ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.hostMessages = [];
    window.acquireVsCodeApi = () => ({ postMessage: message => window.hostMessages.push(message), getState() {}, setState() {} });
  });
  const origin = 'http://127.0.0.1';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><link rel="stylesheet" href="/webview.css"><div id="root"></div><script type="module" src="/webview.js"></script>' });
    const asset = { '/webview.js': 'text/javascript', '/webview.css': 'text/css' }[url.pathname];
    return asset ? route.fulfill({ path: path.join(assets, url.pathname.slice(1)), contentType: asset }) : route.abort();
  });
  await page.goto(origin);
  await page.getByPlaceholder('Ask Argus').waitFor();
  return async (frame, title) => {
    await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), frame);
    await page.waitForFunction(text => document.body.innerText.includes(text) || !document.querySelector('#root').childElementCount, frame.text);
    assert.deepEqual(errors, [], 'an unfamiliar error category must not crash the transcript');
    const detail = page.getByText(frame.text, { exact: true });
    await detail.waitFor();
    await detail.locator('..').getByText(title, { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.hostMessages.filter(message => message.type === 'retry')), []);
  };
};
