const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { WebSocket } = require('ws');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function privateQuestionServer(options = {}) {
  const root = path.resolve(__dirname, '../..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-wire-'));
  const discovery = path.join(dir, 'daemon.json'), config = path.join(dir, 'settings.json');
  fs.writeFileSync(config, JSON.stringify({ defaultProvider: 'claude', watchdogEnabled: false, errorRetryEnabled: false,
    ...(options.pilot && { hubInterlock: true }), ...options.settings,
    ...(options.shadow && !options.shadow.off && { hubShadow: true }) }));
  const env = { ...process.env, ARGUS_CONFIG: config, ARGUS_AUTH_FILE: path.join(dir, 'auth.json'),
    ARGUS_STATS_FILE: path.join(dir, 'stats.jsonl'), ARGUS_STATS_DB: path.join(dir, 'stats.sqlite'), ARGUS_GRAPH_DB: options.graphFile || path.join(dir, 'graph.sqlite'), ARGUS_TEST_RUNTIME_HOME: dir,
    ARGUS_DAEMON_FILE: discovery, ARGUS_ORCHESTRATOR_RUNS: path.join(dir, 'runs'), ARGUS_ENTRY_GRACE_MS: String(options.entryGraceMs ?? 100) };
  env.ARGUS_TEST_DETACHED_OWNER = options.detachedOwner ? '1' : '0';
  if (options.pilotOwnerKey) env.ARGUS_S3A_OWNER_KEY = options.pilotOwnerKey;
  else delete env.ARGUS_S3A_OWNER_KEY;
  if (options.pilot) env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'interlock.sqlite');
  else delete env.ARGUS_HUB_INTERLOCK_DB;
  if (options.shadow) {
    env.ARGUS_HUB_DATA = options.shadow.data || path.join(dir, 'absent-hub');
    env.ARGUS_HUB_SHADOW_DB = path.join(dir, 'shadow.sqlite');
    env.ARGUS_TEST_SHADOW_KEY = options.shadow.key.toString('hex');
    env.ARGUS_TEST_SHADOW_FAULT = options.shadow.fault || '';
  }
  env.ARGUS_MANAGED_APPROVALS = options.managedApprovals ? '1' : '0';
  if (options.approvalCommand) env.ARGUS_TEST_APPROVAL_COMMAND = options.approvalCommand;
  else delete env.ARGUS_TEST_APPROVAL_COMMAND;
  env.ARGUS_TEST_EXCLUSIVE = (options.exclusive ?? options.detachedOwner) ? '1' : '0';
  for (const [key, value] of Object.entries(options.queueLimits || {})) env['ARGUS_IDLE_' + key] = String(value);
  if (options.controllerScript) env.ARGUS_TEST_CONTROLLER = options.controllerScript;
  if (options.modelCatalog) env.ARGUS_TEST_MODEL_CATALOG = JSON.stringify(options.modelCatalog);
  if (options.answerDelayMs !== undefined) env.ARGUS_TEST_ANSWER_DELAY_MS = String(options.answerDelayMs);
  if (options.captureIdentity) env.ARGUS_TEST_CAPTURE_IDENTITY = '1';
  for (const key of Object.keys(env)) if (/^(CODEX_|CLAUDE|ANTHROPIC_|VSCODE_|ARGUS_AGENT_(?:SCOPE_)?TOKEN$|ARGUS_DAEMON_PORT$)/.test(key)) delete env[key];
  const preload = options.serverPreload || process.env.ARGUS_TEST_SERVER_PRELOAD;
  if (options.daemon) Object.assign(env, { ARGUS_DAEMON_PORT: '0', ARGUS_TRANSFER_EXCLUSIVE: '1',
    ARGUS_DETACHED_OWNER: '1', ARGUS_MODEL_REFRESH: '0', ARGUS_USAGE_POLL: '0' });
  let restartPreload;
  const launch = () => spawn(process.execPath, ['--require', path.join(__dirname, 'private-runtime-home.cjs'), ...(preload ? ['--require', preload] : []), '--require', options.providerPreload || path.join(__dirname, 'question-spawn.cjs'),
    ...(restartPreload ? ['--require', restartPreload] : []),
    ...(options.daemon ? [path.join(root, 'out/backend/daemon.js')] : [path.join(__dirname, 'identity-server.cjs'), discovery])], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let server = launch();
  const spawns = [], sockets = []; server.on('message', message => spawns.push(message));
  const alive = () => { try { process.kill(server.pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
  async function stop() {
    for (const socket of sockets.splice(0)) socket.terminate();
    if (server.exitCode === null && server.signalCode === null && alive()) {
      try {
        if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(server.pid)], { windowsHide: true, stdio: 'ignore' });
        else server.kill();
      } catch (error) { if (alive()) throw error; }
    }
    const end = Date.now() + 3000;
    while (alive() && Date.now() < end) await sleep(10);
    assert.equal(alive(), false, 'owned private server exited');
    await sleep(100);
  }
  async function close() {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  async function ready() {
    const until = Date.now() + 5000;
    while (!fs.existsSync(discovery)) {
      const refusal = spawns.find(frame => frame.type === 'startupRefusal');
      if (refusal) throw Error(refusal.reason);
      assert.ok(Date.now() < until && server.exitCode === null, 'private server started'); await sleep(10); }
    const info = JSON.parse(fs.readFileSync(discovery, 'utf8'));
    const health = await (await fetch(`http://127.0.0.1:${info.port}/health`)).json();
    assert.equal(health.pid, server.pid); assert.equal(health.configPath.toLowerCase(), config.toLowerCase());
    assert.ok(info.port > 0); assert.equal(info.pid, server.pid);
    return info;
  }
  try {
    const info = await ready();
    async function restart(changes = {}) {
      await stop();
      restartPreload = changes.preload ?? restartPreload;
      Object.assign(env, changes.env);
      if (changes.detachedOwner !== undefined) env.ARGUS_TEST_DETACHED_OWNER = changes.detachedOwner ? '1' : '0';
      if (changes.exclusive !== undefined) env.ARGUS_TEST_EXCLUSIVE = changes.exclusive ? '1' : '0';
      if (fs.existsSync(discovery)) fs.unlinkSync(discovery);
      spawns.length = 0;
      server = launch();
      server.on('message', message => spawns.push(message));
      Object.assign(info, await ready());
    }
    async function connect(workspace = dir, sessionId, panel) {
      assert.ok(path.resolve(workspace) === dir || path.resolve(workspace).startsWith(dir + path.sep));
      fs.mkdirSync(workspace, { recursive: true });
      const query = new URLSearchParams({ dir: workspace, nonce: info.nonce, client: 'browser' });
      if (sessionId) query.set('session', sessionId);
      if (panel) query.set('panel', panel);
      const ws = new WebSocket(`ws://127.0.0.1:${info.port}/agent?${query}`, { headers: { Origin: `http://127.0.0.1:${info.port}` } });
      sockets.push(ws); const frames = []; ws.on('message', value => frames.push(JSON.parse(String(value))));
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      const wait = async (predicate, timeout = 3000) => {
        const end = Date.now() + timeout;
        while (!frames.some(predicate)) { assert.ok(Date.now() < end, 'expected private wire frame'); await sleep(5); }
        return frames.find(predicate);
      };
      return { ws, frames, wait, send: value => ws.send(JSON.stringify(value)) };
    }
    function verifySpawn() {
      const execution = spawns.find(s => s.hasIdentity); assert.ok(execution, 'real fake child spawned');
      assert.equal(execution.serverModule, path.join(root, 'out/backend/index.js')); assert.equal(execution.moduleLoaded, true);
      assert.equal(execution.serverHash, createHash('sha256').update(fs.readFileSync(execution.serverModule)).digest('hex'));
      assert.equal(execution.daemonPort, String(info.port));
    }
    return { info, dir, config, connect, close, stop, restart, verifySpawn, spawns };
  } catch (error) { await close(); throw error; }
}
module.exports = { privateQuestionServer };
