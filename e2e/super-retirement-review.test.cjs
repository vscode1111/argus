const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');

test('owned retirement survives lifecycle callers and storage faults', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'retirement-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const out = path.join(dir, 'out');
  const compile = spawnSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(compile.status, 0, compile.stderr || compile.stdout);
  const helper = path.join(dir, 'supervisor.exe');
  const build = spawnSync('gcc', ['-O2', '-municode', path.join(repo, 'src/backend/native/argus-supervisor.c'), '-o', helper], { encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stderr);
  os.homedir = () => dir;
  Object.assign(process.env, { ARGUS_CONFIG: path.join(dir, 'settings.json'), ARGUS_GRAPH_DB: path.join(dir, 'unused.sqlite'), ARGUS_STATS_DB: path.join(dir, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(dir, 'access.sqlite'), ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', ARGUS_ENTRY_GRACE_MS: '60', ARGUS_CLAUDE_SUPERVISOR: helper, ARGUS_CODEX_SUPERVISOR: helper });
  fs.writeFileSync(process.env.ARGUS_CONFIG, '{}');
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph.js'));
  const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership.js'));
  const { createSessionState } = require(path.join(out, 'backend/sessionState.js'));
  const { createClaudeSession } = require(path.join(out, 'backend/providers/claude.js'));
  const { CodexSession } = require(path.join(out, 'backend/providers/codex.js'));
  const channels = require(path.join(out, 'backend/channel.js'));
  const wait = async (fn, label, ms = 10000) => { const end = Date.now() + ms; while (!fn()) { assert.ok(Date.now() < end, label); await pause(20); } };
  let n = 0;
  function graphCase(provider = 'claude') {
    const home = path.join(dir, `case-${++n}`); fs.mkdirSync(home);
    const graph = new AgentGraph(path.join(home, 'graph.sqlite'));
    const id = provider === 'claude' ? 'claude:33333333-3333-4333-8333-333333333333' : 'codex:inventory-session';
    const node = { id, company: 'inventory', providerId: provider, role: 'coordinator', workspace: home, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 };
    graph.putNodes([node]); graph.registerSuper(node.company, id, provider, home);
    return { home, graph, node, authority: new SuperRuntimeOwnership(graph, () => true) };
  }
  for (const provider of ['claude', 'codex']) for (const scenario of ['never-launched', 'configuration-refused']) await t.test(`${provider} ${scenario} reservation retires`, async () => {
    const { home, node, authority } = graphCase(provider), state = createSessionState(home);
    state.sessionId = node.id; state.selection.providerId = provider; state.cliDone = true;
    const events = [];
    state.broadcast = raw => events.push(JSON.parse(raw)); state.sendLog = () => {}; state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
    const binding = authority.bind(node, state); assert.ok(binding);
    const runtime = provider === 'claude' ? createClaudeSession(state, binding) : new CodexSession(state, undefined, undefined, binding);
    state.runtime = runtime;
    if (scenario === 'configuration-refused') {
      const key = provider === 'claude' ? 'ARGUS_CLAUDE_SUPERVISOR' : 'ARGUS_CODEX_SUPERVISOR';
      const saved = process.env[key]; process.env[key] = path.join(home, 'missing.exe');
      let failure;
      try { await runtime.send({ text: 'Inspect inventory' }); } catch (error) { failure = error; }
      if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
      assert.ok(failure || events.some(event => event.type === 'error'));
      assert.equal(binding.evidence.launches.length, 0);
    }
    runtime.dispose(); state.runtime = undefined;
    await wait(() => !authority.store.isActive(binding.owner), 'never-launched owner was not released', 2000);
    assert.ok(authority.binding(node));
  });
  for (const route of ['reaper', 'eviction']) await t.test(`${route} preserves deferred work`, async t => {
    const { home, node, authority } = graphCase();
    const channel = channels.getOrCreateChannel(home), socket = { readyState: 1, send() {} };
    channel.addClient(socket, true);
    const state = channel.getClientState(socket); state.sessionId = node.id; state.selection.providerId = 'claude'; state.cliDone = true;
    state.sendLog = () => {}; state.broadcast = () => {}; state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
    const binding = authority.bind(node, state); assert.ok(binding);
    const proc = binding.evidence.spawn(helper, process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end",()=>process.exit(0)); setInterval(()=>{},1000)'], { windowsHide: true });
    proc.stdout.resume(); proc.stderr.resume(); proc.stdin.on('error', () => {});
    state.currentProc = proc; state.currentProcKey = 'normal:inventory'; state.runtime = createClaudeSession(state, binding); state.pendingBgTasks.set('work', 1);
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); state.pendingBgTasks.clear(); state.currentProc = undefined; state.runtime = undefined; channels.destroyChannel(home); });
    if (route === 'reaper') { channels.reapIdleCliProcs(1, Date.now() + 10000); await pause(140); channels.reapIdleCliProcs(1, Date.now() + 20000); }
    else channel.removeClient(socket);
    await pause(250);
    assert.equal(proc.exitCode, null); assert.equal(proc.signalCode, null);
    assert.equal(binding.evidence.isSealed(), false);
    state.pendingBgTasks.clear();
    await wait(() => !authority.store.isActive(binding.owner), 'automatic retirement did not complete');
  });
  await t.test('an attempted launch without evidence retains ownership', async () => {
    const { home, graph, node, authority } = graphCase(), state = createSessionState(home);
    state.sessionId = node.id; state.selection.providerId = 'claude'; state.cliDone = true;
    const binding = authority.bind(node, state);
    const proc = binding.evidence.spawn(helper, path.join(home, 'missing-provider.exe'), [], { windowsHide: true });
    proc.stdout.resume(); proc.stderr.resume(); proc.stdin.on('error', () => {});
    await new Promise(resolve => proc.once('close', resolve));
    const runtime = createClaudeSession(state, binding); state.runtime = runtime; runtime.dispose(); state.runtime = undefined;
    await pause(400);
    assert.equal(authority.store.isActive(binding.owner), true);
    assert.equal(binding.evidence.quiescent(), false);
    assert.equal(new SuperRuntimeOwnership(graph, () => true).acquire(node), undefined);
  });
  await t.test('release callback tolerates transient storage errors', async t => {
    const { home, node, authority } = graphCase(), state = createSessionState(home);
    state.sessionId = node.id; state.selection.providerId = 'claude'; state.cliDone = true;
    const binding = authority.bind(node, state), durable = require(path.join(out, 'backend/supervisorDurableEvidence.js'));
    const original = durable.releaseInventoriedOwner;
    let calls = 0;
    durable.releaseInventoriedOwner = (...args) => { if (++calls === 1) throw Error('synthetic writer contention'); return original(...args); };
    t.after(() => { durable.releaseInventoriedOwner = original; });
    const runtime = createClaudeSession(state, binding); state.runtime = runtime; runtime.dispose(); state.runtime = undefined;
    await wait(() => !authority.store.isActive(binding.owner), 'retirement did not retry');
    assert.ok(calls >= 2);
  });
  await t.test('release retries after a separate SQLite writer unlocks', { timeout: 15000 }, async t => {
    const { home, graph, node, authority } = graphCase(), state = createSessionState(home);
    state.sessionId = node.id; state.selection.providerId = 'claude'; state.cliDone = true;
    const binding = authority.bind(node, state), durable = require(path.join(out, 'backend/supervisorDurableEvidence.js'));
    const original = durable.sealDurableInventory;
    let calls = 0;
    durable.sealDurableInventory = (...args) => { calls++; return original(...args); };
    t.after(() => { durable.sealDurableInventory = original; });
    const holder = spawn(process.execPath, ['-e', 'const db=new (require("node:sqlite").DatabaseSync)(process.argv[1]); db.exec("BEGIN IMMEDIATE"); process.send("locked"); setTimeout(()=>{db.exec("ROLLBACK");db.close()},5700) ', graph.file], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    try {
      await new Promise((resolve, reject) => { holder.once('message', resolve); holder.once('error', reject); });
      const runtime = createClaudeSession(state, binding); state.runtime = runtime; runtime.dispose(); state.runtime = undefined;
      await wait(() => !authority.store.isActive(binding.owner), 'locked retirement did not recover', 12000);
      assert.ok(calls >= 2, 'a busy timeout was retried');
    } finally { if (holder.exitCode === null && holder.signalCode === null) holder.kill(); }
  });
});
