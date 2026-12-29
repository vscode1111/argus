const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { PassThrough, Writable } = require('node:stream');
const { test } = require('node:test');
const config = require('../out/backend/config');
const { createSessionState } = require('../out/backend/sessionState');
const { AppServerRpc } = require('../out/backend/providers/rpc');
const { CodexSession } = require('../out/backend/providers/codex');
const { notifyPush } = require('../out/backend/webPush');

test('provider frames share a watchdog read within a chunk and refresh on the next chunk', async t => {
  assert.ok(config.writeConfig({ ...config.DEFAULT_CONFIG, watchdogEnabled: true }));
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new Writable({ write(frame, _encoding, callback) {
    const request = JSON.parse(frame);
    if (request.id) proc.stdout.emit('data', JSON.stringify({ id: request.id, result: {} }) + '\n');
    callback();
  } });
  t.mock.method(childProcess, 'spawn', () => proc);
  const rpc = new AppServerRpc('inventory-fixture');
  const state = createSessionState(process.env.TEMP);
  state.broadcast = () => {};
  const session = state.runtime = new CodexSession(state, rpc);
  t.after(() => { proc.exitCode = 0; session.dispose(); });
  await rpc.start();
  session.busy = true;
  session.threadId = 'inventory';
  session.turnId = 'count';

  const stat = fs.statSync;
  let reads = 0;
  t.mock.method(fs, 'statSync', (pathname, ...args) => {
    if (pathname === config.CONFIG_PATH) reads++;
    return stat(pathname, ...args);
  });
  const frame = JSON.stringify({ method: 'item/agentMessage/delta', params: {
    threadId: 'inventory', turnId: 'count', itemId: 'inventory-count', delta: 'Counted ',
  } }) + '\n';
  const armed = () => !!session.idleTimer && !session.idleTimer._destroyed;
  proc.stdout.emit('data', frame.repeat(40));
  assert.ok(armed());
  assert.equal(reads, 1, 'a single chunk reads watchdog settings once');

  fs.writeFileSync(config.CONFIG_PATH, JSON.stringify({ ...config.DEFAULT_CONFIG, watchdogEnabled: false }));
  const timestamp = new Date(Date.now() + 3000);
  fs.utimesSync(config.CONFIG_PATH, timestamp, timestamp);
  proc.stdout.emit('data', frame);
  assert.equal(reads, 2, 'a separate chunk reads updated watchdog settings without yielding');
  assert.equal(armed(), false);
});

test('nested batches and local settings writes invalidate an older watchdog read', () => {
  assert.ok(config.writeConfig({ ...config.DEFAULT_CONFIG, watchdogEnabled: true }));
  config.inWatchdogConfigBatch(() => {
    assert.equal(config.readWatchdogConfig().watchdogEnabled, true);
    fs.writeFileSync(config.CONFIG_PATH, JSON.stringify({ ...config.DEFAULT_CONFIG, watchdogEnabled: false }));
    const timestamp = new Date(Date.now() + 6000);
    fs.utimesSync(config.CONFIG_PATH, timestamp, timestamp);
    config.inWatchdogConfigBatch(() => assert.equal(config.readWatchdogConfig().watchdogEnabled, false));
    assert.equal(config.readWatchdogConfig().watchdogEnabled, false);
    assert.ok(config.writeConfig({ ...config.DEFAULT_CONFIG, watchdogEnabled: true }));
    assert.equal(config.readWatchdogConfig().watchdogEnabled, true);
  });
});

test('pushes check settings only for events that can notify', t => {
  const read = t.mock.method(config, 'readConfig', () => ({ notifyOnComplete: false }));
  const state = { sessionId: 'codex:inventory-fixture', workspaceDir: process.env.TEMP, lastMessage: null };
  notifyPush(state, { type: 'tool_start', call: { name: 'Inventory check' } });
  notifyPush(state, { type: 'done', interrupted: true });
  assert.equal(read.mock.callCount(), 0);
  notifyPush(state, { type: 'tool_start', call: { name: 'AskUserQuestion' } });
  notifyPush(state, { type: 'done' });
  assert.equal(read.mock.callCount(), 2);
});
