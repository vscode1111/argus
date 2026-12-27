const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');

// The real session handler (attachClientHandlers) over the fixture ACP transport; never the real agy binary.
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'argus-agy-handler-')));
const restoreHome = require('./fixtures/runtime-home.cjs')(home, { pinAgy: false });
process.env.ARGUS_CONFIG = path.join(home, 'settings.json');
process.env.ARGUS_AGY_BIN = process.execPath;
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({
  watchdogEnabled: true, errorRetryPatterns: '.', errorRetryDelay: 1, errorRetryMaxRetries: 3,
}));

const { AcpRpc } = require('../out/backend/providers/acp');
const { getOrCreateChannel, destroyChannel } = require('../out/backend/channel');
const { attachClientHandlers } = require('../out/backend/session');
const { readRequestStats, closeStatsDatabase } = require('../out/backend/sessionStats');
const { pushMessageFor } = require('../out/backend/webPush');
const { scheduledRetry } = require('../out/backend/agentDelivery');

const fixture = path.join(__dirname, 'fixtures', 'antigravity-acp-server.cjs');
const origStart = AcpRpc.prototype.start;
const origRequest = AcpRpc.prototype.request;
const origRespond = AcpRpc.prototype.respond;
const transports = new Set();
after(async () => {
  AcpRpc.prototype.start = origStart;
  AcpRpc.prototype.request = origRequest;
  AcpRpc.prototype.respond = origRespond;
  const pids = [...transports].map(rpc => rpc.pid).filter(Boolean);
  const end = Date.now() + 3000;
  while (pids.some(pid => { try { process.kill(pid, 0); return true; } catch { return false; } }) && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  closeStatsDatabase();
  restoreHome();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function client(t, options, { ui = false } = {}) {
  const prompts = [];
  const replies = [];
  AcpRpc.prototype.start = function () { transports.add(this); this.args = [fixture]; return origStart.call(this); };
  AcpRpc.prototype.request = function (method, params, ...rest) {
    if (method === 'session/prompt') prompts.push(params);
    return origRequest.call(this, method, params, ...rest);
  };
  AcpRpc.prototype.respond = function (id, value) { replies.push(value); return origRespond.call(this, id, value); };
  if (options) process.env.ARGUS_AGY_TEST_OPTIONS = JSON.stringify(options);
  // The fixture hands out one native session id, so every test shares one workspace that owns it.
  const dir = path.join(home, 'workspace');
  fs.mkdirSync(dir, { recursive: true });
  const channel = getOrCreateChannel(dir);
  const frames = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send = text => frames.push(JSON.parse(text));
  // A panel client: the upgrade carried an Origin, so Stop fences a preparation on arrival (session.ts fenceStopOnArrival).
  if (ui) require('../out/backend/clients').noteClientConnect(ws, { headers: { origin: 'vscode-webview://stock-panel' }, socket: { remoteAddress: '127.0.0.1' } }, { browser: false });
  attachClientHandlers(ws, channel, 'default', { panelId: randomUUID() });
  const state = channel.getClientState(ws);
  state.selection = { providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false };
  t.after(() => {
    ws.emit('close');
    state.runtime?.dispose();
    destroyChannel(dir);
    delete process.env.ARGUS_AGY_TEST_OPTIONS;
  });
  const send = message => ws.emit('message', Buffer.from(JSON.stringify(message)));
  const until = async (predicate, ms = 8000) => {
    const end = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > end) assert.fail('condition timed out; frames: ' + JSON.stringify(frames.map(f => f.type === 'log' ? f.text : f)).slice(0, 1500));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const since = Date.now();
  const count = type => frames.filter(frame => frame.type === type).length;
  // What a client joining now is replayed: the session entry's history.
  const history = () => { const mark = frames.length; channel.replayHistory(ws); return frames.slice(mark).find(frame => frame.type === 'sessionLoaded')?.messages ?? []; };
  return { state, frames, send, until, count, prompts, replies, since, history };
}

// die-once: the first prompt exits the fixture, later prompts answer after `delay` milliseconds.
function dieOnce(t, delay = 0) {
  process.env.ARGUS_AGY_TEST_ONCE_FILE = path.join(home, `once-${randomUUID()}`);
  process.env.ARGUS_AGY_TEST_DELAY_MS = String(delay);
  t.after(() => { delete process.env.ARGUS_AGY_TEST_ONCE_FILE; delete process.env.ARGUS_AGY_TEST_DELAY_MS; });
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The fixture's one native session id is shared by every test, so a test counts only the rows it wrote.
const rows = (state, since) => readRequestStats(state.sessionId).filter(row => row.startedAt >= since);

test('a refused manual Retry settles the request it opened and keeps the admitted input and mode', async t => {
  const c = client(t);
  c.send({ type: 'send', text: 'hello', mode: 'edit' });
  await c.until(() => c.count('done') === 1);
  await c.until(() => rows(c.state, c.since).length === 1);
  assert.deepEqual([rows(c.state, c.since)[0].inputTokens, rows(c.state, c.since)[0].outputTokens], [900, 100], 'ACP usage reaches the stored row');
  const admitted = c.state.lastMessage;
  assert.deepEqual([admitted.text, admitted.mode, c.state.lastInputMode], ['hello', 'edit', undefined], 'automatic delivery takes no mode from an Antigravity input');
  assert.equal(c.prompts.length, 1);

  // The next preparation is refused before the prompt write: an unconfirmable effort.
  c.state.selection.effort = 'unconfirmable';
  c.send({ type: 'retry' });
  await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error));
  assert.equal(c.prompts.length, 1, 'a refused Retry writes no prompt');
  assert.deepEqual([c.state.lastMessage.text, c.state.lastMessage.mode, c.state.lastInputMode], ['hello', 'edit', undefined], 'a refused Retry keeps its own candidate');

  await new Promise(resolve => setTimeout(resolve, 150));
  c.state.selection.effort = 'high';
  const before = Date.now();
  c.send({ type: 'send', text: 'second', mode: 'edit' });
  await c.until(() => c.count('done') === 2);
  await c.until(() => rows(c.state, c.since).length === 2);
  const [, second] = rows(c.state, c.since).sort((a, b) => a.startedAt - b.startedAt);
  assert.ok(second.startedAt >= before - 5, 'the next request starts when it is sent, not when the refused Retry began');
  assert.equal(second.outcome, 'success');
});

test('a refused automatic Retry releases only the held error: no done, no push, an error card in replay, an error row, and Retry still works', async t => {
  dieOnce(t);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  assert.equal(c.count('done'), 0, 'the original error and done are held for the retry');
  c.state.selection.effort = 'unconfirmable';
  await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error), 12000);
  assert.equal(c.prompts.length, 1, 'a refused automatic Retry writes no prompt');
  assert.deepEqual([c.state.lastMessage.text, c.state.lastMessage.mode], ['die-once', 'edit']);
  // The failed turn's request is closed by its own ID, with the error outcome, and without a done.
  await c.until(() => rows(c.state, c.since).length === 1);
  assert.equal(rows(c.state, c.since)[0].outcome, 'error');
  await sleep(100);
  assert.equal(c.count('error'), 1, 'the held error is published once; the client and the replay end the turn on it');
  assert.equal(c.count('done'), 0, 'no completion: parents and listeners see no finished turn');
  // Notification decision: only a done is pushed, so a refused retry notifies nobody.
  assert.deepEqual(c.frames.map(frame => pushMessageFor(c.state, frame)).filter(Boolean), [], 'no push notification');
  const history = c.history();
  assert.equal(history.at(-1)?.role, 'error', 'replay shows the error card');
  assert.equal(history.filter(each => each.role === 'assistant' && each.outcome === 'success').length, 0, 'no empty successful reply');

  c.state.selection.effort = 'high';
  const before = Date.now();
  c.send({ type: 'retry' });
  await c.until(() => c.count('done') === 1);
  await c.until(() => rows(c.state, c.since).length === 2);
  assert.equal(c.prompts.length, 2, 'Retry after the released failure writes the prompt again');
  const latest = rows(c.state, c.since).sort((a, b) => a.startedAt - b.startedAt)[1];
  assert.ok(latest.startedAt >= before - 5);
  assert.equal(latest.outcome, 'success');
});

