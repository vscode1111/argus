const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { CLAUDE_MCP_NAME, mcpContent, mcpItem, runningItem, claudeCall, failures, replaySizes, loadClaudeTranscript,
  claudeNotification, claudeLateResult, claudeEndings, claudeCutTranscript } = require('./fixtures/mcp-items.cjs');
const repo = path.resolve(__dirname, '..'), req = createRequire(path.join(repo, 'package.json'));

// A10: every MCP call card offers its own full response, for a Claude-named call and a Codex
// `kind: 'mcp'` call alike, live and from history. The webview is served from source like
// agent-strip-resize; host messages are simulated and outgoing ones recorded. Codex calls come from
// the compiled mapper (replayThread) and history pages from the compiled pager (latestPage).
const { replayThread } = require(path.join(repo, 'out/backend/providers/codex'));
const { latestPage } = require(path.join(repo, 'out/backend/sessionPages'));
const userItem = { type: 'userMessage', id: 'inventory-user', content: [{ type: 'text', text: 'check stock' }] };
const replay = (items, status = 'completed') => replayThread({ turns: [{ id: 'inventory-turn', status, items: [userItem, ...items] }] });
const mapped = item => replay([item], 'inProgress')[1].blocks[0].call;
const history = messages => ({ type: 'sessionLoaded', id: 'inventory-history', before: 0, messages });
const HOST_READS = ['openFile', 'readFilePreview', 'readToolImage', 'mediaUrl', 'toolAnswer'];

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

// Simulated host: the page's outgoing messages are recorded in window.__outgoing and still forwarded.
function hostShim() {
  window.__outgoing = [];
  // A lost socket would replace the transcript with a disconnected notice; keep the page "connected".
  const dispatch = window.dispatchEvent.bind(window);
  window.dispatchEvent = event => event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event);
  let factory;
  Object.defineProperty(window, 'acquireVsCodeApi', {
    configurable: true,
    set(value) { factory = value; },
    get() {
      return () => {
        const api = factory();
        return { ...api, postMessage(value) { window.__outgoing.push(value); return api.postMessage(value); } };
      };
    },
  });
}

async function open(t) {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  t.after(() => page.close());
  await page.addInitScript(hostShim);
  await page.route('**/*', route => new URL(route.request().url()).port === String(port) ? route.continue() : route.abort());
  await page.routeWebSocket(/\/agent(?:\?|$)/, () => {});
  await page.goto(`http://127.0.0.1:${port}/?mock=1`); await page.getByPlaceholder('Ask Argus').waitFor();
  const emit = (...values) => page.evaluate(list => { for (const data of list) window.dispatchEvent(new MessageEvent('message', { data })); }, values);
  await emit({ type: 'ws_status', connected: true }, { type: 'settings', settings: { verboseTools: false, showOutput: false } },
    { type: 'sessionLoaded', id: 'mcp-session', before: 0, messages: [] });
  const button = name => page.getByRole('button', { name, exact: true });
  const label = text => page.getByText(text, { exact: true });
  const unavailable = label('Response unavailable');
  const dialog = page.getByRole('dialog');
  const settle = () => page.waitForTimeout(150);
  const cards = page.locator('[class*="_toolCall_"]');
  const outgoing = () => page.evaluate(() => window.__outgoing.map(message => message.type));
  return { page, emit, button, label, unavailable, dialog, settle, cards, outgoing };
}
const codex = (id, extra = {}) => ({ id, kind: 'mcp', name: 'stock_level', input: { sku: `sku-${id}`, detail: 'mcpToolCall' }, ...extra });
const codexResult = text => JSON.stringify(mcpContent(text));
const offline = { error: true, result: `${failures.offline} TAIL-e1` };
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
  await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call: claudeCall('c-1') }, { type: 'tool_start', call: codex('x-1', { result: undefined }) });
  await view.settle();
  assert.equal(await view.button('Response').count(), 0, 'a pending call has no response yet');
  const pageText = await view.page.locator('body').innerText();
  assert.ok(!/\bnull\b|inProgress/.test(pageText), 'no status or null is shown as a response');
  await view.emit({ type: 'tool_end', call: claudeCall('c-1', { result: 'units=1 TAIL-c1' }) }, { type: 'tool_end', call: codex('x-1', { result: codexResult('units=2 TAIL-x1') }) });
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

  await view.emit({ type: 'settings', settings: { verboseTools: false, showOutput: false } }, history([
    { id: 'reply', role: 'assistant', content: '', outcome: 'success', blocks: [
      { type: 'tool', call: claudeCall('c-1', { result: 'units=1 TAIL-c1' }) }, { type: 'tool', call: codex('x-1', { result: codexResult('units=2 TAIL-x1') }) }] }]));
  await view.button('Response').nth(1).waitFor({ timeout: 2500 });
  assert.equal(await view.button('Response').count(), 2);
  await openShows(view, 0, 'Response', 'TAIL-c1', ['TAIL-x1']);
  assert.equal(await view.page.locator('[class*="_userMessage_"]').count(), 0, 'results add no user message');
});

