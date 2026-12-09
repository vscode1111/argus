const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

test('real Codex runtime recovers an inventoried generation after backend death', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..'); fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'codex-durable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  const out = path.join(dir, 'out'), compile = run(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', out]);
  assert.equal(compile.status, 0, compile.stderr || compile.stdout);
  if (process.env.ARGUS_CODEX_RECOVERY_NEGATIVE === '1') {
    const file = path.join(out, 'backend/durableSupervisorEvidence.js'), original = fs.readFileSync(file, 'utf8');
    const changed = original.replace('sealOnOwnerLoss: true', 'sealOnOwnerLoss: false');
    assert.notEqual(changed, original); fs.writeFileSync(file, changed);
  }
  if (process.env.ARGUS_CODEX_RECOVERY_NEGATIVE === 'bypass') {
    const file = path.join(out, 'backend/providers/rpc.js'), original = fs.readFileSync(file, 'utf8');
    const changed = original.replace('this.ownership.store.isInventoried(this.ownership.owner)', 'false');
    assert.notEqual(changed, original); fs.writeFileSync(file, changed);
  }
  const helper = path.join(dir, 'helper with spaces.exe'), launcher = path.join(dir, 'provider.exe');
  for (const [source, target] of [['src/backend/native/argus-supervisor.c', helper], ['e2e/fixtures/claude-supervisor-launcher.c', launcher]]) {
    const build = run('gcc', ['-O2', '-municode', path.join(repo, source), '-o', target]); assert.equal(build.status, 0, build.stderr);
  }
  const graphFile = path.join(dir, 'graph.sqlite');
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership'));
  const { SupervisorEvidence } = require(path.join(out, 'backend/supervisorEvidence'));
  const { AppServerRpc } = require(path.join(out, 'backend/providers/rpc'));
  const graph = new AgentGraph(graphFile), id = 'codex:inventory-recovery';
  const node = { id, company: 'inventory', providerId: 'codex', role: 'coordinator', workspace: dir, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 };
  graph.putNodes([node]); graph.registerSuper(node.company, id, 'codex', dir);
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, 'provider-home'), DURABLE_HOME: dir, DURABLE_GRAPH: graphFile, DURABLE_OUT: out,
    ARGUS_CONFIG: path.join(dir, 'config.json'), ARGUS_GRAPH_DB: graphFile, ARGUS_STATS_DB: path.join(dir, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(dir, 'access.sqlite'),
    ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', ARGUS_CODEX_SUPERVISOR: helper, ARGUS_CODEX_BIN: launcher,
    CLAUDE_FIXTURE_NODE: process.execPath, CLAUDE_FIXTURE_SCRIPT: path.join(repo, 'e2e/fixtures/codex-durable-provider.cjs'),
    DURABLE_PROVIDER_WRITES: path.join(dir, 'writes.jsonl'), DURABLE_PROVIDER_PROCESSES: path.join(dir, 'processes.jsonl') };
  delete env.ARGUS_VPN_PROFILES;
  const startBackend = extra => fork(path.join(repo, 'e2e/fixtures/codex-durable-backend.cjs'), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, env: { ...env, ...extra } });
  const request = async (backend, message) => { const reply = once(backend, 'message'); backend.send(message); const [result] = await reply; assert.ifError(result.error); return result; };
  const wait = async (fn, why, timeout = 10000) => { const end = Date.now() + timeout; while (!fn()) { assert.ok(Date.now() < end, why); await pause(30); } };
  const row = () => { const db = new DatabaseSync(graphFile); try { return db.prepare('SELECT * FROM super_session_ownership WHERE sessionId=?').get(id); } finally { db.close(); } };
  const first = startBackend({}); let second, third, firstObserver, extraObserver, secondObserver, failedObserver;
  let stderr = ''; first.stderr.on('data', b => { stderr += b; });
  try {
    const started = await request(first, { start: true }); firstObserver = started.observer;
    assert.equal(started.kind, 'DurableSupervisorEvidence');
    extraObserver = (await request(first, { secondLaunch: true })).observer;
    const db = new DatabaseSync(graphFile);
    const launch = db.prepare('SELECT * FROM supervisor_durable_launch WHERE sessionId=? AND generation=?').all(id, started.owner.generation);
    assert.equal(launch.length, 2); assert.ok(launch.every(item => item.state === 'observing'));
    db.close();
    const competing = new SuperRuntimeOwnership(graph, () => true);
    assert.equal(competing.binding(node), undefined);
    assert.equal(competing.store.release(started.owner), false, 'legacy release cannot release an inventoried owner');
    assert.equal(competing.store.acquire(node.company, id, 'legacy'), undefined);
    const oldSupervisor = process.env.ARGUS_CODEX_SUPERVISOR;
    process.env.ARGUS_CODEX_SUPERVISOR = helper;
    const bypass = new AppServerRpc(process.execPath, [path.join(repo, 'e2e/fixtures/supervised-rpc.cjs')], { sessionId: id }, { owner: started.owner, store: competing.store, evidence: new SupervisorEvidence(started.owner) });
    try { await assert.rejects(bypass.start(), /ownership unavailable/); }
    finally { bypass.dispose(); if (oldSupervisor === undefined) delete process.env.ARGUS_CODEX_SUPERVISOR; else process.env.ARGUS_CODEX_SUPERVISOR = oldSupervisor; }
    const processes = fs.readFileSync(env.DURABLE_PROVIDER_PROCESSES, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(processes.length, 2);
    for (const item of processes) assert.doesNotThrow(() => process.kill(item.leaf, 0));
    first.kill();
    const { verifyDurableInventory } = require(path.join(out, 'backend/supervisorDurableEvidence'));
    await wait(() => verifyDurableInventory(graphFile, started.owner), `owner loss did not persist sealed empty-job evidence; ${stderr}`, 7000);
    for (const item of processes) assert.throws(() => process.kill(item.leaf, 0), { code: 'ESRCH' });
    second = startBackend({ DURABLE_EXIT_ON_EOF: '1' }); second.stderr.on('data', b => { stderr += b; });
    const recovered = await request(second, { start: true }); secondObserver = recovered.observer;
    assert.notEqual(recovered.owner.generation, started.owner.generation);
    assert.equal(recovered.kind, 'DurableSupervisorEvidence');
    const writes = fs.readFileSync(env.DURABLE_PROVIDER_WRITES, 'utf8').trim().split(/\r?\n/);
    assert.equal(writes.length, 2);
    await request(second, { dispose: true });
    await wait(() => row().active === 0, `normal retirement did not release; ${stderr}`);
    second.kill();
    third = startBackend({}); third.stderr.on('data', b => { stderr += b; });
    const failed = await request(third, { start: true }); failedObserver = failed.observer;
    process.kill(failedObserver);
    await wait(() => { try { process.kill(failedObserver, 0); return false; } catch { return true; } }, 'observer did not exit');
    third.kill();
    await pause(250);
    assert.equal(row().active, 1);
    assert.equal(row().generation, failed.owner.generation);
    assert.equal(verifyDurableInventory(graphFile, failed.owner), false);
    assert.equal(competing.binding(node), undefined, 'lost observer cannot be replaced without evidence');
  } finally {
    for (const backend of [first, second, third]) if (backend && backend.exitCode === null && backend.signalCode === null) backend.kill();
    for (const pid of [firstObserver, extraObserver, secondObserver, failedObserver]) if (pid) { try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
  }
});
