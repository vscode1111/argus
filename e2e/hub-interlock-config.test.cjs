const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-config-'));
  const file = path.join(root, 'config.json');
  const overrides = { ARGUS_CONFIG: file, ARGUS_HUB_INTERLOCK_DB: path.join(root, 'hub-interlock.sqlite') };
  const previous = Object.keys(overrides).map(key => [key, process.env[key]]);
  Object.assign(process.env, overrides);
  const modules = ['../out/backend/config', '../out/backend/hubInterlock'];
  for (const name of modules) delete require.cache[require.resolve(name)];
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file, config: require(modules[0]), interlock: require(modules[1]) };
}

test('SP-F1 an unreadable switch refuses authority and retries the read after repair', t => {
  const { file, interlock } = fixture(t);
  fs.writeFileSync(file, '{');
  assert.equal(interlock.hubInterlockEnabled(), true);
  assert.equal(interlock.hubInterlockActive(), true);
  assert.throws(() => interlock.hubInterlock(), /hub_identity_unavailable/);
  assert.equal(fs.existsSync(interlock.hubInterlockDbPath()), false);
  fs.writeFileSync(file, '{}');
  assert.equal(interlock.hubInterlockEnabled(), false);
  assert.equal(interlock.hubInterlockActive(), false);
  assert.equal(fs.existsSync(interlock.hubInterlockDbPath()), false);
});

for (const mode of ['hub', 'frozen', 'legacy']) {
  test(`SP-F1 durable ${mode} authority is checked without writing the store`, t => {
    const { file, interlock } = fixture(t);
    const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
    const db = interlock.hubInterlockDbPath();
    new HubInterlockStore(db).setCompanyMode('scub111g', mode, 1);
    const before = fs.readFileSync(db);
    fs.writeFileSync(file, '{"hubInterlock":false}');
    assert.equal(interlock.hubInterlockEnabled(), mode !== 'legacy');
    assert.deepEqual(fs.readFileSync(db), before);
  });
}

test('SP-F1 detects a mismatched store marker without rewriting it', t => {
  const { file, interlock } = fixture(t);
  const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
  const db = interlock.hubInterlockDbPath();
  new HubInterlockStore(db);
  fs.writeFileSync(db + '.store-id', 'previous-store\n');
  fs.writeFileSync(file, '{}');
  assert.equal(interlock.hubInterlockEnabled(), true);
  assert.equal(fs.readFileSync(db + '.store-id', 'utf8'), 'previous-store\n');
});

test('SP-F1 keeps a WAL-mode store protected without creating sidecars', t => {
  const { root, file, interlock } = fixture(t);
  const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
  const db = interlock.hubInterlockDbPath();
  new HubInterlockStore(db).setCompanyMode('scub111g', 'hub', 1);
  const sqlite = new DatabaseSync(db);
  try { assert.equal(sqlite.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal'); }
  finally { sqlite.close(); }
  fs.writeFileSync(file, '{}');
  const contents = fs.readdirSync(root);
  assert.ok(!contents.some(name => /-(wal|shm)$/.test(name)));
  assert.equal(interlock.hubInterlockEnabled(), true);
  assert.throws(() => interlock.hubInterlock(), /hub_identity_unavailable/);
  assert.deepEqual(fs.readdirSync(root), contents);
});

function failNextSettingsRead(t, file) {
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name !== file) return read(name, ...args);
    mock.mock.restore();
    throw Object.assign(Error('fixture settings read busy'), { code: 'EBUSY' });
  });
}

test('SP-F1 ordinary settings fallback holds the last successful save', t => {
  const { file, config } = fixture(t);
  fs.writeFileSync(file, '{"showTimer":true}');
  const settings = config.readConfig();
  assert.equal(config.writeConfig({ ...settings, showTimer: false }), true);
  failNextSettingsRead(t, file);
  assert.equal(config.readConfig().showTimer, false);
});

test('SP-F1 a failed raw switch read requires a settings reread before save', t => {
  const { file, interlock, config } = fixture(t);
  const raw = '{"showTimer":false}';
  fs.writeFileSync(file, raw);
  failNextSettingsRead(t, file);
  assert.equal(interlock.hubInterlockEnabled(), true);
  assert.equal(interlock.hubInterlockEnabled(), false, 'the switch may retry its own read');
  assert.equal(config.writeConfig(config.DEFAULT_CONFIG), false);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  config.readConfig();
  assert.equal(config.writeConfig(config.DEFAULT_CONFIG), true);
});

