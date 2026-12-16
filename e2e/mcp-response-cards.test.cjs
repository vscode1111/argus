const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..'), req = createRequire(path.join(repo, 'package.json'));

// A10: every MCP call card offers its own full response, for a Claude-named call and a Codex
// `kind: 'mcp'` call alike, live and from history. The webview is served from source like
// agent-strip-resize; host messages are simulated and outgoing ones recorded.
let dir, server, browser, port;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-mcp-cards-'));
  const { createServer } = await import(pathToFileURL(req.resolve('vite')).href);
  const react = (await import(pathToFileURL(req.resolve('@vitejs/plugin-react')).href)).default;
  const privateModules = path.resolve(process.env.ARGUS_PRIVATE_NODE_MODULES || path.join(repo, 'node_modules'));
  server = await createServer({ configFile: false, root: path.join(repo, 'webview'), plugins: [react()], resolve: { alias: { '@xyflow/react': path.join(privateModules, '@xyflow/react'), elkjs: path.join(privateModules, 'elkjs') } }, cacheDir: path.join(dir, 'vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen(); port = server.httpServer.address().port;
  browser = await req('@playwright/test').chromium.launch({ executablePath: process.env.ARGUS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
});
after(async () => { await browser?.close(); await server?.close(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

async function open(t) {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  t.after(() => page.close());
  await page.addInitScript(() => { window.__outgoing = []; const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); let factory; Object.defineProperty(window, 'acquireVsCodeApi', { configurable: true, set(value) { factory = value; }, get() { return () => { const api = factory(); return { ...api, postMessage(value) { window.__outgoing.push(value); return api.postMessage(value); } }; }; } }); });
  await page.route('**/*', route => new URL(route.request().url()).port === String(port) ? route.continue() : route.abort());
  await page.routeWebSocket(/\/agent(?:\?|$)/, () => {});
  await page.goto(`http://127.0.0.1:${port}/?mock=1`); await page.getByPlaceholder('Ask Argus').waitFor();
  const emit = (...values) => page.evaluate(list => { for (const data of list) window.dispatchEvent(new MessageEvent('message', { data })); }, values);
  await emit({ type: 'ws_status', connected: true }, { type: 'settings', settings: { verboseTools: false, showOutput: false } },
    { type: 'sessionLoaded', id: 'mcp-session', before: 0, messages: [] });
  const button = name => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const settle = () => page.waitForTimeout(150);
  const cards = page.locator('[class*="_toolCall_"]');
  return { page, emit, button, dialog, settle, cards };
}
const claude = (id, extra = {}) => ({ id, name: 'mcp__scub-inventory__stock_level', input: { sku: `scub-${id}` }, ...extra });
const codex = (id, extra = {}) => ({ id, kind: 'mcp', name: 'stock_level', input: { sku: `scub-${id}`, detail: 'mcpToolCall' }, ...extra });
const codexResult = text => JSON.stringify({ content: [{ type: 'text', text }], structuredContent: null, _meta: null });
async function openShows(view, index, name, marker, absent = []) {
  await view.button(name).nth(index).click();
  await view.dialog.waitFor({ timeout: 2500 });
  const text = await view.dialog.innerText();
  assert.ok(text.includes(marker), `${name} ${index} shows ${marker}`);
  for (const other of absent) assert.ok(!text.includes(other), `${name} ${index} does not show ${other}`);
  await view.page.keyboard.press('Escape');
  await view.dialog.waitFor({ state: 'detached', timeout: 2500 });
}

test('a direct MCP success has one Response control in every layout, live and from history', { timeout: 60000 }, async t => {
  const view = await open(t);
  await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call: claude('c-1') }, { type: 'tool_start', call: codex('x-1', { result: undefined }) });
  await view.settle();
  assert.equal(await view.button('Response').count(), 0, 'a pending call has no response yet');
  const pageText = await view.page.locator('body').innerText();
  assert.ok(!/\bnull\b|inProgress/.test(pageText), 'no status or null is shown as a response');
  await view.emit({ type: 'tool_end', call: claude('c-1', { result: 'units=1 TAIL-c1' }) }, { type: 'tool_end', call: codex('x-1', { result: codexResult('units=2 TAIL-x1') }) });
  await view.button('Response').nth(1).waitFor({ timeout: 2500 });
  for (const settings of [{ verboseTools: false, showOutput: false }, { verboseTools: true, showOutput: false }, { verboseTools: false, showOutput: true }, { verboseTools: true, showOutput: true }]) {
    await view.emit({ type: 'settings', settings });
    await view.settle();
    assert.equal(await view.button('Response').count(), 2, `two Response controls with ${JSON.stringify(settings)}`);
  }
  await openShows(view, 0, 'Response', 'TAIL-c1', ['TAIL-x1']);
  await openShows(view, 1, 'Response', 'TAIL-x1', ['TAIL-c1']);
  await view.emit({ type: 'done' });
  await view.settle();
  assert.equal(await view.button('Response').count(), 2, 'controls survive done');
  await openShows(view, 1, 'Response', 'TAIL-x1');

  await view.emit({ type: 'settings', settings: { verboseTools: false, showOutput: false } }, { type: 'sessionLoaded', id: 'mcp-history', before: 0, messages: [
    { id: 'reply', role: 'assistant', content: '', outcome: 'success', blocks: [
      { type: 'tool', call: claude('c-1', { result: 'units=1 TAIL-c1' }) }, { type: 'tool', call: codex('x-1', { result: codexResult('units=2 TAIL-x1') }) }] }] });
  await view.button('Response').nth(1).waitFor({ timeout: 2500 });
  assert.equal(await view.button('Response').count(), 2);
  await openShows(view, 0, 'Response', 'TAIL-c1', ['TAIL-x1']);
  assert.equal(await view.page.locator('[class*="_userMessage_"]').count(), 0, 'results add no user message');
});

test('MCP errors show their text; pending, empty and interrupted calls stay distinct', { timeout: 60000 }, async t => {
  const view = await open(t);
  await view.emit({ type: 'thinking_start' }, ...['e-1', 'e-3'].map(id => ({ type: 'tool_start', call: codex(id) })), { type: 'tool_start', call: claude('e-2') });
  await view.emit({ type: 'tool_end', call: codex('e-1', { error: true, result: 'scub-inventory offline TAIL-e1' }) },
    { type: 'tool_end', call: claude('e-2', { result: '' }) });
  await view.button('Error').waitFor({ timeout: 2500 });
  assert.equal(await view.page.getByText('Empty response', { exact: true }).count(), 1, 'an empty success says so');
  assert.equal(await view.page.getByText('Response unavailable', { exact: true }).count(), 0, 'a running call is not unavailable yet');
  await openShows(view, 0, 'Error', 'TAIL-e1');
  await view.emit({ type: 'done' });
  await view.page.getByText('Response unavailable', { exact: true }).waitFor({ timeout: 2500 });
  assert.equal(await view.page.getByText('Empty response', { exact: true }).count(), 1, 'done does not turn an empty success into an error');
  assert.equal(await view.button('Error').count(), 1);
  assert.equal(await view.cards.and(view.page.locator('[class*="_error_"]')).count(), 2, 'the error and the interrupted call are marked, the empty success is not');

  await view.emit({ type: 'sessionLoaded', id: 'mcp-history', before: 0, messages: [{ id: 'reply', role: 'assistant', content: '', outcome: 'success', blocks: [
    { type: 'tool', call: codex('e-1', { error: true, result: 'scub-inventory offline TAIL-e1' }) }, { type: 'tool', call: claude('e-2', { result: '' }) }, { type: 'tool', call: codex('e-3') }] }] });
  await view.page.getByText('Response unavailable', { exact: true }).waitFor({ timeout: 2500 });
  assert.equal(await view.page.getByText('Empty response', { exact: true }).count(), 1);
  await openShows(view, 0, 'Error', 'TAIL-e1');
});

test('three same-name MCP calls never merge and each opens only its own response', { timeout: 60000 }, async t => {
  const view = await open(t);
  // Claude-named calls with no summary: on the old card they were name-only and merged into a
  // counted row. (A Codex `kind: 'mcp'` call is never name-only, like any non-generic kind.)
  const bare = (id, extra = {}) => ({ id, name: 'mcp__scub-inventory__stock_level', input: {}, ...extra });
  const ends = { 'mcp-a': { result: 'units=1 TAIL-a' }, 'mcp-b': { result: 'units=2 TAIL-b' }, 'mcp-c': { error: true, result: 'shelf locked TAIL-c' } };
  const assertSeparate = async label => {
    await view.settle();
    assert.equal(await view.page.getByText(/^×\d+$/).count(), 0, `${label}: no counted row`);
    await view.button('Error').waitFor({ timeout: 2500 });
    assert.equal(await view.button('Response').count(), 2, label);
    await openShows(view, 0, 'Response', 'TAIL-a', ['TAIL-b', 'TAIL-c']);
    await openShows(view, 1, 'Response', 'TAIL-b', ['TAIL-a', 'TAIL-c']);
    await openShows(view, 0, 'Error', 'TAIL-c', ['TAIL-a', 'TAIL-b']);
  };
  await view.emit({ type: 'thinking_start' }, ...Object.keys(ends).map(id => ({ type: 'tool_start', call: bare(id) })));
  await view.settle();
  assert.equal(await view.page.getByText(/^×\d+$/).count(), 0, 'pending MCP calls do not group');
  await view.emit(...['mcp-c', 'mcp-a', 'mcp-b'].map(id => ({ type: 'tool_end', call: bare(id, ends[id]) })));
  await assertSeparate('live');
  await view.emit({ type: 'done' });
  await assertSeparate('after done');
  await view.emit({ type: 'sessionLoaded', id: 'mcp-history', before: 0, messages: Object.keys(ends).map((id, index) => ({
    id: `reply:block:${index}`, role: 'assistant', content: '', outcome: index === 2 ? 'success' : undefined, blocks: [{ type: 'tool', call: bare(id, ends[id]) }] })) });
  await assertSeparate('segmented history');
  // Control: ordinary name-only tools still group.
  await view.emit({ type: 'sessionLoaded', id: 'search-history', before: 0, messages: [{ id: 'reply', role: 'assistant', content: '', outcome: 'success',
    blocks: ['s-1', 's-2'].map(id => ({ type: 'tool', call: { id, name: 'webSearch', input: { detail: 'webSearch' }, result: 'Complete' } })) }] });
  await view.page.getByText('×2', { exact: true }).waitFor({ timeout: 2500 });
});

test('a long literal response stays closed, opens as text without fetching files and survives done', { timeout: 60000 }, async t => {
  const view = await open(t);
  const body = ['col\tvalue', ...Array.from({ length: 12 }, (_, i) => `row-${i}\tunits=${i * 3} <img src=x onerror="window.__a10=1"> [image omitted]`), 'TAIL-long'].join('\n');
  assert.ok(body.length > 600);
  const call = claude('long-1', { input: { path: 'C:/scub/report.png', page: 'index.html' } });
  await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call }, { type: 'tool_end', call: { ...call, result: body } });
  await view.button('Response').waitFor({ timeout: 2500 });
  assert.ok(!(await view.page.locator('body').innerText()).includes('TAIL-long'), 'the full body is not rendered until opened');
  await view.button('Response').click();
  await view.dialog.waitFor({ timeout: 2500 });
  const shown = await view.dialog.locator('pre').textContent();
  assert.equal(shown, body, 'exact text, tabs and line breaks kept');
  assert.equal(await view.dialog.locator('img').count(), 0, 'markup is text');
  await view.emit({ type: 'done' });
  await view.settle();
  assert.ok((await view.dialog.innerText()).includes('TAIL-long'), 'done does not close or blank the dialog');
  await view.page.keyboard.press('Escape');
  await view.dialog.waitFor({ state: 'detached', timeout: 2500 });
  await view.button('Response').focus();
  await view.page.keyboard.press('Enter');
  await view.dialog.waitFor({ timeout: 2500 });
  assert.ok((await view.dialog.innerText()).includes('TAIL-long'), 'reopens from the keyboard');
  const fetched = await view.page.evaluate(() => ({ outgoing: window.__outgoing.map(message => message.type), executed: window.__a10 }));
  assert.equal(fetched.executed, undefined);
  for (const type of ['openFile', 'readFilePreview', 'readToolImage', 'mediaUrl']) assert.ok(!fetched.outgoing.includes(type), `no ${type}`);
});
