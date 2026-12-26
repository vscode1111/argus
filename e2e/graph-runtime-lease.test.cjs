const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const net = require('node:net');

const modulePath = path.resolve(__dirname, '../out/backend/graphRuntimeLease.js');
const childSource = `
  require('node:os').userInfo = () => ({ homedir: require('node:path').dirname(process.argv[2]) });
  const { acquireGraphRuntimeLease } = require(process.argv[1]);
  try {
    const lease = acquireGraphRuntimeLease(process.argv[2], process.argv[3] === 'protected');
    process.send({ ready: true });
    process.on('message', () => { lease.close(); process.exit(0); });
  } catch (error) { process.send({ error: error.message }); process.exitCode = 1; }
`;
function start(file, mode) {
  const child = spawn(process.execPath, ['-e', childSource, modulePath, file, mode], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const result = new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); });
  return { child, result };
}
function closed(child) { return child.exitCode === null && child.signalCode === null ? new Promise(resolve => child.once('exit', resolve)) : Promise.resolve(); }
async function exitsPromptly(child) {
  return Promise.race([closed(child).then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 2000))]);
}

const serverSource = `
  const path = require('node:path');
  require('node:os').userInfo = () => ({ homedir: path.dirname(process.argv[2]) });
  process.env.ARGUS_GRAPH_DB = process.argv[2];
  process.env.ARGUS_CONFIG = path.join(path.dirname(process.argv[2]), 'settings.json');
  process.env.ARGUS_STATS_DB = path.join(path.dirname(process.argv[2]), 'stats.sqlite');
  process.env.ARGUS_USAGE_POLL = '0';
  process.env.ARGUS_MODEL_REFRESH = '0';
  try {
    const { startServer } = require(process.argv[1]);
    Promise.resolve(startServer({ port: Number(process.argv[4]), exclusiveGraphLease: process.argv[3] === 'protected' }))
      .then(server => {
        process.send({ ready: true });
        process.on('message', () => { server.httpServer.once('close', () => process.send({ closed: true })); server.close(); });
      }).catch(error => { process.send({ error: error.code || error.message }); process.exitCode = 1; });
  } catch (error) { process.send({ error: error.message }); process.exitCode = 1; }
`;
function startServer(file, mode, port = 0) {
  const module = path.resolve(__dirname, '../out/backend/index.js');
  const child = spawn(process.execPath, ['-e', serverSource, module, file, mode, String(port)], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const result = new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); });
  return { child, result };
}

test('lease serializes startup and persists protected mode across exit and process death', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'graph.sqlite');
  fs.writeFileSync(file, '');
  const ordinary = start(file, 'ordinary');
  assert.deepEqual(await ordinary.result, { ready: true });
  const blocked = start(file, 'protected');
  assert.match((await blocked.result).error, /busy/);
  await closed(blocked.child);
  const other = start(file, 'ordinary');
  assert.deepEqual(await other.result, { ready: true });
  ordinary.child.send('close'); other.child.send('close');
  await Promise.all([closed(ordinary.child), closed(other.child)]);
  const owner = start(file, 'protected');
  assert.deepEqual(await owner.result, { ready: true });
  const denied = start(path.join(dir, '.', 'graph.sqlite'), 'ordinary');
  assert.ok((await denied.result).error);
  await closed(denied.child);
  owner.child.kill(); await closed(owner.child);
  const afterDeath = start(file, 'ordinary');
  assert.match((await afterDeath.result).error, /protected/);
  await closed(afterDeath.child);
  const restarted = start(file, 'protected');
  assert.deepEqual(await restarted.result, { ready: true });
  restarted.child.send('close'); await closed(restarted.child);
  const afterClose = start(file, 'ordinary');
  assert.match((await afterClose.result).error, /protected/);
  await closed(afterClose.child);
});

