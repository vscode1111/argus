const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes, randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { test } = require('node:test');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const daemon = path.join(out, 'backend/daemon.js');
const privateHome = path.join(__dirname, 'fixtures/private-runtime-home.cjs');

async function until(callback, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await callback();
    if (result) return result;
    await delay(25);
  }
  assert.fail('Private daemon condition timed out');
}

async function fixture(t, parent = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(parent, 'sealed-daemon-'));
  const temp = path.join(root, 'temp');
  fs.mkdirSync(temp);
  const config = path.join(root, 'config.json');
  const graph = path.join(root, 'agent-graph.sqlite');
  const registration = path.join(root, 'daemon.json');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ARGUS_|NODE_OPTIONS$|WORKDAY_HUB_|CODEX_|CLAUDE|ANTHROPIC_|OPENAI_)/i.test(name)));
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  assert.ok(![3817, 44852].includes(port)); // leak-check: allow (live Hub and main daemon ports, not secrets)
  Object.assign(env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: temp, TMP: temp, TMPDIR: temp,
    ARGUS_CONFIG: config, ARGUS_GRAPH_DB: graph, ARGUS_DAEMON_FILE: registration, ARGUS_DAEMON_PORT: String(port),
    ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', ARGUS_TEST_RUNTIME_HOME: root });
  const children = [];
  const adoptedPids = new Set();
  const cleanup = [];
  async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await until(() => child.exitCode !== null || child.signalCode !== null);
  }
  t.after(async () => {
    for (const child of children) await stop(child);
    for (const pid of adoptedPids) {
      try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    for (const close of cleanup) await close();
    try { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
      t.diagnostic('Windows retained the stopped disposable daemon fixture: ' + root);
    }
  });
  function settings(values) { fs.writeFileSync(config, JSON.stringify({ daemonPort: port, ...values })); }
  function launch(overrides = {}, entry = daemon, args = []) {
    const child = spawn(process.execPath, ['--require', privateHome, entry, ...args], { cwd: root,
      env: { ...env, ...overrides }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.setEncoding('utf8');
    child.diagnostics = '';
    child.stderr.on('data', data => { child.diagnostics += data; });
    children.push(child);
    return child;
  }
  async function health(expectedPid, raw = false) {
    return until(async () => {
      if (!fs.existsSync(registration)) return;
      const info = JSON.parse(fs.readFileSync(registration, 'utf8'));
      if (expectedPid && info.pid !== expectedPid) return;
      assert.equal(info.port, port);
      let response;
      try { response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) }); }
      catch { return; }
      if (!response.ok) return;
      const body = await response.text();
      const value = JSON.parse(body);
      assert.equal(value.pid, info.pid);
      return raw ? body : value;
    });
  }
  return { root, graph, registration, config, port, env, settings, launch, stop, health, adoptedPids, cleanup };
}

for (const busy of [0, 1, 2]) test(busy
  ? `SP-F1 daemon startup recovers a frozen journal after ${busy} transient config read failures`
  : 'daemon startup recovers a frozen journal only when the interlock is enabled', async t => {
  const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
  const enabled = await fixture(t);
  const dbPath = path.join(enabled.root, 'hub-interlock.sqlite');
  enabled.settings({ hubInterlock: true, hubData: enabled.root, detachedMode: busy < 2 });
  const hold = path.join(enabled.root, 'hold-config-read');
  const ownerKey = randomBytes(32).toString('hex');
  if (busy === 2) fs.writeFileSync(hold, '');
  const store = new HubInterlockStore(dbPath);
  const identity = 'codex:startup-recovery';
  store.recordFirst(identity, 'plain');
  store.beginTransition(identity, 'adopt', 'startup-adopt', 'scub111g');
  store.resolveTransition(identity, 'startup-adopt', 'commit', {
    bindingGeneration: 1,
    selection: { providerId: 'codex', model: 'test', effort: 'medium', thinking: true },
    mode: 'edit',
  });
  store.setCompanyMode('scub111g', 'frozen', 1);
  store.reserve('startup-recovery', identity, 'digest', { pid: process.pid, instance: 'fixture' });
  store.markUnknown('startup-recovery');
  const preload = path.join(enabled.root, 'hub-double.cjs');
  fs.writeFileSync(preload, `
    const Module = require('node:module');
    const fs = require('node:fs');
    const read = fs.readFileSync;
    let busy = ${busy};
    fs.readFileSync = function(file, ...args) {
      if (file === process.env.ARGUS_CONFIG && (busy-- > 0 || fs.existsSync(${JSON.stringify(hold)}))) {
        throw Object.assign(Error('fixture first settings read'), { code: 'EBUSY' });
      }
      return read.call(this, file, ...args);
    };
    console.warn = (...args) => process.stderr.write(args.join(' ') + '\\n');
    const load = Module._load;
    Module._load = function(request, parent, main) {
      const value = load.apply(this, arguments);
      if (request === './hubService') {
        value.serviceHub = () => ({
          lookup: async operationKey => ({ operationKey, state: 'unknown-key' }),
          report: async () => {},
          admit: async () => { require('node:fs').writeFileSync(require('node:path').join(process.env.ARGUS_TEST_RUNTIME_HOME, 'unexpected-admission'), ''); },
        });
      }
      return value;
    };
    process.send = event => {
      if (event.type === 'fakeSpawn') fs.writeFileSync(${JSON.stringify(path.join(enabled.root, 'worker-started'))}, '');
    };
    require(${JSON.stringify(path.join(__dirname, 'fixtures/delivery-spawn.cjs'))});
  `);
  const nodeOptions = [process.env.NODE_OPTIONS, `--require="${preload.replaceAll('\\', '/')}"`].filter(Boolean).join(' ');
  const child = enabled.launch({ NODE_OPTIONS: nodeOptions, ARGUS_S3A_OWNER_KEY: ownerKey });
  try {
    await enabled.health(child.pid);
    if (busy === 2) {
      const sockets = new Set();
      enabled.cleanup.push(() => { for (const socket of sockets) socket.terminate(); });
      const plain = await connect(enabled, sockets, 'frozen-unverified');
      plain.send({ type: 'send', text: 'Inspect the inventory', mode: 'edit' });
      await plain.wait(frame => frame.type === 'providerNotice' && /identity.*uncertain/i.test(frame.message ?? ''));
      assert.equal(fs.existsSync(path.join(enabled.root, 'worker-started')), false);
      assert.equal(store.journal('startup-recovery').state, 'unknown');
      fs.unlinkSync(hold);
      await ownerCommand(enabled, ownerKey, 'status');
    }
    await until(() => store.journal('startup-recovery').state === 'acknowledged');
    assert.deepEqual((await enabled.health(child.pid)).hubDataDir, { source: 'config', state: 'ready' });
    if (busy) assert.match(child.diagnostics, /shadow_config_read_failed EBUSY/);
  } catch (error) {
    t.diagnostic(child.diagnostics);
    throw error;
  }
  assert.equal(store.usedUnits(), 0);
  assert.equal(fs.existsSync(path.join(enabled.root, 'unexpected-admission')), false);
  assert.equal(fs.existsSync(path.join(enabled.root, 'worker-started')), false);
  if (busy) return;

  const disabled = await fixture(t);
  disabled.settings({ hubInterlock: false });
  const offChild = disabled.launch();
  await disabled.health(offChild.pid);
  assert.equal(fs.existsSync(path.join(disabled.root, 'hub-interlock.sqlite')), false);
});