test('an automatic Retry refused while a turn is running does not end that turn', async t => {
  const c = client(t);
  c.send({ type: 'send', text: 'hang', mode: 'edit' });
  await c.until(() => c.prompts.length === 1);
  c.send({ type: 'forceError' });
  await c.until(() => c.frames.some(f => f.type === 'retry_status' && f.errorRetry));
  await c.until(() => c.frames.some(f => f.type === 'providerNotice' && f.error), 5000);
  assert.equal(c.state.runtime.active, true, 'the native turn is still running');
  assert.equal(c.count('done'), 0, 'a refused automatic Retry must not end a running turn');
  assert.equal(c.count('error'), 0, 'nor publish the held failure over it');
  c.send({ type: 'stop' });
  await c.until(() => c.count('done') === 1);
  assert.equal(c.frames.filter(f => f.type === 'done').at(-1).interrupted, true, 'the real terminal event still arrives');
});

test('a manual Retry during the countdown supersedes the scheduled one; its held prompt gets the only terminal and row', async t => {
  dieOnce(t, 2500);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  c.send({ type: 'retry' });
  await c.until(() => c.prompts.length === 2);
  assert.equal(c.state.errorRetry.pending, false, 'the manual Retry cancels the scheduled one');
  await sleep(1500); // past the one second countdown, inside the held prompt
  assert.equal(c.count('done'), 0, 'no terminal for the live resend');
  assert.equal(c.frames.filter(frame => frame.type === 'providerNotice' && frame.error).length, 0, 'no competing attempt');
  assert.equal(rows(c.state, c.since).length, 0, 'no row before the outcome');
  await c.until(() => c.count('done') === 1);
  await c.until(() => rows(c.state, c.since).length === 1);
  const [row] = rows(c.state, c.since);
  assert.deepEqual([row.outcome, row.inputTokens, row.outputTokens], ['success', 50, 5]);
  await sleep(300);
  assert.equal(c.count('done'), 1, 'the sole terminal');
  assert.equal(c.prompts.length, 2);
});

