const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');

test('runtime reserves registered sessions and routes real adapters through one group', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'runtime-ownership-'));
  const oldEnv = { ...process.env }, oldExec = cp.execFileSync;
  t.after(() => { cp.execFileSync = oldExec; for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const out = path.join(dir, 'out');
  const compiled = cp.spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  if (process.env.ARGUS_RUNTIME_OWNERSHIP_NEGATIVE === '1') {
    const target = path.join(out, 'backend/superRuntimeOwnership.js'), original = fs.readFileSync(target, 'utf8');
    const changed = original.replace('return !!entry && entry.binding.evidence.verify(id, previous);', 'return true;');
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  if (process.env.ARGUS_AUTO_RETIRE_NEGATIVE === '1') {
    const target = path.join(out, 'backend/superRuntimeOwnership.js'), original = fs.readFileSync(target, 'utf8');
    const changed = original.replace('onDispose: (state, runtime) => this.requestRetirement(node.id, state, runtime)', 'onDispose: () => {}');
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  if (process.env.ARGUS_RETIRE_GATE_NEGATIVE === '1') {
    const target = path.join(out, 'backend/superRetirementState.js'), original = fs.readFileSync(target, 'utf8');
    const changed = original.replace(/function retirementSettled\(state\) \{[\s\S]*?\n\}/, 'function retirementSettled(state) { return true; }');
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  if (process.env.ARGUS_RETIRE_EVIDENCE_NEGATIVE === '1') {
    const target = path.join(out, 'backend/supervisorEvidence.js'), original = fs.readFileSync(target, 'utf8');
    const changed = original.replace('return this.launches.length > 0 && this.launches.every(launch => launch.finished && launch.valid);', 'return true;');
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  const helper = path.join(dir, 'supervisor with spaces.exe'), launcher = path.join(dir, 'provider.exe');
  for (const [source, output] of [['../src/backend/native/argus-supervisor.c', helper], ['fixtures/claude-supervisor-launcher.c', launcher]]) {
    const build = cp.spawnSync('gcc', ['-O2', '-municode', path.resolve(__dirname, source), '-o', output], { encoding: 'utf8', windowsHide: true });
    assert.equal(build.status, 0, build.stderr);
  }
  const claudeFixture = path.join(dir, 'claude-fixture.cjs');
  const claudeSource = fs.readFileSync(path.resolve(__dirname, 'fixtures/claude-supervisor-provider.cjs'), 'utf8');
  const claudeRecorded = claudeSource.replace('  fs.writeFileSync(process.env.CLAUDE_FIXTURE_RESULT,', '  fs.appendFileSync(process.env.RUNTIME_FIXTURE_WRITES, JSON.stringify(input) + "\\n");\n  fs.writeFileSync(process.env.CLAUDE_FIXTURE_RESULT,');
  assert.notEqual(claudeRecorded, claudeSource); fs.writeFileSync(claudeFixture, claudeRecorded);
  fs.appendFileSync(claudeFixture, '\nprocess.stdin.on("end", () => process.exit(0));\n');
  const cmd = path.join(dir, 'provider fixture.cmd'); fs.writeFileSync(cmd, `@"${process.execPath}" "${claudeFixture}" %*\r\n`);
  cp.execFileSync = (binary, args, options) => binary === 'where' ? cmd + '\r\n' : oldExec(binary, args, options);
  const codexFixture = path.join(dir, 'codex-fixture.cjs');
  fs.writeFileSync(codexFixture, `const readline=require('node:readline'),fs=require('node:fs');\nreadline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;if(m.method==='turn/start')fs.appendFileSync(process.env.RUNTIME_FIXTURE_WRITES,JSON.stringify(m.params.input)+'\\n');const result=m.method==='thread/resume'?{thread:{id:m.params.threadId}}:m.method==='turn/start'?{turn:{id:'turn'}}:{};process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');if(m.method==='turn/start')setTimeout(()=>process.stdout.write(JSON.stringify({method:'turn/completed',params:{threadId:m.params.threadId,turn:{id:'turn',status:'completed'}}})+'\\n'),10);});\nprocess.stdin.on('end',()=>process.exit(0));\n`);
  Object.assign(process.env, { ARGUS_CONFIG: path.join(dir, 'config.json'), ARGUS_CLAUDE_SUPERVISOR: helper, ARGUS_CODEX_SUPERVISOR: helper,
    ARGUS_CODEX_BIN: launcher, CLAUDE_FIXTURE_NODE: process.execPath, CLAUDE_FIXTURE_SCRIPT: codexFixture,
    CLAUDE_FIXTURE_RESULT: path.join(dir, 'result.json'), CLAUDE_FIXTURE_MARKER: 'inventory', RUNTIME_FIXTURE_WRITES: path.join(dir, 'writes.jsonl'), ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0' });
  fs.writeFileSync(process.env.ARGUS_CONFIG, '{}'); delete process.env.ARGUS_VPN_PROFILES;
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership'));
  const { createSessionState } = require(path.join(out, 'backend/sessionState'));
  const registry = require(path.join(out, 'backend/providers/registry'));
  const { saveSession } = require(path.join(out, 'backend/providers/store'));
  const { codexProvider } = require(path.join(out, 'backend/providers/codex'));
  codexProvider.validate = async () => {};
  const graph = new AgentGraph(path.join(dir, 'graph.sqlite'));
  let excluded = false;
  const first = new SuperRuntimeOwnership(graph, () => excluded), second = new SuperRuntimeOwnership(graph, () => excluded);
  registry.installRuntimeOwnership(first);
  for (const [providerId, id, company] of [['claude', 'claude:11111111-1111-4111-8111-111111111111', 'first-company'], ['codex', 'codex:inventory-session', 'second-company']]) {
    const node = { id, company, providerId, role: 'coordinator', workspace: dir, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 };
    graph.putNodes([node]); graph.registerSuper(company, id, providerId, dir);
    const state = createSessionState(dir), events = [];
    state.sessionId = id; state.selection.providerId = providerId; state.sendLog = () => {}; state.broadcast = raw => events.push(JSON.parse(raw)); state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
    if (providerId === 'codex') saveSession({ id, cwd: dir, title: 'Inventory', selection: state.selection, updatedAt: 1 });
    assert.throws(() => registry.runtime(state), /ownership_unavailable/);
    excluded = true;
    state.runtime = { dispose() {} };
    assert.throws(() => registry.runtime(state), /unprotected_runtime/);
    state.runtime = undefined;
    const runtime = registry.runtime(state), binding = first.binding(node);
    let backend;
    try {
      await runtime.send({ text: 'Inventory input' });
      for (let i = 0; i < 100 && !events.some(event => event.type === 'done'); i++) await pause(30);
      assert.ok(events.some(event => event.type === 'done'));
      assert.equal(registry.runtime(state), runtime);
      assert.equal(first.binding(node), binding);
      events.length = 0;
      await registry.runtime(state).send({ text: 'Follow-up input', _silent: true });
      for (let i = 0; i < 100 && !events.some(event => event.type === 'done'); i++) await pause(30);
      assert.ok(events.some(event => event.type === 'done'));
      assert.equal(first.binding(node), binding);
      const duplicate = createSessionState(dir); duplicate.sessionId = id; duplicate.selection.providerId = providerId;
      assert.throws(() => registry.runtime(duplicate), /already_attached/);
      assert.equal(second.acquire(node), undefined, 'other host cannot take an active generation');
      backend = cp.spawn(process.execPath, [path.resolve(__dirname, 'fixtures/super-runtime-other-backend.cjs')], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env,
          RUNTIME_FIXTURE_CMD: cmd, RUNTIME_FIXTURE_OUT: out, RUNTIME_FIXTURE_GRAPH: graph.file,
          RUNTIME_FIXTURE_DIR: dir, RUNTIME_FIXTURE_SESSION: id, RUNTIME_FIXTURE_PROVIDER: providerId, RUNTIME_FIXTURE_COMPANY: company },
      });
      let stderr = ''; backend.stderr.on('data', data => stderr += data);
      let answer = once(backend, 'message'); backend.send({ prepare: true });
      const [held] = await answer; assert.ifError(held.error); assert.equal(held.receipt.queued, true); assert.equal(held.pending, 1); assert.equal(held.writes, 0, stderr);
      const proc = providerId === 'claude' ? state.currentProc : runtime.rpc.proc;
      assert.equal(proc.spawnfile.toLowerCase(), process.execPath.toLowerCase());
      state.pendingBgTasks.set('task', 1); state.pendingFollowUpScheduled = 1;
      state.errorRetry = { pending: true }; state.watchdog.state.retrying = true;
      state.interaction = { id: 'pending', kind: 'question', title: 'Pending' };
      const closed = once(proc, 'close'); runtime.dispose(); state.runtime = undefined;
      assert.equal(registry.runtime(state), runtime, 'pending work resumes the same runtime and generation');
      runtime.dispose(); state.runtime = undefined;
      await pause(150); assert.equal(first.store.isActive(binding.owner), true); assert.equal(binding.evidence.isSealed(), false);
      state.pendingBgTasks.clear(); state.pendingFollowUpScheduled = 0;
      state.errorRetry = undefined; state.watchdog.state.retrying = false;
      await pause(150); assert.equal(first.store.isActive(binding.owner), true); assert.equal(binding.evidence.isSealed(), false);
      state.interaction = null;
      await closed;
      fs.unlinkSync(process.env.RUNTIME_FIXTURE_WRITES);
      let handed;
      for (let i = 0; i < 100; i++) {
        answer = once(backend, 'message'); backend.send({ handover: true });
        [handed] = await answer; assert.ifError(handed.error);
        if (!handed.pending && handed.writes === 1) break;
        await pause(30);
      }
      assert.equal(handed.pending, 0); assert.equal(handed.writes, 1, stderr);
      for (let i = 0; i < 100 && !fs.existsSync(process.env.RUNTIME_FIXTURE_WRITES); i++) await pause(30);
      const nativeWrites = fs.readFileSync(process.env.RUNTIME_FIXTURE_WRITES, 'utf8').trim().split('\n');
      assert.equal(nativeWrites.length, 1); assert.match(nativeWrites[0], /Inventory notice/);
      const evidenceDb = new (require('node:sqlite').DatabaseSync)(graph.file);
      const durableLaunch = evidenceDb.prepare('SELECT state FROM supervisor_durable_launch WHERE sessionId=? AND generation=?').get(id, binding.owner.generation);
      evidenceDb.close();
      assert.equal(durableLaunch?.state, 'complete');
      answer = once(backend, 'message'); backend.send({ abnormal: true });
      const [abnormal] = await answer; assert.ifError(abnormal.error);
      assert.equal(abnormal.active, true); assert.equal(abnormal.verified, false);
    } finally {
      runtime.dispose();
      if (backend && backend.exitCode === null && backend.signalCode === null) {
        const exited = once(backend, 'exit'); backend.send({ stop: true }); await exited;
      }
    }
    excluded = false;
  }
  excluded = true;
  const id = 'codex:replacement-source', company = 'replacement-company';
  const node = { id, company, providerId: 'codex', role: 'coordinator', workspace: dir, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 };
  graph.putNodes([node]); graph.registerSuper(company, id, 'codex', dir);
  const replaced = createSessionState(dir), events = [];
  replaced.sessionId = id; replaced.selection.providerId = 'codex'; replaced.sendLog = () => {}; replaced.broadcast = raw => events.push(JSON.parse(raw));
  replaced.resetStaleTimer = () => {}; replaced.watchdog = { state: {} };
  saveSession({ id, cwd: dir, title: 'Inventory', selection: replaced.selection, updatedAt: 1 });
  const original = registry.runtime(replaced), binding = first.binding(node);
  try {
    await original.send({ text: 'Replacement source' });
    for (let i = 0; i < 100 && !events.some(event => event.type === 'done'); i++) await pause(30);
    assert.ok(events.some(event => event.type === 'done'));
    const proc = original.rpc.proc, closed = once(proc, 'close');
    original.dispose();
    let replacementDisposed = false;
    replaced.sessionId = 'codex:replacement-destination';
    replaced.runtime = { active: false, dispose() { replacementDisposed = true; } };
    await closed;
    for (let i = 0; i < 100 && first.store.isActive(binding.owner); i++) await pause(30);
    assert.equal(first.store.isActive(binding.owner), false, 'settled replaced session retires automatically');
    assert.equal(replacementDisposed, false);
  } finally { original.dispose(); }
});