for (const detachedMode of [false, true]) test(detachedMode
  ? 'SP-F1 recovered settings that change the graph lease explain the restart requirement'
  : 'SP-F1 a plain daemon send completes after two startup config read failures', async t => {
  const f = await fixture(t);
  const sockets = new Set();
  f.cleanup.push(() => { for (const socket of sockets) socket.terminate(); });
  f.settings({ defaultProvider: 'claude', detachedMode });
  const preload = path.join(f.root, 'config-busy.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    let failures = 2;
    fs.readFileSync = function(file, ...args) {
      if (file === process.env.ARGUS_CONFIG && failures-- > 0)
        throw Object.assign(Error('fixture busy settings'), { code: 'EBUSY' });
      return read.call(this, file, ...args);
    };
    require(${JSON.stringify(path.join(__dirname, 'fixtures/delivery-spawn.cjs'))});
  `);
  const nodeOptions = [process.env.NODE_OPTIONS, `--require="${preload.replaceAll('\\', '/')}"`].filter(Boolean).join(' ');
  const child = f.launch({ NODE_OPTIONS: nodeOptions });
  await f.health(child.pid);
  assert.equal(child.diagnostics.match(/shadow_config_read_failed EBUSY/g)?.length, 2);
  const plain = await connect(f, sockets, 'plain-after-config-recovery');
  plain.send({ type: 'send', text: 'Inspect ordinary inventory', mode: 'edit' });
  const result = await plain.wait(frame => frame.type === 'done' || frame.type === 'providerNotice' && frame.error);
  if (detachedMode) assert.match(result.message, /Restart the daemon/);
  else {
    assert.equal(result.type, 'done', result.message);
    assert.ok(plain.frames.some(frame => frame.type === 'sessionId'));
  }
  assert.equal(fs.existsSync(path.join(f.root, 'hub-interlock.sqlite')), false);
});

test('personal config seals a fresh graph and a restart needs no detached environment flags', async t => {
  const f = await fixture(t);
  f.settings({ detachedMode: true });
  let child = f.launch();
  assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready', ordinaryQueued: 0 });
  const fingerprint = fs.statSync(f.graph, { bigint: true }).ino;
  await f.stop(child);
  child = f.launch();
  assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready', ordinaryQueued: 0 });
  assert.equal(fs.statSync(f.graph, { bigint: true }).ino, fingerprint);
  await f.stop(child);
  const before = fs.readFileSync(f.graph);
  child = f.launch({ ARGUS_DETACHED_OWNER: '0', ARGUS_TRANSFER_EXCLUSIVE: '0' });
  await until(() => child.exitCode !== null);
  assert.equal(child.exitCode, 1);
  assert.match(child.diagnostics, /graph_runtime_protected/);
  f.settings({ detachedMode: false });
  child = f.launch();
  await until(() => child.exitCode !== null);
  assert.equal(child.exitCode, 1);
  assert.match(child.diagnostics, /graph_runtime_protected/);
  assert.deepEqual(fs.readFileSync(f.graph), before);
});

test('a populated graph reports detached mode unavailable while continuing to serve', async t => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.graph);
  db.exec("CREATE TABLE populated(value TEXT); INSERT INTO populated VALUES ('preserve');");
  db.close();
  f.settings({ detachedMode: true });
  const child = f.launch();
  assert.deepEqual((await f.health(child.pid)).detached, { state: 'unavailable', reason: 'graph_not_empty', ordinaryQueued: 'unknown' });
  const verified = new DatabaseSync(f.graph, { readOnly: true });
  assert.equal(verified.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_runtime_mode'").get(), undefined);
  assert.equal(verified.prepare('SELECT value FROM populated').get().value, 'preserve');
  verified.close();
  assert.equal(fs.existsSync(f.graph + '.detached.sqlite'), false);
});

function moveStore(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (/^(?:agent-graph\.sqlite|hub-interlock\.sqlite|hub-shadow\.sqlite)(?:$|[-.])/.test(name)) {
      fs.renameSync(path.join(from, name), path.join(to, name));
    }
  }
}

async function connect(f, sockets, panel) {
  const info = JSON.parse(fs.readFileSync(f.registration, 'utf8'));
  const addr = `127.0.0.1:${f.port}`;
  const query = new URLSearchParams({ nonce: info.nonce, dir: f.root, client: 'browser', panel });
  const ws = new WebSocket(`ws://${addr}/agent?${query}`, { headers: { Origin: 'http://' + addr } });
  sockets.add(ws);
  const frames = [];
  ws.on('message', data => frames.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const wait = predicate => until(() => frames.find(predicate));
  function send(value) { ws.send(JSON.stringify(value)); }
  async function request(value) {
    const requestId = randomUUID();
    send({ ...value, requestId });
    return wait(frame => frame.requestId === requestId);
  }
  async function turn(text, mode = 'edit') {
    const offset = frames.length;
    send({ type: 'send', text, mode });
    const result = await until(() => frames.slice(offset).find(frame => frame.type === 'done' || frame.type === 'error'));
    assert.equal(result.type, 'done', result.text);
    return frames.find(frame => frame.type === 'sessionId')?.id;
  }
  return { send, request, wait, turn, frames };
}

const ownerCli = path.join(__dirname, '../scripts/hub-pilot.js');

async function ownerCommand(f, key, ...args) {
  const child = spawn(process.execPath, [ownerCli, ...args], { env: f.env, windowsHide: true });
  child.stdin.end(key + '\n');
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.ok(stdout, stderr);
  return { ...JSON.parse(stdout), exitCode: code };
}

test('frozen copied admission drains through a daemon restart before owner release', async t => {
  const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
  const { DetachedReceipts } = require(path.join(out, 'backend/detachedReceipt'));
  const f = await fixture(t);
  f.settings({ detachedMode: true, hubInterlock: true });
  const ownerKey = randomBytes(32).toString('hex');
  const sessionId = 'codex:frozen-rollback-worker';
  const operationId = 'frozen-rollback-operation';
  const opKey = 'op:frozen-rollback-operation';
  const turnId = 'frozen-rollback-turn';
  const stateFile = path.join(f.root, 'hub-state');
  const admissionFile = path.join(f.root, 'unexpected-admission');
  const nativeFile = path.join(f.root, 'native-turn-starts');
  const controlFile = path.join(f.root, 'native-recorder-control');
  fs.writeFileSync(stateFile, 'admitted');
  const preload = path.join(f.root, 'rollback-hub.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const path = require('node:path');
    const Module = require('node:module');
    require(${JSON.stringify(privateHome)});
    const { AppServerRpc } = require(${JSON.stringify(path.join(out, 'backend/providers/rpc'))});
    const write = AppServerRpc.prototype.write;
    AppServerRpc.prototype.write = function(message, beforeWrite, afterWrite) {
      return write.call(this, message, beforeWrite, () => {
        if (message.method === 'turn/start') fs.appendFileSync(process.env.ARGUS_TEST_NATIVE_RECORD, 'turn/start\\n');
        afterWrite?.();
      });
    };
    const load = Module._load;
    Module._load = function(request, parent, main) {
      const value = load.apply(this, arguments);
      if (request === './hubService') {
        value.hubDataDir = () => process.env.ARGUS_TEST_RUNTIME_HOME;
        value.serviceHub = () => ({
          lookup: async operationKey => ({ operationKey, state: fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'),
            nativeTurn: ${JSON.stringify(turnId)}, outcome: 'success', version: 3 }),
          report: async () => {},
          admit: async () => { fs.writeFileSync(${JSON.stringify(admissionFile)}, ''); },
        });
      }
      if (request === './hubInterlock' && process.env.S3A_TEST_DISABLE_RECOVERY === '1') {
        value.HubInterlock.prototype.recoverPilotAtStartup = async () => {};
      }
      return value;
    };
  `);
  const control = require('node:child_process').execFileSync(process.execPath, ['--require', preload, '-e', `
    const { AppServerRpc } = require(${JSON.stringify(path.join(out, 'backend/providers/rpc'))});
    const rpc = new AppServerRpc('fixture');
    rpc.proc = { stdin: { writable: true, write: frame => { process.stdout.write(frame); return true; } } };
    rpc.write({ method: 'turn/start' });
  `], { env: { ...f.env, ARGUS_TEST_NATIVE_RECORD: controlFile }, encoding: 'utf8' });
  assert.equal(JSON.parse(control).method, 'turn/start');
  assert.equal(fs.readFileSync(controlFile, 'utf8'), 'turn/start\n');
  const options = { ARGUS_S3A_OWNER_KEY: ownerKey, ARGUS_TEST_NATIVE_RECORD: nativeFile,
    NODE_OPTIONS: `--require="${preload.replaceAll('\\', '/')}"` };
  let child = f.launch(options);
  await f.health(child.pid);
  const store = new HubInterlockStore(path.join(f.root, 'hub-interlock.sqlite'));
  store.recordFirst(sessionId, 'plain');
  store.beginTransition(sessionId, 'adopt', 'rollback-adopt', 'scub111g');
  store.resolveTransition(sessionId, 'rollback-adopt', 'commit', {
    bindingGeneration: 1,
    selection: { providerId: 'codex', model: 'test', effort: 'medium', thinking: true },
    mode: 'edit',
  });
  store.setCompanyMode('scub111g', 'hub', 1);
  const ledgerPath = f.graph + '.detached.sqlite';
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  const ledgerId = db.prepare('SELECT id FROM detached_ledger').get().id;
  db.close();
  const legacy = new DetachedReceipts(ledgerPath, ledgerId, () => true);
  store.reserve(opKey, sessionId, 'hub-digest', { pid: process.pid, instance: 'fixture' }, 'legacy-digest', undefined,
    { operationId, binding: 'binding', revision: 1 });
  store.recordExistingDisposition(opKey, { state: 'admitted', nativeTurn: turnId, version: 2 });
  store.confirmLegacyFence(opKey, () => {
    legacy.preserveHubReceipt({ operationId, status: 'admitted', turnId }, sessionId, 'binding', 1, 'legacy-digest');
    return true;
  });
  assert.equal(legacy.lookup(operationId, 'binding').status, 'admitted');
  assert.equal((await ownerCommand(f, ownerKey, 'freeze')).ok, true);
  fs.writeFileSync(stateFile, 'terminal');
  const refused = await ownerCommand(f, ownerKey, 'release', sessionId);
  assert.equal(refused.code, 'hub_transition_outstanding');
  assert.deepEqual(refused.outstanding, [{ operationKey: opKey, operationId, sessionId, state: 'reserved' }]);
  const firstPid = child.pid;
  await f.stop(child);
  child = f.launch(options);
  assert.notEqual(child.pid, firstPid);
  await f.health(child.pid);
  assert.equal(store.companyMode('scub111g').mode, 'frozen');
  await until(() => legacy.lookup(operationId, 'binding').status === 'terminal');
  assert.equal(fs.existsSync(nativeFile), false);
  const terminal = legacy.lookup(operationId, 'binding');
  assert.deepEqual([terminal.operationId, terminal.turnId, terminal.outcome], [operationId, turnId, 'success']);
  const released = await ownerCommand(f, ownerKey, 'release', sessionId);
  assert.equal(released.ok, true);
  assert.equal(released.identity.state, 'plain');
  assert.equal(store.usedUnits(), 0);
  assert.equal(fs.existsSync(admissionFile), false);
  assert.equal(fs.existsSync(nativeFile), false);
});

test('personal config supplies Hub discovery and owner status with no environment override', async t => {
  const f = await fixture(t);
  const data = path.join(f.root, 'hub');
  fs.mkdirSync(data);
  f.settings({ hubData: data });
  const key = randomBytes(32).toString('hex');
  const child = f.launch({ ARGUS_S3A_OWNER_KEY: key });
  const expected = { source: 'config', state: 'ready' };
  assert.deepEqual((await f.health(child.pid)).hubDataDir, expected);
  const status = await ownerCommand(f, key, 'status');
  assert.equal(status.exitCode, 0);
  assert.deepEqual(status.status.hubDataDir, expected);
  f.settings({});
  assert.deepEqual((await f.health(child.pid)).hubDataDir, expected);
});

test('the Hub data environment override wins over personal config', async t => {
  const f = await fixture(t);
  const data = path.join(f.root, 'override');
  fs.mkdirSync(data);
  f.settings({ hubData: path.join(f.root, 'missing') });
  const child = f.launch({ ARGUS_HUB_DATA: data });
  assert.deepEqual((await f.health(child.pid)).hubDataDir, { source: 'env', state: 'ready' });
});

test('invalid Hub data is reported without exposing the path or blocking plain sessions', async t => {
  const f = await fixture(t);
  const sockets = new Set();
  f.cleanup.push(() => { for (const socket of sockets) socket.terminate(); });
  const data = path.join(f.root, 'not-a-directory');
  f.settings({ hubData: data, defaultProvider: 'claude' });
  const child = f.launch({ NODE_OPTIONS: '--require=' + path.join(__dirname, 'fixtures/delivery-spawn.cjs') });
  assert.deepEqual((await f.health(child.pid)).hubDataDir, { source: 'config', state: 'invalid_directory' });
  fs.writeFileSync(data, '');
  assert.deepEqual((await f.health(child.pid)).hubDataDir, { source: 'config', state: 'invalid_directory' });
  const plain = await connect(f, sockets, 'plain-inventory');
  assert.ok(await plain.turn('Check ordinary inventory'));
});

test('absent Hub data leaves the daemon and owner status unconfigured', async t => {
  const f = await fixture(t);
  f.settings({});
  const key = randomBytes(32).toString('hex');
  const child = f.launch({ ARGUS_S3A_OWNER_KEY: key });
  assert.equal(Object.hasOwn(await f.health(child.pid), 'hubDataDir'), false);
  const status = await ownerCommand(f, key, 'status');
  assert.equal(status.exitCode, 0);
  assert.equal(Object.hasOwn(status.status, 'hubDataDir'), false);
  assert.equal(status.status.shadowEffective, false);
  assert.equal(status.status.interlock, false);
  assert.equal(fs.existsSync(path.join(f.root, 'hub-shadow.sqlite')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'hub-interlock.sqlite')), false);
});

function fixtureVault(f, location = path.join(f.root, 'private-vault.cjs')) {
  fs.mkdirSync(path.dirname(location), { recursive: true });
  fs.writeFileSync(location, `
    const path = require('node:path');
    exports.getKey = () => Buffer.alloc(0);
    exports.showFile = file => {
      const expected = path.join(require('node:os').homedir(), '.agents', 'companies', 'scub111g', 'credentials', '.hub-peers');
      if (file !== expected) throw Error('Wrong peer file');
      return 'HUB_ARGUS_SERVICE_KEY=' + process.env.ARGUS_TEST_HUB_KEY;
    };
  `);
  f.env.ARGUS_TEST_HUB_KEY = randomBytes(32).toString('hex');
  return location;
}

test('SP-F2 delayed config verification refreshes the configured Vault proof once', async t => {
  const f = await fixture(t);
  const key = randomBytes(32).toString('hex');
  const marker = path.join(f.root, 'vault-probes');
  const hold = path.join(f.root, 'hold-vault-settings');
  fs.writeFileSync(hold, '');
  const vault = fixtureVault(f);
  fs.appendFileSync(vault, `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'probe\\n');`);
  f.settings({ hubVaultLib: vault });
  const preload = path.join(f.root, 'hold-settings.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (file === process.env.ARGUS_CONFIG && fs.existsSync(${JSON.stringify(hold)}))
        throw Object.assign(Error('fixture settings busy'), { code: 'EBUSY' });
      return read(file, ...args);
    };
  `);
  const child = f.launch({ ARGUS_S3A_OWNER_KEY: key,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require="${preload.replaceAll('\\', '/')}"`].filter(Boolean).join(' ') });
  await f.health(child.pid);
  assert.equal(fs.existsSync(marker), false);
  fs.unlinkSync(hold);
  await ownerCommand(f, key, 'status');
  try { await until(async () => (await f.health(child.pid)).hubVaultLib?.keyLoaded === true); }
  catch (error) { t.diagnostic(child.diagnostics); throw error; }
  assert.equal(fs.readFileSync(marker, 'utf8'), 'probe\n');
});

test('personal config supplies a usable Hub vault module and owner status', async t => {
  const f = await fixture(t);
  f.settings({ hubVaultLib: fixtureVault(f) });
  const ownerKey = randomBytes(32).toString('hex');
  const child = f.launch({ ARGUS_S3A_OWNER_KEY: ownerKey });
  const expected = { source: 'config', keyLoaded: true };
  await until(async () => (await f.health(child.pid)).hubVaultLib?.keyLoaded === true);
  const status = await ownerCommand(f, ownerKey, 'status');
  assert.equal(status.exitCode, 0);
  assert.deepEqual(status.status.hubVaultLib, expected);
  f.settings({ hubVaultLib: path.join(f.root, 'missing.cjs') });
  assert.deepEqual((await f.health(child.pid)).hubVaultLib, expected);
});

test('the Hub vault environment override wins over personal config', async t => {
  const f = await fixture(t);
  f.settings({ hubVaultLib: path.join(f.root, 'missing.cjs') });
  const child = f.launch({ ARGUS_VAULT_LIB: fixtureVault(f) });
  await until(async () => (await f.health(child.pid)).hubVaultLib?.keyLoaded === true);
  assert.deepEqual((await f.health(child.pid)).hubVaultLib, { source: 'env', keyLoaded: true });
});

test('an unloadable Hub vault location is reported without blocking plain sessions', async t => {
  const f = await fixture(t);
  const sockets = new Set();
  f.cleanup.push(() => { for (const socket of sockets) socket.terminate(); });
  const ownerKey = randomBytes(32).toString('hex');
  f.settings({ hubVaultLib: path.join(f.root, 'missing.cjs'), defaultProvider: 'claude' });
  const child = f.launch({ ARGUS_S3A_OWNER_KEY: ownerKey,
    NODE_OPTIONS: '--require=' + path.join(__dirname, 'fixtures/delivery-spawn.cjs') });
  const expected = { source: 'config', keyLoaded: false };
  assert.deepEqual((await f.health(child.pid)).hubVaultLib, expected);
  const status = await ownerCommand(f, ownerKey, 'status');
  assert.equal(status.exitCode, 0);
  assert.deepEqual(status.status.hubVaultLib, expected);
  const plain = await connect(f, sockets, 'plain-without-vault');
  assert.ok(await plain.turn('Check ordinary inventory'));
});

test('absent Hub vault configuration leaves bare module resolution available on demand', async t => {
  const f = await fixture(t);
  const modules = path.join(f.root, 'modules');
  fixtureVault(f, path.join(modules, 'vault', 'index.js'));
  f.settings({});
  const marker = path.join(f.root, 'vault-requested');
  fs.appendFileSync(path.join(modules, 'vault', 'index.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');`);
  const child = f.launch({ NODE_PATH: modules });
  assert.equal(Object.hasOwn(await f.health(child.pid), 'hubVaultLib'), false);
  assert.equal(fs.existsSync(marker), false);
  const probe = path.join(f.root, 'fallback.cjs');
  fs.writeFileSync(probe, `
    require(${JSON.stringify(path.join(out, 'backend/hubPeerKeys.js'))}).vaultServiceKey().then(key => {
      if (key.length !== 32) process.exitCode = 1;
      key.fill(0);
    }, () => { process.exitCode = 1; });
  `);
  const fallback = f.launch({ NODE_PATH: modules }, probe);
  await until(() => fallback.exitCode !== null);
  assert.equal(fallback.exitCode, 0);
  assert.equal(fs.existsSync(marker), true);
});

test('default health and owner replies match the complete baseline payload', async t => {
  async function capture(entry) {
    const f = await fixture(t);
    f.settings({});
    const ownerKey = randomBytes(32).toString('hex');
    const child = f.launch({ ARGUS_S3A_OWNER_KEY: ownerKey }, entry);
    const body = await f.health(child.pid, true);
    const health = body.replace(JSON.stringify(f.config), '"<config>"').replace(`"pid":${child.pid},`, '"pid":0,');
    const { nonce } = JSON.parse(fs.readFileSync(f.registration, 'utf8'));
    const query = new URLSearchParams({ nonce, purpose: 's3a-pilot' });
    const ws = new WebSocket(`ws://127.0.0.1:${f.port}/agent?${query}`);
    try {
      await once(ws, 'open', { signal: AbortSignal.timeout(3000) });
      const reply = once(ws, 'message', { signal: AbortSignal.timeout(3000) });
      ws.send(JSON.stringify({ type: 's3aPilot', action: 'status', ownerKey }));
      const [owner] = await reply;
      assert.equal(JSON.parse(owner).ok, true);
      return { health, owner: String(owner) };
    } finally { ws.terminate(); }
  }
  const baseline = process.env.ARGUS_BASE_OUT
    ? await capture(path.join(process.env.ARGUS_BASE_OUT, 'backend/daemon.js'))
    : {
        health: '{"configPath":"<config>","pid":0,"https":{"state":"off"}}',
        owner: '{"type":"s3aPilot","ok":true,"status":{"company":"scub111g","mode":"legacy","generation":0,"interlock":false,"shadowEffective":false,"detachedOwner":false,"outstanding":[],"bindings":[]}}',
      };
  assert.deepEqual(await capture(daemon), baseline);
});

test('repeated health polls stay live during one delayed startup vault probe', async t => {
  const f = await fixture(t);
  const vault = fixtureVault(f);
  const marker = path.join(f.root, 'vault-probe-count');
  const release = path.join(f.root, 'release-probe');
  fs.appendFileSync(vault, `
    const fs = require('node:fs');
    const read = exports.showFile;
    exports.showFile = file => {
      fs.appendFileSync(${JSON.stringify(marker)}, 'read\\n');
      const end = Date.now() + 3000;
      while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < end) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      return read(file);
    };
  `);
  f.settings({ hubVaultLib: vault });
  const child = f.launch();
  await until(() => fs.existsSync(marker));
  for (let count = 0; count < 3; count++) {
    assert.deepEqual((await f.health(child.pid)).hubVaultLib, { source: 'config', keyLoaded: false });
  }
  fs.writeFileSync(release, '');
  await until(async () => (await f.health(child.pid)).hubVaultLib?.keyLoaded === true);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'read\n');
});

for (const stopDaemon of [false, true]) test(stopDaemon
  ? 'hard daemon stop reaps the Vault probe and native child within 1.5 seconds'
  : 'Vault probe timeout stops its recorded process and blocked native child', async t => {
  const f = await fixture(t);
  const receipt = path.join(f.root, 'probe-pids.json');
  const native = path.join(f.root, 'registry-runner.cjs');
  fs.writeFileSync(native, `
    require('node:fs').writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
      native: process.pid, probe: Number(process.env.FIXTURE_PROBE_PID), guardian: Number(process.env.FIXTURE_GUARDIAN_PID),
    }));
    setTimeout(() => {}, 9500);
  `);
  const vault = fixtureVault(f);
  fs.appendFileSync(vault, `
    exports.getKey = () => require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(native)}], {
      env: { ...process.env, FIXTURE_PROBE_PID: String(process.pid), FIXTURE_GUARDIAN_PID: String(process.ppid) }, windowsHide: true,
    });
  `);
  if (process.env.ARGUS_TEST_VAULT_BUILD) {
    fs.appendFileSync(vault, `
      const commands = require('node:child_process');
      const run = exports.getKey;
      commands.execSync = command => {
        const expected = 'reg query hkcu' + String.fromCharCode(92) + 'environment /v session_analytics_id';
        if (command.toLowerCase() !== expected) throw Error('Unexpected registry command');
        return run();
      };
      delete process.env.SESSION_ANALYTICS_ID;
      exports.getKey = require(${JSON.stringify(path.resolve(process.env.ARGUS_TEST_VAULT_BUILD))}).getKey;
    `);
  }
  f.settings({ hubVaultLib: vault });
  const child = f.launch();
  const pids = await until(() => {
    try { return JSON.parse(fs.readFileSync(receipt, 'utf8')); } catch { return undefined; }
  });
  const alive = pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  f.cleanup.push(() => { if (alive(pids.native)) process.kill(pids.native); });
  assert.equal((await f.health(child.pid)).hubVaultLib.keyLoaded, false);
  if (stopDaemon) {
    const deadline = Date.now() + 1500;
    await f.stop(child);
    await until(() => !alive(pids.native) && !alive(pids.probe) && !alive(pids.guardian), Math.max(1, deadline - Date.now()));
    assert.ok(Date.now() <= deadline);
    assert.notEqual(pids.guardian, child.pid, 'the probe needs an independent IPC guardian');
  } else {
    await until(() => !alive(pids.native) && !alive(pids.probe), 6100);
    assert.equal((await f.health(child.pid)).hubVaultLib.keyLoaded, false);
  }
  assert.notEqual(pids.probe, child.pid);
});

test('Vault probe receives a late IPC boolean before close', async () => {
  const { EventEmitter } = require('node:events');
  const { runInNewContext } = require('node:vm');
  const child = Object.assign(new EventEmitter(), { pid: 123, connected: true });
  const exports = {};
  const modules = {
    'node:child_process': { spawn: () => child },
    'node:os': { homedir: () => 'fixture' },
    'node:path': path,
  };
  const load = name => modules[name];
  load.resolve = name => name;
  const source = path.join(out, 'backend/hubVaultProbe.js');
  runInNewContext(fs.readFileSync(source, 'utf8'), {
    require: load, exports, module: { exports }, __filename: source,
    process: { platform: 'win32', env: {}, execPath: process.execPath, execArgv: [] },
    setTimeout: () => 1, clearTimeout() {},
  });
  const result = exports.probeHubVault('fixture');
  child.emit('exit', 0);
  child.emit('message', true);
  child.emit('close', 0);
  assert.equal(await result, true);
});

test('Vault probe skips cwd and PATH reg canaries and strips loader variables', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const windows = process.env.SystemRoot || 'C:\\Windows';
  const system32 = path.join(windows, 'System32');
  const vault = fixtureVault(f);
  const marker = path.join(f.root, 'canary-ran');
  const first = path.join(f.root, 'path-first');
  fs.mkdirSync(first);
  for (const dir of [f.root, first]) {
    fs.writeFileSync(path.join(dir, 'reg.cmd'), `@echo canary>"${marker}"\r\n@exit /b 49\r\n`);
  }
  const preload = path.join(f.root, 'loader.cjs');
  fs.writeFileSync(preload, `
    if (/hub(?:PeerKeys|VaultProbe)\\.js$/.test(process.argv[1] || '')) {
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loader');
    }
  `);
  fs.appendFileSync(vault, `
    const { execFileSync, execSync } = require('node:child_process');
    const where = execFileSync(${JSON.stringify(path.join(system32, 'where.exe'))}, ['reg.exe'], { encoding: 'utf8' });
    if (where.trim().toLowerCase() !== ${JSON.stringify(path.join(system32, 'reg.exe').toLowerCase())} ||
        process.env.NODE_OPTIONS || process.env.NODE_PATH || process.env.NoDefaultCurrentDirectoryInExePath !== '1') throw Error('Unsafe probe environment');
    execSync('reg /?', { stdio: 'pipe' });
  `);
  f.settings({ hubVaultLib: vault });
  const envPath = Object.keys(f.env).find(name => name.toLowerCase() === 'path') || 'Path';
  const child = f.launch({ [envPath]: first + ';' + system32,
    NODE_OPTIONS: '--require="' + preload.replaceAll('\\', '/') + '"', NODE_PATH: first });
  await until(async () => (await f.health(child.pid)).hubVaultLib?.keyLoaded === true);
  assert.equal(fs.existsSync(marker), false);
});

test('tsx daemon launcher loads the explicitly configured Vault', async t => {
  const f = await fixture(t);
  f.settings({ hubVaultLib: fixtureVault(f) });
  const source = path.resolve(process.env.ARGUS_TEST_SOURCE_ROOT || path.join(__dirname, '..'));
  const launcher = path.join(source, 'node_modules/tsx/dist/cli.mjs');
  const entry = path.join(source, 'src/backend/daemon.ts');
  const child = f.launch({ NODE_OPTIONS: '--require="' + privateHome.replaceAll('\\', '/') + '"' }, launcher, [entry]);
  const serving = await f.health();
  if (serving.pid !== child.pid) f.adoptedPids.add(serving.pid);
  await until(async () => (await f.health(serving.pid)).hubVaultLib?.keyLoaded === true, 5000);
});

test('tsx launcher reads the service key through the worker (SP-A3)', async t => {
  const f = await fixture(t);
  f.settings({ hubVaultLib: fixtureVault(f) });
  const source = path.resolve(process.env.ARGUS_TEST_SOURCE_ROOT || path.join(__dirname, '..'));
  const launcher = path.join(source, 'node_modules/tsx/dist/cli.mjs');
  const probe = path.join(f.root, 'tsx-key.cjs');
  fs.writeFileSync(probe, `
    require(${JSON.stringify(path.join(source, 'src/backend/config.ts'))}).selectHubVaultLib(
      require(${JSON.stringify(path.join(source, 'src/backend/config.ts'))}).readConfig());
    require(${JSON.stringify(path.join(source, 'src/backend/hubPeerKeys.ts'))}).vaultServiceKey().then(key => {
      process.exitCode = key.toString('hex') === process.env.ARGUS_TEST_HUB_KEY ? 0 : 2;
      key.fill(0);
    }, error => { console.error(error.message); process.exitCode = 1; });
  `);
  const child = f.launch({}, launcher, [probe]);
  await until(() => child.exitCode !== null, 10000);
  assert.equal(child.exitCode, 0, child.diagnostics);
});

test('authenticated fresh vault proof rejects a stale successful startup read', async t => {
  const f = await fixture(t);
  const marker = path.join(f.root, 'reject-vault');
  const vault = fixtureVault(f);
  fs.appendFileSync(vault, `
    const read = exports.showFile;
    exports.showFile = file => {
      if (require('node:fs').existsSync(${JSON.stringify(marker)})) throw Error('Fixture read refused');
      return read(file);
    };
  `);
  f.settings({ hubVaultLib: vault });
  const ownerKey = randomBytes(32).toString('hex');
  const child = f.launch({ ARGUS_S3A_OWNER_KEY: ownerKey });
  await until(async () => (await f.health(child.pid)).hubVaultLib?.keyLoaded === true);
  fs.writeFileSync(marker, '');
  assert.equal((await f.health(child.pid)).hubVaultLib.keyLoaded, true);
  const proof = await ownerCommand(f, ownerKey, 'vault-proof');
  assert.deepEqual(proof, {
    type: 's3aPilot', ok: true, pid: child.pid, hubVaultLib: { source: 'config', keyLoaded: false }, exitCode: 0,
  });
  assert.equal((await f.health(child.pid)).hubVaultLib.keyLoaded, false);
});

test('Windows current-drive-rooted personal paths are refused', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const data = path.join(f.root, 'hub');
  fs.mkdirSync(data);
  const vault = fixtureVault(f);
  f.settings({ hubData: data.slice(2), hubVaultLib: vault.slice(2) });
  const child = f.launch();
  const health = await f.health(child.pid);
  assert.deepEqual(health.hubDataDir, { source: 'config', state: 'invalid_directory' });
  assert.deepEqual(health.hubVaultLib, { source: 'config', keyLoaded: false });
  await f.stop(child);
  f.settings({ hubData: data, hubVaultLib: vault });
  const qualified = f.launch();
  await until(async () => (await f.health(qualified.pid)).hubVaultLib?.keyLoaded === true);
  assert.deepEqual((await f.health(qualified.pid)).hubDataDir, { source: 'config', state: 'ready' });
});