test('a manual Retry refused during the countdown releases only the held error, closes its request and leaves no scheduled retry', async t => {
  dieOnce(t);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  c.state.selection.effort = 'unconfirmable';
  c.send({ type: 'retry' });
  await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error));
  await c.until(() => rows(c.state, c.since).length === 1);
  assert.equal(rows(c.state, c.since)[0].outcome, 'error');
  assert.deepEqual([c.count('error'), c.count('done')], [1, 0], 'the held failure is published as its error only');
  assert.equal(scheduledRetry(c.state), false, 'the session reports no scheduled retry');
  await sleep(1300); // past the superseded countdown
  assert.deepEqual([c.prompts.length, c.count('error'), c.count('done'), rows(c.state, c.since).length], [1, 1, 0, 1], 'no scheduled retry fires afterwards');
  assert.equal(scheduledRetry(c.state), false);
});

test('statistics: a refused Retry drops only the request it opened, never one a user message adopted', async t => {
  const stats = require('../out/backend/sessionStats');
  const c = client(t);
  c.send({ type: 'send', text: 'hello', mode: 'edit' });
  await c.until(() => c.count('done') === 1);
  await c.until(() => rows(c.state, c.since).length === 1);
  const adopted = stats.beginRequest(c.state);
  assert.ok(adopted, 'the Retry opened a request');
  stats.noteRequestEvent(c.state, { type: 'message', message: { role: 'user', content: 'ordinary send' } });
  stats.discardRequest(c.state, adopted);
  stats.noteRequestEvent(c.state, { type: 'done' });
  assert.equal(rows(c.state, c.since).length, 2, 'the adopted request belongs to the ordinary turn and is written');
  const own = stats.beginRequest(c.state);
  stats.discardRequest(c.state, own);
  stats.noteRequestEvent(c.state, { type: 'done' });
  assert.equal(rows(c.state, c.since).length, 2, 'control: a request only the Retry held is dropped');
});

test('a Retry over the socket resends the same prompt and writes one request row', async t => {
  const c = client(t);
  c.send({ type: 'send', text: 'hello', mode: 'edit' });
  await c.until(() => c.count('done') === 1);
  await c.until(() => rows(c.state, c.since).length === 1);
  c.send({ type: 'retry' });
  await c.until(() => c.count('done') === 2);
  await c.until(() => rows(c.state, c.since).length === 2);
  assert.deepEqual(c.prompts.map(prompt => prompt.prompt[0].text), ['hello', 'hello']);
  assert.equal(c.frames.filter(frame => frame.type === 'message' && frame.message?.role === 'user').length, 1, 'a Retry adds no user message');
  assert.equal(rows(c.state, c.since)[1].outcome, 'success');
});

test('statistics keep per-turn usage apart from context occupancy', async t => {
  const c = client(t);
  c.send({ type: 'send', text: 'context-only', mode: 'edit' });
  await c.until(() => c.count('done') === 1);
  await c.until(() => rows(c.state, c.since).length === 1);
  assert.ok(c.frames.some(frame => frame.type === 'contextUsage' && frame.percent === 10), 'the context display still shows occupancy');
  const [first] = rows(c.state, c.since);
  assert.deepEqual([first.inputTokens, first.outputTokens], [900, 100], 'the turn usage, not the context occupancy');
  c.send({ type: 'send', text: 'turn-usage-only', mode: 'edit' });
  await c.until(() => c.count('done') === 2);
  await c.until(() => rows(c.state, c.since).length === 2);
  const second = rows(c.state, c.since).sort((a, b) => a.startedAt - b.startedAt)[1];
  assert.deepEqual([second.inputTokens, second.outputTokens], [700, 70], 'turn usage reported only in the update');
});

test('statistics take no occupancy as input when turn usage carries only its output half', async t => {
  const c = client(t);
  c.send({ type: 'send', text: 'output-usage-only', mode: 'edit' });
  await c.until(() => c.count('done') === 1);
  await c.until(() => rows(c.state, c.since).length === 1);
  const [row] = rows(c.state, c.since);
  assert.deepEqual([row.inputTokens, row.outputTokens], [0, 70], 'the 9000 occupied tokens are not stored as input');
});

test('an ordinary input refused before its write retires the earlier Retry candidate', async t => {
  const c = client(t);
  c.send({ type: 'send', text: 'hello', mode: 'edit' });
  await c.until(() => c.count('done') === 1);
  c.state.selection.effort = 'unconfirmable';
  c.send({ type: 'send', text: 'second', mode: 'full-access' });
  await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error));
  assert.deepEqual([c.state.lastMessage, c.state.lastInputMode], [null, undefined], 'completed work is no longer a Retry candidate');
  c.state.selection.effort = 'high';
  c.send({ type: 'retry' });
  await sleep(300);
  assert.deepEqual(c.prompts.map(prompt => prompt.prompt[0].text), ['hello'], 'Retry replays nothing');
});

test('cancel() drops a held failure even when no countdown is pending', () => {
  const { createErrorRetry } = require('../out/backend/errorRetry');
  const published = [];
  const retry = createErrorRetry({ broadcast: message => published.push(JSON.parse(message).type), getLastMessage: () => ({ type: 'send', text: 'count' }),
    retry: () => {}, log: () => {}, ownsHeldFailure: () => true });
  retry.broadcast(JSON.stringify({ type: 'error', text: 'stock service failed' }));
  assert.equal(retry.pending, true);
  retry.manual().written();
  assert.equal(retry.cancel(false), false, 'nothing was scheduled');
  assert.equal(retry.release(), false, 'and nothing is left to publish');
  assert.deepEqual(published, ['retry_status']);
});

