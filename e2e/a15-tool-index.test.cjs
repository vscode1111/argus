const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { test } = require('node:test');
const { destroyChannel, getOrCreateChannel } = require('../out/backend/channel');
const { sendCachedEarlierPage } = require('../out/backend/sessionPages');

test('tool completions use a whole-turn first-match index and reset on retry', t => {
  const workspace = path.join(process.env.TEMP, 'inventory-item-index');
  const channel = getOrCreateChannel(workspace);
  t.after(() => destroyChannel(workspace));
  const owner = new EventEmitter();
  const frames = [];
  owner.readyState = 1;
  owner.send = raw => frames.push(JSON.parse(raw));
  channel.addClient(owner, true);
  const state = channel.getClientState(owner);
  const sessionId = state.sessionId = 'codex:inventory-fixture';
  state.selection.providerId = 'codex';
  state.runtime = { active: true, activeTurnId: 'inventory-turn' };
  const emit = (type, detail) => state.broadcast(JSON.stringify({ type, ...detail }));
  const start = (id, name = 'Inventory') => emit('tool_start', { call: { id, name, input: {} } });
  const end = (id, result) => emit('tool_end', { call: { id, name: 'Inventory', input: {}, result } });
  const reconnect = () => {
    frames.length = 0;
    assert.equal(channel.replayHistory(owner), true);
  };

  emit('thinking_start');
  start('repeated', 'Outer inventory');
  emit('text_chunk', { text: 'Checking stock' });
  for (let index = 0; index < 2048; index++) start('warehouse-' + index);
  start('repeated', 'Inner inventory');
  emit('user_inject', { text: 'Check the loading bay, too' });

  const find = Array.prototype.find;
  let scans = 0;
  Array.prototype.find = function (...args) {
    if (/at applyMsg\b/.test(new Error().stack)) scans++;
    return find.apply(this, args);
  };
  try {
    end('repeated', 'Outer inventory counted');
    end('not-started', 'Unmatched result');
    end('warehouse-27', 'Nested inventory counted');
  } finally {
    Array.prototype.find = find;
  }
  assert.equal(scans, 0, 'tool completion must never scan the active block list');
  start('not-started');

  const stringify = JSON.stringify;
  let rendered = 0;
  const serialization = t.mock.method(JSON, 'stringify', function (value, ...args) {
    if (value?.id?.startsWith?.('live-inventory-turn:block:')) rendered++;
    return stringify.call(this, value, ...args);
  });
  try {
    reconnect();
  } finally {
    serialization.mock.restore();
  }
  assert.ok(rendered <= 310, 'reconnect must size only the latest page');
  const recent = frames.filter(frame => frame.type === 'tool_start');
  for (const [id, name] of [['repeated', 'Inner inventory'], ['not-started', 'Inventory']]) {
    const call = recent.find(frame => frame.call.id === id).call;
    assert.deepEqual([call.name, call.result], [name, undefined]);
  }
  let before = frames.find(frame => frame.type === 'sessionLoaded').before;
  const longResult = 'Warehouse item counted. '.repeat(6000);
  end('warehouse-27', longResult);
  const older = [];
  while (before) {
    assert.equal(sendCachedEarlierPage(owner, sessionId, before), true);
    const page = frames.at(-1);
    assert.ok(page.before < before, 'the earlier page advances its cursor');
    older.push(...page.messages);
    before = page.before;
  }
  const entries = id => older.filter(message => message.blocks?.[0].call?.id === id);
  assert.deepEqual(entries('repeated').map(message => message.blocks[0].call.result), ['Outer inventory counted']);
  assert.deepEqual(entries('warehouse-27').map(message => [message.id, message.blocks[0].call.result]),
    [['live-inventory-turn:block:29', longResult]], 'a result arriving after join keeps the earlier segment ID');

  emit('retry_status', { autoRetry: 1 });
  start('repeated');
  end('repeated', 'Retried inventory counted');
  reconnect();
  const restarted = frames.filter(frame => frame.type === 'tool_end' && frame.call.id === 'repeated');
  assert.deepEqual(restarted.map(frame => frame.call.result), ['Retried inventory counted']);
});