test('plain settings replies keep Hub paths private on read, update and save failure', async t => {
  const f = await fixture(t);
  const sockets = new Set();
  f.cleanup.push(() => { for (const socket of sockets) socket.terminate(); });
  const data = path.join(f.root, 'hub');
  const vault = path.join(f.root, 'vault.cjs');
  const fail = path.join(f.root, 'fail-save');
  const preload = path.join(f.root, 'settings-preload.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, ...args) => {
      if (file === process.env.ARGUS_CONFIG && fs.existsSync(${JSON.stringify(fail)})) throw Error('Fixture blocked config write');
      return write(file, ...args);
    };
  `);
  f.settings({ hubData: data, hubVaultLib: vault });
  const child = f.launch({ NODE_OPTIONS: '--require=' + preload });
  await f.health(child.pid);
  const panel = await connect(f, sockets, 'settings');
  async function read(message, expectedVerbose) {
    const offset = panel.frames.length;
    panel.send(message);
    const frame = await until(() => panel.frames.slice(offset).find(frame => frame.type === 'settings'));
    assert.equal(Object.hasOwn(frame.settings, 'hubData'), false);
    assert.equal(Object.hasOwn(frame.settings, 'hubVaultLib'), false);
    assert.equal(frame.settings.verboseTools, expectedVerbose);
  }
  await read({ type: 'getSettings' }, false);
  await read({ type: 'updateSettings', settings: { verboseTools: true, hubData: 'ignored', hubVaultLib: 'ignored' } }, true);
  fs.writeFileSync(fail, '');
  await read({ type: 'updateSettings', settings: { verboseTools: false } }, true);
  await panel.wait(frame => frame.type === 'providerNotice' && frame.error);
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  assert.deepEqual([config.hubData, config.hubVaultLib, config.verboseTools], [data, vault, true]);
});

test('graph window readiness excludes a registered stopped super and checks abort identity', async t => {
  const f = await fixture(t);
  f.settings({});
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph.js'));
  const graph = new AgentGraph(f.graph);
  const id = 'claude:inventory-super';
  graph.putNodes([{ id, company: 'Sonar', role: 'coordinator', providerId: 'claude',
    workspace: f.root, goal: 'inventory', title: 'Inventory', createdAt: 1, updatedAt: 1 }]);
  graph.registerSuper('Sonar', id, 'claude', f.root);
  graph.setUserStopped(id, true);
  const key = randomBytes(32).toString('hex');
  const child = f.launch({ ARGUS_S3A_OWNER_KEY: key });
  await f.health(child.pid);
  const held = await ownerCommand(f, key, 'graph-window-status');
  assert.equal(held.exitCode, 0);
  assert.equal(held.supervisors.Sonar, undefined);
  assert.equal((await ownerCommand(f, key, 'drain')).ok, true);
  assert.equal((await ownerCommand(f, key, 'abort-graph', 'different-store')).code, 'graph_window_identity_changed');
  assert.equal((await f.health(child.pid)).graphDrain.fenced, true);
  assert.equal((await ownerCommand(f, key, 'abort-graph', held.storeId)).fenced, false);
  graph.setUserStopped(id, false);
  assert.equal((await ownerCommand(f, key, 'graph-window-status')).supervisors.Sonar, id);
});

test('the compiled extension host exits after startup and its detached daemon stays healthy', async t => {
  const f = await fixture(t);
  const data = path.join(f.root, 'hub');
  fs.mkdirSync(data);
  f.settings({ hubData: data, hubVaultLib: fixtureVault(f) });
  const host = path.join(f.root, 'extension-host.cjs');
  fs.writeFileSync(host, `
    const Module = require('node:module');
    const load = Module._load;
    const extension = ${JSON.stringify(path.join(out, 'frontend/extension.js'))};
    Module._load = function(name, parent, ...args) {
      if (name === 'vscode') return { window: { createOutputChannel: () => ({ appendLine() {} }), showErrorMessage() {} } };
      if (parent?.filename === extension && (name.startsWith('./providers/') || name === './chat/ChatPanel')) return {};
      return load.call(this, name, parent, ...args);
    };
    require(extension).ensureDaemon(${JSON.stringify(path.dirname(out))});
  `);
  const hostProcess = f.launch({ NODE_OPTIONS: '--require=' + privateHome }, host);
  const daemonHealth = await f.health();
  f.cleanup.push(async () => {
    try { process.kill(daemonHealth.pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await until(() => {
      try { process.kill(daemonHealth.pid, 0); return false; }
      catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    });
  });
  await until(() => hostProcess.exitCode === 0, 7000);
  const healthy = await f.health(daemonHealth.pid);
  assert.deepEqual(healthy.hubDataDir, { source: 'config', state: 'ready' });
  await until(async () => (await f.health(daemonHealth.pid)).hubVaultLib?.keyLoaded === true);
});

test('detached daemon survives both output pipes closing and reports an unrelated crash once', async t => {
  const f = await fixture(t);
  const sockets = new Set();
  f.settings({ defaultProvider: 'claude' });
  const trigger = path.join(f.root, 'exercise-output');
  const result = path.join(f.root, 'output-result.json');
  const entry = path.join(f.root, 'detached-daemon.cjs');
  fs.writeFileSync(entry, `
    require(${JSON.stringify(path.resolve(out, '../e2e/fixtures/delivery-spawn.cjs'))});
    require(${JSON.stringify(daemon)});
    const fs = require('node:fs');
    let broken = 0;
    process.on('uncaughtExceptionMonitor', error => { if (error.code === 'EPIPE') broken++; });
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(trigger)})) return;
      clearInterval(timer);
      const before = process.cpuUsage();
      for (let i = 0; i < 8; i++) {
        console.log('fixture stdout', i);
        console.error('fixture stderr', i);
      }
      setTimeout(() => { throw Error('fixture unrelated exception'); }, 30);
      setTimeout(() => {
        const usage = process.cpuUsage(before);
        fs.writeFileSync(${JSON.stringify(result)}, JSON.stringify({ broken, cpu: usage.user + usage.system }));
      }, 700);
    }, 15);
  `);
  const child = spawn(process.execPath, ['--require', privateHome, entry], {
    cwd: f.root, env: f.env, windowsHide: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.resume();
  child.stderr.resume();
  f.cleanup.push(async () => {
    for (const socket of sockets) socket.terminate();
    await f.stop(child);
  });
  await f.health(child.pid);
  const panel = await connect(f, sockets, 'closed-stdio');
  child.stdout.destroy();
  child.stderr.destroy();
  fs.writeFileSync(trigger, '');
  const measured = await until(() => {
    try { return JSON.parse(fs.readFileSync(result, 'utf8')); } catch { return undefined; }
  }, 2500);
  assert.equal(measured.broken, 0, JSON.stringify(measured));
  assert.ok(measured.cpu < 400_000, JSON.stringify(measured));
  await panel.wait(frame => JSON.stringify(frame).includes('fixture unrelated exception'));
  assert.equal(panel.frames.filter(frame => frame.type === 'log' && JSON.stringify(frame).includes('uncaughtException')).length, 1);
  assert.ok(await panel.turn('Check ordinary inventory after the host closed'));
  assert.equal((await f.health(child.pid)).pid, child.pid);
});

test('graph window refuses four held turns then fences a late start and guarded stop', async t => {
  const f = await fixture(t);
  const sockets = new Set();
  f.cleanup.push(() => { for (const socket of sockets) socket.terminate(); });
  const key = randomBytes(32).toString('hex');
  f.settings({ defaultProvider: 'claude' });
  const entry = path.join(f.root, 'test-daemon.cjs');
  const providerFixture = path.resolve(out, '../e2e/fixtures/delivery-spawn.cjs');
  fs.writeFileSync(entry, `require(${JSON.stringify(providerFixture)}); require(${JSON.stringify(daemon)});`);
  let child = f.launch({ ARGUS_S3A_OWNER_KEY: key }, entry);
  await f.health(child.pid);
  const turns = [];
  for (const company of ['GMTrade', 'Sonar', 'CCS', 'scub111g']) {
    const panel = await connect(f, sockets, company);
    panel.send({ type: 'send', text: 'Test provider watchdog hold', mode: 'edit' });
    await panel.wait(frame => frame.type === 'sessionId');
    turns.push(panel);
  }
  const hold = await ownerCommand(f, key, 'drain');
  assert.equal(hold.exitCode, 1);
  assert.equal(hold.code, 'graph_window_outstanding');
  assert.equal(hold.graphDrain.live, 4);
  const helper = process.env.ARGUS_RESTART_HELPER || path.resolve(__dirname, '../!notes/common/scripts/restart-daemon-detached.js');
  const stop = () => promisify(execFile)(process.execPath, [helper, '--stop-only', '--require-drained', '--expected-pid', String(child.pid)],
    { env: f.env, windowsHide: true, timeout: 9000 });
  await assert.rejects(stop, /drain has not cleared/);
  for (const panel of turns) panel.send({ type: 'stop' });
  await until(async () => (await f.health(child.pid)).graphDrain.ready);
  const late = await connect(f, sockets, 'late');
  late.send({ type: 'send', text: 'Start after drain', mode: 'edit' });
  await late.wait(frame => JSON.stringify(frame).includes('graph_window_draining'));
  assert.equal(late.frames.some(frame => frame.type === 'sessionId'), false);
  await stop();
  child = f.launch({ ARGUS_S3A_OWNER_KEY: key }, entry);
  assert.equal((await f.health(child.pid)).graphDrain.fenced, true);
  assert.equal((await ownerCommand(f, key, 'resume-graph')).exitCode, 0);
});

test('a retained graph family refuses unknown detached and Hub rows even with a clean active graph', async t => {
  const f = await fixture(t);
  f.settings({ detachedMode: true });
  const child = f.launch();
  await f.health(child.pid);
  await f.stop(child);
  const receipt = new DatabaseSync(f.graph + '.detached.sqlite');
  receipt.exec("INSERT INTO detached_send_v1 VALUES ('prior','worker','binding','digest',1,'boot','dispatch-unknown',NULL,NULL)");
  receipt.close();
  const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore.js'));
  const interlock = new HubInterlockStore(path.join(f.root, 'hub-interlock.sqlite'));
  interlock.recordFirst('codex:outstanding-worker', 'unknown', 'scub111g');
  interlock.reserve('prior', 'codex:outstanding-worker', 'inventory', { pid: process.pid, instance: 'fixture' });
  interlock.markUnknown('prior');
  const retained = path.join(f.root, 'retained');
  moveStore(f.root, retained);
  const replacement = f.launch();
  assert.equal((await f.health(replacement.pid)).detached.state, 'ready');
  const command = promisify(execFile);
  await assert.rejects(command(process.execPath, [path.join(out, 'backend/graphFamily.js'), retained], { env: f.env }),
    error => {
      const { outstanding } = JSON.parse(error.stdout);
      assert.equal(outstanding.sends, 1);
      assert.equal(outstanding.journal, 1);
      return error.code === 1;
    });
});

test('partial existing seal refuses startup without synthesizing metadata', async t => {
  const f = await fixture(t);
  f.settings({ detachedMode: true });
  const child = f.launch();
  await f.health(child.pid);
  await f.stop(child);
  const graph = new DatabaseSync(f.graph);
  graph.exec('DROP TABLE graph_meta');
  graph.close();
  const before = fs.readFileSync(f.graph);
  const refusal = f.launch();
  await until(() => refusal.exitCode !== null);
  assert.equal(refusal.exitCode, 1);
  assert.match(refusal.diagnostics, /graph_schema_unsupported/);
  assert.deepEqual(fs.readFileSync(f.graph), before);
});

test('stopped family manifest preserves a completed WAL-only row during move and restore', async t => {
  const f = await fixture(t);
  f.settings({ detachedMode: true });
  const child = f.launch();
  await f.health(child.pid);
  await f.stop(child);
  const exec = promisify(execFile);
  await exec(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.prepare('INSERT INTO graph_scopes VALUES (?,?,?)').run('scub111g','wal-completed',
      JSON.stringify({data:{goal:{status:'done'}}}));
    process.exit(0);
  `, f.graph], { env: f.env });
  assert.ok(fs.statSync(f.graph + '-wal').size);
  async function proof(directory) {
    const reply = await exec(process.execPath, [path.join(out, 'backend/graphFamily.js'), directory], { env: f.env });
    return JSON.parse(reply.stdout);
  }
  const before = await proof(f.root);
  assert.equal(before.evidence.rows.graph_scopes, 1);
  assert.equal(before.evidence.completed, 1);
  assert.ok(before.files['agent-graph.sqlite-wal']);
  const backup = path.join(f.root, 'retained');
  moveStore(f.root, backup);
  assert.deepEqual(await proof(backup), before);
  moveStore(backup, f.root);
  assert.deepEqual(await proof(f.root), before);
  fs.renameSync(f.graph + '-wal', path.join(backup, 'lost-wal'));
  const incomplete = await proof(f.root);
  assert.equal(incomplete.evidence.rows.graph_scopes, 0);
  assert.notDeepEqual(incomplete, before);
});