// A manual Retry whose transport start is held until `open()`; it then fails before the prompt write.
async function heldManualRetry(t, c) {
  dieOnce(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  return holdStart(t, c, () => c.send({ type: 'retry' }));
}
async function holdStart(t, c, begin) {
  const patched = AcpRpc.prototype.start;
  let open;
  const held = new Promise(resolve => { open = resolve; });
  AcpRpc.prototype.start = function () { return held.then(() => { throw new Error('held start released'); }); };
  t.after(() => { AcpRpc.prototype.start = patched; open(); });
  begin();
  await c.until(() => c.state.runtime?.active === true && c.state.errorRetry.pending === false);
  return open;
}

test('a manual Retry cancelled by /clear publishes nothing into the cleared conversation', async t => {
  dieOnce(t);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const patched = AcpRpc.prototype.start;
  let open;
  const held = new Promise(resolve => { open = resolve; });
  AcpRpc.prototype.start = function () { return held.then(() => { throw new Error('held start released'); }); };
  t.after(() => { AcpRpc.prototype.start = patched; open(); });
  c.send({ type: 'retry' });
  await c.until(() => c.state.runtime?.active === true && c.state.errorRetry.pending === false);
  c.send({ type: 'send', text: '/clear' });
  await c.until(() => c.count('clear') === 1);
  const mark = c.frames.length;
  open();
  await c.until(() => c.frames.slice(mark).some(frame => frame.type === 'providerNotice' && frame.error));
  await sleep(100);
  const after = c.frames.slice(mark).map(frame => frame.type);
  assert.equal(after.includes('error') || after.includes('done'), false, 'no terminal of the old conversation after clear');
  assert.equal(c.history().some(each => each.role === 'error'), false, 'no error card in the cleared conversation');
});

test('a refused manual Retry acts only for the session it was clicked in', async t => {
  const c = client(t);
  const open = await heldManualRetry(t, c);
  const clicked = c.state.sessionId;
  c.state.sessionId = 'antigravity:another-stock-session';
  t.after(() => { if (c.state.sessionId === 'antigravity:another-stock-session') c.state.sessionId = clicked; });
  const mark = c.frames.length;
  open();
  await c.until(() => c.frames.slice(mark).some(frame => frame.type === 'providerNotice' && frame.error));
  await sleep(100);
  assert.equal(c.frames.slice(mark).some(frame => frame.type === 'error' || frame.type === 'done'), false, 'nothing is released into another session');
  c.state.sessionId = clicked;
});

test('a refused automatic Retry releases nothing when a different request is pending', async t => {
  const stats = require('../out/backend/sessionStats');
  dieOnce(t);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const open = await holdStart(t, c, () => {});
  // The retried turn's request is settled elsewhere and another one is open by the time the refusal arrives.
  stats.noteRequestEvent(c.state, { type: 'done' });
  const other = stats.beginRequest(c.state);
  t.after(() => stats.discardRequest(c.state, other));
  const mark = c.frames.length;
  open();
  await c.until(() => c.frames.slice(mark).some(frame => frame.type === 'providerNotice' && frame.error));
  await sleep(100);
  assert.equal(c.frames.slice(mark).some(frame => frame.type === 'error' || frame.type === 'done'), false, 'the held failure is not published over another request');
  assert.equal(stats.pendingRequestId(c.state), other, 'the other request stays open');
});

for (const providerId of ['codex', 'claude']) test(`a ${providerId} failure whose automatic retry is refused stays held, as before`, async t => {
  const c = client(t);
  c.state.selection = { ...c.state.selection, providerId };
  let attempts = 0;
  c.state.runtime = { active: false, send: async () => { attempts++; throw new Error('Fixture rejected retry preparation'); }, dispose() {} };
  c.state.lastMessage = { text: 'Check stock', mode: 'edit' };
  c.state.broadcast(JSON.stringify({ type: 'error', text: 'inventory service unavailable' }));
  await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error), 5000);
  await sleep(100);
  assert.equal(attempts, 1);
  assert.deepEqual([c.count('error'), c.count('done')], [0, 0], 'nothing of the held failure is published');
});

for (const providerId of ['codex', 'claude']) test(`a ${providerId} manual Retry refused during the countdown leaves the scheduled retry as before`, async t => {
  const c = client(t);
  c.state.selection = { ...c.state.selection, providerId };
  let attempts = 0;
  c.state.runtime = { active: false, send: async () => { attempts++; throw new Error('Fixture rejected retry preparation'); }, dispose() {} };
  c.state.lastMessage = { text: 'Check stock', mode: 'edit' };
  c.state.broadcast(JSON.stringify({ type: 'error', text: 'inventory service unavailable' }));
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  c.send({ type: 'retry' });
  await c.until(() => attempts === 1);
  await sleep(1300); // past the one second countdown
  assert.equal(attempts, 2, 'on base the scheduled retry still fires after a refused manual Retry');
  assert.equal(require('../out/backend/agentDelivery').scheduledRetry(c.state), false, 'no scheduled retry is left flagged');
});

