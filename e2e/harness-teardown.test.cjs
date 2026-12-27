require('tsx/cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { uniqueDaemonFile, daemonEnv, launchFixtureDaemon, stopDaemon } = require('./daemonHelpers.ts');

test('an exited fixture releases its lease and removes only its owned home', { timeout: 8000 }, async t => {
  const file = uniqueDaemonFile('teardown');
  const home = path.dirname(file);
  const neighbor = fs.mkdtempSync(path.join(os.tmpdir(), 'neighbor-'));
  t.after(() => fs.rmSync(neighbor, { recursive: true, force: true }));
  fs.writeFileSync(path.join(neighbor, 'keep'), 'outside');
  fs.symlinkSync(neighbor, path.join(home, 'neighbor-link'), 'junction');
  const handle = launchFixtureDaemon(file, ['-e', `
    const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os');
    assert.equal(os.userInfo().homedir, fs.realpathSync.native(process.env.ARGUS_TEST_RUNTIME_HOME));
    assert.ok(process.env.ARGUS_AGY_BIN && !fs.existsSync(process.env.ARGUS_AGY_BIN));
    require(process.argv[1]).acquireGraphRuntimeLease(process.env.ARGUS_GRAPH_DB, false);
    process.send('leased');
    setInterval(() => {}, 1000);
  `, path.resolve(__dirname, '../out/backend/graphRuntimeLease.js')], daemonEnv({ ARGUS_DAEMON_FILE: file }));
  const { proc } = handle;
  t.after(() => stopDaemon(handle));
  await once(proc, 'message');
  await stopDaemon(handle);
  await stopDaemon(handle);
  assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'child exited before teardown returned');
  assert.equal(fs.existsSync(home), false, 'fixture home must be removed');
  assert.equal(fs.readFileSync(path.join(neighbor, 'keep'), 'utf8'), 'outside');
  assert.throws(() => launchFixtureDaemon(file, [], {}), /Missing fixture home ownership/);
  await assert.rejects(stopDaemon({ ...handle, file: path.join(neighbor, 'keep') }), /ownership/);
  assert.equal(fs.readFileSync(path.join(neighbor, 'keep'), 'utf8'), 'outside');
});

test('daemon runtime options keep the inherited preload only once', () => {
  const preload = path.resolve(__dirname, 'fixtures/private-runtime-home.cjs');
  const options = `--no-warnings -r "${preload}" --require="C:/fixture path/unrelated.cjs" --require="${preload}"`;
  const file = path.join(os.tmpdir(), 'unused-daemon.json');
  const prepared = daemonEnv({ ARGUS_DAEMON_FILE: file, NODE_OPTIONS: options });
  assert.equal(prepared.NODE_OPTIONS, `--no-warnings -r "${preload}" --require="C:/fixture path/unrelated.cjs"`);
});

test('a substituted home junction is refused', async t => {
  const createOwnedHome = require('./fixtures/owned-home.cjs');
  const home = createOwnedHome(os.tmpdir(), 'teardown-original-');
  const target = createOwnedHome(os.tmpdir(), 'teardown-target-');
  const displaced = home.root + '.displaced';
  t.after(async () => {
    if (fs.lstatSync(home.root, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(home.root);
    if (fs.existsSync(displaced)) fs.renameSync(displaced, home.root);
    await home.remove();
    await target.remove();
  });
  fs.writeFileSync(path.join(target.root, 'keep'), 'outside');
  fs.renameSync(home.root, displaced);
  fs.symlinkSync(target.root, home.root, 'junction');
  await assert.rejects(home.remove(), /Fixture home identity changed/);
  assert.equal(fs.readFileSync(path.join(target.root, 'keep'), 'utf8'), 'outside');
});

test('a directory substituted between verification and removal survives', async t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'teardown-swap-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const home = require('./fixtures/owned-home.cjs')(parent, 'owned-');
  const replacement = fs.mkdtempSync(path.join(parent, 'replacement-'));
  fs.writeFileSync(path.join(replacement, 'sentinel'), 'keep');
  const remove = fs.promises.rm;
  const mock = t.mock.method(fs.promises, 'rm', (candidate, options) => {
    if (fs.existsSync(home.root)) fs.renameSync(home.root, path.join(parent, 'displaced'));
    fs.renameSync(replacement, home.root);
    return remove(candidate, options);
  });
  try { await home.remove(); } finally { mock.mock.restore(); }
  assert.equal(fs.readFileSync(path.join(home.root, 'sentinel'), 'utf8'), 'keep');
});

test('discovery never confers authority to terminate a foreign PID', async t => {
  const handle = await scriptFixture(t, publishDiscovery).start(2000);
  const foreign = 987654321;
  fs.writeFileSync(handle.file, JSON.stringify({ pid: foreign }));
  const signals = [];
  const mock = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, foreign);
    if (signal === undefined) signals.push(pid);
    if (signal === 0 && signals.length) throw Object.assign(Error(), { code: 'ESRCH' });
    return true;
  });
  try { await stopDaemon(handle); } finally { mock.mock.restore(); }
  assert.deepEqual(signals, []);
});

