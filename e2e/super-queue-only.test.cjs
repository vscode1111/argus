const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

test('queue-only daemon retains real Hub receipts and dispatch resumes once after restart', { timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..');
  // Point this at a retained source export, not a development checkout; the test compiles its real sender.
  assert.ok(process.env.ARGUS_TEST_HUB_SNAPSHOT, 'Set ARGUS_TEST_HUB_SNAPSHOT to an explicit frozen Hub source snapshot with its dependencies');
  const hub = path.resolve(process.env.ARGUS_TEST_HUB_SNAPSHOT);
  fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'queue-only-'));
  let safe = true, closeLedger = () => {};
  const originalHome = os.homedir;
  t.after(() => {
    closeLedger(); os.homedir = originalHome;
    if (!safe) return;
    const link = path.join(dir, 'hub/node_modules');
    if (fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const out = path.join(dir, 'out');
  const argusBuild = run(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', out], repo);
  assert.equal(argusBuild.status, 0, argusBuild.stderr || argusBuild.stdout);
  if (process.env.ARGUS_QUEUE_NEGATIVE === 'dispatch') {
    const file = path.join(out, 'backend/agentDelivery.js'), original = fs.readFileSync(file, 'utf8');
    const changed = original.replace('!this.dispatchSuper || !node', '!node');
    assert.notEqual(changed, original); fs.writeFileSync(file, changed);
  }
  if (process.env.ARGUS_QUEUE_NEGATIVE === 'ownership') {
    const file = path.join(out, 'backend/agentDelivery.js'), original = fs.readFileSync(file, 'utf8');
    const changed = original.replace('!this.dispatchSuper || !node', '!this.dispatchSuper || !this.deps.superAdmission || !node');
    assert.notEqual(changed, original); fs.writeFileSync(file, changed);
  }
  if (process.env.ARGUS_QUEUE_NEGATIVE === 'intake') {
    const file = path.join(out, 'backend/daemon.js'), original = fs.readFileSync(file, 'utf8');
    const changed = original.replace('intakeSuper: QUEUE_ONLY_SUPER', 'intakeSuper: false');
    assert.notEqual(changed, original); fs.writeFileSync(file, changed);
  }
  const hubDir = path.join(dir, 'hub'); fs.mkdirSync(path.join(hubDir, 'config'), { recursive: true });
  const fixtures = path.join(dir, 'e2e', 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });
  for (const fixture of ['delivery-spawn.cjs', 'delivery-provider.cjs']) {
    fs.copyFileSync(path.join(repo, 'e2e', 'fixtures', fixture), path.join(fixtures, fixture));
  }
  fs.writeFileSync(path.join(hubDir, 'config/companies.json'), JSON.stringify([{ name: 'inventory', trackerSync: false }]));
  fs.symlinkSync(path.join(hub, 'node_modules'), path.join(hubDir, 'node_modules'), 'junction');
  const hubBuild = run(process.execPath, [path.join(hub, 'node_modules/typescript/bin/tsc'), '-p', path.join(hub, 'tsconfig.json'), '--outDir', path.join(hubDir, '.build')], hub);
  assert.equal(hubBuild.status, 0, hubBuild.stderr || hubBuild.stdout);
  const { Ledger } = require(path.join(hubDir, '.build/src/ledger.js'));
  const { pushSuperBatch } = require(path.join(hubDir, '.build/src/super-push.js'));
  os.homedir = () => dir;
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph.js'));
  const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery.js'));
  const { createSuperNotify } = require(path.join(out, 'backend/superNotify.js'));
  const graphFile = path.join(dir, 'graph.sqlite'), graph = new AgentGraph(graphFile);
  const id = 'claude:11111111-1111-4111-8111-111111111111';
  graph.putNodes([{ id, company: 'inventory', providerId: 'claude', role: 'coordinator', workspace: dir, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 }]);
  graph.registerSuper('inventory', id, 'claude', dir);
  const config = path.join(dir, 'config.json'), discovery = path.join(dir, 'daemon.json'); fs.writeFileSync(config, '{}');
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) if (key.startsWith('ARGUS_') || key === 'NODE_OPTIONS') delete cleanEnv[key];
  const report = path.join(dir, 'mode.json');
  const env = { ...cleanEnv, HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, 'provider-home'), ARGUS_CONFIG: config,
    ARGUS_GRAPH_DB: graphFile, ARGUS_DAEMON_FILE: discovery, ARGUS_DAEMON_PORT: '0', ARGUS_AUTH_FILE: path.join(dir, 'auth.json'),
    ARGUS_STATS_DB: path.join(dir, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(dir, 'access.sqlite'), ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0',
    ARGUS_SUPER_NOTIFY_MODE: 'queue-only', QUEUE_TEST_OUT: out, QUEUE_TEST_REPORT: report,
  };
  const ledger = new Ledger(path.join(dir, 'hub.sqlite')); closeLedger = () => ledger.close();
  const now = Date.now(), iso = new Date(now).toISOString();
  ledger.success({ company: 'inventory', source: 'telegram', key: 'fixture', interval: 1000, timeout: 1000 },
    { events: [{ container: 'support', item: '1', link: 'https://example.test/item/1', summary: 'Inventory ready', created: iso, attention: 'mention' }] }, iso, iso);
  const originalStore = ledger.superDelivery; assert.ok(originalStore);
  let frozen, withheld = false;
  const store = {
    claim(company, at) { const batch = originalStore.claim(company, at); if (batch) { if (frozen) assert.equal(batch.body, frozen.body); frozen = batch; } return batch; },
    finish(company, batchId, at, error, retryAfter) { assert.equal(error, undefined, `Hub sender failed: ${error}`); if (!withheld) { withheld = true; return; } originalStore.finish(company, batchId, at, error, retryAfter); },
  };
  const wait = async (fn, label, ms = 10000) => { const end = Date.now() + ms; while (!fn()) { assert.ok(Date.now() < end, label); await pause(25); } };
  let daemon, second, alternate, errors = '';
  const providerSpawns = [], nativeNotices = [];
  const launch = override => {
    const child = spawn(process.execPath, [
      '--require', path.join(fixtures, 'delivery-spawn.cjs'),
      '--require', path.join(repo, 'e2e/fixtures/super-queue-only-preload.cjs'),
      path.join(out, 'backend/daemon.js'),
    ], { cwd: repo, env: { ...env, ...override }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.on('message', event => {
      if (event.type === 'fakeSpawn') providerSpawns.push(event);
      if (event.type === 'nativeNotice') nativeNotices.push(event.session);
    });
    child.stdout.resume(); child.stderr.on('data', data => { errors += data; }); return child;
  };
  const start = async () => {
    daemon = launch({});
    await wait(() => { try { return JSON.parse(fs.readFileSync(discovery, 'utf8')).pid === daemon.pid; } catch { return daemon.exitCode !== null; } }, `daemon startup failed: ${errors}`);
    assert.equal(daemon.exitCode, null, errors); return JSON.parse(fs.readFileSync(discovery, 'utf8'));
  };
  const stop = async child => { if (child && child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; } };
  const pending = () => { const db = new DatabaseSync(graphFile); try { return db.prepare('SELECT * FROM super_pending').all(); } finally { db.close(); } };
  const post = (info, body, headers = {}) => fetch(`http://127.0.0.1:${info.port}/hub/super-notify`, { method: 'POST', headers, body });
  try {
    let info = await start();
    if (process.env.ARGUS_QUEUE_NEGATIVE !== 'intake')
      assert.deepEqual(JSON.parse(fs.readFileSync(report, 'utf8')), { dispatch: false, intake: true, authority: false });
    await pushSuperBatch(store, 'inventory', new AbortController().signal, { discovery, clock: () => now });
    assert.ok(withheld && frozen, 'the real Hub sender must receive HTTP 202');
    assert.equal(pending().length, 1);
    assert.equal((await post(info, '{', { 'x-argus-nonce': info.nonce })).status, 400);
    assert.equal((await post(info, frozen.body)).status, 401);
    assert.equal((await post(info, frozen.body, { 'x-argus-nonce': info.nonce, origin: 'https://example.test' })).status, 403);
    assert.equal((await post(info, JSON.stringify({ company: 'inventory', batchId: 'invalid', items: [] }), { 'x-argus-nonce': info.nonce })).status, 400);
    let nonlocalStatus;
    await createSuperNotify(info.nonce, () => { throw Error('nonlocal request must not access intake'); })(
      { socket: { remoteAddress: '192.0.2.17' }, method: 'POST', headers: { 'x-argus-nonce': info.nonce, host: 'localhost' } },
      { writeHead(status) { nonlocalStatus = status; }, end() {} });
    assert.equal(nonlocalStatus, 403);
    const duplicate = await post(info, frozen.body, { 'x-argus-nonce': info.nonce });
    assert.equal(duplicate.status, 202); const receipt = await duplicate.json(); assert.equal(receipt.queued, true);
    const extra = JSON.parse(frozen.body);
    extra.batchId = 'different-batch';
    extra.items[0].id = 'a'.repeat(24);
    extra.items[0].created = iso;
    extra.items[0].link = `https://example.test/notifications/item/${extra.items[0].id}`;
    const limited = await post(info, JSON.stringify(extra), { 'x-argus-nonce': info.nonce });
    assert.equal(limited.status, 429); assert.ok(Number(limited.headers.get('retry-after')) > 0);
    second = launch({}); const exited = once(second, 'exit'); const [code] = await exited;
    assert.equal(code, 0, 'duplicate daemon must exit without taking over');
    assert.equal(JSON.parse(fs.readFileSync(discovery, 'utf8')).pid, daemon.pid);
    assert.equal(pending().length, 1);
    const alternateFile = path.join(dir, 'alternate-daemon.json');
    alternate = launch({ ARGUS_DAEMON_FILE: alternateFile, QUEUE_TEST_REPORT: path.join(dir, 'alternate-mode.json') });
    await wait(() => fs.existsSync(alternateFile) || alternate.exitCode !== null, `alternate startup failed: ${errors}`);
    assert.ok(fs.existsSync(alternateFile), errors);
    const altInfo = JSON.parse(fs.readFileSync(alternateFile, 'utf8'));
    assert.equal((await post(altInfo, frozen.body, { 'x-argus-nonce': altInfo.nonce })).status, 503, 'only the inbox owner accepts');
    await stop(daemon); daemon = undefined;
    let alternateReply;
    const until = Date.now() + 5000;
    do {
      alternateReply = await post(altInfo, frozen.body, { 'x-argus-nonce': altInfo.nonce });
      if (alternateReply.status === 202) break;
      assert.ok(Date.now() < until, 'alternate daemon did not take over the intake lock'); await pause(100);
    } while (true);
    assert.deepEqual(await alternateReply.json(), receipt);
    assert.equal(pending().length, 1);
    await stop(alternate); alternate = undefined;
    info = await start();
    assert.deepEqual(JSON.parse(fs.readFileSync(report, 'utf8')), { dispatch: false, intake: true, authority: false });
    const replay = await post(info, frozen.body, { 'x-argus-nonce': info.nonce });
    assert.equal(replay.status, 202); assert.deepEqual(await replay.json(), receipt);
    await pushSuperBatch(store, 'inventory', new AbortController().signal, { discovery, clock: () => now + 61000 });
    assert.equal(ledger.superInbox('inventory', 'delivered').items.length, 1);
    await pause(300); assert.equal(pending().length, 1, 'queued row remains after Hub acknowledgement and replay');
    const db = new DatabaseSync(graphFile);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='super_session_ownership'").get().n, 0);
    db.close();
    await stop(daemon); daemon = undefined;
    let acquisitions = 0, writes = 0;
    const delivery = new AgentDelivery(graph, { states: () => [], acquire: () => { throw Error('native acquisition forbidden'); },
      send: async () => { writes++; }, superAdmission: { acquire: () => { acquisitions++; throw Error('authority must not run'); } } }, {}, false, true);
    try {
      const accepted = delivery.acceptSuper(JSON.parse(frozen.body), () => 'unused replay');
      assert.deepEqual(accepted.receipt, receipt, 'intake must remain available with dispatch disabled');
      await delivery.flush(); await pause(50); assert.equal(acquisitions, 0); assert.equal(writes, 0); assert.equal(pending().length, 1);
    }
    finally { delivery.dispose(); }

    assert.equal(providerSpawns.length, 0, 'queue-only daemons did not start a native provider');
    const defaultReport = path.join(dir, 'default-mode.json');
    daemon = launch({ ARGUS_SUPER_NOTIFY_MODE: '', QUEUE_TEST_REPORT: defaultReport });
    await wait(() => { try { return JSON.parse(fs.readFileSync(discovery, 'utf8')).pid === daemon.pid; } catch { return daemon.exitCode !== null; } }, `default daemon startup failed: ${errors}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(defaultReport, 'utf8')), { dispatch: true, intake: false, authority: false });
    info = JSON.parse(fs.readFileSync(discovery, 'utf8'));
    await wait(() => pending().length === 0 && nativeNotices.length > 0, 'default daemon submits the persisted notice', 6000);
    assert.deepEqual(nativeNotices, [id.replace(/^claude:/, '')]);
    assert.equal(providerSpawns.length, 1);
    assert.equal(providerSpawns[0].daemonPort, String(info.port));
    const duplicateAfterDispatch = await post(info, frozen.body, { 'x-argus-nonce': info.nonce });
    assert.equal(duplicateAfterDispatch.status, 202);
    assert.deepEqual(await duplicateAfterDispatch.json(), receipt);
    await pause(250);
    assert.equal(pending().length, 0);
    assert.equal(nativeNotices.length, 1);
  } finally {
    try { await stop(second); await stop(alternate); await stop(daemon); } catch (error) { safe = false; throw error; }
  }
});