// Codex and Claude keep the base countdown beside a manual Retry (supervisor decision 2026-12-27, narrowing); the double
// resend is follow-up SP-F5b. Only the statistics fix below stays shared.
for (const providerId of ['codex', 'claude']) {
  test(`a written ${providerId} manual Retry leaves the scheduled retry, as on base (follow-up SP-F5b)`, async t => {
    const c = client(t);
    c.state.selection = { ...c.state.selection, providerId };
    const sends = [];
    c.state.runtime = { active: false, send: async input => { sends.push(input.text); }, dispose() {} };
    c.state.lastMessage = { text: 'Check stock', mode: 'edit' };
    c.state.broadcast(JSON.stringify({ type: 'error', text: 'inventory service unavailable' }));
    await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
    c.send({ type: 'retry' });
    await c.until(() => sends.length === 1);
    await sleep(1600); // past the one second countdown
    assert.deepEqual({ sends: sends.length, pending: c.state.errorRetry.pending }, { sends: 2, pending: false }, 'the timer still resends, as on base');
  });

  for (const outcome of ['written', 'refused']) test(`a ${providerId} countdown that ends while a manual Retry prepares resends at its end, as on base (${outcome})`, async t => {
    const c = client(t);
    c.state.selection = { ...c.state.selection, providerId };
    const sends = [];
    let first = true;
    c.state.runtime = { active: false, dispose() {}, send: async () => {
      sends.push(Date.now());
      if (first) { first = false; await sleep(1600); if (outcome === 'refused') throw new Error('Fixture rejected retry preparation'); }
    } };
    c.state.lastMessage = { text: 'Check stock', mode: 'edit' };
    c.state.broadcast(JSON.stringify({ type: 'error', text: 'inventory service unavailable' }));
    await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
    const clicked = Date.now();
    c.send({ type: 'retry' });
    await sleep(2600);
    assert.equal(sends.length, 2, 'the manual Retry and the scheduled one');
    assert.ok(sends[1] - clicked < 1500, `the scheduled retry runs at the countdown end, beside the preparing Retry (${sends[1] - clicked} ms)`);
  });

  // Codex reports a failed start through fail() (codex.ts:657, :1274-1276) and Claude through its spawn failure
  // (claudeExecution.ts:254-263): error and done events, then send() returns normally. Nothing was written, so the
  // scheduled retry must survive, as on base.
  for (const armed of [true, false]) test(`a ${providerId} manual Retry whose start fails through events keeps the scheduled retry (${armed ? 'countdown armed' : 'no countdown yet'})`, async t => {
    const c = client(t);
    c.state.selection = { ...c.state.selection, providerId };
    let attempts = 0;
    c.state.runtime = { active: false, dispose() {}, send: async () => {
      if (++attempts === 1) {
        // The manual Retry: its start fails and is reported the way Codex and Claude report it.
        c.state.broadcast(JSON.stringify({ type: 'error', text: 'inventory service unavailable' }));
        c.state.broadcast(JSON.stringify({ type: 'done' }));
        return;
      }
      c.state.broadcast(JSON.stringify({ type: 'done' })); // the scheduled retry completes
    } };
    c.state.lastMessage = { text: 'Check stock', mode: 'edit' };
    if (armed) {
      c.state.broadcast(JSON.stringify({ type: 'error', text: 'inventory service unavailable' }));
      await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
    }
    c.send({ type: 'retry' });
    await c.until(() => attempts === 1);
    await sleep(1300); // past the one second countdown
    assert.equal(attempts, 2, 'on base the scheduled retry still fires after a manual Retry that wrote nothing');
    assert.equal(c.count('done'), 1, 'the turn reaches the client with one terminal');
    assert.equal(scheduledRetry(c.state), false, 'no scheduled retry is left flagged');
  });

  test(`a refused ${providerId} manual Retry drops the statistics request it opened`, async t => {
    const stats = require('../out/backend/sessionStats');
    const c = client(t);
    c.state.selection = { ...c.state.selection, providerId };
    c.state.runtime = { active: false, send: async () => { throw new Error('Fixture rejected retry preparation'); }, dispose() {} };
    c.state.lastMessage = { text: 'Check stock', mode: 'edit' };
    assert.equal(stats.pendingRequestId(c.state), undefined);
    c.send({ type: 'retry' });
    await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error));
    // On base the request stayed pending and the next user message joined it.
    assert.equal(stats.pendingRequestId(c.state), undefined);
  });
}

// A panel client's Stop also cancels the preparation on arrival, before the ordered handler cancels the retry.
for (const ui of [false, true]) test(`Stop during an automatic retry's preparation ends the turn for the client${ui ? ' (panel client)' : ''}`, async t => {
  dieOnce(t);
  const c = client(t, undefined, { ui });
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const open = await holdStart(t, c, () => {});   // the countdown fires; the retry's transport start is held
  const fenced = spyFence(c);
  const mark = c.frames.length;
  c.send({ type: 'stop' });
  assert.equal(fenced(), ui ? 1 : 0, 'the arrival fence ran only for the panel client');
  await sleep(100);
  open();
  await c.until(() => c.frames.slice(mark).some(frame => frame.type === 'providerNotice' && frame.error));
  await sleep(100);
  const terminals = c.frames.slice(mark).filter(frame => frame.type === 'done' || frame.type === 'error');
  assert.deepEqual(terminals.map(frame => [frame.type, frame.interrupted]), [['done', true]], 'the stopped turn gets exactly one interrupted terminal');
  assert.equal(c.prompts.length, 1, 'the stopped retry writes no prompt');
  assert.equal(scheduledRetry(c.state), false);
  await c.until(() => rows(c.state, c.since).length === 1);
  assert.equal(rows(c.state, c.since)[0].outcome, 'stopped');
});