test('backend startup failure releases the lease and protected shutdown retains it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-server-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'graph.sqlite');
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, resolve));
  t.after(() => blocker.close());
  const failed = startServer(file, 'protected', blocker.address().port);
  t.after(() => { if (failed.child.exitCode === null && failed.child.signalCode === null) failed.child.kill(); });
  assert.equal((await failed.result).error, 'EADDRINUSE');
  assert.equal(await exitsPromptly(failed.child), true, 'failed bind must close lifecycle resources');
  const ordinary = start(file, 'ordinary');
  const ordinaryResult = await ordinary.result;
  if (ordinaryResult.ready) ordinary.child.send('close');
  await closed(ordinary.child);
  assert.deepEqual(ordinaryResult, { ready: true }, 'failed bind must not protect the graph');
  const owner = startServer(file, 'protected');
  assert.deepEqual(await owner.result, { ready: true });
  failed.child.kill(); await closed(failed.child);
  const stopped = new Promise(resolve => owner.child.once('message', resolve));
  owner.child.send('close');
  assert.deepEqual(await stopped, { closed: true });
  const competitor = startServer(file, 'ordinary');
  assert.ok((await competitor.result).error);
  await closed(competitor.child);
  owner.child.kill(); await closed(owner.child);
  const next = startServer(file, 'protected');
  assert.deepEqual(await next.result, { ready: true });
  next.child.kill(); await closed(next.child);
});

test('renaming an active graph cannot create a second protected owner', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-rename-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = path.join(dir, 'original.sqlite'), renamed = path.join(dir, 'renamed.sqlite');
  fs.writeFileSync(original, '');
  const owner = start(original, 'protected');
  assert.deepEqual(await owner.result, { ready: true });
  fs.renameSync(original, renamed);
  const competitor = start(renamed, 'protected');
  const result = await competitor.result;
  if (result.ready) competitor.child.send('close');
  await closed(competitor.child);
  owner.child.send('close'); await closed(owner.child);
  assert.match(result.error || '', /busy/);
});

test('cached graph service cannot be paired with a different store lease', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-binding-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = path.join(dir, 'first.sqlite'), second = path.join(dir, 'second.sqlite');
  const source = `
    require('node:os').userInfo = () => ({ homedir: require('node:path').dirname(process.argv[2]) });
    process.env.ARGUS_CONFIG = require('node:path').join(require('node:path').dirname(process.argv[2]), 'settings.json');
    process.env.ARGUS_GRAPH_DB = process.argv[2];
    require(process.argv[1] + '/agentGraphRequests').agentGraphService();
    process.env.ARGUS_GRAPH_DB = process.argv[3];
    try { Promise.resolve(require(process.argv[1] + '/index').startServer({ port: 0, exclusiveGraphLease: true }))
      .then(server => { process.send({ ready: true }); server.close(); })
      .catch(error => process.send({ error: error.message }));
    } catch (error) { process.send({ error: error.message }); }
  `;
  const child = spawn(process.execPath, ['-e', source, path.resolve(__dirname, '../out/backend'), first, second], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const result = await new Promise(resolve => child.once('message', resolve));
  assert.match(result.error || '', /graph.*(mismatch|changed)/);
  const { DatabaseSync } = require('node:sqlite');
  const graph = new DatabaseSync(second, { readOnly: true });
  assert.equal(graph.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_runtime_mode'").get(), undefined);
  graph.close();
});

test('retargeting a graph directory alias cannot redirect a cached service', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-junction-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = path.join(dir, 'first'), second = path.join(dir, 'second'), alias = path.join(dir, 'alias');
  fs.mkdirSync(first); fs.mkdirSync(second);
  fs.symlinkSync(first, alias, 'junction');
  const source = `
    const fs = require('node:fs'); const path = require('node:path');
    process.env.ARGUS_CONFIG = path.join(process.argv[2], 'settings.json');
    process.env.ARGUS_GRAPH_DB = path.join(process.argv[2], 'alias', 'graph.sqlite');
    const service = require(process.argv[1] + '/agentGraphRequests').agentGraphService();
    fs.unlinkSync(path.join(process.argv[2], 'alias'));
    fs.symlinkSync(path.join(process.argv[2], 'second'), path.join(process.argv[2], 'alias'), 'junction');
    try { service.store.snapshot(); process.send({ redirected: true }); }
    catch (error) { process.send({ error: error.message }); }
  `;
  const child = spawn(process.execPath, ['-e', source, path.resolve(__dirname, '../out/backend'), dir], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const result = await new Promise(resolve => child.once('message', resolve));
  assert.ok(result.error);
  assert.equal(fs.existsSync(path.join(second, 'graph.sqlite')), false);
});

test('hard-linked graph paths are refused', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-hardlink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.after(require('./fixtures/runtime-home.cjs')(dir));
  const file = path.join(dir, 'graph.sqlite');
  fs.writeFileSync(file, '');
  fs.linkSync(file, path.join(dir, 'alias.sqlite'));
  const { acquireGraphRuntimeLease } = require(modulePath);
  for (const protectedMode of [false, true]) {
    assert.equal(os.userInfo().homedir, fs.realpathSync.native(dir));
    assert.throws(() => acquireGraphRuntimeLease(file, protectedMode), /hardlinks/);
  }
});

