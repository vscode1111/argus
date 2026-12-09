const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');

test('Claude launches through the configured supervisor on normal and protected routes', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const root = path.resolve(__dirname, '../tmp'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'claude supervisor-'));
  const oldEnv = { ...process.env }, originalExec = cp.execFileSync;
  t.after(() => { cp.execFileSync = originalExec; for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const helper = path.join(dir, 'supervisor.exe'), launcher = path.join(dir, 'route.exe');
  for (const [source, target] of [['../src/backend/native/argus-supervisor.c', helper], ['fixtures/claude-supervisor-launcher.c', launcher]]) {
    const built = cp.spawnSync('gcc', ['-O2', '-municode', path.resolve(__dirname, source), '-o', target], { encoding: 'utf8', windowsHide: true });
    assert.equal(built.status, 0, built.stderr);
  }
  const fixture = path.resolve(__dirname, 'fixtures/claude-supervisor-provider.cjs');
  const cmd = path.join(dir, 'claude fixture.cmd');
  fs.writeFileSync(cmd, `@"${process.execPath}" "${fixture}" %*\r\n`);
  cp.execFileSync = (binary, args, options) => binary === 'where' ? cmd + '\r\n' : originalExec(binary, args, options);
  Object.assign(process.env, { ARGUS_CONFIG: path.join(dir, 'config.json'), ARGUS_CLAUDE_SUPERVISOR: helper,
    ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', CLAUDE_FIXTURE_NODE: process.execPath, CLAUDE_FIXTURE_SCRIPT: fixture,
    CLAUDE_FIXTURE_RESULT: path.join(dir, 'result.json'), CLAUDE_FIXTURE_MARKER: 'inventory', ARGUS_DEDICATED_LAUNCHER: launcher,
    ARGUS_DEDICATED_PROXY: 'http://192.0.2.1:1234' }); // leak-check: allow
  delete process.env.ARGUS_VPN_PROFILES;
  const out = process.env.ARGUS_TEST_OUT || path.join(dir, 'out');
  if (!process.env.ARGUS_TEST_OUT) {
    const compiled = cp.spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  }
  const { createSessionState } = require(path.join(out, 'backend/sessionState'));
  const { handleSend } = require(path.join(out, 'backend/providers/claudeExecution'));
  const { killProc } = require(path.join(out, 'backend/cli'));
  const { windowsBatchCommand } = require(path.join(out, 'backend/providers/windowsBatchCommand'));
  assert.throws(() => windowsBatchCommand('fixture.cmd', ['first\nsecond']), /line breaks/);
  for (const mode of ['normal', 'dedicated']) {
    fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: mode }));
    const state = createSessionState(dir), events = [];
    state.sendLog = () => {}; state.broadcast = raw => events.push(JSON.parse(raw)); state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
    const prompt = 'Inventory "north" 50% ! priority \\folder\\';
    if (mode === 'normal') state.selection.appendSystemPrompt = prompt;
    handleSend(state, { text: 'Inspect inventory' });
    try {
      assert.equal(state.currentProc?.spawnfile.toLowerCase(), helper.toLowerCase());
      for (let i = 0; i < 100 && !fs.existsSync(process.env.CLAUDE_FIXTURE_RESULT); i++) await pause(50);
      const result = JSON.parse(fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8'));
      assert.equal(result.cwd.toLowerCase(), dir.toLowerCase()); assert.equal(result.marker, 'inventory');
      assert.equal(result.input.message.content[0].text, 'Inspect inventory');
      assert.ok(result.argv.includes('--input-format'));
      if (mode === 'normal') assert.equal(result.argv[result.argv.indexOf('--append-system-prompt') + 1], prompt);
      if (mode === 'dedicated') { assert.deepEqual(result.argv.slice(0, 3), ['run', 'claude', '--']); assert.equal(result.proxy, process.env.ARGUS_DEDICATED_PROXY); }
      for (let i = 0; i < 100 && !events.some(event => event.type === 'done'); i++) await pause(50);
      assert.ok(events.some(event => event.type === 'done'));
      assert.match(state.stderrOutput, /fixture diagnostic/);
      fs.unlinkSync(process.env.CLAUDE_FIXTURE_RESULT);
    } finally { if (state.currentProc) killProc(state.currentProc); }
  }
  delete process.env.ARGUS_CLAUDE_SUPERVISOR;
  for (const mode of ['normal', 'dedicated']) {
    fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: mode }));
    const baseline = createSessionState(dir);
    baseline.sendLog = () => {}; baseline.broadcast = () => {}; baseline.resetStaleTimer = () => {}; baseline.watchdog = { state: {} };
    handleSend(baseline, { text: 'Inspect inventory' });
    try {
      assert.equal(path.basename(baseline.currentProc.spawnfile).toLowerCase(), mode === 'normal' ? 'cmd.exe' : 'route.exe');
      for (let i = 0; i < 100 && !fs.existsSync(process.env.CLAUDE_FIXTURE_RESULT); i++) await pause(50);
      assert.ok(fs.existsSync(process.env.CLAUDE_FIXTURE_RESULT));
      fs.unlinkSync(process.env.CLAUDE_FIXTURE_RESULT);
    } finally { if (baseline.currentProc) killProc(baseline.currentProc); }
  }
  process.env.ARGUS_CLAUDE_SUPERVISOR = path.join(dir, 'missing.exe');
  const unavailable = createSessionState(dir), errors = [];
  unavailable.sendLog = () => {}; unavailable.broadcast = raw => errors.push(JSON.parse(raw)); unavailable.resetStaleTimer = () => {}; unavailable.watchdog = { state: {} };
  handleSend(unavailable, { text: 'Inspect inventory' });
  assert.equal(unavailable.currentProc, undefined);
  assert.ok(errors.some(event => event.type === 'error' && /supervisor is unavailable/.test(event.text)));
  process.env.ARGUS_CLAUDE_SUPERVISOR = helper;
  const backendSource = `
    const cp = require('node:child_process'); const original = cp.execFileSync;
    cp.execFileSync = (binary, args, options) => binary === 'where' ? process.env.CLAUDE_FIXTURE_CMD + '\\r\\n' : original(binary, args, options);
    const { createSessionState } = require(process.env.CLAUDE_FIXTURE_OUT + '/backend/sessionState');
    const { handleSend } = require(process.env.CLAUDE_FIXTURE_OUT + '/backend/providers/claudeExecution');
    const state = createSessionState(process.env.CLAUDE_FIXTURE_DIR);
    state.sendLog = () => {}; state.broadcast = () => {}; state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
    handleSend(state, { text: 'Inspect inventory' });
    process.send({ supervisor: state.currentProc.pid });
    setInterval(() => {}, 1000);
  `;
  for (const mode of ['normal', 'dedicated']) {
    fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: mode }));
    const backend = cp.spawn(process.execPath, ['-e', backendSource], { cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, CLAUDE_FIXTURE_CMD: cmd, CLAUDE_FIXTURE_DIR: dir, CLAUDE_FIXTURE_OUT: out }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    let fixturePids = [];
    try {
      for (let i = 0; i < 100 && !fs.existsSync(process.env.CLAUDE_FIXTURE_RESULT); i++) await pause(50);
      const result = JSON.parse(fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8'));
      fixturePids = [result.pid, result.leaf];
      const exited = new Promise(resolve => backend.once('exit', resolve)); backend.kill(); await exited;
      const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
      for (let i = 0; i < 100 && (alive(result.pid) || alive(result.leaf)); i++) await pause(50);
      assert.equal(alive(result.pid), false, `${mode} provider remains`);
      assert.equal(alive(result.leaf), false, `${mode} descendant remains`);
      fixturePids = [];
      fs.unlinkSync(process.env.CLAUDE_FIXTURE_RESULT);
    } finally {
      if (backend.exitCode === null && backend.signalCode === null) backend.kill();
      for (const pid of fixturePids) { try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    }
  }
});

