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

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-daemon-'));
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
  function launch(overrides = {}, entry = daemon) {
    const child = spawn(process.execPath, ['--require', privateHome, entry], { cwd: root,
      env: { ...env, ...overrides }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.setEncoding('utf8');
    child.diagnostics = '';
    child.stderr.on('data', data => { child.diagnostics += data; });
    children.push(child);
    return child;
  }
  async function health(expectedPid) {
    return until(async () => {
      if (!fs.existsSync(registration)) return;
      const info = JSON.parse(fs.readFileSync(registration, 'utf8'));
      if (expectedPid && info.pid !== expectedPid) return;
      assert.equal(info.port, port);
      let response;
      try { response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) }); }
      catch { return; }
      if (!response.ok) return;
      const value = await response.json();
      assert.equal(value.pid, info.pid);
      return value;
    });
  }
  return { root, graph, registration, config, port, env, settings, launch, stop, health, adoptedPids, cleanup };
}

test('personal config seals a fresh graph and a restart needs no detached environment flags', async t => {
  const f = await fixture(t);
  f.settings({ detachedMode: true });
  let child = f.launch();
  assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready' });
  const fingerprint = fs.statSync(f.graph, { bigint: true }).ino;
  await f.stop(child);
  child = f.launch();
  assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready' });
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
  assert.deepEqual((await f.health(child.pid)).detached, { state: 'unavailable', reason: 'graph_not_empty' });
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
  f.settings({});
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
  assert.equal((await f.health(daemonHealth.pid)).pid, daemonHealth.pid);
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
  const originalDiscovery = process.env.ARGUS_DAEMON_FILE;
  process.env.ARGUS_DAEMON_FILE = f.registration;
  modules._load = function(name, parent, ...rest) {
    if (name === 'vscode') return { window: {
      createOutputChannel: () => ({ appendLine() {} }),
      showErrorMessage: message => { notices.push(message); return Promise.resolve(); },
    } };
    if (parent?.filename === extension && (name.startsWith('./providers/') || name === './chat/ChatPanel')) return {};
    return load.call(this, name, parent, ...rest);
  };
  cp.spawn = (command, args, options) => {
    const proc = originalSpawn(command, ['--require', privateHome, ...args], { ...options, env: {
      ...f.env, ARGUS_DAEMON_STARTUP_ATTEMPT: options.env.ARGUS_DAEMON_STARTUP_ATTEMPT,
    } });
    spawned.push(proc);
    return proc;
  };
  f.cleanup.push(async () => {
    modules._load = load;
    cp.spawn = originalSpawn;
    if (originalDiscovery === undefined) delete process.env.ARGUS_DAEMON_FILE;
    else process.env.ARGUS_DAEMON_FILE = originalDiscovery;
    for (const process of spawned) await f.stop(process);
  });
  await require(extension).ensureDaemon(path.dirname(out));
  await until(() => spawned[0]?.exitCode === 1);
  const reported = await until(() => notices[0], 1000).catch(() => '(no startup reason surfaced by VS Code)');
  assert.match(reported, /graph_runtime_protected.*Restore detached mode.*restore the former graph family/);
});

const rehearsal = process.env.ARGUS_GRAPH_SNAPSHOT && process.env.HUB_S3A_BUILD_DIR && process.env.ARGUS_RESTART_HELPER;
test('two sealed cutovers and rollbacks restore the same copied graph and observe private detached sends', {
  skip: !rehearsal && 'Requires a copied graph, private Hub build and restart helper',
}, async t => {
  const f = await fixture(t);
  const sockets = new Set();
  const streams = new Set();
  const frames = [];
  const key = randomBytes(32);
  const bridge = net.createServer(socket => {
    streams.add(socket);
    socket.on('error', error => { if (error.code !== 'ECONNRESET') throw error; });
    socket.once('close', () => streams.delete(socket));
    socket.write(key.toString('hex') + '\n');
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
    const socket = require('node:net').connect(${bridgePort}, '127.0.0.1');
    process.send = frame => socket.write(JSON.stringify(frame) + '\\n');
    let text = '';
    const key = new Promise(resolve => socket.on('data', chunk => {
      text += chunk;
      if (text.includes('\\n')) resolve(Buffer.from(text.trim(), 'hex'));
    }));
    process.env.ARGUS_TEST_CAPTURE_IDENTITY = '1';
    process.env.ARGUS_TEST_DETACHED_OWNER = '1';
    require(${JSON.stringify(path.join(out, 'backend/hubPeerKeys'))}).vaultServiceKey = () => key;
    require(${JSON.stringify(path.join(__dirname, 'fixtures/detached-rpc.cjs'))});
    require(${JSON.stringify(path.join(__dirname, 'fixtures/delivery-spawn.cjs'))});
    require(${JSON.stringify(daemon)});
  `);
  const run = promisify(execFile);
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
  await f.health(child.pid);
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
    f.env.ARGUS_HUB_DATA = data;
    f.settings({ ...bare, detachedMode: true, hubShadow: true });
    child = f.launch({}, entry);
    assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready' });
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
    await run(process.execPath, [helper, '--force', '--daemon-js', entry],
      { cwd: f.root, env: f.env, windowsHide: true, timeout: 20000 });
    const current = await f.health();
    assert.notEqual(current.pid, firstPid);
    f.adoptedPids.add(current.pid);
    assert.deepEqual(current.detached, { state: 'ready' });
    assert.equal((await ownerCommand(f, operatorKey, 'drain')).exitCode, 0);
    await stop(current.pid);
    child = f.launch({}, entry);
    assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready' });
    orchestration.setShadow(company, false, owner);
    assert.equal(orchestration.graphWindow('pause', company, owner).paused, true);
    await stop(child.pid);
    const seal = inspectGraphFamily(f.root);
    moveStore(f.root, path.join(f.root, 'sealed-' + cycle));
    assert.deepEqual(inspectGraphFamily(path.join(f.root, 'sealed-' + cycle)), seal);
    moveStore(backup, f.root);
    assert.deepEqual(inspectGraphFamily(f.root), former);
    delete f.env.ARGUS_HUB_DATA;
    f.settings(bare);
    child = f.launch({}, entry);
    await f.health(child.pid);
    assert.deepEqual(storedGoals(), originalGoals);
    assert.equal((await ownerCommand(f, operatorKey, 'resume-graph')).exitCode, 0);
    await hub.close();
    hub = undefined;
  }
});
