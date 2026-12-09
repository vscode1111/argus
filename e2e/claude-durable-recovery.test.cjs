const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

test('Claude runtime recovers durable launches through normal and protected routes', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..'); fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'claude-durable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  const out = path.join(dir, 'out'), compile = run(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', out]);
  assert.equal(compile.status, 0, compile.stderr || compile.stdout);
  if (process.env.ARGUS_CLAUDE_DURABLE_NEGATIVE) {
    const bypass = process.env.ARGUS_CLAUDE_DURABLE_NEGATIVE === 'bypass';
    const target = path.join(out, bypass ? 'backend/providers/claudeExecution.js' : 'backend/durableSupervisorEvidence.js');
    const initial = fs.readFileSync(target, 'utf8');
    const changed = bypass ? initial.replace('ownership.store.isInventoried(ownership.owner)', 'false') :
      initial.replace('windowsVerbatimArguments: windowsVerbatimArguments === true', 'windowsVerbatimArguments: false');
    assert.notEqual(changed, initial); fs.writeFileSync(target, changed);
  }
  const helper = path.join(dir, 'supervisor with spaces.exe'), launcher = path.join(dir, 'isolation launcher.exe');
  for (const [source, target] of [['src/backend/native/argus-supervisor.c', helper], ['e2e/fixtures/claude-supervisor-launcher.c', launcher]]) {
    const built = run('gcc', ['-O2', '-municode', path.join(repo, source), '-o', target]); assert.equal(built.status, 0, built.stderr);
  }
  const script = path.join(dir, 'provider.cjs');
  const original = fs.readFileSync(path.join(repo, 'e2e/fixtures/claude-supervisor-provider.cjs'), 'utf8');
  const source = original.replace('  fs.writeFileSync(process.env.CLAUDE_FIXTURE_RESULT,', '  fs.appendFileSync(process.env.DURABLE_INPUTS, JSON.stringify(input) + "\\n");\n  fs.writeFileSync(process.env.CLAUDE_FIXTURE_RESULT,');
  assert.notEqual(source, original);
  fs.writeFileSync(script, source + '\nprocess.stdin.on("end", () => { if (require("node:fs").existsSync(process.env.DURABLE_EOF_TRIGGER)) process.exit(0); });\n');
  const cmd = path.join(dir, 'provider fixture.cmd'); fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership'));
  const { verifyDurableInventory } = require(path.join(out, 'backend/supervisorDurableEvidence'));
  const wait = async (fn, label) => { const deadline = Date.now() + 10000; while (!fn()) { assert.ok(Date.now() < deadline, label); await pause(30); } };
  for (const mode of ['normal', 'dedicated']) await t.test(mode, async () => {
    const home = path.join(dir, mode); fs.mkdirSync(home);
    const graphFile = path.join(home, 'graph.sqlite'), graph = new AgentGraph(graphFile), id = 'claude:11111111-1111-4111-8111-111111111111';
    const node = { id, company: 'inventory', providerId: 'claude', role: 'coordinator', workspace: home, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 };
    graph.putNodes([node]); graph.registerSuper(node.company, id, 'claude', home);
    const config = path.join(home, 'config.json'); fs.writeFileSync(config, JSON.stringify({ claudeVpnMode: mode }));
    const env = { ...process.env, HOME: home, USERPROFILE: home, DURABLE_HOME: home, DURABLE_GRAPH: graphFile, DURABLE_OUT: out,
      ARGUS_CONFIG: config, ARGUS_GRAPH_DB: graphFile, ARGUS_STATS_DB: path.join(home, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(home, 'access.sqlite'), ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0',
      ARGUS_CLAUDE_SUPERVISOR: helper, ARGUS_DEDICATED_LAUNCHER: launcher, ARGUS_DEDICATED_PROXY: 'http://192.0.2.1:1234', // leak-check: allow
      CLAUDE_FIXTURE_NODE: process.execPath, CLAUDE_FIXTURE_SCRIPT: script, CLAUDE_FIXTURE_RESULT: path.join(home, 'result.json'), CLAUDE_FIXTURE_MARKER: 'inventory',
      DURABLE_FIXTURE_CMD: cmd, DURABLE_ROUTE: mode, DURABLE_INPUTS: path.join(home, 'inputs.jsonl'), DURABLE_EOF_TRIGGER: path.join(home, 'finish') };
    delete env.ARGUS_VPN_PROFILES;
    const backend = extra => fork(path.join(repo, 'e2e/fixtures/claude-durable-backend.cjs'), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, env: { ...env, ...extra } });
    const request = async (child, msg) => { const reply = once(child, 'message'); child.send(msg); const [value] = await reply; assert.ifError(value.error); return value; };
    const row = () => { const db = new DatabaseSync(graphFile); try { return db.prepare('SELECT * FROM super_session_ownership WHERE sessionId=?').get(id); } finally { db.close(); } };
    let baseline, baselineObserver, first, second, third, firstObserver, nextObserver, recoveredObserver, missingObserver, errors = '';
    try {
      baseline = backend({ DURABLE_BASELINE: '1' }); baseline.stderr.on('data', chunk => { errors += chunk; });
      baselineObserver = (await request(baseline, { start: true })).observer;
      const baselineResult = JSON.parse(fs.readFileSync(env.CLAUDE_FIXTURE_RESULT, 'utf8'));
      baseline.kill();
      await wait(() => { try { process.kill(baselineResult.leaf, 0); return false; } catch { return true; } }, 'baseline leaf remains alive');
      first = backend(); first.stderr.on('data', chunk => { errors += chunk; });
      const started = await request(first, { start: true }); firstObserver = started.observer;
      assert.equal(started.kind, 'DurableSupervisorEvidence');
      let result = JSON.parse(fs.readFileSync(env.CLAUDE_FIXTURE_RESULT, 'utf8'));
      assert.equal(result.cwd.toLowerCase(), home.toLowerCase()); assert.equal(result.marker, 'inventory');
      assert.equal(result.input.message.content[0].text, 'Inspect inventory');
      assert.deepEqual(result.argv, baselineResult.argv, 'original launch arguments must survive the observer');
      if (mode === 'normal') assert.equal(result.argv[result.argv.indexOf('--append-system-prompt') + 1], 'Inventory "north" 50% ! \\folder\\');
      if (mode === 'dedicated') { assert.deepEqual(result.argv.slice(0, 3), ['run', 'claude', '--']); assert.equal(result.proxy, env.ARGUS_DEDICATED_PROXY); }
      assert.equal((await request(first, { reuse: true })).reused, true);
      result = JSON.parse(fs.readFileSync(env.CLAUDE_FIXTURE_RESULT, 'utf8'));
      assert.equal(result.input.message.content[0].text, 'Inspect again');
      assert.match((await request(first, { bypass: true })).errorText, /ownership unavailable/);
      const beforeStale = fs.readFileSync(env.DURABLE_INPUTS, 'utf8');
      const stale = await request(first, { stale: true });
      for (const value of [stale.sendError, stale.injectError, stale.responseError]) assert.match(value, /ownership unavailable/);
      assert.equal(fs.readFileSync(env.DURABLE_INPUTS, 'utf8'), beforeStale);
      nextObserver = (await request(first, { second: true })).observer;
      const db = new DatabaseSync(graphFile);
      const launches = db.prepare('SELECT * FROM supervisor_durable_launch WHERE sessionId=? AND generation=?').all(id, started.owner.generation); db.close();
      assert.equal(launches.length, 2); assert.equal(launches.filter(item => item.state === 'complete').length, 1);
      result = JSON.parse(fs.readFileSync(env.CLAUDE_FIXTURE_RESULT, 'utf8'));
      assert.doesNotThrow(() => process.kill(result.leaf, 0));
      const other = new SuperRuntimeOwnership(graph, () => true);
      assert.equal(other.binding(node), undefined); assert.equal(other.store.release(started.owner), false);
      first.kill();
      await wait(() => verifyDurableInventory(graphFile, started.owner), `missing crash proof: ${errors}`);
      assert.throws(() => process.kill(result.leaf, 0), { code: 'ESRCH' });
      second = backend(); second.stderr.on('data', chunk => { errors += chunk; });
      const recovered = await request(second, { start: true }); recoveredObserver = recovered.observer;
      assert.notEqual(recovered.owner.generation, started.owner.generation);
      await request(second, { dispose: true });
      await wait(() => row().active === 0, `normal retirement failed: ${errors}`);
      second.kill(); fs.rmSync(env.DURABLE_EOF_TRIGGER, { force: true });
      third = backend(); third.stderr.on('data', chunk => { errors += chunk; });
      const lost = await request(third, { start: true }); missingObserver = lost.observer;
      process.kill(missingObserver);
      await wait(() => { try { process.kill(missingObserver, 0); return false; } catch { return true; } }, 'observer remains alive');
      third.kill(); await pause(200);
      assert.equal(row().active, 1); assert.equal(row().generation, lost.owner.generation);
      assert.equal(verifyDurableInventory(graphFile, lost.owner), false);
      assert.equal(other.binding(node), undefined);
    } finally {
      for (const child of [baseline, first, second, third]) if (child && child.exitCode === null && child.signalCode === null) child.kill();
      for (const pid of [baselineObserver, firstObserver, nextObserver, recoveredObserver, missingObserver]) if (pid) { try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    }
  });
});