test('MCP errors show their text; pending, empty and interrupted calls stay distinct', { timeout: 60000 }, async t => {
  const view = await open(t);
  await view.emit({ type: 'thinking_start' }, ...['e-1', 'e-3'].map(id => ({ type: 'tool_start', call: codex(id) })), { type: 'tool_start', call: claudeCall('e-2') });
  await view.emit({ type: 'tool_end', call: codex('e-1', offline) }, { type: 'tool_end', call: claudeCall('e-2', { result: '' }) });
  await view.button('Error').waitFor({ timeout: 2500 });
  assert.equal(await view.label('Empty response').count(), 1, 'an empty success says so');
  assert.equal(await view.unavailable.count(), 0, 'a running call is not unavailable yet');
  await openShows(view, 0, 'Error', 'TAIL-e1');
  await view.emit({ type: 'done' });
  await view.unavailable.waitFor({ timeout: 2500 });
  assert.equal(await view.label('Empty response').count(), 1, 'done does not turn an empty success into an error');
  assert.equal(await view.button('Error').count(), 1);
  assert.equal(await view.cards.and(view.page.locator('[class*="_error_"]')).count(), 2, 'the error and the interrupted call are marked, the empty success is not');

  await view.emit(history([{ id: 'reply', role: 'assistant', content: '', outcome: 'success', blocks: [
    { type: 'tool', call: codex('e-1', offline) }, { type: 'tool', call: claudeCall('e-2', { result: '' }) }, { type: 'tool', call: codex('e-3') }] }]));
  await view.unavailable.waitFor({ timeout: 2500 });
  assert.equal(await view.label('Empty response').count(), 1);
  await openShows(view, 0, 'Error', 'TAIL-e1');
});

test('three same-name MCP calls never merge and each opens only its own response', { timeout: 60000 }, async t => {
  const view = await open(t);
  // Claude-named calls with no summary: on the old card they were name-only and merged into a
  // counted row. (A Codex `kind: 'mcp'` call is never name-only, like any non-generic kind.)
  const bare = (id, extra = {}) => claudeCall(id, { input: {}, ...extra });
  const ends = { 'mcp-a': { result: 'units=1 TAIL-a' }, 'mcp-b': { result: 'units=2 TAIL-b' }, 'mcp-c': { error: true, result: `${failures.locked} TAIL-c` } };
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
  await view.emit(history(Object.keys(ends).map((id, index) => ({
    id: `reply:block:${index}`, role: 'assistant', content: '', outcome: index === 2 ? 'success' : undefined, blocks: [{ type: 'tool', call: bare(id, ends[id]) }] }))));
  await assertSeparate('segmented history');
  // Control: ordinary name-only tools still group.
  await view.emit(history([{ id: 'reply', role: 'assistant', content: '', outcome: 'success',
    blocks: ['s-1', 's-2'].map(id => ({ type: 'tool', call: { id, name: 'webSearch', input: { detail: 'webSearch' }, result: 'Complete' } })) }]));
  await view.label('×2').waitFor({ timeout: 2500 });
});

test('a long literal response stays closed, opens as text without fetching files and survives done', { timeout: 60000 }, async t => {
  const view = await open(t);
  const body = ['col\tvalue', ...Array.from({ length: 12 }, (_, i) => `row-${i}\tunits=${i * 3} <img src=x onerror="window.__a10=1"> [image omitted]`), 'TAIL-long'].join('\n');
  assert.ok(body.length > 600);
  const call = claudeCall('long-1', { input: { path: 'C:/inventory/report.png', page: 'index.html' } });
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
  assert.equal(await view.page.evaluate(() => window.__a10), undefined);
  const sent = await view.outgoing();
  for (const type of HOST_READS) assert.ok(!sent.includes(type), `no ${type}`);
});

