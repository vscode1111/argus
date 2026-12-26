const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const redirect = require('./fixtures/runtime-home.cjs');

test('runtime home refuses the real OS profile and requires an explicit path', () => {
  assert.throws(() => redirect(), /disposable runtime home/);
  const env = { ...process.env }; delete env.NODE_OPTIONS;
  const child = spawnSync(process.execPath, ['-e',
    "require(process.argv[1])(require('node:os').userInfo().homedir)",
    require.resolve('./fixtures/runtime-home.cjs')], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /must not be the real profile/);
});

test('lock audit only rejects new names and redirect keeps OS identity fields', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-home-guard-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const before = os.userInfo();
  const restore = redirect(home);
  try {
    assert.deepEqual(os.userInfo(), { ...before, homedir: fs.realpathSync.native(home) });
    const dir = path.join(home, '.argus', 'graph-runtime-locks');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'existing.sqlite'), '');
    const audit = redirect.auditLocks(home);
    assert.deepEqual(audit(), { before: 1, after: 1 });
    fs.writeFileSync(path.join(dir, 'new.sqlite'), '');
    assert.throws(audit, /Unexpected graph-runtime lock files: new\.sqlite/);
  } finally { restore(); }
  assert.deepEqual(os.userInfo(), before);
});

test('parent catches a missing fixture redirect before any real lock can be written', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-home-parent-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const audit = redirect.auditLocks(home), real = redirect.auditLocks();
  const clean = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(ARGUS_|WORKDAY_HUB_|HUB_|CODEX_|CLAUDE|ANTHROPIC_|OPENAI_|NODE_OPTIONS$)/i.test(key)));
  const env = redirect.env(home, { ...clean, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, TMPDIR: home, ARGUS_DAEMON_FILE: path.join(home, 'absent-daemon.json') });
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ['--test', '--test-force-exit',
    '--test-name-pattern=^socketless dispatch ownership', path.join(__dirname, 'agent-admission.test.cjs')],
  { env, encoding: 'utf8', windowsHide: true });
  real();
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /socketless dispatch ownership/);
  assert.deepEqual(audit(), { before: 0, after: 0 });
});

test('sanitized fixture inventory can only attempt the absent Antigravity executable', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-home-inventory-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = redirect.env(home, { ...process.env, ARGUS_CONFIG: path.join(home, 'settings.json') });
  delete env.ARGUS_AGY_BIN;
  const child = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
    const home = fs.realpathSync.native(process.argv[1]);
    assert.equal(os.userInfo().homedir, home);
    const attempts = [];
    require('node:child_process').spawn = executable => {
      attempts.push(executable);
      throw Error('Inventory launch intercepted');
    };
    const { antigravityProvider } = require(process.argv[2]);
    antigravityProvider.list(home).then(() => {
      const absent = path.join(home, 'absent-agy.exe');
      assert.deepEqual(attempts, [absent]);
      assert.equal(fs.existsSync(absent), false);
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `, home, path.resolve(__dirname, '../out/backend/providers/antigravity.js')], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});
