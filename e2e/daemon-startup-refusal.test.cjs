const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

test('startup refusals are isolated by attempt and removed when consumed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-refusal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.ARGUS_DAEMON_FILE = path.join(dir, 'daemon.json');
  const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
  const filename = path.join(out, 'backend/daemonInfo.js');
  const infoModule = new Module(filename, module);
  infoModule.filename = filename;
  infoModule.paths = Module._nodeModulePaths(path.dirname(filename));
  const source = fs.readFileSync(path.join(__dirname, '../src/backend/daemonInfo.ts'), 'utf8');
  infoModule._compile(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, filename);
  const info = infoModule.exports;
  const first = '11111111-1111-4111-8111-111111111111';
  const second = '22222222-2222-4222-8222-222222222222';

  info.writeDaemonStartupRefusal(first, 'graph_runtime_protected');
  info.writeDaemonStartupRefusal(second, 'detached_required');
  assert.equal(info.readDaemonStartupRefusal(first, process.pid + 1), undefined);
  assert.equal(info.readDaemonStartupRefusal(first, process.pid), 'graph_runtime_protected');
  assert.equal(info.readDaemonStartupRefusal(second, process.pid), 'detached_required');
  assert.equal(info.readDaemonStartupRefusal(first, process.pid), undefined);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(path.join(dir, 'daemon.json.startup-error'), '{}');
  info.writeDaemonInfo({ port: 1234, nonce: 'fixture', pid: process.pid, version: 'test', startedAt: 1 });
  assert.equal(fs.existsSync(path.join(dir, 'daemon.json.startup-error')), false);

  const orphan = '33333333-3333-4333-8333-333333333333';
  const pending = '44444444-4444-4444-8444-444444444444';
  const unknown = '55555555-5555-4555-8555-555555555555';
  const exited = require('node:child_process').spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  info.writeDaemonStartupRefusal(orphan, 'graph_runtime_protected', exited.pid);
  info.writeDaemonStartupRefusal(pending, 'detached_required', process.pid);
  info.writeDaemonStartupRefusal(unknown, 'detached_required');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `daemon.json.startup-error.${pending}`))).launcherPid, process.pid);
  info.writeDaemonInfo({ port: 1234, nonce: 'fixture', pid: process.pid, version: 'test', startedAt: 1 });
  assert.equal(fs.existsSync(path.join(dir, `daemon.json.startup-error.${orphan}`)), false);
  assert.equal(info.readDaemonStartupRefusal(pending, process.pid), 'detached_required');
  assert.equal(info.readDaemonStartupRefusal(unknown, process.pid), 'detached_required');
});