// Review round 1, finding 1: explicit MCP identity wins over every built-in rule chosen by name. The
// argument shapes are the MCP server's own, not the built-in schema.
test('MCP tools named like built-ins render as generic MCP cards with one Response and no host reads', { timeout: 90000 }, async t => {
  const view = await open(t);
  const line = 'x'.repeat(400);
  const collisions = { TodoWrite: { todos: 'restock shelves' }, AskUserQuestion: { questions: 'which shelf?' }, Grep: { pattern: 'stock' },
    Glob: { pattern: '*.csv' }, Bash: { command: 'count stock' }, Read: { file_path: 'C:/inventory/chart.png' } };
  const items = Object.entries(collisions).map(([tool, args], index) => mcpItem(`dup-${index}`, { tool, arguments: args, result: mcpContent(`${line} TAIL-${tool}`) }));
  const names = Object.keys(collisions);
  const specialized = () => view.page.locator('[class*="_toolFileLink_"], [class*="_todoList_"], [class*="_askDialog_"], [class*="_toolResultCount_"], [class*="_toolResultInline_"]');
  const assertGeneric = async label => {
    for (const settings of [{ verboseTools: false }, { verboseTools: true }]) {
      await view.emit({ type: 'settings', settings: { showOutput: false, ...settings } });
      await view.settle();
      const where = `${label}, ${settings.verboseTools ? 'verbose' : 'compact'}`;
      assert.equal(await view.button('Response').count(), names.length, `${where}: one Response per MCP card`);
      assert.equal(await view.button('Out').count() + await view.page.getByRole('link', { name: 'Out', exact: true }).count(), 0, `${where}: no Bash Out`);
      assert.equal(await specialized().count(), 0, `${where}: no file link, todo list, question form or result count`);
      const text = await view.page.locator('body').innerText();
      for (const name of names) assert.ok(!text.includes(`TAIL-${name}`), `${where}: ${name} body stays closed`);
      await view.page.getByPlaceholder('Ask Argus').waitFor({ timeout: 1000 });
    }
    for (const [index, name] of names.entries()) await openShows(view, index, 'Response', `TAIL-${name}`);
    const sent = await view.outgoing();
    for (const type of HOST_READS) assert.ok(!sent.includes(type), `${label}: no ${type}`);
  };
  await view.emit({ type: 'thinking_start' }, ...items.map(item => ({ type: 'tool_start', call: mapped(runningItem(item.id, { tool: item.tool, arguments: item.arguments })) })),
    { type: 'text_chunk', text: 'Stock check continues.' });
  await view.label('Stock check continues.').waitFor({ timeout: 2500 });
  await view.emit(...items.map(item => ({ type: 'tool_end', call: mapped(item) })));
  await assertGeneric('live');
  await view.emit({ type: 'done' });
  await assertGeneric('after done');
  // Reopen from history next to ordinary built-ins, which keep their own behavior.
  const command = { type: 'commandExecution', id: 'cmd-1', command: 'echo stock', aggregatedOutput: 'stock', exitCode: 0, status: 'completed' };
  const messages = replay([...items, command]);
  messages[1].blocks.push({ type: 'tool', call: { id: 'read-1', name: 'Read', input: { file_path: 'C:/inventory/notes.txt' }, result: 'notes' } },
    { type: 'tool', call: { id: 'todo-1', name: 'TodoWrite', input: { todos: [{ id: '1', content: 'Count shelves', status: 'pending' }] } } });
  await view.emit({ type: 'settings', settings: { verboseTools: false, showOutput: false } }, history(messages));
  await view.button('Response').nth(names.length - 1).waitFor({ timeout: 2500 });
  assert.equal(await view.page.getByRole('link', { name: 'Out', exact: true }).count(), 1, 'control: the real command keeps its Out link');
  assert.equal(await view.page.locator('[class*="_toolFileLink_"]').count(), 1, 'control: the real Read keeps its file link');
  assert.equal(await view.page.locator('[class*="_todoList_"]').count(), 1, 'control: the real TodoWrite keeps its list');
  assert.equal(await view.button('Response').count(), names.length);
  for (const [index, name] of names.entries()) await openShows(view, index, 'Response', `TAIL-${name}`);
  const sent = await view.outgoing();
  for (const type of HOST_READS) assert.ok(!sent.includes(type), `history: no ${type}`);
});

test('an MCP tool named AskUserQuestion does not pause the turn for an answer', { timeout: 60000 }, async t => {
  const view = await open(t);
  await view.page.evaluate(() => {
    window.__notified = [];
    window.Notification = class { static permission = 'granted'; constructor(title, options) { window.__notified.push(options?.body); } close() {} };
  });
  const asked = () => view.page.evaluate(() => window.__notified.filter(body => body === 'Waiting for your answer').length);
  await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call: mapped(runningItem('ask', { tool: 'AskUserQuestion', arguments: { questions: 'which shelf?' } })) });
  await view.settle();
  assert.equal(await asked(), 0, 'no question notification for the MCP call');
  // Control: the built-in question pauses the same turn, and once answered the next one pauses
  // it again; the MCP call still running must not hold the first pause open.
  const question = id => ({ id, name: 'AskUserQuestion', input: { questions: [{ question: 'Which shelf?', header: 'Shelf', options: [{ label: 'North' }] }] } });
  await view.emit({ type: 'tool_start', call: question('ask-1') });
  await view.page.waitForFunction(() => window.__notified.includes('Waiting for your answer'), null, { timeout: 2500 });
  await view.emit({ type: 'tool_end', call: { ...question('ask-1'), result: JSON.stringify({ answers: { 'Which shelf?': 'North' } }) } });
  await view.settle();
  await view.emit({ type: 'tool_start', call: question('ask-2') });
  await view.page.waitForFunction(() => window.__notified.filter(body => body === 'Waiting for your answer').length === 2, null, { timeout: 2500 });
});

// Review round 1, finding 3: absence, an empty object, an empty string and a bodyless error stay apart.
test('MCP terminal states: absent, empty content, empty string and a bodyless error', { timeout: 60000 }, async t => {
  const view = await open(t);
  const absent = mcpItem('t-absent'), emptyContent = mcpItem('t-empty', { result: mcpContent() });
  const claudeEmpty = claudeCall('t-blank'), claudeBare = claudeCall('t-bare');
  const assertStates = async label => {
    await view.unavailable.waitFor({ timeout: 2500 });
    assert.equal(await view.unavailable.count(), 1, `${label}: the absent result`);
    assert.equal(await view.label('Empty response').count(), 1, `${label}: only the empty string`);
    assert.equal(await view.button('Response').count(), 1, `${label}: the empty content list`);
    assert.equal(await view.button('Error').count(), 1, `${label}: the bodyless error opens an explanation`);
    assert.equal(await view.cards.and(view.page.locator('[class*="_error_"]')).count(), 1, `${label}: only the error is marked failed`);
    await openShows(view, 0, 'Response', '"content"'); // a JSON response opens as a tree
    await openShows(view, 0, 'Error', 'without details');
  };
  await view.emit({ type: 'thinking_start' }, ...[absent, emptyContent].map(item => ({ type: 'tool_start', call: mapped(runningItem(item.id)) })),
    { type: 'tool_start', call: claudeEmpty }, { type: 'tool_start', call: claudeBare });
  await view.emit(...[absent, emptyContent].map(item => ({ type: 'tool_end', call: mapped(item) })),
    { type: 'tool_end', call: { ...claudeEmpty, result: '' } }, { type: 'tool_end', call: { ...claudeBare, result: '', error: true } });
  await assertStates('live');
  await view.emit({ type: 'done' });
  await assertStates('after done');
  const messages = replay([absent, emptyContent]);
  messages[1].blocks.push({ type: 'tool', call: { ...claudeEmpty, result: '' } }, { type: 'tool', call: { ...claudeBare, result: '', error: true } });
  await view.emit(history(messages));
  await view.settle();
  await assertStates('history');
});

