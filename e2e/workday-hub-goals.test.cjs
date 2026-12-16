const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { WebSocket } = require('ws');
const { makeCerts, withEnv } = require('./remote-test-helpers.cjs');

const out = path.resolve(process.env.ARGUS_H2_TEST_OUT ?? path.join(__dirname, '../out'));
const { WorkdayHubGoals } = require(path.join(out, 'backend/workdayHubGoals'));
const launcher = path.join(__dirname, 'fixtures/workday-hub-mcp.cjs');
const httpsRoot = process.env.ARGUS_H2_HTTPS_FIXTURE_ROOT;
const hubBuild = process.env.ARGUS_H2_HUB_BUILD;
const company = 'inventory';
const goals = Array.from({ length: 33 }, (_, i) => 'stock-' + String(i).padStart(2, '0'));
const scope = (company, goal) => ({ company, goal, owned: true, revision: 1, receipt: null, data: null });
const graph = () => ({ storeId: 'fixture-store', storeRevision: 1, scopes: [...goals.map(goal => scope(company, goal)), scope('dispatch', 'foreign-00')] });
const waitFor = async predicate => {
  for (let i = 0; i < 240; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('fixture condition timed out');
};
const waitForExit = async pid => {
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  // Give the parent event loop a turn to deliver the child pipe's close event.
  await new Promise(resolve => setTimeout(resolve, 30));
};

function fixture(t) {
  const root = httpsRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), 'h2-workday-'));
  const cwd = path.join(root, company);
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'company.txt'), company);
  const mode = value => fs.writeFileSync(path.join(cwd, 'mode.txt'), value);
  mode('ready');
  const log = () => fs.existsSync(path.join(cwd, 'wire.jsonl'))
    ? fs.readFileSync(path.join(cwd, 'wire.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const config = path.join(root, 'hub.json');
  const configure = companies => fs.writeFileSync(config, JSON.stringify({ node: process.execPath, launcher, companies }));
  configure({ [company]: cwd });
  let now = 0;
  const adapter = new WorkdayHubGoals(config, () => now);
  let closeServer;
  t.after(async () => {
    closeServer?.();
    adapter.close();
    await Promise.all(log().filter(entry => entry.method === 'spawn').map(({ pid }) => waitForExit(pid)));
    if (!httpsRoot) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { adapter, root, cwd, config, configure, log, mode, advance: ms => { now += ms; }, beforeCleanup: close => { closeServer = close; } };
}

test('scoped stdio batches reuse one child and fail closed on a foreign or reordered reply', { skip: !!httpsRoot }, async t => {
  const { adapter, log, mode, advance } = fixture(t);
  const stored = graph(), original = JSON.stringify(stored);
  const read = () => adapter.read(() => stored, () => true);
  assert.equal(await new WorkdayHubGoals(undefined).read(() => stored, () => true), undefined);
  assert.equal(await adapter.read(() => stored, () => false), undefined);
  assert.deepEqual(log(), []);
  const fresh = await read();
  assert.deepEqual(fresh.map(row => row.goal), goals);
  assert.deepEqual(fresh.slice(0, 3).map(row => [row.freshness, row.status, row.matches.length]),
    [['fresh', 'unique', 1], ['fresh', 'ambiguous', 8], ['fresh', 'missing', 0]]);
  advance(1000);
  assert.deepEqual(await read(), fresh);
  const calls = log().filter(row => row.method === 'tools/call');
  assert.deepEqual(calls.map(row => row.args.goals.length), [32, 1, 32, 1]);
  assert.equal(new Set(calls.map(row => row.pid)).size, 1);
  assert.equal(log().filter(row => row.method === 'tools/list').length, 1);
  assert.ok(calls.every(row => row.args.company === company && row.name === 'obligation_resolve_goals_v1'));
  mode('disconnect');
  advance(1000);
  assert.ok((await read()).every(row => row.freshness === 'stale'));
  await waitFor(() => { try { process.kill(calls[0].pid, 0); return false; } catch { return true; } });
  mode('wrong-company');
  assert.ok((await read()).every(row => row.freshness === 'unavailable'));
  mode('reorder');
  assert.ok((await read()).every(row => row.freshness === 'unavailable'));
  assert.equal(JSON.stringify(stored), original);
  assert.ok(log().every(row => !row.name || row.name === 'obligation_resolve_goals_v1'));
});

test('H2 coalesces matching reads and warm reuse preserves observation time and caller admission', { skip: !!httpsRoot }, async t => {
  const { adapter, log, mode, advance, configure, cwd } = fixture(t);
  const stored = graph();
  const calls = () => log().filter(row => row.method === 'tools/call');
  mode('delay');
  let admitted = true;
  const revoked = adapter.read(() => stored, () => admitted);
  await waitFor(() => calls().length === 1);
  const shared = adapter.read(() => stored, () => true);
  const alsoShared = adapter.read(() => stored, () => true);
  let callerGraph = stored;
  const remapped = adapter.read(() => callerGraph, () => true);
  callerGraph = { ...stored, storeId: 'remapped-store' };
  admitted = false;
  const fresh = await shared;
  assert.ok(fresh.every(row => row.freshness === 'fresh'));
  assert.deepEqual(await alsoShared, fresh);
  assert.equal(await revoked, undefined);
  assert.deepEqual(await remapped, []);
  assert.deepEqual(calls().map(row => row.args.goals.length), [32, 1]);
  advance(999);
  assert.deepEqual(await adapter.read(() => stored, () => true), fresh);
  assert.equal(calls().length, 2);
  assert.equal(await adapter.read(() => stored, () => false), undefined);
  advance(1);
  mode('disconnect');
  const stale = await adapter.read(() => stored, () => true);
  assert.deepEqual(stale, fresh.map(row => ({ ...row, freshness: 'stale' })));
  await waitForExit(calls().at(-1).pid);
  advance(60_000);
  assert.ok((await adapter.read(() => stored, () => true)).every(row => row.freshness === 'unavailable'));
  const beforeRemoval = log().length;
  configure({});
  assert.deepEqual(await adapter.read(() => stored, () => true), []);
  assert.equal(log().length, beforeRemoval);
  await waitForExit(calls().at(-1).pid);
  configure({ [company]: cwd });
  mode('ready');
  assert.ok((await adapter.read(() => stored, () => true)).every(row => row.freshness === 'fresh'));
});

test('H2 rejects contradictory tracker divergence before publication or caching', { skip: !!httpsRoot }, async t => {
  const { adapter, log, mode, advance } = fixture(t);
  const stored = { ...graph(), scopes: [scope(company, 'stock-00')] };
  const read = () => adapter.read(() => stored, () => true);
  for (const invalid of ['tracker-missing-conflict', 'tracker-wrong-pair', 'tracker-no-field', 'tracker-spurious']) {
    mode(invalid);
    const [row] = await read();
    assert.equal(row.freshness, 'unavailable', invalid);
    await waitForExit(log().filter(entry => entry.method === 'spawn').at(-1).pid);
    mode('disconnect');
    assert.equal((await read())[0].freshness, 'unavailable', invalid);
    await waitForExit(log().filter(entry => entry.method === 'spawn').at(-1).pid);
  }
  for (const healthy of ['tracker-diverges', 'tracker-agrees', 'tracker-no-override']) {
    mode(healthy);
    advance(1000);
    const [row] = await read();
    assert.equal(row.freshness, 'fresh', healthy);
    assert.deepEqual(row.matches[0].tracker.divergence,
      healthy === 'tracker-diverges' ? { localState: 'done', trackerState: 'blocked' } : null);
  }
});

test('scope and configuration drift discard in-flight evidence and timeout cleans up the child', { skip: !!httpsRoot }, async t => {
  const { adapter, cwd, configure, log, mode } = fixture(t);
  const stored = graph();
  const read = () => adapter.read(() => stored, () => true);
  mode('delay');
  let attempt = read();
  await waitFor(() => log().some(row => row.method === 'tools/call'));
  stored.storeRevision++;
  stored.scopes[0].revision++;
  assert.deepEqual(await attempt, []);
  await waitForExit(log().filter(row => row.method === 'spawn').at(-1).pid);
  mode('timeout');
  assert.ok((await read()).every(row => row.freshness === 'unavailable'));
  const timedOut = log().filter(row => row.method === 'spawn').at(-1).pid;
  await waitForExit(timedOut);
  const count = log().filter(row => row.method === 'tools/call').length;
  mode('delay');
  attempt = read();
  await waitFor(() => log().filter(row => row.method === 'tools/call').length > count);
  configure({});
  assert.deepEqual(await attempt, []);
  const rotated = log().filter(row => row.method === 'spawn').at(-1).pid;
  await waitForExit(rotated);
  configure({ [company]: cwd });
  mode('old');
  assert.ok((await read()).every(row => row.freshness === 'unavailable'));
});

test('only local pinned HTTPS operator ingress receives exact goal evidence', async t => {
  if (!httpsRoot) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h2-https-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const env = { ...process.env, ARGUS_H2_HTTPS_FIXTURE_ROOT: root };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-name-pattern=only local pinned', __filename], {
      env, windowsHide: true, encoding: 'utf8', timeout: 20_000,
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /pass 1/);
    return;
  }
  const { root, cwd, config, log, beforeCleanup } = fixture(t);
  const certPaths = ['server-tls', 'operator-tls', 'foreign-tls'].map(name => path.join(root, name));
  certPaths.forEach(dir => fs.mkdirSync(dir));
  const serverCert = makeCerts(certPaths[0]);
  const operator = makeCerts(certPaths[1], { client: true });
  const foreign = makeCerts(certPaths[2], { client: true });
  assert.ok(serverCert && operator && foreign, 'OpenSSL required for the isolated operator fixture');
  const legacyHub = http.createServer((_request, response) => response.end('{"upcoming":[],"inProgress":[],"truncated":false}'));
  legacyHub.listen(0, '127.0.0.1');
  await once(legacyHub, 'listening');
  t.after(() => legacyHub.close());
  const reserve = net.createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const tlsPort = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const restore = withEnv({
    ARGUS_CONFIG: path.join(root, 'argus.json'), ARGUS_GRAPH_DB: path.join(root, 'graph.sqlite'),
    ARGUS_AUTH_FILE: path.join(root, 'auth.json'), ARGUS_STATS_DB: path.join(root, 'stats.sqlite'),
    ARGUS_ACCESS_LOG_DB: path.join(root, 'access.sqlite'), ARGUS_TEST_RUNTIME_HOME: root,
    ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', ARGUS_HOST_WORKER_CERT_FILE: operator.certFile,
    ARGUS_WORKDAY_HUB_URL: 'http://127.0.0.1:' + legacyHub.address().port,
    ARGUS_WORKDAY_HUB_COMPANIES: company,
  });
  t.after(restore);
  fs.writeFileSync(process.env.ARGUS_CONFIG, '{}');
  const originalUserInfo = os.userInfo;
  require('./fixtures/private-runtime-home.cjs');
  t.after(() => { os.userInfo = originalUserInfo; });
  const { startServer } = require(path.join(out, 'backend/index'));
  const { agentGraphService } = require(path.join(out, 'backend/agentGraphRequests'));
  const server = await startServer({ port: 0, workdayHubMcpConfig: config, tls: { port: tlsPort, cert: serverCert.cert, key: serverCert.key } });
  const store = agentGraphService().store;
  const snapshot = store.snapshot.bind(store);
  const original = snapshot();
  const { DatabaseSync } = require('node:sqlite');
  const observer = new DatabaseSync(process.env.ARGUS_GRAPH_DB, { readOnly: true });
  const dataVersion = () => observer.prepare('PRAGMA data_version').get().data_version;
  const before = dataVersion();
  const saved = graph();
  store.snapshot = options => options?.readOnly ? saved : snapshot(options);
  const sockets = [];
  beforeCleanup(() => { observer.close(); sockets.forEach(socket => socket.terminate()); server.close(); agentGraphService().dispose(); });
  // Wait for TLS readiness without touching a non-fixture endpoint.
  await waitFor(() => server.httpServer.listening);
  await new Promise(resolve => setTimeout(resolve, 100));
  const request = async (credentials, extra = {}, origin = `https://127.0.0.1:${tlsPort}`) => {
    const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}/agent?` + new URLSearchParams({
      dir: cwd, client: 'browser', nonce: server.nonce,
    }), { ca: serverCert.ca, origin,
      ...(credentials && { cert: credentials.cert, key: credentials.key }) });
    sockets.push(ws);
    await once(ws, 'open');
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No fixture reply')), 5000);
      ws.on('message', bytes => {
        const reply = JSON.parse(bytes);
        if (reply.type === 'workdayObligations' && reply.requestId === 'evidence') { clearTimeout(timer); resolve(reply); }
      });
    });
    ws.send(JSON.stringify({ type: 'getWorkdayObligations', requestId: 'evidence', ...extra }));
    return result;
  };
  assert.equal((await request(null)).goalObservations, undefined);
  assert.equal((await request(foreign)).goalObservations, undefined);
  assert.equal((await request(operator, { agentToken: 'fixture' })).goalObservations, undefined);
  assert.equal((await request(operator, {}, `https://localhost:${tlsPort}`)).goalObservations, undefined);
  assert.deepEqual(log(), []);
  const reply = await request(operator, { company: 'dispatch', goals: ['foreign-00'] });
  assert.equal(reply.summaries[0].status, 'ready');
  assert.equal(reply.goalObservations.length, 33);
  assert.ok(reply.goalObservations.every(row => row.company === company));
  assert.deepEqual(log().filter(row => row.name).map(row => row.args.goals.length), [32, 1]);
  assert.deepEqual(snapshot({ readOnly: true }), original);
  assert.equal(dataVersion(), before);
});

if (hubBuild && !httpsRoot) test('the maintained Hub MCP resolver answers through the bounded Argus stdio client', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h2-real-resolver-'));
  const cwd = path.join(root, 'Sonar');
  fs.mkdirSync(cwd);
  const launcher = path.join(root, 'fixture.cjs');
  const config = path.join(root, 'hub.json');
  const pidFile = path.join(root, 'fixture.pid');
  const adapter = new WorkdayHubGoals(config);
  t.after(async () => {
    adapter.close();
    if (fs.existsSync(pidFile)) await waitForExit(Number(fs.readFileSync(pidFile, 'utf8')));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  fs.writeFileSync(launcher, [
    `require(${JSON.stringify(path.join(hubBuild, 'test/fixtures/local-only.js'))});`,
    `require(${JSON.stringify(path.join(hubBuild, 'src/config.js'))}).projects = ${JSON.stringify(root)};`,
    `const { Ledger } = require(${JSON.stringify(path.join(hubBuild, 'src/ledger.js'))});`,
    `const { serveMcp } = require(${JSON.stringify(path.join(hubBuild, 'src/mcp.js'))});`,
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "const db = new Ledger(':memory:');",
    "const { id } = db.addObligation({ company: 'Sonar', text: 'Inspect inventory records', taskRef: { system: 'linear', id: 'INV-12' } });",
    "db.linkObligationGoal({ id, company: 'Sonar', goal: 'stock-00' });",
    "db.closeObligation(id, 'done', 'Sonar');",
    'void serveMcp(db);',
  ].join('\n'));
  fs.writeFileSync(config, JSON.stringify({ node: process.execPath, launcher, companies: { Sonar: cwd } }));
  const snapshot = () => ({ storeId: 'fixture-store', storeRevision: 1, scopes: [scope('Sonar', 'stock-00'), scope('Sonar', 'stock-01')] });
  const observed = await adapter.read(snapshot, () => true);
  assert.deepEqual(observed.map(row => [row.goal, row.freshness, row.status, row.matches[0]?.state]),
    [['stock-00', 'fresh', 'unique', 'done'], ['stock-01', 'fresh', 'missing', undefined]]);
  assert.equal(observed[0].matches[0].userOverride, true);
  assert.equal(observed[0].matches[0].tracker.freshness, 'not checked since');
  assert.deepEqual(await adapter.read(snapshot, () => true), observed);
});