// The failed turn is held and its retry is preparing behind a held transport start; `act` is the cancel(true) caller.
// `end` is the single terminal expected and the statistics outcome of the failed turn.
async function heldFailureEndsOnce(t, act, { manual = false, ui = false, end = [['done', true], 'stopped'] } = {}) {
  dieOnce(t);
  const c = client(t, undefined, { ui });
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const patched = AcpRpc.prototype.start;
  let open;
  const held = new Promise(resolve => { open = resolve; });
  AcpRpc.prototype.start = function () { return held.then(() => { throw new Error('held start released'); }); };
  t.after(() => { AcpRpc.prototype.start = patched; open(); });
  if (manual) c.send({ type: 'retry' });
  await c.until(() => c.state.runtime?.active === true);
  if (manual) assert.equal(c.state.errorRetry.pending, true, 'the countdown stays armed until the Retry is written');
  c.fenced = spyFence(c);
  const mark = c.frames.length;
  await act(c);
  open();
  await sleep(1300); // past any countdown
  const terminals = c.frames.slice(mark).filter(frame => frame.type === 'done' || frame.type === 'error');
  assert.deepEqual(terminals.map(frame => [frame.type, frame.interrupted]), [end[0]], 'exactly one terminal');
  assert.equal(c.prompts.length, 1, 'no prompt is written');
  assert.equal(scheduledRetry(c.state), false);
  await c.until(() => rows(c.state, c.since).length === 1);
  assert.equal(rows(c.state, c.since)[0].outcome, end[1]);
  return c;
}

// Counts the runtime's preparation cancels made synchronously on a message's arrival (the panel client's Stop fence).
function spyFence(c) {
  const runtime = c.state.runtime;
  const original = runtime.cancelPreparation;
  let calls = 0;
  runtime.cancelPreparation = function (...args) { calls++; return original.apply(this, args); };
  return () => calls;
}

for (const ui of [false, true]) test(`Stop during a manual Retry's preparation ends the held turn once and still stops the preparation${ui ? ' (panel client)' : ''}`, async t => {
  await heldFailureEndsOnce(t, async c => {
    c.send({ type: 'stop' });
    assert.equal(c.fenced(), ui ? 1 : 0, 'the arrival fence ran only for the panel client');
    // runtime.stop() must run although a countdown was cancelled: the preparation ends before its start is released.
    await c.until(() => c.state.runtime?.active !== true, 3000);
  }, { manual: true, ui });
});

// The other order (Fable round 5 m1): the preparation waits on a request that the fence's dispose rejects at once (as a
// real pending session/set_mode does, acp.ts:188-191), so the refused retry reaches its handler before the ordered Stop
// handler. The tests above hold the transport start, which the fence cannot settle, so there the handler comes first.
test('Stop from a panel client while the retry waits on a settings request ends the turn once (refusal first)', async t => {
  dieOnce(t);
  const c = client(t, undefined, { ui: true });
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const request = AcpRpc.prototype.request;
  const dispose = AcpRpc.prototype.dispose;
  let waiting;
  AcpRpc.prototype.request = function (method, ...rest) {
    if (method !== 'session/set_mode') return request.call(this, method, ...rest);
    return new Promise((resolve, reject) => { waiting = { rpc: this, reject }; });   // pending until disposed
  };
  AcpRpc.prototype.dispose = function (...args) {
    if (waiting?.rpc === this) { const { reject } = waiting; waiting = undefined; reject(new Error('Antigravity ACP connection closed')); }
    return dispose.apply(this, args);
  };
  t.after(() => { AcpRpc.prototype.request = request; AcpRpc.prototype.dispose = dispose; });
  await c.until(() => waiting !== undefined);   // the countdown fired and the retry reached session/set_mode
  const fenced = spyFence(c);
  const mark = c.frames.length;
  c.send({ type: 'stop' });
  assert.equal(fenced(), 1, 'the arrival fence ran');
  await c.until(() => c.frames.slice(mark).some(frame => frame.type === 'providerNotice' && frame.error));
  await sleep(300);
  const terminals = c.frames.slice(mark).filter(frame => frame.type === 'done' || frame.type === 'error');
  assert.equal(terminals.length, 1, 'exactly one terminal');
  assert.equal(c.prompts.length, 1, 'the stopped retry writes no prompt');
  assert.equal(scheduledRetry(c.state), false);
  await c.until(() => rows(c.state, c.since).length === 1);
  assert.deepEqual([terminals.map(frame => [frame.type, frame.interrupted]), rows(c.state, c.since)[0].outcome],
    [[['error', undefined]], 'error'], 'refusal first: the held error with an error row');
});