// Review round 1, finding 2: a reply split above 128 KiB keeps its outcome only on its last segment.
test('an MCP call cut off by an ended turn stays settled in small and segmented replays of both providers', { timeout: 90000 }, async t => {
  const view = await open(t);
  const pending = () => view.page.locator('[class*="_toolNamePending_"]');
  // Codex from an interrupted turn; Claude from its transcript reader, where a later prompt or a hidden
  // notification (review round 3, 3.1), alone or with the skipped placeholder, ends the turn.
  const cases = replaySizes.flatMap(({ size }) => [
    [`Codex ${size}`, latestPage(replay([runningItem('cut'), mcpItem('big', { result: mcpContent(`${'y'.repeat(size)} TAIL-big`) })], 'interrupted')).messages],
    ...Object.entries(claudeEndings).map(([ending, after]) => [`Claude ${size} ended by ${ending}`, latestPage(loadClaudeTranscript(dir, claudeCutTranscript(size, after))).messages]),
  ]);
  for (const [name, messages] of cases) for (const verboseTools of [false, true]) {
    const where = `${name}, ${verboseTools ? 'verbose' : 'compact'}`;
    await view.emit({ type: 'settings', settings: { verboseTools, showOutput: false } }, history(messages));
    await view.button('Response').waitFor({ timeout: 2500 });
    await view.settle();
    assert.equal(await view.unavailable.count(), 1, `${where}: the cut call is unavailable`);
    assert.equal(await pending().count(), 0, `${where}: nothing pulses`);
    await openShows(view, 0, 'Response', 'TAIL-big');
  }
  // Control: a result that arrives after the hidden boundary opens as a success.
  await view.emit(history(latestPage(loadClaudeTranscript(dir, claudeCutTranscript(135000, [claudeNotification, claudeLateResult]))).messages));
  await view.button('Response').nth(1).waitFor({ timeout: 2500 });
  await view.settle();
  assert.equal(await view.unavailable.count(), 0, 'the late result is not unavailable');
  await openShows(view, 0, 'Response', 'TAIL-late', ['TAIL-big']);
  // Control: a call of a running turn still pulses and has no state yet.
  await view.emit(history([]), { type: 'thinking_start' }, { type: 'tool_start', call: mapped(runningItem('live')) });
  await pending().first().waitFor({ timeout: 2500 });
  assert.equal(await view.unavailable.count(), 0);
});

// Review round 1, finding 4: the dialog takes focus, keeps it and gives it back.
test('the response dialog holds keyboard focus and returns it, also after the row remounts', { timeout: 60000 }, async t => {
  const view = await open(t);
  const body = Array.from({ length: 600 }, (_, i) => `row-${i} units=${i}`).join('\n') + '\nTAIL-focus';
  const call = claudeCall('focus-1');
  const focusInDialog = () => view.page.evaluate(title => document.activeElement?.closest('[role="dialog"]')?.getAttribute('aria-label') === title, `${CLAUDE_MCP_NAME} response`);
  const focusOnOpener = () => view.page.evaluate(() => document.activeElement?.textContent === 'Response' && document.activeElement.tagName === 'BUTTON');
  await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call }, { type: 'tool_end', call: { ...call, result: body } });
  await view.button('Response').focus();
  await view.page.keyboard.press('Enter');
  await view.dialog.waitFor({ timeout: 2500 });
  assert.equal(await focusInDialog(), true, 'focus moves into the dialog');
  await view.page.keyboard.press('PageDown');
  await view.page.waitForFunction(() => document.querySelector('[role="dialog"] pre').scrollTop > 0, null, { timeout: 2500 });
  for (let i = 0; i < 4; i++) { await view.page.keyboard.press('Tab'); assert.equal(await focusInDialog(), true, `Tab ${i + 1} stays in the dialog`); }
  // An even number of Tabs is back on the text; Enter there must not reach the opener behind.
  await view.page.keyboard.press('Enter');
  await view.settle();
  assert.equal(await view.dialog.count(), 1, 'Enter does not open a second dialog');
  await view.page.keyboard.press('Shift+Tab');
  assert.equal(await focusInDialog(), true, 'Shift+Tab stays in the dialog');
  await view.page.keyboard.press('Escape');
  await view.dialog.waitFor({ state: 'detached', timeout: 2500 });
  assert.equal(await focusOnOpener(), true, 'focus returns to the opener');
  // Open while streaming, finish the turn (the row remounts as a committed message), then close.
  await view.page.keyboard.press('Enter');
  await view.dialog.waitFor({ timeout: 2500 });
  await view.emit({ type: 'done' });
  await view.settle();
  await view.page.keyboard.press('Escape');
  await view.dialog.waitFor({ state: 'detached', timeout: 2500 });
  assert.equal(await focusOnOpener(), true, 'focus returns to the remounted opener');
});