test('a replacement moved into quarantine is preserved on identity mismatch', async t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'teardown-quarantine-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const home = require('./fixtures/owned-home.cjs')(parent, 'owned-');
  const replacement = fs.mkdtempSync(path.join(parent, 'replacement-'));
  fs.writeFileSync(path.join(replacement, 'sentinel'), 'keep');
  const rename = fs.renameSync;
  let quarantined;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === home.root) {
      rename(from, path.join(parent, 'original'));
      rename(replacement, from);
      quarantined = to;
    }
    return rename(from, to);
  });
  try { await assert.rejects(home.remove(), /Fixture home identity changed/); }
  finally { mock.mock.restore(); }
  assert.equal(fs.readFileSync(path.join(quarantined, 'sentinel'), 'utf8'), 'keep');
});

function scriptFixture(t, source) {
  const { startDaemon, isAlive, waitFor } = require('./daemonHelpers.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teardown-script-'));
  const records = path.join(dir, 'pids');
  const entry = path.join(dir, 'daemon.cjs');
  const file = uniqueDaemonFile('scripted');
  const pids = () => fs.existsSync(records) ? fs.readFileSync(records, 'utf8').trim().split('\n').map(Number) : [];
  fs.writeFileSync(entry, String.raw`
    const fs = require('node:fs'), os = require('node:os');
    const assert = require('node:assert/strict');
    assert.equal(os.userInfo().homedir, fs.realpathSync.native(process.env.ARGUS_TEST_RUNTIME_HOME));
    assert.ok(process.env.ARGUS_AGY_BIN && !fs.existsSync(process.env.ARGUS_AGY_BIN));
    require(${JSON.stringify(path.resolve(__dirname, '../out/backend/graphRuntimeLease.js'))})
      .acquireGraphRuntimeLease(process.env.ARGUS_GRAPH_DB, false);
    const records = ${JSON.stringify(records)};
    fs.appendFileSync(records, process.pid + '\n');
    const generation = fs.readFileSync(records, 'utf8').trim().split('\n').length;
    const file = process.env.ARGUS_DAEMON_FILE;
    setTimeout(() => process.exit(0), 6000);
    ${source}
  `);
  let handle;
  t.after(async () => {
    try { if (handle) await stopDaemon(handle); }
    finally {
      assert.ok(await waitFor(() => pids().every(pid => !isAlive(pid)), 6500));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return { file, pids, start: async (timeout) => (handle = await startDaemon({ file, port: 0 }, entry, timeout)) };
}

test('teardown reaps every launched handoff despite truncated discovery', { timeout: 8000 }, async t => {
  const { waitFor, isAlive } = require('./daemonHelpers.ts');
  const restore = require('./remote-test-helpers.cjs').withEnv({ TEARDOWN_ORIGINAL: 'startup' });
  t.after(restore);
  const fixture = scriptFixture(t, `
    fs.writeFileSync(file, generation === 1 ? JSON.stringify({ pid: process.pid, port: 1 }) : '{');
    if (generation > 1) {
      fs.writeFileSync(file + '.env-' + generation, JSON.stringify([
        process.env.TEARDOWN_ORIGINAL ?? null, process.env.TEARDOWN_REPLACEMENT,
        process.env.HOME, process.env.USERPROFILE, process.env.ARGUS_AGY_BIN,
        process.env.NODE_OPTIONS.split('private-runtime-home.cjs').length - 1,
      ]));
    }
    if (generation < 3) setTimeout(() => {
      delete process.env.TEARDOWN_ORIGINAL;
      require('node:child_process').spawn(process.execPath, [...process.execArgv, process.argv[1]], {
        detached: true, stdio: 'ignore', env: { ...process.env, ARGUS_DAEMON_FORCE_START: '1',
          TEARDOWN_REPLACEMENT: String(generation), HOME: file, USERPROFILE: file,
          ARGUS_TEST_RUNTIME_HOME: file, ARGUS_AGY_BIN: file },
      }).unref();
      setTimeout(() => process.exit(0), 1500);
    }, generation === 1 ? 250 : 0);
  `);
  const handle = await fixture.start(2000);
  assert.ok(await waitFor(() => fs.existsSync(fixture.file + '.env-3'), 3000));
  const home = path.dirname(fixture.file);
  for (const generation of [2, 3]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(fixture.file + '.env-' + generation)), [
      null, String(generation - 1), home, home, path.join(home, 'absent-agy.exe'), 1,
    ]);
  }
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), '{');
  const pids = fixture.pids();
  assert.equal(pids.length, 3);
  assert.ok(isAlive(pids[2]), 'last handoff holds its graph lease');
  const unlink = fs.promises.rm;
  const mock = t.mock.method(fs.promises, 'rm', (location, options) => {
    assert.ok(pids.every(pid => !isAlive(pid)), 'all fixture children exited before deleting');
    return unlink(location, options);
  });
  try { await stopDaemon(handle); } finally { mock.mock.restore(); }
  assert.equal(fs.existsSync(path.dirname(fixture.file)), false);
});

