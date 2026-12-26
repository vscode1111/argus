const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { WebSocket } = require('ws');

test('opt-in supervised dispatch refuses while exclusion is unavailable', { timeout: 20000 }, async t => {
  const root = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'admission-review-'));
  require('./fixtures/runtime-home.cjs')(dir);
  const config = path.join(dir, 'settings.json');
  fs.writeFileSync(config, JSON.stringify({ defaultProvider: 'claude', watchdogEnabled: false, errorRetryEnabled: false }));
  Object.assign(process.env, {
    ARGUS_CONFIG: config, ARGUS_AUTH_FILE: path.join(dir, 'auth.json'), ARGUS_GRAPH_DB: path.join(dir, 'graph.sqlite'),
    ARGUS_STATS_DB: path.join(dir, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(dir, 'access.sqlite'),
    ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', CODEX_HOME: path.join(dir, 'provider-home'),
  });
  require('./fixtures/delivery-spawn.cjs');
  const { startServer } = require('../out/backend/index');
  const { listAgentStates, destroyChannel } = require('../out/backend/channel');
  const { agentGraphService } = require('../out/backend/agentGraphRequests');
  const { provider } = require('../out/backend/providers/registry');
  const { SuperRuntimeOwnership } = require('../out/backend/superRuntimeOwnership');
  const server = await startServer({
    port: 0, dispatchSuper: true,
    superRuntimeOwnership: process.env.ARGUS_ADMISSION_NEGATIVE === '1'
      ? undefined : new SuperRuntimeOwnership(agentGraphService().store, () => false),
  });
  let child;
  const sockets = [];
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.send({ stop: true });
      await new Promise(resolve => child.once('exit', resolve));
    }
    for (const socket of sockets) socket.terminate();
    server.close();
    for (const state of listAgentStates()) state.runtime?.dispose();
    destroyChannel(dir);
    agentGraphService().dispose();
    require('../out/backend/sessionStats').closeStatsDatabase();
    require('../out/backend/accessLog').closeAccessLog();
    // This script owns only its unique fixture; preserve it for review evidence.
  });
  const query = new URLSearchParams({ dir, nonce: server.nonce, client: 'browser' });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/agent?${query}`);
  sockets.push(ws);
  const frames = [];
  ws.on('message', data => frames.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const waitFor = async predicate => {
    const end = Date.now() + 6000;
    while (!predicate()) { assert.ok(Date.now() < end, 'private fixture expected event'); await pause(10); }
    return predicate();
  };
  ws.send(JSON.stringify({ type: 'send', text: 'Prepare inventory' }));
  const id = (await waitFor(() => frames.find(f => f.type === 'sessionId'))).id;
  await waitFor(() => frames.find(f => f.type === 'done'));
  const idle = listAgentStates().find(s => s.sessionId === id);
  assert.equal(idle.cliDone, true);
  const { store } = agentGraphService();
  store.putNodes([{ id, company: 'inventory', role: 'coordinator', providerId: 'claude', workspace: dir,
    title: 'Inventory coordinator', goal: 'inventory', createdAt: 1, updatedAt: 1 }]);
  const register = randomUUID();
  ws.send(JSON.stringify({ type: 'registerAgentSuper', company: 'inventory', requestId: register, agentToken: idle.agentScopeToken }));
  assert.equal((await waitFor(() => frames.find(f => f.requestId === register))).ok, true);
  const childSource = `
    require('./e2e/fixtures/runtime-home.cjs')(process.env.REVIEW_WORKSPACE);
    const { WebSocket } = require('ws');
    require('./e2e/fixtures/delivery-spawn.cjs');
    const target = process.env.REVIEW_TARGET;
    const dir = process.env.REVIEW_WORKSPACE;
    require('./out/backend/sessions').findWorkspaceForSession = id => id === target ? dir : undefined;
    const channels = require('./out/backend/channel');
    require('./out/backend/index').startServer({ port: 0 }).then(server => {
      const query = new URLSearchParams({ dir, nonce: server.nonce, client: 'browser', session: target });
      const socket = new WebSocket('ws://127.0.0.1:' + server.port + '/agent?' + query);
      let announced = false;
      socket.on('open', () => socket.send(JSON.stringify({ type: 'send', text: 'Hold inventory' })));
      const report = () => {
        const state = channels.listAgentStates().find(state => state.sessionId === target);
        return { held: !!state?.currentProc && !state.cliDone, id: state?.sessionId };
      };
      socket.on('message', () => {
        const state = channels.listAgentStates().find(state => state.sessionId === target);
        if (!announced && state?.currentProc && !state.cliDone) { announced = true; process.send({ active: report() }); }
      });
      process.on('message', message => {
        if (message.check) process.send({ checked: report() });
        if (message.stop) {
          socket.terminate();
          for (const state of channels.listAgentStates()) state.runtime?.dispose();
          channels.destroyChannel(dir); server.close();
          require('./out/backend/agentGraphRequests').agentGraphService().dispose();
          require('./out/backend/sessionStats').closeStatsDatabase();
          require('./out/backend/accessLog').closeAccessLog();
          setTimeout(() => process.exit(0), 50);
        }
      });
    });
  `;
  child = cp.spawn(process.execPath, ['-e', childSource], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, REVIEW_TARGET: id, REVIEW_WORKSPACE: dir },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  });
  let childError = '';
  child.stderr.on('data', data => { childError += String(data); });
  const messages = [];
  child.on('message', data => messages.push(data));
  await waitFor(() => messages.find(m => m.active?.held));
  await pause(100);
  frames.length = 0;
  const request = { company: 'inventory', batchId: 'shared-target-review', items: [{ id: 'inventory-report',
    kind: 'mention', source: 'tracker', summary: 'Inventory report is ready',
    link: 'https://example.test/inventory', created: '2026-01-02T12:00:00.000Z' }] };
  const response = await fetch(`http://127.0.0.1:${server.port}/hub/super-notify`, {
    method: 'POST', headers: { 'x-argus-nonce': server.nonce }, body: JSON.stringify(request),
  });
  assert.equal(response.status, 202);
  const receipt = await response.json();
  assert.equal(receipt.queued, true);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.ARGUS_GRAPH_DB, { readOnly: true });
  assert.equal(db.prepare('SELECT count(*) AS n FROM super_pending').get().n, 1);
  db.close();
  const replay = await fetch(`http://127.0.0.1:${server.port}/hub/super-notify`, {
    method: 'POST', headers: { 'x-argus-nonce': server.nonce }, body: JSON.stringify(request),
  });
  assert.equal(replay.status, 202);
  assert.deepEqual(await replay.json(), receipt);
  await pause(400);
  child.send({ check: true });
  const foreign = await waitFor(() => messages.find(m => m.checked));
  const native = (await provider('claude').load(id, dir)).filter(m => /hub:/.test(m.content));
  assert.equal(native.length, 0, 'no notice while the standalone writer is active');
  assert.equal(foreign.checked.held, true);
  assert.equal(foreign.checked.id, id);
  assert.equal(childError, '');
  const sourceHash = createHash('sha256').update(fs.readFileSync(path.resolve(__dirname, '../out/backend/agentDelivery.js'))).digest('hex');
  console.log(JSON.stringify({ fixture: dir, receiptQueued: receipt.queued, daemonNativeWrites: native.length,
    standaloneStillActive: foreign.checked.held, sameSession: foreign.checked.id === id, sourceHash }));
});