// Review round 2, finding 2.1: an async question that arrives behind an open response mounts with its own
// autofocus. The response must keep focus and keys, and the question must answer normally once it closes.
test('a question arriving behind an open response cannot take its focus or send an answer', { timeout: 90000 }, async t => {
  const title = `${CLAUDE_MCP_NAME} response`;
  const question = replay([{ type: 'agentMessage', id: 'inventory-question', text: 'Which shelf?', delivery: 'async',
    questions: [{ title: 'Which shelf?', options: ['North', 'South'] }] }])[1].interaction;
  const body = Array.from({ length: 600 }, (_, i) => `row-${i} units=${i}`).join('\n') + '\nTAIL-question';
  for (const verboseTools of [false, true]) {
    const view = await open(t), where = verboseTools ? 'verbose' : 'compact';
    const response = view.page.getByRole('dialog', { name: title });
    const focusInResponse = () => view.page.evaluate(title => document.activeElement?.closest('[role="dialog"]')?.getAttribute('aria-label') === title, title);
    const sends = () => view.page.evaluate(() => window.__outgoing.filter(message => message.type === 'send'));
    const call = claudeCall('question-1');
    await view.emit({ type: 'settings', settings: { verboseTools, showOutput: false } }, { type: 'sessionId', id: 'codex:inventory' },
      { type: 'workspaceInfo', path: 'C:/inventory' }, { type: 'thinking_start' }, { type: 'tool_start', call }, { type: 'tool_end', call: { ...call, result: body } });
    await view.button('Response').focus();
    await view.page.keyboard.press('Enter');
    await response.waitFor({ timeout: 2500 });
    await view.emit({ type: 'text_chunk', text: 'Which shelf?' }, { type: 'interaction', request: question });
    await view.page.getByText('Your input is needed', { exact: true }).waitFor({ timeout: 2500 });
    await view.settle();
    assert.equal(await focusInResponse(), true, `${where}: the response keeps focus when the question mounts`);
    // What the review typed (Space, Tab, Enter), with Tab cycling through Close but never activating it.
    for (const key of ['Space', 'ArrowDown', 'Tab', 'Tab', 'Enter', 'Space', 'Shift+Tab', 'Shift+Tab', 'Enter']) {
      await view.page.keyboard.press(key);
      assert.equal(await focusInResponse(), true, `${where}: ${key} stays in the response`);
    }
    await view.settle();
    assert.equal(await view.page.locator('input[type="radio"]:checked').count(), 0, `${where}: no answer was chosen`);
    assert.deepEqual(await sends(), [], `${where}: nothing was sent`);
    assert.equal(await response.count(), 1, `${where}: the response is still open`);
    await view.page.keyboard.press('Escape');
    await response.waitFor({ state: 'detached', timeout: 2500 });
    await view.page.getByRole('radio', { name: 'North' }).check();
    await view.page.getByRole('button', { name: 'Submit answers' }).click();
    await view.page.waitForFunction(() => window.__outgoing.some(message => message.type === 'send'), null, { timeout: 2500 });
    const sent = await sends();
    assert.equal(sent.length, 1, `${where}: the question answers once after the response closes`);
    assert.equal(sent[0].expectedInteractionId, question.id);
    assert.match(sent[0].text, /Which shelf\?\nNorth/);
  }
});