test('failed startup reaps the child that left malformed discovery', { timeout: 8000 }, async t => {
  const { isAlive } = require('./daemonHelpers.ts');
  const fixture = scriptFixture(t, "fs.writeFileSync(file, '{');");
  await assert.rejects(fixture.start(800), /did not write a valid discovery file/);
  assert.equal(fixture.pids().length, 1, 'fixture child acquired its lease');
  assert.equal(isAlive(fixture.pids()[0]), false);
  assert.equal(fs.existsSync(path.dirname(fixture.file)), false);
});

const publishDiscovery = "fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: 1 }));";

test('a competing fixture launch cannot remove the active discovery or home', { timeout: 8000 }, async t => {
  const { startDaemon, isAlive } = require('./daemonHelpers.ts');
  const fixture = scriptFixture(t, publishDiscovery);
  const first = await fixture.start(2000);
  const sentinel = path.join(path.dirname(fixture.file), 'sentinel');
  fs.writeFileSync(sentinel, 'first');
  const discovery = fs.readFileSync(fixture.file, 'utf8');
  await assert.rejects(startDaemon({ file: fixture.file, port: 0 }, sentinel, 100));
  assert.equal(isAlive(first.proc.pid), true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'first');
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), discovery);
});

test('a mixed process and discovery handle cannot touch either fixture', { timeout: 8000 }, async t => {
  const { isAlive } = require('./daemonHelpers.ts');
  const a = await scriptFixture(t, publishDiscovery).start(2000);
  const b = await scriptFixture(t, publishDiscovery).start(2000);
  const sentinels = [a, b].map(({ file }) => path.join(path.dirname(file), 'sentinel'));
  for (const sentinel of sentinels) fs.writeFileSync(sentinel, 'owned');
  await assert.rejects(stopDaemon({ ...a, file: b.file }), /ownership/);
  for (const fixture of [a, b]) {
    assert.equal(isAlive(fixture.proc.pid), true);
    assert.equal(JSON.parse(fs.readFileSync(fixture.file)).pid, fixture.proc.pid);
  }
  for (const sentinel of sentinels) assert.equal(fs.readFileSync(sentinel, 'utf8'), 'owned');
});