test('SP-F1 concurrent Windows saves succeed and retain valid settings', { skip: process.platform !== 'win32' }, async t => {
  const { root, file, config } = fixture(t);
  // Identical saves exercise contention without introducing an intervening settings change.
  fs.writeFileSync(file, JSON.stringify({ ...config.DEFAULT_CONFIG, privateSetting: true }, null, 2) + '\n');
  const run = promisify(execFile);
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const os = require('node:os');
    assert.equal(os.userInfo().homedir, fs.realpathSync.native(process.env.ARGUS_TEST_RUNTIME_HOME));
    const config = require(${JSON.stringify(require.resolve('../out/backend/config'))});
    fs.writeFileSync(config.CONFIG_PATH + '.writer-' + process.argv[1], '');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(config.CONFIG_PATH + '.writer-' + process.argv[2])) {
      assert.ok(Date.now() < deadline, 'the competing writer started');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    const rename = fs.renameSync;
    let first = true;
    fs.renameSync = function(from, to) {
      if (first && to === config.CONFIG_PATH) {
        first = false;
        throw Object.assign(Error('fixture transient replacement'), { code: 'EPERM' });
      }
      return rename.call(this, from, to);
    };
    let saved = 0;
    for (let i = 0; i < 150; i++) {
      if (config.writeConfig(config.readConfig())) saved++;
      assert.equal(JSON.parse(fs.readFileSync(config.CONFIG_PATH, 'utf8')).privateSetting, true);
    }
    process.stdout.write(String(saved));
  `;
  const results = await Promise.allSettled([
    run(process.execPath, ['-e', script, 'a', 'b']),
    run(process.execPath, ['-e', script, 'b', 'a']),
  ]);
  assert.deepEqual(results.map(result => result.status === 'fulfilled' ? Number(result.value.stdout) : String(result.reason)),
    [150, 150]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).privateSetting, true);
  for (const writer of ['a', 'b']) fs.unlinkSync(file + '.writer-' + writer);
  assert.deepEqual(fs.readdirSync(root), ['config.json']);
});

for (const intervening of ['{"hubInterlock":true,"otherSetting":true}', '{']) {
  test(`SP-F1 retry preserves an intervening ${intervening === '{' ? 'malformed' : 'valid'} settings replacement`,
    { skip: process.platform !== 'win32' }, t => {
      const { file, root, config } = fixture(t);
      fs.writeFileSync(file, '{"showTimer":true}');
      const settings = config.readConfig();
      const rename = fs.renameSync;
      let attempts = 0;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === file && ++attempts === 1) throw Object.assign(Error('fixture busy replacement'), { code: 'EPERM' });
        return rename(from, to);
      });
      const wait = Atomics.wait;
      const backoff = t.mock.method(Atomics, 'wait', (...args) => {
        backoff.mock.restore();
        execFileSync(process.execPath, ['-e', `
          const fs = require('node:fs');
          const os = require('node:os');
          const assert = require('node:assert/strict');
          assert.equal(os.userInfo().homedir, fs.realpathSync.native(process.env.ARGUS_TEST_RUNTIME_HOME));
          const file = process.env.ARGUS_CONFIG;
          fs.writeFileSync(file + '.competing', ${JSON.stringify(intervening)});
          fs.renameSync(file + '.competing', file);
        `], { timeout: 5000 });
        return wait(...args);
      });
      assert.equal(config.writeConfig({ ...settings, showTimer: false }), false);
      assert.equal(attempts, 1);
      assert.equal(fs.readFileSync(file, 'utf8'), intervening);
      assert.deepEqual(fs.readdirSync(root), ['config.json']);
    });
}

test('SP-F1 settings refuse a write after a failed read and preserve raw keys after repair', t => {
  const { file, config } = fixture(t);
  const raw = '{"hubInterlock":true,"extraSetting":{"keep":true}}';
  fs.writeFileSync(file, raw.slice(0, -1));
  const stale = { ...config.readConfig(), showTimer: false };
  assert.equal(config.writeConfig(stale), false);
  assert.equal(fs.readFileSync(file, 'utf8'), raw.slice(0, -1));
  fs.writeFileSync(file, raw);
  assert.equal(config.writeConfig(stale), false, 'repair must be read before a write is allowed');
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  config.readConfig(true);
  assert.equal(config.writeConfig({ ...config.DEFAULT_CONFIG, showTimer: false }), true);
  const result = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(result.hubInterlock, true);
  assert.deepEqual(result.extraSetting, { keep: true });
  assert.equal(result.showTimer, false);
});

for (const [cleanupFailures, name] of [
  [0, 'failed atomic replacement leaves settings intact and removes the temporary file'],
  [1, 'cleanup retries a transient unlink failure after replacement exhaustion'],
  [6, 'cleanup logs exhaustion of its transient unlink retries'],
]) test(`SP-F1 ${name}`,
{ skip: cleanupFailures > 0 && process.platform !== 'win32' }, t => {
  const { root, file, config } = fixture(t);
  const raw = '{"hubInterlock":true}';
  fs.writeFileSync(file, raw);
  const value = config.readConfig();
  let attempts = 0;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (old, target) => {
    if (target !== file) return rename(old, target);
    attempts++;
    assert.equal(path.dirname(old), root);
    assert.equal(JSON.parse(fs.readFileSync(old, 'utf8')).showTimer, false);
    throw Object.assign(Error('fixture rename refused'), { code: 'EPERM' });
  });
  const unlink = fs.unlinkSync;
  let cleanups = 0;
  const cleanupLog = cleanupFailures === 6 ? t.mock.method(console, 'error', () => {}) : undefined;
  if (cleanupFailures) t.mock.method(fs, 'unlinkSync', target => {
    if (String(target).endsWith('.tmp') && ++cleanups <= cleanupFailures)
      throw Object.assign(Error('fixture busy cleanup'), { code: 'EBUSY' });
    return unlink(target);
  });
  try { assert.equal(config.writeConfig({ ...value, showTimer: false }), false); }
  finally { mock.mock.restore(); }
  assert.equal(attempts, process.platform === 'win32' ? 6 : 1);
  if (cleanupFailures) assert.equal(cleanups, Math.min(cleanupFailures + 1, 6));
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  if (cleanupLog) {
    assert.ok(cleanupLog.mock.calls.some(call => call.arguments[0].includes('Failed to remove temporary config')));
    const [temporary] = fs.readdirSync(root).filter(name => name.endsWith('.tmp'));
    assert.ok(temporary);
    unlink(path.join(root, temporary));
  }
  assert.deepEqual(fs.readdirSync(root), ['config.json']);
});