// A10.1: the Response / Error control sits on the call's own row, right after the name and the arguments.
// Long arguments truncate before it; at a narrow width it neither wraps nor leaves the row.
test('the MCP response control stays on the call row in narrow and wide layouts, live and reopened', { timeout: 120000 }, async t => {
  const view = await open(t);
  const long = `${'north-shelf-'.repeat(40)}TAIL-arg`;
  const calls = [
    claudeCall('row-ok', { input: { sku: long }, result: 'units=4 TAIL-row' }),
    codex('row-err', { input: { sku: long, detail: 'mcpToolCall' }, ...offline }),
    claudeCall('row-empty', { input: { sku: long }, result: '' }),
    claudeCall('row-short', { input: { sku: 'f792d15c' }, result: 'units=5 TAIL-short' }),
  ];
  const controls = ['Response', 'Error', 'Empty response', 'Response'];
  const rows = () => view.page.evaluate(() => {
    const box = el => {
      if (!el) return null;
      const { top, bottom, left, right } = el.getBoundingClientRect();
      return { top, bottom, left, right };
    };
    // The colour a theme variable resolves to, in the same form as a computed colour.
    const tokenColor = variable => {
      const probe = document.body.appendChild(document.createElement('span'));
      probe.style.color = `var(${variable})`;
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    return Array.from(document.querySelectorAll('[class*="_toolCall_"]')).map(card => {
      const control = card.querySelector('[data-preview-key], [class*="_toolResultInline_"], [class*="_toolResultEmpty_"]');
      const summary = card.querySelector('[class*="_toolSummary_"]');
      const name = card.querySelector('[class*="_toolName_"]');
      // Where the argument text ends, so an over-wide summary box cannot hide a gap before the control.
      let summaryText = null;
      if (summary) {
        summaryText = document.createRange();
        summaryText.selectNodeContents(summary);
      }
      // Verbose: where the JSON arguments (the text after the call row) begin.
      const args = card.querySelector('[class*="_toolInput_"]')?.lastChild;
      let argsTop = null;
      if (args?.nodeType === Node.TEXT_NODE) {
        // The first visible character: a leading line break would sit on the line the JSON should use.
        const first = args.data.search(/\S/);
        const range = document.createRange();
        range.setStart(args, first);
        range.setEnd(args, first + 1);
        argsTop = range.getBoundingClientRect().top;
      }
      return {
        argsTop,
        text: control?.textContent,
        error: /_error_/.test(card.className),
        width: document.documentElement.clientWidth,
        card: box(card),
        name: box(name),
        control: box(control),
        summary: box(summary),
        summaryText: box(summaryText),
        truncated: !!summary && summary.scrollWidth > summary.clientWidth,
        nameTruncated: name.scrollWidth > name.clientWidth,
        nameBackground: getComputedStyle(name).backgroundColor,
        color: getComputedStyle(control).color,
        borderColor: getComputedStyle(control).borderTopColor,
        errorToken: tokenColor('--vscode-errorForeground'),
        linkToken: tokenColor('--vscode-textLink-foreground'),
      };
    });
  });
  const middle = rect => (rect.top + rect.bottom) / 2;

  // At the narrowest width the arguments are gone and the name gives way, never the control.
  const assertOnRow = async (label, verboseTools, narrowest) => {
    await view.emit({ type: 'settings', settings: { verboseTools, showOutput: false } });
    await view.settle();
    const where = `${label}, ${verboseTools ? 'verbose' : 'compact'}`;
    const found = await rows();
    assert.deepEqual(found.map(row => row.text), controls, `${where}: one control per card`);
    assert.deepEqual(found.map(row => row.error), [false, true, false, false], `${where}: only the Error card is marked`);

    // With output hidden the Error control itself reads as a failure; Response keeps the link colour.
    const [response, failure] = found;
    assert.notEqual(failure.color, response.color, `${where}: Error and Response differ in colour`);
    assert.deepEqual(
      [failure.color, failure.borderColor],
      [failure.errorToken, failure.errorToken],
      `${where}: Error uses the theme's error colour`,
    );
    for (const row of [found[0], found[3]]) {
      assert.deepEqual([row.color, row.borderColor], [row.linkToken, row.linkToken], `${where}: Response keeps the link colour`);
    }
    for (const [index, row] of found.entries()) {
      const at = `${where}, card ${index + 1} (${row.text})`;
      assert.ok(Math.abs(middle(row.control) - middle(row.name)) <= 2,
        `${at}: control at y ${middle(row.control)}, call row at y ${middle(row.name)}`);
      assert.ok(row.control.right <= Math.min(row.card.right, row.width) + 0.5, `${at}: control ends inside the row`);
      if (!verboseTools) assert.ok(row.summary.right <= row.control.left, `${at}: arguments end before the control`);
      const before = verboseTools ? row.name.right : Math.min(row.summary.right, row.summaryText.right);
      const gap = row.control.left - before;
      assert.ok(gap >= 0 && gap <= 9, `${at}: control right after the ${verboseTools ? 'name' : 'arguments'}, ${gap}px away`);
      if (verboseTools) {
        assert.equal(row.nameBackground, 'rgba(0, 0, 0, 0)', `${at}: inside the box the name is plain text, as before`);
        const rowBottom = Math.max(row.name.bottom, row.control.bottom);
        assert.ok(row.argsTop >= rowBottom - 1 && row.argsTop - rowBottom < 6,
          `${at}: arguments start on the next line, ${row.argsTop - rowBottom}px below the call row`);
      }
      if (narrowest) continue;
      assert.equal(row.nameTruncated, false, `${at}: the name is whole`);
      if (!verboseTools) assert.equal(row.truncated, index < 3, `${at}: only the long arguments are truncated`);
    }

    // Accessible names and the Tab order of the controls stay as they were on their own line.
    assert.equal(await view.button('Response').count(), 2, `${where}: Response by name`);
    assert.equal(await view.button('Error').count(), 1, `${where}: Error by name`);
    await view.button('Response').first().focus();
    const order = [];
    for (let i = 0; i < 2; i++) {
      await view.page.keyboard.press('Tab');
      order.push(await view.page.evaluate(() => document.activeElement?.getAttribute('data-preview-key')));
    }
    assert.deepEqual(order, ['row-err:response', 'row-short:response'], `${where}: Tab visits the controls in card order`);
  };

  const viewports = { narrowest: 240, narrow: 360, wide: 1400 };
  const everyLayout = async label => {
    for (const [size, width] of Object.entries(viewports)) {
      await view.page.setViewportSize({ width, height: 900 });
      for (const verboseTools of [false, true]) await assertOnRow(`${label}, ${size}`, verboseTools, size === 'narrowest');
    }
  };

  await view.emit(
    { type: 'thinking_start' },
    ...calls.map(call => ({ type: 'tool_start', call: { ...call, result: undefined, error: undefined } })),
  );
  await view.emit(...calls.map(call => ({ type: 'tool_end', call })));
  await view.button('Error').waitFor({ timeout: 2500 });
  await everyLayout('live');

  await view.emit({ type: 'done' }, history([
    { id: 'reply', role: 'assistant', content: '', outcome: 'success', blocks: calls.map(call => ({ type: 'tool', call })) },
  ]));
  await view.button('Error').waitFor({ timeout: 2500 });
  await everyLayout('reopened');

  // VS Code supplies its theme as a body class and CSS variables; the harness page ships the dark set.
  // Light+ values, so both themes the webview can receive are covered.
  await view.page.evaluate(() => {
    document.body.classList.replace('vscode-dark', 'vscode-light');
    document.documentElement.style.setProperty('--vscode-errorForeground', '#a1260d');
    document.documentElement.style.setProperty('--vscode-textLink-foreground', '#006ab1');
  });
  await view.page.setViewportSize({ width: 360, height: 900 });
  const [light] = await rows();
  assert.deepEqual([light.errorToken, light.linkToken], ['rgb(161, 38, 13)', 'rgb(0, 106, 177)'], 'the light theme is applied');
  for (const verboseTools of [false, true]) await assertOnRow('reopened, narrow, light theme', verboseTools, false);
  await openShows(view, 0, 'Error', 'TAIL-e1');
  await openShows(view, 1, 'Response', 'TAIL-short', ['TAIL-row']);
});

// A10.1 review round 1, finding 2: a layout change that arrives while an MCP control holds focus keeps that
// focus, so Enter opens the response without refocusing. Both directions, Response and Error, live and reopened.
test('a focused MCP control keeps focus when the layout switches, live and reopened', { timeout: 90000 }, async t => {
  const view = await open(t);
  await view.page.setViewportSize({ width: 320, height: 900 });
  const calls = [
    claudeCall('focus-ok', { result: 'units=6 TAIL-ok' }),
    codex('focus-err', offline),
  ];
  const targets = [
    { name: 'Response', key: 'focus-ok:response', marker: 'TAIL-ok' },
    { name: 'Error', key: 'focus-err:response', marker: 'TAIL-e1' },
  ];
  const focused = () => view.page.evaluate(() => {
    const active = document.activeElement;
    return active?.getAttribute('data-preview-key') || active?.tagName;
  });

  // Reach the control from the keyboard: Tab from Response to Error, Shift+Tab back from Error to Response.
  const reach = async name => {
    await view.button(name === 'Error' ? 'Response' : 'Error').focus();
    await view.page.keyboard.press(name === 'Error' ? 'Tab' : 'Shift+Tab');
  };

  const switches = async label => {
    for (const [from, to] of [[false, true], [true, false]]) {
      for (const { name, key, marker } of targets) {
        const where = `${label}, ${from ? 'verbose' : 'compact'} to ${to ? 'verbose' : 'compact'}, ${name}`;
        await view.emit({ type: 'settings', settings: { verboseTools: from, showOutput: false } });
        await view.settle();
        await reach(name);
        assert.equal(await focused(), key, `${where}: the control has focus before the switch`);
        await view.emit({ type: 'settings', settings: { verboseTools: to, showOutput: false } });
        await view.settle();
        assert.equal(await focused(), key, `${where}: the control keeps focus`);
        await view.page.keyboard.press('Enter');
        await view.dialog.waitFor({ timeout: 2500 });
        assert.ok((await view.dialog.innerText()).includes(marker), `${where}: Enter opens its own response`);
        await view.page.keyboard.press('Escape');
        await view.dialog.waitFor({ state: 'detached', timeout: 2500 });
      }
    }
  };

  await view.emit(
    { type: 'thinking_start' },
    ...calls.map(call => ({ type: 'tool_start', call: { ...call, result: undefined, error: undefined } })),
  );
  await view.emit(...calls.map(call => ({ type: 'tool_end', call })));
  await view.button('Error').waitFor({ timeout: 2500 });
  await switches('live');

  await view.emit({ type: 'done' }, history([
    { id: 'reply', role: 'assistant', content: '', outcome: 'success', blocks: calls.map(call => ({ type: 'tool', call })) },
  ]));
  await view.button('Error').waitFor({ timeout: 2500 });
  await switches('reopened');
});

// A response that is one JSON document opens as a tree; prose strings in it render as Markdown, Raw shows the literal text.
test('a JSON response opens as a tree with Markdown text fields and switches to the literal text and back', { timeout: 60000 }, async t => {
  const view = await open(t);
  const raw = JSON.stringify({ mode: 'fallback', notes: [{ handle: 'sku-17', passages: [{ start: 0,
    text: '**Source:** shelf B\n\n| Item | Units |\n|---|---|\n| bolts | 4 |\n\nSee [ledger](https://example.com/ledger).' }] }], truncated: true });
  const call = claudeCall('json-1');
  await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call }, { type: 'tool_end', call: { ...call, result: raw } }, { type: 'done' });
  await view.button('Response').click();
  await view.dialog.waitFor({ timeout: 2500 });
  const prose = view.dialog.locator('[data-json-prose]');
  assert.equal(await prose.count(), 1, 'the multi-line text field is one Markdown block');
  assert.equal(await prose.locator('strong').textContent(), 'Source:', 'bold is rendered');
  assert.equal(await prose.locator('table td').count(), 2, 'the table is rendered');
  assert.equal(await prose.getByRole('link', { name: 'ledger' }).count(), 1, 'the link is rendered');
  const tree = await view.dialog.innerText();
  for (const marker of ['"mode"', '"fallback"', '"handle"', '"sku-17"', '"truncated"', 'true']) assert.ok(tree.includes(marker), `the tree shows ${marker}`);
  assert.ok(!tree.includes('**Source:**'), 'no Markdown source in the formatted view');
  await view.dialog.getByRole('button', { name: 'Raw', exact: true }).click();
  assert.equal(await view.dialog.locator('pre').textContent(), raw, 'Raw shows the response exactly as received');
  await view.dialog.getByRole('button', { name: 'Formatted', exact: true }).click();
  assert.equal(await prose.count(), 1, 'Formatted restores the tree');
});