test('explicitly empty supervisor refuses an existing reusable unsupervised process', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const root = path.resolve(__dirname, '../tmp'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'claude-reuse-'));
  const oldEnv = { ...process.env }, originalExec = cp.execFileSync;
  t.after(() => { cp.execFileSync = originalExec; for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const fixture = path.resolve(__dirname, 'fixtures/claude-supervisor-provider.cjs');
  const cmd = path.join(dir, 'fixture.cmd');
  fs.writeFileSync(cmd, `@"${process.execPath}" "${fixture}" %*\r\n`);
  cp.execFileSync = (binary, args, options) => binary === 'where' ? cmd + '\r\n' : originalExec(binary, args, options);
  Object.assign(process.env, { ARGUS_CONFIG: path.join(dir, 'config.json'), ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0',
    CLAUDE_FIXTURE_RESULT: path.join(dir, 'result.json'), CLAUDE_FIXTURE_MARKER: 'inventory' });
  delete process.env.ARGUS_CLAUDE_SUPERVISOR; delete process.env.ARGUS_VPN_PROFILES;
  fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));
  const out = process.env.ARGUS_TEST_OUT || path.join(dir, 'out');
  if (!process.env.ARGUS_TEST_OUT) {
    const compiled = cp.spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  }
  const { createSessionState } = require(path.join(out, 'backend/sessionState'));
  const { handleSend } = require(path.join(out, 'backend/providers/claudeExecution'));
  const { killProc } = require(path.join(out, 'backend/cli'));
  const state = createSessionState(dir), events = [];
  state.sendLog = () => {}; state.broadcast = raw => events.push(JSON.parse(raw)); state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
  handleSend(state, { text: 'First input' });
  try {
    for (let i = 0; i < 100 && !events.some(event => event.type === 'done'); i++) await pause(50);
    assert.ok(events.some(event => event.type === 'done'));
    assert.ok(state.currentProc?.stdin?.writable);
    const previous = fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8');
    events.length = 0;
    process.env.ARGUS_CLAUDE_SUPERVISOR = '';
    handleSend(state, { text: 'Must be refused' });
    await pause(200);
    assert.ok(events.some(event => event.type === 'error' && /supervisor is unavailable/.test(event.text)));
    assert.equal(fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8'), previous);
    events.length = 0;
    state.cliDone = false;
    handleSend(state, { text: 'Must not inject' });
    await pause(100);
    assert.ok(events.some(event => event.type === 'error' && /supervisor is unavailable/.test(event.text)));
    assert.equal(events.some(event => event.type === 'user_inject'), false);
    assert.equal(fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8'), previous);
  } finally { if (state.currentProc) killProc(state.currentProc); }
});