// The same callers while an Antigravity manual Retry prepares with its countdown still armed (Opus round 6 m1): the
// countdown is cleared silently and the Retry's own outcome is the one terminal, whether its start succeeds or fails.
for (const succeeds of [true, false]) for (const act of ['input', 'switch']) test(`an ${act === 'input' ? 'ordinary input' : 'effort switch'} during a manual Retry's preparation with the countdown armed leaves the Retry's outcome as the one terminal (start ${succeeds ? 'succeeds' : 'fails'})`, async t => {
  if (act === 'switch') {
    const provider = require('../out/backend/providers/registry').provider('antigravity');
    const validate = provider.validate;
    provider.validate = async () => {};
    t.after(() => { provider.validate = validate; });
  }
  dieOnce(t);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const patched = AcpRpc.prototype.start;
  let open;
  const held = new Promise(resolve => { open = resolve; });
  AcpRpc.prototype.start = function () { return held.then(() => succeeds ? patched.call(this) : Promise.reject(new Error('held start released'))); };
  t.after(() => { AcpRpc.prototype.start = patched; open(); });
  c.send({ type: 'retry' });
  await c.until(() => c.state.runtime?.active === true);
  assert.equal(c.state.errorRetry.pending, true, 'the countdown is still armed');
  const mark = c.frames.length;
  if (act === 'input') c.send({ type: 'send', text: 'next stock question', mode: 'edit' });
  else c.send({ type: 'switchEffort', effort: 'high' });
  await sleep(200);
  assert.equal(c.state.errorRetry.pending, false, 'the countdown is cleared');
  open();
  await sleep(2500);
  const terminals = c.frames.slice(mark).filter(f => f.type === 'done' || f.type === 'error').map(f => [f.type, f.interrupted]);
  const outcomes = rows(c.state, c.since).map(r => r.outcome);
  assert.equal(terminals.length, 1, 'exactly one terminal');
  if (succeeds) assert.deepEqual([terminals[0], c.prompts.length, outcomes], [['done', false], 2, ['success']]);
  else assert.deepEqual([terminals[0][0], c.prompts.length, outcomes], ['error', 1, ['error']]);
  assert.equal(scheduledRetry(c.state), false);
});

// An ordinary input or a selection switch does not end a held failure while its retry prepares: the retry's own outcome
// is the single terminal, as on base (supervisor decision 2026-12-27). Refused here, the retry publishes the held error.
test('an ordinary input during an automatic retry\'s preparation leaves the retry\'s refusal as the one terminal', async t => {
  await heldFailureEndsOnce(t, async c => {
    const before = c.frames.filter(frame => frame.type === 'providerNotice' && frame.error).length;
    c.send({ type: 'send', text: 'next stock question', mode: 'edit' });
    await c.until(() => c.frames.filter(frame => frame.type === 'providerNotice' && frame.error).length > before);
  }, { end: [['error', undefined], 'error'] });
});

test('an effort switch during an automatic retry\'s preparation leaves the retry\'s refusal as the one terminal', async t => {
  const provider = require('../out/backend/providers/registry').provider('antigravity');
  const validate = provider.validate;
  provider.validate = async () => {};
  t.after(() => { provider.validate = validate; });
  await heldFailureEndsOnce(t, async c => {
    const before = c.count('providerSelection');
    c.send({ type: 'switchEffort', effort: 'high' });
    await c.until(() => c.count('providerSelection') > before);
  }, { end: [['error', undefined], 'error'] });
});

// The same callers when the preparing retry succeeds once its start is released (review 5 I1, Fable round 4 m1).
async function preparingRetrySucceeds(t, act) {
  dieOnce(t);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const patched = AcpRpc.prototype.start;
  let open;
  const held = new Promise(resolve => { open = resolve; });
  AcpRpc.prototype.start = function () { return held.then(() => patched.call(this)); };   // the start succeeds once released
  t.after(() => { AcpRpc.prototype.start = patched; open(); });
  await c.until(() => c.state.runtime?.active === true && c.state.errorRetry.pending === false);   // the retry is preparing
  const mark = c.frames.length;
  await act(c);
  const interrupted = c.frames.some(frame => frame.type === 'done' && frame.interrupted);
  open();
  await c.until(() => c.count('done') >= 1);
  await sleep(1500);
  assert.equal(interrupted && c.prompts.length > 1, false, 'no prompt is written after the turn was announced as interrupted');
  const terminals = c.frames.slice(mark).filter(frame => frame.type === 'done' || frame.type === 'error');
  assert.deepEqual(terminals.map(frame => [frame.type, frame.interrupted]), [['done', false]], 'exactly one terminal: the retried turn\'s own');
  assert.deepEqual([c.count('done'), c.count('error'), c.prompts.length], [1, 0, 2]);
  await c.until(() => rows(c.state, c.since).length === 1);
  const [row] = rows(c.state, c.since);
  assert.deepEqual([row.outcome, row.inputTokens, row.outputTokens], ['success', 50, 5], 'the row of the turn that ran');
  assert.equal(scheduledRetry(c.state), false);
}