test('plain text and partial JSON open as received without a toggle; short strings stay JSON literals', { timeout: 60000 }, async t => {
  const view = await open(t);
  for (const [index, body] of ['units=4 on shelf B', '{"mode":"fallback", truncated'].entries()) {
    const call = claudeCall(`plain-${index}`);
    await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call }, { type: 'tool_end', call: { ...call, result: body } }, { type: 'done' });
    await view.button('Response').last().click();
    await view.dialog.waitFor({ timeout: 2500 });
    assert.equal(await view.dialog.locator('pre').textContent(), body, `body ${index} as received`);
    assert.equal(await view.dialog.getByRole('button', { name: /^(Raw|Formatted)$/ }).count(), 0, `no toggle for body ${index}`);
    await view.page.keyboard.press('Escape');
    await view.dialog.waitFor({ state: 'detached', timeout: 2500 });
  }
  const call = claudeCall('short-json');
  await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call }, { type: 'tool_end', call: { ...call, result: '{"sku":"**17**","units":[]}' } }, { type: 'done' });
  await view.button('Response').last().click();
  await view.dialog.waitFor({ timeout: 2500 });
  assert.equal(await view.dialog.locator('[data-json-prose]').count(), 0, 'a short string is not prose');
  assert.ok((await view.dialog.innerText()).includes('"**17**"'), 'a short string keeps its literal JSON form');
});