test('compiled extension names a sealed graph refusal and both recovery options', async t => {
  const f = await fixture(t);
  f.settings({ detachedMode: true });
  const child = f.launch();
  await f.health(child.pid);
  await f.stop(child);
  fs.rmSync(f.registration, { force: true });
  f.settings({ detachedMode: false });
  const modules = require('node:module');
  const cp = require('node:child_process');
  const load = modules._load, originalSpawn = cp.spawn;
  const extension = path.join(out, 'frontend/extension.js');
  const notices = [];
  const spawned = [];
  const refusals = [];
  const startupOverlay = path.join(f.root, 'startup-source.cjs');
  fs.writeFileSync(startupOverlay, `
    const fs = require('node:fs');
    const path = require('node:path');
    const ts = require(${JSON.stringify(path.join(__dirname, '../node_modules/typescript'))});
    const load = require.extensions['.js'];
    const files = new Map([
      [${JSON.stringify(path.join(out, 'backend/daemon.js'))}, ${JSON.stringify(path.join(__dirname, '../src/backend/daemon.ts'))}],
      [${JSON.stringify(path.join(out, 'backend/daemonInfo.js'))}, ${JSON.stringify(path.join(__dirname, '../src/backend/daemonInfo.ts'))}],
    ]);
    require.extensions['.js'] = (module, filename) => {
      const sourceFile = files.get(filename);
      if (!sourceFile) return load(module, filename);
      let source = fs.readFileSync(sourceFile, 'utf8');
      if (filename.endsWith(path.join('backend', 'daemon.js')) && process.env.S3A_TEST_DROP_DAEMON === '1') {
        const original = 'writeDaemonStartupRefusal(startupAttempt, e.message, startupLauncher)';
        if (!source.includes(original)) throw Error('daemon mutation target missing');
        source = source.replace(original, 'writeDaemonStartupRefusal(startupAttempt, e.message)');
      }
      module._compile(ts.transpileModule(source, { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
      } }).outputText, filename);
    };
  `);
  const originalDiscovery = process.env.ARGUS_DAEMON_FILE;
  process.env.ARGUS_DAEMON_FILE = f.registration;
  const infoFilename = require.resolve(path.join(out, 'backend/daemonInfo'));
  const previousInfo = require.cache[infoFilename];
  modules._load = function(name, parent, ...rest) {
    if (name === 'vscode') return { window: {
      createOutputChannel: () => ({ appendLine() {} }),
      showErrorMessage: message => { notices.push(message); return Promise.resolve(); },
    } };
    if (parent?.filename === extension && (name.startsWith('./providers/') || name === './chat/ChatPanel')) return {};
    return load.call(this, name, parent, ...rest);
  };
  cp.spawn = (command, args, options) => {
    const attempt = options.env.ARGUS_DAEMON_STARTUP_ATTEMPT;
    const refusalFile = `${f.registration}.startup-error.${attempt}`;
    const proc = originalSpawn(command, ['--require', privateHome, '--require', startupOverlay, ...args], { ...options, env: {
      ...f.env, ARGUS_DAEMON_STARTUP_ATTEMPT: options.env.ARGUS_DAEMON_STARTUP_ATTEMPT,
      ARGUS_DAEMON_STARTUP_LAUNCHER: options.env.ARGUS_DAEMON_STARTUP_LAUNCHER,
    } });
    proc.once('exit', () => {
      try { refusals.push(JSON.parse(fs.readFileSync(refusalFile, 'utf8'))); }
      catch (error) { refusals.push({ error: error.message }); }
    });
    spawned.push(proc);
    return proc;
  };
  f.cleanup.push(async () => {
    modules._load = load;
    cp.spawn = originalSpawn;
    if (previousInfo) require.cache[infoFilename] = previousInfo;
    else delete require.cache[infoFilename];
    if (originalDiscovery === undefined) delete process.env.ARGUS_DAEMON_FILE;
    else process.env.ARGUS_DAEMON_FILE = originalDiscovery;
    for (const process of spawned) await f.stop(process);
  });
  let extensionSource = fs.readFileSync(path.join(__dirname, '../src/frontend/extension.ts'), 'utf8');
  if (process.env.S3A_TEST_DROP_EXTENSION === '1') {
    const original = 'ARGUS_DAEMON_STARTUP_LAUNCHER: String(process.pid)';
    assert.ok(extensionSource.includes(original), 'extension mutation target exists');
    extensionSource = extensionSource.replace(original, 'ARGUS_DAEMON_STARTUP_LAUNCHER: undefined');
  }
  const ts = require('typescript');
  const infoModule = new modules.Module(infoFilename, module);
  infoModule.filename = infoFilename;
  infoModule.paths = modules._nodeModulePaths(path.dirname(infoFilename));
  require.cache[infoFilename] = infoModule;
  infoModule._compile(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/backend/daemonInfo.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText, infoFilename);
  const extensionModule = new modules.Module(extension, module);
  extensionModule.filename = extension;
  extensionModule.paths = modules._nodeModulePaths(path.dirname(extension));
  extensionModule._compile(ts.transpileModule(extensionSource, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
  } }).outputText, extension);
  await extensionModule.exports.ensureDaemon(path.dirname(out));
  await until(() => spawned[0]?.exitCode === 1);
  assert.equal(refusals[0]?.launcherPid, process.pid, 'startup refusal records the launching host PID');
  const reported = await until(() => notices[0], 1000).catch(() => '(no startup reason surfaced by VS Code)');
  assert.match(reported, /graph_runtime_protected.*Restore detached mode.*restore the former graph family/);
  assert.equal(fs.existsSync(`${f.registration}.startup-error.${refusals[0].attempt}`), false);
});

