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
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
  const entry = path.join(f.root, 'private-daemon.cjs');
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
  const { readArgusGraph } = require(path.join(process.env.HUB_S3A_BUILD_DIR, 'argus-graph.js'));
  const company = 'scub111g';
  const bare = { defaultProvider: 'claude' };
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
    await run(process.execPath, [helper, '--stop-only', '--expected-pid', String(pid)],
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
  for (const cycle of [1, 2]) {
    await stop(child.pid);
    const backup = path.join(f.root, 'backup-' + cycle);
    moveStore(f.root, backup);
    const data = path.join(f.root, 'hub-' + cycle);
    fs.mkdirSync(data);
    const ledgerPath = path.join(data, 'private.sqlite');
    new Ledger(ledgerPath, false, { create: true }).close();
    hub = await startDaemon({ data, ledgerPath, port: 0, registry: () => [company], keys: async () => key });
    f.env.ARGUS_HUB_DATA = data;
    f.settings({ ...bare, detachedMode: true, hubShadow: true });
    child = f.launch({}, entry);
    assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready' });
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
    await stop(current.pid);
    child = f.launch({}, entry);
    assert.deepEqual((await f.health(child.pid)).detached, { state: 'ready' });
    await stop(child.pid);
    moveStore(f.root, path.join(f.root, 'sealed-' + cycle));
    moveStore(backup, f.root);
    delete f.env.ARGUS_HUB_DATA;
    f.settings(bare);
    child = f.launch({}, entry);
    await f.health(child.pid);
    assert.deepEqual(storedGoals(), originalGoals);
    await hub.close();
    hub = undefined;
  }
});