test('an ordinary input during an automatic retry\'s preparation leaves no retry running behind an interrupted turn', async t => {
  await preparingRetrySucceeds(t, async c => {
    const notices = c.frames.filter(frame => frame.type === 'providerNotice' && frame.error).length;
    c.send({ type: 'send', text: 'next stock question', mode: 'edit' });
    await c.until(() => c.frames.filter(frame => frame.type === 'providerNotice' && frame.error).length > notices);
  });
});

test('an effort switch during an automatic retry\'s preparation leaves no retry running behind an interrupted turn', async t => {
  const provider = require('../out/backend/providers/registry').provider('antigravity');
  const validate = provider.validate;
  provider.validate = async () => {};
  t.after(() => { provider.validate = validate; });
  await preparingRetrySucceeds(t, async c => {
    const before = c.count('providerSelection');
    c.send({ type: 'switchEffort', effort: 'high' });
    await c.until(() => c.count('providerSelection') > before);
  });
});

test('a countdown that ends while a manual Retry prepares starts no competing attempt', async t => {
  dieOnce(t);
  const c = client(t);
  c.send({ type: 'send', text: 'die-once', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry));
  const patched = AcpRpc.prototype.start;
  let open;
  const held = new Promise(resolve => { open = resolve; });
  AcpRpc.prototype.start = function () { return held.then(() => patched.call(this)); };
  t.after(() => { AcpRpc.prototype.start = patched; open(); });
  c.send({ type: 'retry' });
  await c.until(() => c.state.runtime?.active === true);
  await sleep(1300); // the countdown ends during the preparation
  assert.equal(c.prompts.length, 1);
  open();
  await c.until(() => c.count('done') === 1);
  await sleep(300);
  assert.equal(c.frames.filter(frame => frame.type === 'providerNotice' && frame.error).length, 0, 'no competing attempt');
  assert.deepEqual([c.prompts.length, c.count('done'), c.count('error')], [2, 1, 0]);
  assert.equal(scheduledRetry(c.state), false);
});

const STANDING = [
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'never', name: 'Never allow', kind: 'reject_always' },
];
test('a standing-only request can be answered from the card: Allow once is refused, Decline cancels that request only', async t => {
  const c = client(t, STANDING);
  c.send({ type: 'send', text: 'ask-permission', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'interaction' && frame.request?.kind === 'approval'));
  const card = c.frames.find(frame => frame.type === 'interaction' && frame.request?.kind === 'approval').request;
  assert.deepEqual(card.options, ['accept', 'decline'], 'the default buttons stay one-time only');
  const target = { expectedSessionId: c.state.sessionId, expectedWorkspace: c.state.workspaceDir };

  c.send({ type: 'providerResponse', id: card.id, response: { decision: 'accept' }, ...target });
  await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error));
  assert.deepEqual(c.replies, [], 'no native reply and no standing grant');
  assert.ok(c.state.runtime.pendingInteractions.has(card.id), 'the card is not lost');

  c.send({ type: 'providerResponse', id: card.id, response: { decision: 'decline' }, ...target });
  await c.until(() => c.replies.length === 1);
  assert.deepEqual(c.replies, [{ outcome: { outcome: 'cancelled' } }]);
  assert.equal(c.state.runtime.pendingInteractions.size, 0);
});

async function openCard(c) {
  c.send({ type: 'send', text: 'ask-permission', mode: 'edit' });
  await c.until(() => c.frames.some(frame => frame.type === 'interaction' && frame.request?.kind === 'approval'));
  const card = c.frames.find(frame => frame.type === 'interaction' && frame.request?.kind === 'approval').request;
  const answer = response => c.send({ type: 'providerResponse', id: card.id, response, expectedSessionId: c.state.sessionId, expectedWorkspace: c.state.workspaceDir });
  return { card, answer };
}

test('a named answer in the legacy decision field still selects that offered option', async t => {
  const c = client(t, STANDING);
  const { answer } = await openCard(c);
  answer({ decision: 'always' });
  await c.until(() => c.replies.length === 1);
  assert.deepEqual(c.replies, [{ outcome: { outcome: 'selected', optionId: 'always' } }]);
});

for (const [label, options] of [
  ['two one-time rejects and a standing allow', [
    { optionId: 'r1', name: 'Reject', kind: 'reject_once' }, { optionId: 'r2', name: 'Reject too', kind: 'reject_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' }]],
  ['two one-time allows and two one-time rejects', [
    { optionId: 'a1', name: 'Allow', kind: 'allow_once' }, { optionId: 'a2', name: 'Allow too', kind: 'allow_once' },
    { optionId: 'r1', name: 'Reject', kind: 'reject_once' }, { optionId: 'r2', name: 'Reject too', kind: 'reject_once' }]],
]) test(`a card with ${label} is finished from its buttons: Allow once sends nothing, Decline cancels that request`, async t => {
  const c = client(t, options);
  const { card, answer } = await openCard(c);
  answer({ decision: 'accept' });
  await c.until(() => c.frames.some(frame => frame.type === 'providerNotice' && frame.error));
  assert.deepEqual(c.replies, [], 'no reply and no standing selection');
  assert.ok(c.state.runtime.pendingInteractions.has(card.id));
  answer({ decision: 'decline' });
  await c.until(() => c.replies.length === 1);
  assert.deepEqual(c.replies, [{ outcome: { outcome: 'cancelled' } }]);
  assert.equal(c.state.runtime.pendingInteractions.size, 0);
});
