const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

test('Codex RPC uses an explicitly selected Windows supervisor and refuses a missing one', { skip: process.platform !== 'win32' }, async t => {
  const root = path.resolve(__dirname, '../tmp'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'codex-supervisor-'));
  const previous = { config: process.env.ARGUS_CONFIG, helper: process.env.ARGUS_CODEX_SUPERVISOR, marker: process.env.SUPERVISOR_FIXTURE_MARKER };
  t.after(() => {
    for (const [key, value] of Object.entries({ ARGUS_CONFIG: previous.config, ARGUS_CODEX_SUPERVISOR: previous.helper, SUPERVISOR_FIXTURE_MARKER: previous.marker })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const helper = path.join(dir, 'supervisor with spaces.exe');
  const source = path.resolve(__dirname, '../src/backend/native/argus-supervisor.c');
  const build = spawnSync('gcc', ['-O2', '-municode', source, '-o', helper], { encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stderr);
  process.env.ARGUS_CONFIG = path.join(dir, 'config.json');
  fs.writeFileSync(process.env.ARGUS_CONFIG, '{}');
  process.env.ARGUS_CODEX_SUPERVISOR = helper;
  process.env.SUPERVISOR_FIXTURE_MARKER = 'inventory';
  const { AppServerRpc } = require('../out/backend/providers/rpc');
  const fixture = path.resolve(__dirname, 'fixtures/supervised-rpc.cjs');
  const rpc = new AppServerRpc(process.execPath, [fixture, 'argument with spaces', 'quoted "value"']);
  try {
    await rpc.start();
    const child = rpc.proc;
    assert.equal(child.spawnfile.toLowerCase(), helper.toLowerCase());
    assert.deepEqual(await rpc.request('probe'), { argv: ['argument with spaces', 'quoted "value"'], cwd: process.cwd(), marker: 'inventory' });
  } finally { rpc.dispose(); }
  process.env.ARGUS_CODEX_SUPERVISOR = path.join(dir, 'missing.exe');
  const missing = new AppServerRpc(process.execPath, [fixture]);
  await assert.rejects(missing.start(), /Configured Codex supervisor is unavailable/);
  assert.equal(missing.pid, undefined);
});
