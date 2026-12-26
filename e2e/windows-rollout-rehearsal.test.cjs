const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const { WebSocket } = require('ws');

test('private Windows package and host rehearsal', { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
  const repo = path.resolve(__dirname, '..'); fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'rollout-rehearsal-'));
  let safeToCleanup = true;
  t.after(() => { if (!safeToCleanup) return; const link = path.join(dir, 'stage', 'node_modules'); if (fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const stage = path.join(dir, 'stage'); fs.mkdirSync(stage);
  for (const name of ['src', 'webview', 'media']) fs.cpSync(path.join(repo, name), path.join(stage, name), { recursive: true });
  for (const name of ['package.json', 'tsconfig.json', '.vscodeignore']) fs.copyFileSync(path.join(repo, name), path.join(stage, name));
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(stage, 'node_modules'), 'junction');
  const privateEnv = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'local'), npm_config_cache: path.join(dir, 'npm-cache') };
  for (const key of Object.keys(privateEnv)) if (key.startsWith('ARGUS_') || key === 'NODE_OPTIONS') delete privateEnv[key];
  const publish = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', 'npm.cmd run vscode:prepublish'], { cwd: stage, env: privateEnv, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(publish.status, 0, publish.stderr || publish.stdout);
  const out = path.join(stage, 'out');
  assert.ok(fs.existsSync(path.join(out, 'backend/daemon.js')));
  assert.ok(fs.existsSync(path.join(out, 'frontend/extension.js')));
  assert.ok(fs.existsSync(path.join(stage, 'media/webview.js')));
  assert.ok(fs.existsSync(path.join(stage, 'media/argus-focus.exe')));
  assert.ok(fs.existsSync(path.join(out, 'backend/supervisorDurableEvidence.js')));
  assert.ok(fs.existsSync(path.join(out, 'backend/durableSupervisorEvidence.js')));
  const nativeArtifacts = [out, path.join(stage, 'media')].flatMap(folder => fs.readdirSync(folder, { recursive: true }).map(name => String(name)))
    .filter(name => /supervisor.*\.exe$/i.test(name));
  assert.deepEqual(nativeArtifacts, [], 'prepublish does not build a supervisor executable');
  if (process.env.ARGUS_ROLLOUT_NEGATIVE === '1') {
    const target = path.join(out, 'backend/superRuntimeOwnership.js'), original = fs.readFileSync(target, 'utf8');
    const changed = original.replace("process.platform !== 'win32' || !this.legacyFence(node.id)", "process.platform !== 'win32'");
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  const ignore = fs.readFileSync(path.join(stage, '.vscodeignore'), 'utf8');
  assert.match(ignore, /^src\/\*\*$/m); assert.match(ignore, /^!out\/\*\*$/m);
  fs.unlinkSync(path.join(stage, 'node_modules'));
  fs.mkdirSync(path.join(stage, 'node_modules'));
  for (const name of ['ws', 'koffi']) fs.cpSync(path.join(repo, 'node_modules', name), path.join(stage, 'node_modules', name), { recursive: true });
  privateEnv.REHEARSAL_PACKAGE_ROOT = stage;
  privateEnv.NODE_OPTIONS = `--require "${path.join(repo, 'e2e/fixtures/rollout-resolution-guard.cjs').replace(/\\/g, '/')}"`;
  const missing = spawnSync(process.execPath, ['-e', 'require("tsx")'], { cwd: stage, env: privateEnv, encoding: 'utf8', windowsHide: true });
  assert.notEqual(missing.status, 0); assert.match(missing.stderr, /dependency_outside_staged_package|MODULE_NOT_FOUND/);
  const helper = path.join(dir, 'test supervisor.exe'), launcher = path.join(dir, 'provider.exe');
  for (const [source, target] of [['src/backend/native/argus-supervisor.c', helper], ['e2e/fixtures/claude-supervisor-launcher.c', launcher]]) {
    const built = spawnSync('gcc', ['-O2', '-municode', path.join(repo, source), '-o', target], { encoding: 'utf8', windowsHide: true }); assert.equal(built.status, 0, built.stderr);
  }
  const claudeScript = path.join(dir, 'provider.cjs');
  fs.copyFileSync(path.join(repo, 'e2e/fixtures/claude-supervisor-provider.cjs'), claudeScript);
  fs.appendFileSync(claudeScript, '\nprocess.stdin.on("end",()=>process.exit(0));\n');
  const cmd = path.join(dir, 'provider fixture.cmd'); fs.writeFileSync(cmd, `@"${process.execPath}" "${claudeScript}" %*\r\n`);
  os.homedir = () => dir;
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { SuperInbox } = require(path.join(out, 'backend/superInbox'));
  const electron = path.join(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/Code.exe');
  assert.ok(fs.existsSync(electron), 'VS Code executable required to exercise Electron-as-Node');
  const ping = spawnSync(electron, ['-e', 'process.stdout.write(JSON.stringify({node:process.versions.node,electron:process.versions.electron,sqlite:!!require("node:sqlite").DatabaseSync}))'], { env: { ...privateEnv, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(ping.status, 0, ping.stderr); const version = JSON.parse(ping.stdout); assert.equal(version.sqlite, true);
  const vsce = spawnSync('where.exe', ['vsce.cmd'], { env: privateEnv, encoding: 'utf8', windowsHide: true });
  console.log(JSON.stringify({ prepublish: 'passed', observerCompiled: true, supervisorBuiltByPrepublish: false, electronNode: version.node,
    actualVsix: vsce.status === 0 ? 'not produced' : 'vsce command unavailable' }));
  const wait = async (fn, label, ms = 10000) => { const deadline = Date.now() + ms; while (!fn()) { assert.ok(Date.now() < deadline, label); await pause(25); } };
  for (const [host, executable] of [['node', process.execPath], ['electron', electron]]) for (const provider of ['claude', 'codex']) for (const fence of ['synthetic-true', 'unknown']) {
    if (process.env.ARGUS_ROLLOUT_NEGATIVE === '1' && (host !== 'node' || provider !== 'claude' || fence !== 'unknown')) continue;
    await t.test(`${host} ${provider} ${fence}`, { timeout: 20000 }, async () => {
    const home = path.join(dir, `${host}-${provider}-${fence}`); fs.mkdirSync(home);
    const file = path.join(home, 'graph.sqlite'), graph = new AgentGraph(file);
    const id = provider === 'claude' ? 'claude:11111111-1111-4111-8111-111111111111' : 'codex:inventory-rehearsal';
    const node = { id, company: 'inventory', providerId: provider, role: 'coordinator', workspace: home, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 };
    graph.putNodes([node]); graph.registerSuper('inventory', id, provider, home);
    const inbox = new SuperInbox(file);
    assert.ok(inbox.accept({ company: 'inventory', batchId: 'batch', items: [{ id: 'item' }] }, () => ({ sessionId: id, queued: true }), () => 'Pending inventory notice').receipt);
    const config = path.join(home, 'config.json'); fs.writeFileSync(config, JSON.stringify({ defaultProvider: provider, watchdogEnabled: false, errorRetryEnabled: false }));
    const env = { ...privateEnv, ELECTRON_RUN_AS_NODE: '1', HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'provider-home'),
      REHEARSAL_HOME: home, REHEARSAL_OUT: out, REHEARSAL_FENCE: fence, REHEARSAL_CLAUDE_CMD: cmd, REHEARSAL_PROVIDER: provider, REHEARSAL_SESSION: id,
      ARGUS_CONFIG: config, ARGUS_GRAPH_DB: file, ARGUS_AUTH_FILE: path.join(home, 'auth.json'), ARGUS_STATS_DB: path.join(home, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(home, 'access.sqlite'),
      ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', ARGUS_CLAUDE_SUPERVISOR: helper, ARGUS_CODEX_SUPERVISOR: helper, ARGUS_CODEX_BIN: launcher,
      CLAUDE_FIXTURE_NODE: process.execPath, CLAUDE_FIXTURE_SCRIPT: provider === 'claude' ? claudeScript : path.join(repo, 'e2e/fixtures/codex-durable-provider.cjs'),
      CLAUDE_FIXTURE_RESULT: path.join(home, 'result.json'), CLAUDE_FIXTURE_MARKER: 'inventory', DURABLE_PROVIDER_PROCESSES: path.join(home, 'processes.jsonl'),
      DURABLE_PROVIDER_WRITES: path.join(home, 'writes.jsonl'), DURABLE_EXIT_ON_EOF: '1' };
    const child = spawn(executable, [path.join(repo, 'e2e/fixtures/rollout-programmatic-host.cjs')], { cwd: stage, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    let errors = '', stdout = ''; child.stderr.on('data', chunk => { errors += chunk; }); child.stdout.on('data', chunk => { stdout += chunk; });
    let socket, ready;
    child.on('message', message => { ready = message; });
    try {
      await wait(() => !!ready || child.exitCode !== null || child.signalCode !== null, `host startup timed out: ${errors} ${stdout}`, 8000);
      assert.ok(ready, `host exited before ready: ${errors} ${stdout}`); assert.ifError(ready.error);
      const query = new URLSearchParams({ dir: home, nonce: ready.nonce, client: 'browser', session: id });
      socket = new WebSocket(`ws://127.0.0.1:${ready.port}/agent?${query}`);
      const frames = []; socket.on('message', data => frames.push(JSON.parse(String(data))));
      await once(socket, 'open'); socket.send(JSON.stringify({ type: 'send', text: 'Inspect inventory' }));
      if (fence === 'unknown') {
        await wait(() => frames.some(frame => frame.type === 'providerNotice' && /ownership_unavailable/.test(frame.message) || frame.type === 'done'), `missing refusal: ${JSON.stringify(frames)} ${errors}`);
        assert.ok(frames.some(frame => frame.type === 'providerNotice' && /ownership_unavailable/.test(frame.message)), 'unproven legacy exclusion must refuse the manual launch');
        assert.equal(fs.existsSync(env.CLAUDE_FIXTURE_RESULT), false); assert.equal(fs.existsSync(env.DURABLE_PROVIDER_WRITES), false);
      } else {
        await wait(() => frames.some(frame => frame.type === 'done'), `missing done: ${JSON.stringify(frames)} ${errors} ${stdout}`);
        const db = new DatabaseSync(file); const current = db.prepare('SELECT active FROM super_session_ownership WHERE sessionId=?').get(id);
        const records = db.prepare('SELECT state FROM supervisor_durable_launch WHERE sessionId=?').all(id); db.close();
        assert.equal(current.active, 1); assert.equal(records.length, 1); assert.equal(records[0].state, 'observing');
        if (provider === 'claude') assert.equal(JSON.parse(fs.readFileSync(env.CLAUDE_FIXTURE_RESULT, 'utf8')).input.message.content[0].text, 'Inspect inventory');
        else assert.equal(fs.readFileSync(env.DURABLE_PROVIDER_WRITES, 'utf8').trim().split(/\r?\n/).length, 1);
      }
      await pause(200); assert.equal(inbox.pending().length, 1, 'dispatch-off preserves the seeded notice');
      const receipt = await fetch(`http://127.0.0.1:${ready.port}/hub/super-notify`, { method: 'POST', headers: { 'x-argus-nonce': ready.nonce }, body: JSON.stringify({ company: 'inventory', batchId: 'other', items: [{ id: 'other', kind: 'mention', source: 'tracker', summary: 'Inventory', link: 'https://example.test/inventory', created: '2026-01-02T00:00:00Z' }] }) });
      assert.equal(receipt.status, 503, 'dispatch-off has no HTTP acceptance inbox');
    } finally {
      socket?.terminate();
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, 'exit');
        if (child.connected) child.send({ stop: true }); else child.kill();
        await Promise.race([ended, pause(3000)]);
        if (child.exitCode === null && child.signalCode === null) { child.kill(); await ended; }
      }
      const pids = [];
      if (fs.existsSync(env.CLAUDE_FIXTURE_RESULT)) {
        const result = JSON.parse(fs.readFileSync(env.CLAUDE_FIXTURE_RESULT, 'utf8')); pids.push(result.pid, result.leaf);
      }
      if (fs.existsSync(env.DURABLE_PROVIDER_PROCESSES)) {
        for (const line of fs.readFileSync(env.DURABLE_PROVIDER_PROCESSES, 'utf8').trim().split(/\r?\n/).filter(Boolean)) {
          const result = JSON.parse(line); pids.push(result.root, result.leaf);
        }
      }
      try { await wait(() => pids.every(pid => { try { process.kill(pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } }), 'synthetic provider tree did not exit', 5000); }
      catch (error) { safeToCleanup = false; throw error; }
    }
    });
  }
  for (const [host, executable] of (process.env.ARGUS_ROLLOUT_NEGATIVE === '1' ? [] : [['node', process.execPath], ['electron', electron]])) await t.test(`${host} compiled daemon entry point`, { timeout: 15000 }, async () => {
    const home = path.join(dir, `daemon-${host}`); fs.mkdirSync(home);
    const discovery = path.join(home, 'daemon.json'), config = path.join(home, 'config.json'); fs.writeFileSync(config, '{}');
    const env = { ...privateEnv, ELECTRON_RUN_AS_NODE: '1', HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'provider-home'),
      ARGUS_CONFIG: config, ARGUS_DAEMON_FILE: discovery, ARGUS_DAEMON_PORT: '0', ARGUS_GRAPH_DB: path.join(home, 'graph.sqlite'),
      ARGUS_AUTH_FILE: path.join(home, 'auth.json'), ARGUS_STATS_DB: path.join(home, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(home, 'access.sqlite'),
      ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0' };
    env.ARGUS_TEST_RUNTIME_HOME = home;
    const child = spawn(executable, ['--require', path.join(repo, 'e2e/fixtures/private-runtime-home.cjs'), path.join(out, 'backend/daemon.js')], { cwd: stage, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let errors = ''; child.stderr.on('data', chunk => { errors += chunk; }); child.stdout.resume();
    try {
      await wait(() => fs.existsSync(discovery) || child.exitCode !== null, `daemon startup timeout: ${errors}`);
      assert.ok(fs.existsSync(discovery), `daemon exited: ${errors}`);
      const info = JSON.parse(fs.readFileSync(discovery, 'utf8'));
      assert.equal(info.pid, child.pid); assert.ok(info.port > 0);
      const response = await fetch(`http://127.0.0.1:${info.port}/health`);
      assert.equal(response.status, 200); assert.equal((await response.json()).pid, child.pid);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    }
  });
});