const rehearsal = process.platform === 'win32' && process.env.ARGUS_GRAPH_SNAPSHOT && process.env.HUB_S3A_BUILD_DIR &&
  process.env.ARGUS_RESTART_HELPER && process.env.ARGUS_TEST_VAULT_BUILD;
test('two sealed cutovers and rollbacks restore the same copied graph and observe private detached sends', {
  skip: !rehearsal && 'Requires a copied graph, private Hub build, restart helper and vault build',
}, async t => {
  const f = await fixture(t, os.homedir());
  const sockets = new Set();
  const streams = new Set();
  const frames = [];
  const vault = path.join(f.root, 'vault-lib');
  const shipped = path.resolve(__dirname, '../vault-install');
  const installerFolder = path.join(f.root, '.vscode', 'extensions', 'local.argus-fixture', 'vault-install');
  fs.mkdirSync(installerFolder, { recursive: true });
  for (const file of ['install-owner-vault.ps1', 'manifest.json']) {
    fs.copyFileSync(path.join(shipped, file), path.join(installerFolder, file));
  }
  const installVault = path.join(installerFolder, 'install-owner-vault.ps1');
  const run = promisify(execFile);
  const install = [
    "$ErrorActionPreference='Stop'",
    '$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl=New-Object Security.AccessControl.DirectorySecurity',
    '$acl.SetOwner($owner); $acl.SetAccessRuleProtection($true,$false)',
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
    'Set-Acl -LiteralPath $env:ARGUS_TEST_RUNTIME_HOME -AclObject $acl',
    '& $env:FIX_VAULT_INSTALLER -Source $env:FIX_VAULT_SOURCE -Destination $env:FIX_VAULT_DEST -OwnerHome $env:ARGUS_TEST_RUNTIME_HOME',
  ].join('\n');
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-EncodedCommand', Buffer.from(install, 'utf16le').toString('base64')],
    { env: { ...f.env, FIX_VAULT_INSTALLER: installVault, FIX_VAULT_SOURCE: process.env.ARGUS_TEST_VAULT_BUILD, FIX_VAULT_DEST: vault },
      windowsHide: true, timeout: 12000 });
  const cached = new Set(Object.keys(require.cache));
  const { sealContent, ENV_KEY_NAME } = require(vault);
  const loaded = Object.keys(require.cache).filter(file => !cached.has(file));
  assert.ok(loaded.length > 1 && loaded.every(file => file.startsWith(vault + path.sep)));
  const key = randomBytes(32);
  const sealingKey = randomBytes(32);
  f.env[ENV_KEY_NAME] = sealingKey.toString('hex');
  f.env.ARGUS_TEST_SEALED_PEERS = sealContent('HUB_ARGUS_SERVICE_KEY=' + key.toString('hex'), sealingKey);
  sealingKey.fill(0);
  // The sealed file sits at the default peer path of the fixture home, so the daemon thread, the probe child and
  // the key-read worker all read it from disk; a main-thread patch of fs would not reach the worker (SP-A3).
  const peerPath = path.join(f.env.ARGUS_TEST_RUNTIME_HOME, '.agents', 'companies', 'scub111g', 'credentials', '.hub-peers');
  fs.mkdirSync(path.dirname(peerPath), { recursive: true });
  fs.writeFileSync(peerPath, f.env.ARGUS_TEST_SEALED_PEERS);
  delete f.env.ARGUS_TEST_SEALED_PEERS;
  const bridge = net.createServer(socket => {
    streams.add(socket);
    socket.on('error', error => { if (error.code !== 'ECONNRESET') throw error; });
    socket.once('close', () => streams.delete(socket));
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n')) >= 0;) {
        frames.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    });
  });
  const bridgePort = await listenBridge();
  let hub;
  async function listenBridge() {
    await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
    return bridge.address().port;
  }
  f.cleanup.push(async () => {
    for (const socket of sockets) socket.terminate();
    await hub?.close();
    for (const stream of streams) stream.destroy();
    await new Promise(resolve => bridge.close(resolve));
  });
  const helper = path.join(f.root, 'restart-daemon-detached.js');
  fs.copyFileSync(process.env.ARGUS_RESTART_HELPER, helper);
  const { version } = require('../package.json');
  const installed = path.join(f.root, 'local.argus-' + version, 'out', 'backend');
  fs.mkdirSync(installed, { recursive: true });
  const entry = path.join(installed, 'daemon.js');
  fs.writeFileSync(entry, `
    require(${JSON.stringify(privateHome)});
    for (const name of ['ARGUS_HUB_DATA', 'ARGUS_VAULT_LIB', 'ARGUS_HUB_PEERS_FILE']) {
      if (process.env[name] !== undefined) throw Error('Private launch unexpectedly inherited ' + name);
    }
    const socket = require('node:net').connect(${bridgePort}, '127.0.0.1');
    process.send = frame => socket.write(JSON.stringify(frame) + '\\n');
    process.env.ARGUS_TEST_CAPTURE_IDENTITY = '1';
    process.env.ARGUS_TEST_DETACHED_OWNER = '1';
    require(${JSON.stringify(path.join(__dirname, 'fixtures/detached-rpc.cjs'))});
    require(${JSON.stringify(path.join(__dirname, 'fixtures/delivery-spawn.cjs'))});
    require(${JSON.stringify(daemon)});
  `);
  const { Ledger } = require(path.join(process.env.HUB_S3A_BUILD_DIR, 'ledger.js'));
  const { startDaemon } = require(path.join(process.env.HUB_S3A_BUILD_DIR, 'daemon.js'));
  const { hubCommands } = require(path.join(process.env.HUB_S3A_BUILD_DIR, 'hub-commands.js'));
  const { readArgusGraph } = require(path.join(process.env.HUB_S3A_BUILD_DIR, 'argus-graph.js'));
  const company = 'scub111g';
  const bare = { defaultProvider: 'claude' };
  const operatorKey = randomBytes(32).toString('hex');
  f.env.ARGUS_S3A_OWNER_KEY = operatorKey;
  assert.ok(fs.existsSync(path.join(process.env.ARGUS_GRAPH_SNAPSHOT, 'agent-graph.sqlite')),
    'ARGUS_GRAPH_SNAPSHOT must point to a directory containing the private graph copy');
  for (const suffix of ['', '-wal', '-shm']) {
    const source = path.join(process.env.ARGUS_GRAPH_SNAPSHOT, 'agent-graph.sqlite' + suffix);
    if (fs.existsSync(source)) fs.copyFileSync(source, f.graph + suffix);
  }
  function storedGoals() {
    const db = new DatabaseSync(f.graph, { readOnly: true });
    try { return db.prepare('SELECT company,goal FROM graph_scopes ORDER BY company,goal').all().map(row => ({ ...row })); }
    finally { db.close(); }
  }
  async function stop(pid) {
    for (const socket of sockets) socket.terminate();
    sockets.clear();
    await run(process.execPath, [helper, '--stop-only', '--require-drained', '--expected-pid', String(pid)],
      { cwd: f.root, env: f.env, windowsHide: true, timeout: 10000 });
    f.adoptedPids.delete(pid);
  }
  f.settings(bare);
  let child = f.launch({}, entry);
  await f.health(child.pid).catch(error => { throw Error(child.diagnostics || error.message); });
  const originalGoals = storedGoals();
  assert.ok(originalGoals.length);
  console.log('Copied graph goal count', originalGoals.length);

  const owner = { quote: 'Approve the disposable inventory trial.', quoteDate: '2026-12-19' };
  const scope = { company, goal: 'isolated-stock' };
  const doc = { version: 1, goal: { title: 'Stock', status: 'active', profile: 'normal',
    profileRevision: 1, createdAt: 1, updatedAt: 1 }, workers: {}, reviewCycles: [] };
  const controller = process.env.ARGUS_TEST_CONTROLLER;
  assert.ok(controller, 'The pinned controller is required for the rehearsal');
  async function declineGraphSwap(data, pid) {
    const runbook = process.env.ARGUS_S3A_RUNBOOK;
    if (!runbook) return;
    const book = fs.readFileSync(runbook, 'utf8');
    const start = book.indexOf('function Stop-ForGraphSwap {');
    const end = book.indexOf('function Resume-HubPublisher {', start);
    assert.ok(start >= 0 && end > start);
    const launcher = path.join(f.root, 'hub-cli.cjs');
    fs.writeFileSync(launcher, `
      const { HubClient } = require(${JSON.stringify(path.join(process.env.HUB_S3A_BUILD_DIR, 'hub-client.js'))});
      const client = new HubClient({ data: process.env.FIXTURE_HUB_DATA, scope: 'scub111g', role: 'mcp-proxy', surface: 'cli',
        keys: async () => Buffer.from(process.env.FIXTURE_HUB_KEY, 'hex') });
      client.call('cli.run', { argv: process.argv.slice(2) }).then(reply => {
        if (reply.stdout) console.log(reply.stdout);
        if (reply.stderr) console.error(reply.stderr);
        process.exitCode = reply.code;
      }).finally(() => client.close());
    `);
    const script = [
      "$ErrorActionPreference='Stop'",
      '$PilotWorkspace=$env:FIXTURE_ROOT',
      'function Invoke-S3aArgus { $env:ARGUS_S3A_OWNER_KEY | node $env:FIXTURE_OPERATOR @args; if ($LASTEXITCODE) { throw "Argus refused" } }',
      'function Invoke-S3aHub { node $env:FIXTURE_HUB @args; if ($LASTEXITCODE) { throw "Hub refused" } }',
      'function Assert-HubGraphWindow { if (!(Invoke-S3aHub team graph-window status | ConvertFrom-Json).paused) { throw "Hub not fenced" } }',
      'function Stop-RecordedArgus { throw "Declined swap tried to stop" }',
      'function Read-Host($prompt) {',
      ' if ($prompt -like "*type CLOSED") {',
      '  $a = Invoke-S3aArgus graph-window-status | ConvertFrom-Json',
      '  $h = Invoke-S3aHub team graph-window status | ConvertFrom-Json',
      '  if (!$a.fenced -or !$h.paused) { throw "Expected both fences" }',
      '  Write-Host "Before abort: Argus fenced=$($a.fenced), Hub paused=$($h.paused)"',
      '  return "KEEP"',
      ' }',
      ' if ($prompt -like "*approval date*") { return "2026-12-19" }',
      ' return "Approve the fixture pause and abort."',
      '}',
      book.slice(start, end),
      'if ((Stop-ForGraphSwap)) { throw "Declined swap proceeded" }',
    ].join('\n');
    const before = fs.readFileSync(f.graph);
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 20000, env: { ...f.env,
      FIXTURE_ROOT: f.root, FIXTURE_OPERATOR: ownerCli, FIXTURE_HUB: launcher, FIXTURE_HUB_DATA: data, FIXTURE_HUB_KEY: key.toString('hex'),
    } });
    assert.match(stdout, /Before abort: Argus fenced=True, Hub paused=True/);
    assert.match(stdout, /Admission and publishing restored/);
    assert.equal((await f.health(pid)).graphDrain, undefined);
    assert.equal(hub.ledger.orchestration.graphWindow('status', company, owner).paused, false);
    assert.deepEqual(fs.readFileSync(f.graph), before);
    const panel = await connect(f, sockets, 'after-declined-swap');
    assert.ok(await panel.turn('Check ordinary inventory on the unchanged graph'));
  }
  for (const cycle of [1, 2]) {
    const data = path.join(f.root, 'hub-' + cycle);
    fs.mkdirSync(data);
    const ledgerPath = path.join(data, 'private.sqlite');
    new Ledger(ledgerPath, false, { create: true }).close();
    hub = await startDaemon({ data, ledgerPath, port: 0, registry: () => [company], keys: async () => key, commands: hubCommands });
    await declineGraphSwap(data, child.pid);
    assert.equal(hub.ledger.orchestration.graphWindow('pause', company, owner).paused, true);
    assert.equal((await ownerCommand(f, operatorKey, 'drain')).exitCode, 0);
    await stop(child.pid);
    const backup = path.join(f.root, 'backup-' + cycle);
    const { inspectGraphFamily } = require(path.join(out, 'backend/graphFamily.js'));
    const former = inspectGraphFamily(f.root);
    moveStore(f.root, backup);
    assert.deepEqual(inspectGraphFamily(backup), former);
    assert.equal(f.env.ARGUS_HUB_DATA, undefined);
    f.settings({ ...bare, detachedMode: true, hubShadow: true, hubData: data, hubVaultLib: vault });
    child = f.launch({}, entry);
    assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready', ordinaryQueued: 0 });
    assert.equal((await ownerCommand(f, operatorKey, 'resume-graph')).exitCode, 0);
    assert.equal(hub.ledger.orchestration.graphWindow('resume', company, owner).paused, false);
    assert.deepEqual(storedGoals(), []);
    for (const team of ['GMTrade', 'Sonar', 'CCS', company]) {
      const plain = await connect(f, sockets, 'plain-' + team);
      assert.equal((await requestGoal(plain, team)).ok, true);
      assert.ok(await plain.turn('Check ordinary stock for ' + team));
      const codex = await connect(f, sockets, 'codex-' + team);
      const configured = await codex.request({
        type: 'configureSession', providerId: 'codex', model: 'inventory-model', effort: 'low',
      });
      assert.equal(configured.type, 'sessionConfigured', configured.text);
      assert.ok(await codex.turn('Check ordinary stock in Codex for ' + team));
    }
    function requestGoal(client, company) {
      return client.request({ type: 'updateAgentScope', company, goal: 'ordinary-stock',
        expectedRevision: 0, data: doc });
    }
    const supervisor = await connect(f, sockets, 'super');
    const superId = await supervisor.turn('Prepare stock');
    const identity = await until(() => frames.find(frame => frame.type === 'identity' && frame.id === superId));
    const cliEnv = { ...f.env, ARGUS_AGENT_TOKEN: identity.agentToken, ARGUS_AGENT_SCOPE_TOKEN: identity.scopeToken,
      ARGUS_PROJECTS_ROOT: f.root, ARGUS_ORCHESTRATOR_RUNS: f.root };
    const cli = (action, args = [], goal = scope.goal, env = cliEnv) => run(process.execPath, [controller, action, '--company', company,
      ...(action === 'super-register' ? [] : ['--goal', goal]), ...args],
    { cwd: f.root, env, windowsHide: true, timeout: 18000 });
    await cli('goal', ['--title', 'Stock']);
    const review = await cli('review-cycle', ['--deliverable', 'inventory']);
    assert.equal(JSON.parse(review.stdout).correctionCycles, 1);
    await cli('goal', ['--title', 'Completed trial', '--status', 'done'], 'completed-trial');
    const archive = await cli('archive', [], 'completed-trial', f.env);
    assert.equal(JSON.parse(archive.stdout).ok, true);
    for (const role of ['work', 'review']) {
      await cli('run', ['--role', role, '--key', role, '--provider', 'codex', '--model', 'inventory-model',
        '--effort', 'low', '--mode', 'edit', '--workspace', f.root, '--text', 'Prepare ' + role]);
    }
    await cli('super-register');
    await cli('status');
    await cli('send', ['--key', 'work', '--model', 'inventory-model', '--effort', 'low', '--text', 'Check streaming stock']);
    const graph = readArgusGraph(f.graph);
    const orchestration = hub.ledger.orchestration;
    orchestration.teams.registerSuper(company, { sessionId: superId, provider: 'claude', workspace: f.root, mode: 'edit' }, owner, graph);
    const obligation = hub.ledger.addObligation({ company, text: 'Stock inventory' }).id;
    hub.ledger.linkObligationGoal({ id: obligation, company, goal: scope.goal });
    orchestration.teams.confirmTeam(company, { obligationId: obligation, goal: scope.goal }, owner, graph);
    for (const workerKey of ['work', 'review']) orchestration.teams.importBinding(company, { obligationId: obligation, workerKey }, owner, graph);
    orchestration.setShadow(company, true, owner);
    const operationId = randomUUID();
    await cli('send', ['--key', 'work', '--detach', '--operation-id', operationId, '--text', 'Count stock']);
    await until(() => orchestration.operations.shadowReport(company).observed === 1 && !orchestration.operations.shadowReport(company).open.length);
    assert.equal(JSON.parse((await cli('receipt', ['--key', 'work', '--operation-id', operationId])).stdout).status, 'terminal');

    // Same-port target-first handover through the existing helper, then a bare launch as the extension does.
    const firstPid = child.pid;
    const handover = await run(process.execPath, [helper, '--force', '--daemon-js', entry, '--require-replacement', '--expected-pid', String(firstPid)],
      { cwd: f.root, env: f.env, windowsHide: true, timeout: 20000 });
    const current = await f.health();
    assert.notEqual(current.pid, firstPid);
    f.adoptedPids.add(current.pid);
    assert.deepEqual(JSON.parse(handover.stdout), { restarted: true, pid: current.pid });
    assert.deepEqual(current.detached, { state: 'ready', ordinaryQueued: 0 });
    assert.deepEqual(current.hubDataDir, { source: 'config', state: 'ready' });
    assert.deepEqual(current.hubVaultLib, { source: 'config', keyLoaded: true });
    assert.equal((await ownerCommand(f, operatorKey, 'drain')).exitCode, 0);
    await stop(current.pid);
    child = f.launch({}, entry);
    const restarted = await f.health(child.pid);
    assert.deepEqual(restarted.detached, { state: 'ready', ordinaryQueued: 0 });
    assert.deepEqual(restarted.hubDataDir, { source: 'config', state: 'ready' });
    await until(async () => (await f.health(child.pid)).hubVaultLib?.keyLoaded === true);
    assert.equal((await ownerCommand(f, operatorKey, 'resume-graph')).exitCode, 0);
    const reattached = await connect(f, sockets, 'super-after-restart');
    const offset = frames.length;
    reattached.send({ type: 'resumeSession', id: superId });
    await reattached.turn('Resume inventory supervision');
    const currentIdentity = await until(() => frames.slice(offset).find(frame => frame.type === 'identity' && frame.id === superId));
    assert.ok(currentIdentity.agentToken && currentIdentity.agentToken !== identity.agentToken, 'Expected a fresh supervisor credential');
    const resumedEnv = { ...cliEnv, ARGUS_AGENT_TOKEN: currentIdentity.agentToken, ARGUS_AGENT_SCOPE_TOKEN: currentIdentity.scopeToken };
    const afterRestartId = randomUUID();
    await cli('send', ['--key', 'work', '--detach', '--operation-id', afterRestartId, '--text', 'Recount stock after restart'], scope.goal, resumedEnv);
    await until(() => orchestration.operations.shadowReport(company).observed === 2 && !orchestration.operations.shadowReport(company).open.length);
    assert.equal(JSON.parse((await cli('receipt', ['--key', 'work', '--operation-id', afterRestartId], scope.goal, resumedEnv)).stdout).status, 'terminal');
    const shadow = new DatabaseSync(path.join(f.root, 'hub-shadow.sqlite'), { readOnly: true });
    try {
      const row = shadow.prepare('SELECT state, failure, ended FROM shadow_ops WHERE op_key = ?').get('detached:' + afterRestartId);
      assert.deepEqual({ ...row }, { state: 'observed', failure: null, ended: 1 });
    } finally { shadow.close(); }
    // Let the real graph deliver the worker's end report before fencing delivery.
    await reattached.wait(frame => frame.type === 'done' && frame.notificationOrigin === 'graph');
    orchestration.setShadow(company, false, owner);
    assert.equal(orchestration.graphWindow('pause', company, owner).paused, true);
    const drained = await ownerCommand(f, operatorKey, 'drain');
    await until(async () => (await f.health(child.pid)).graphDrain?.ready)
      .catch(() => assert.fail('Post-restart graph did not drain: ' + JSON.stringify(drained.graphDrain)));
    await stop(child.pid);
    const seal = inspectGraphFamily(f.root);
    moveStore(f.root, path.join(f.root, 'sealed-' + cycle));
    assert.deepEqual(inspectGraphFamily(path.join(f.root, 'sealed-' + cycle)), seal);
    moveStore(backup, f.root);
    assert.deepEqual(inspectGraphFamily(f.root), former);
    f.settings(bare);
    child = f.launch({}, entry);
    await f.health(child.pid);
    assert.deepEqual(storedGoals(), originalGoals);
    assert.equal((await ownerCommand(f, operatorKey, 'resume-graph')).exitCode, 0);
    await hub.close();
    hub = undefined;
  }
});