// The Markdown block starts right under its key and the JSON goes on right after it: no gap on either
// side, whatever element the text opens or ends with and whether or not it carries outer line breaks.
test('a Markdown text field sits tight between its key and the next JSON line', { timeout: 60000 }, async t => {
  const view = await open(t);
  const MAX_GAP = 0.5; // rounding only
  const texts = {
    'line breaks around paragraphs': '\nStand: `https://example.com`\n\nRecipient: **shelf B**\n\n',
    'paragraphs only': 'Stand: north\n\nRecipient: **shelf B**',
    'heading and list': '\n## Stand\n\n- bolts\n- nuts\n',
    'code block': '\n```\nbolts 4\n```\n',
  };

  const measure = () => view.dialog.locator('[data-json-prose]').evaluateAll(blocks => blocks.map(prose => {
    const textRects = node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects());
    };
    const entry = prose.parentElement;
    const first = prose.firstElementChild;
    const last = prose.lastElementChild;
    // A comma follows the block, or after the last field the line with the closing brace.
    const next = prose.nextElementSibling ?? entry.parentElement.nextElementSibling;
    return {
      key: entry.firstElementChild.textContent,
      above: first.getBoundingClientRect().top - entry.firstElementChild.getBoundingClientRect().bottom,
      below: next.getBoundingClientRect().top - last.getBoundingClientRect().bottom,
      nextText: next.textContent,
      // Blank space inside the outer elements themselves, such as an empty paragraph or a leading <br>.
      insideTop: textRects(first)[0]?.top - first.getBoundingClientRect().top,
      insideBottom: last.getBoundingClientRect().bottom - textRects(last).at(-1)?.bottom,
      edgeText: [first.textContent.trim(), last.textContent.trim()],
      code: !!first.querySelector('pre'),
    };
  }));

  for (const [index, [name, text]] of Object.entries(texts).entries()) {
    const call = claudeCall(`gap-${index}`);
    const result = JSON.stringify({ text, units: 4, last: text });
    await view.emit({ type: 'thinking_start' }, { type: 'tool_start', call }, { type: 'tool_end', call: { ...call, result } }, { type: 'done' });
    await view.button('Response').last().click();
    await view.dialog.waitFor({ timeout: 2500 });

    const found = await measure();
    assert.deepEqual(found.map(block => [block.key, block.nextText]), [['"text"', ','], ['"last"', '}']], `${name}: both fields are measured`);
    for (const block of found) {
      const where = `${name}, ${block.key}`;
      assert.ok(block.edgeText.every(Boolean), `${where}: no empty element at either end`);
      assert.ok(block.above >= -MAX_GAP && block.above <= MAX_GAP, `${where}: starts ${block.above}px below its key`);
      assert.ok(block.below >= -MAX_GAP && block.below <= MAX_GAP, `${where}: ends ${block.below}px above the next line`);
      if (block.code) continue; // a code block pads its text inside its own background
      assert.ok(block.insideTop <= 1, `${where}: text starts ${block.insideTop}px inside its element`);
      assert.ok(block.insideBottom <= 1, `${where}: text ends ${block.insideBottom}px inside its element`);
    }

    await view.dialog.getByRole('button', { name: 'Raw', exact: true }).click();
    assert.equal(await view.dialog.locator('pre').textContent(), result, `${name}: Raw keeps the outer line breaks`);
    await view.page.keyboard.press('Escape');
    await view.dialog.waitFor({ state: 'detached', timeout: 2500 });
  }
});