test('graph-only restore retains protection and older unprotected graphs remain usable', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'graph.sqlite');
  const graph = new DatabaseSync(file);
  graph.exec('CREATE TABLE old_graph (id INTEGER); INSERT INTO old_graph VALUES (1)');
  graph.close();
  const legacy = start(file, 'ordinary');
  assert.deepEqual(await legacy.result, { ready: true });
  legacy.child.send('close'); await closed(legacy.child);
  const owner = start(file, 'protected');
  assert.deepEqual(await owner.result, { ready: true });
  owner.child.send('close'); await closed(owner.child);
  const restored = path.join(dir, 'restored.sqlite');
  fs.copyFileSync(file, restored);
  const ordinary = start(restored, 'ordinary');
  const result = await ordinary.result;
  if (result.ready) ordinary.child.send('close');
  await closed(ordinary.child);
  assert.match(result.error || '', /protected/);
});

test('forced daemon handoff waits for the graph lease across different ports', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-handoff-'));
  const children = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(children.map(closed));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function freePort() {
    const socket = net.createServer();
    await new Promise(resolve => socket.listen(0, resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    return port;
  }
  const firstPort = await freePort(), secondPort = await freePort();
  assert.notEqual(firstPort, secondPort);
  const daemon = path.resolve(__dirname, '../out/backend/daemon.js');
  const script = `const Module = require('node:module'); const fs = require('node:fs');
    require('node:os').userInfo = () => ({ homedir: process.env.TEMP });
    const filename = process.argv[1]; let source = fs.readFileSync(filename, 'utf8');
    if (process.env.LEASE_NEGATIVE === '1') source = source.replace(" || e.message === 'graph_runtime_busy'", '');
    const module = new Module(filename); module.filename = filename; module.paths = Module._nodeModulePaths(require('node:path').dirname(filename)); module._compile(source, filename);`;
  function launch(port, force) {
    const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir, USERPROFILE: dir,
      ARGUS_CONFIG: path.join(dir, 'config.json'), ARGUS_GRAPH_DB: path.join(dir, 'graph.sqlite'),
      ARGUS_STATS_DB: path.join(dir, 'stats.sqlite'), ARGUS_DAEMON_FILE: path.join(dir, 'daemon.json'),
      ARGUS_DAEMON_PORT: String(port), ARGUS_TRANSFER_EXCLUSIVE: '1', ARGUS_MODEL_REFRESH: '0', ARGUS_USAGE_POLL: '0',
      ...(force ? { ARGUS_DAEMON_FORCE_START: '1', LEASE_NEGATIVE: process.env.LEASE_NEGATIVE || '0' } : {}) };
    const child = spawn(process.execPath, ['-e', script, daemon], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    child.stdout.on('data', value => { output += value; });
    child.stderr.on('data', value => { output += value; });
    return { child, output: () => output };
  }
  async function ready(processInfo) {
    const end = Date.now() + 10000;
    while (Date.now() < end && processInfo.child.exitCode === null && processInfo.child.signalCode === null) {
      if (processInfo.output().includes('WebSocket agent ready')) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  }
  const first = launch(firstPort, false);
  assert.equal(await ready(first), true, first.output());
  const replacement = launch(secondPort, true);
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(replacement.child.exitCode, null, replacement.output());
  assert.equal(replacement.output().includes('WebSocket agent ready'), false);
  first.child.kill(); await closed(first.child);
  assert.equal(await ready(replacement), true, replacement.output());
});
