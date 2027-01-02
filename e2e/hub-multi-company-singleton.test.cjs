// MC-A1 correction 2: the production singleton. The interlock, its scope callback (a store read) and the per-company
// service cache are the real ones; only the transport call is replaced, so the test sees the company on the wire.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-mc-singleton-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'interlock.sqlite');
process.env.ARGUS_HUB_DATA = path.join(dir, 'hub-data');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal', hubInterlock: true }));

const { HubServiceClient } = require(path.join(out, 'backend/hubService'));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const hub = require(path.join(out, 'backend/hubInterlock'));
const { DatabaseSync } = require('node:sqlite');

const wire = [];
HubServiceClient.prototype.call = async function (method, args) {
  wire.push({ method, company: args.company, operationKey: args.operationKey });
  return { operationKey: args.operationKey, applied: true, version: args.version, state: args.state };
};
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const fact = (operationKey, company) => ({ operationKey, state: 'terminal', version: 1, ...(company && { company }) });
const until = async (predicate, ms = 3000) => { const end = Date.now() + ms; while (!predicate()) { if (Date.now() > end) assert.fail('condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 10)); };

test('MC-A1 singleton: a report reaches the real adapter of its own company, default then Beta then default', async () => {
  const interlock = hub.hubInterlock();
  const store = new HubInterlockStore(process.env.ARGUS_HUB_INTERLOCK_DB);
  store.setCompanyMode('beta', 'hub', 1);
  interlock.report(fact('op-1', hub.DEFAULT_HUB_COMPANY));
  interlock.report(fact('op-2', 'beta'));
  interlock.report(fact('op-3', hub.DEFAULT_HUB_COMPANY));
  await settle();
  assert.deepEqual(wire.map(each => [each.operationKey, each.company]),
    [['op-1', hub.DEFAULT_HUB_COMPANY], ['op-2', 'beta'], ['op-3', hub.DEFAULT_HUB_COMPANY]]);
  // A company with no authority row, and a fact that names none, never reach a transport.
  const before = wire.length;
  interlock.report(fact('op-4', 'gamma'));
  interlock.report(fact('op-5'));
  await settle();
  assert.equal(wire.length, before);
});

test('MC-A1 singleton: a locked store neither blocks nor throws in the report call, and the default company still reports', async () => {
  const interlock = hub.hubInterlock();
  const locker = new DatabaseSync(process.env.ARGUS_HUB_INTERLOCK_DB);
  locker.exec('BEGIN EXCLUSIVE');
  try {
    const before = wire.length;
    const started = Date.now();
    assert.doesNotThrow(() => interlock.report(fact('op-lock-default', hub.DEFAULT_HUB_COMPANY)));
    assert.ok(Date.now() - started < 500, 'the call returns at once');
    await settle();
    assert.deepEqual(wire.slice(before).map(each => [each.operationKey, each.company]), [['op-lock-default', hub.DEFAULT_HUB_COMPANY]],
      'the default company is reported without reading the store');
    // Another company needs the scope read: it fails fast inside its promise, sends nothing, and holds up neither
    // the next report nor the event loop while the lock is still held.
    const sync = Date.now();
    let timerAt = 0;
    setTimeout(() => { timerAt = Date.now(); }, 10);
    assert.doesNotThrow(() => interlock.report(fact('op-lock-beta', 'beta')));
    assert.doesNotThrow(() => interlock.report(fact('op-lock-default-2', hub.DEFAULT_HUB_COMPANY)));
    await until(() => wire.some(each => each.operationKey === 'op-lock-default-2'));
    await until(() => timerAt > 0);
    assert.ok(Date.now() - sync < 1000, `the default report and a timer ran promptly behind the locked Beta read (${Date.now() - sync} ms)`);
    await settle();
  } finally { locker.exec('ROLLBACK'); locker.close(); }
  assert.ok(!wire.some(each => each.operationKey === 'op-lock-beta'), 'nothing was sent for the company whose scope could not be read');
});
