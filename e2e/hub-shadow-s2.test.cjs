const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const root = path.resolve(__dirname, '../tmp');
fs.mkdirSync(root, { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'shadow-s2-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { HubShadowStore } = require(path.join(out, 'backend/hubShadowStore'));
const { HubShadow } = require(path.join(out, 'backend/hubShadow'));

test('exclusive lock does not delay shadow store setup and ordinary ledger retains settings', () => {
  const file = path.join(dir, 'locked.sqlite');
  new HubShadowStore(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN EXCLUSIVE');
    const start = Date.now();
    assert.throws(() => new HubShadowStore(file));
    assert.ok(Date.now() - start < 1000, 'shadow setup waited for a locked database');
  } finally { db.close(); }
  const { withDurableLedger } = require(path.join(out, 'backend/durableSqlite'));
  withDurableLedger(file, ledger => {
    assert.equal(ledger.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    assert.equal(ledger.prepare('PRAGMA synchronous').get().synchronous, 2);
  });
});

test('coverage retains opening skips after seven-day window and reconciliation margin', () => {
  const store = new HubShadowStore(path.join(dir, 'retention.sqlite'));
  const shadow = new HubShadow({ company: 'scub111g', hub: {}, store, isLegacy: () => true, sweepMs: 1000000 });
  const now = Date.now;
  const start = now();
  try {
    store.recordSkip('shadow_no_binding', 'detached:opening');
    Date.now = () => start + 27 * 86400000;
    shadow.sweep();
    assert.deepEqual(store.coverage(start), [{ disposition: 'shadow_no_binding', count: 1 }]);
    Date.now = () => start + 29 * 86400000;
    shadow.sweep();
    assert.deepEqual(store.coverage(start), []);
  } finally { Date.now = now; shadow.dispose(); }
});

test('startup reports the effective latched shadow switch once after a transient read failure', () => {
  const config = path.join(dir, 'enabled.json');
  fs.writeFileSync(config, JSON.stringify({ hubShadow: true }));
  const code = `const fs=require('node:fs');const path=require('node:path');
    process.env.ARGUS_CONFIG=process.argv[2];const cfg=require(path.join(process.argv[1],'backend/config'));
    const sw=require(path.join(process.argv[1],'backend/hubShadowSwitch'));
    const read=fs.readFileSync;let fail=true;const logs=[];console.warn=(...a)=>logs.push(a.join(' '));
    fs.readFileSync=function(f,...a){if(f===process.env.ARGUS_CONFIG&&fail){fail=false;throw Object.assign(Error('transient'),{code:'EIO'});}return read.call(this,f,...a)};
    cfg.readConfig();cfg.readConfig();process.stdout.write(JSON.stringify({enabled:sw.hubShadowEnabled(),logs}));`;
  const child = spawnSync(process.execPath, ['-e', code, out, config], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.enabled, true);
  assert.equal(result.logs.filter(line => line.includes('shadow_effective')).length, 1);
  assert.ok(result.logs.some(line => line.includes('shadow_config_read_failed')));
});

test('startup reports the default-off shadow switch once', () => {
  const config = path.join(dir, 'off.json');
  fs.writeFileSync(config, '{}');
  const code = `const path=require('node:path');process.env.ARGUS_CONFIG=process.argv[2];
    const cfg=require(path.join(process.argv[1],'backend/config'));
    const sw=require(path.join(process.argv[1],'backend/hubShadowSwitch'));
    const logs=[];console.warn=(...a)=>logs.push(a.join(' '));cfg.readConfig();cfg.readConfig();
    process.stdout.write(JSON.stringify({enabled:sw.hubShadowEnabled(),logs}));`;
  const child = spawnSync(process.execPath, ['-e', code, out, config], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.enabled, false);
  assert.deepEqual(result.logs.filter(line => line.includes('shadow_effective')), ['[hub-shadow] shadow_effective off']);
});
