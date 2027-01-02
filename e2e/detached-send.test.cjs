const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createHash, randomUUID, randomBytes } = require('node:crypto');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { homedir } = require('node:os');
const { privateQuestionServer } = require('./fixtures/private-question-server.cjs');
const { WebSocket } = require('ws');

async function fixture(t, detachedOwner = true, queueLimits, managedApprovals = false, parentProviderId = 'claude', shadow, pilot, pilotOwnerKey, company, daemon = false, settings) {
  const server = await privateQuestionServer({
    providerPreload: path.join(__dirname, 'fixtures/delivery-spawn.cjs'),
    serverPreload: path.join(__dirname, shadow ? 'fixtures/detached-shadow.cjs' : 'fixtures/detached-rpc.cjs'),
    shadow,
    pilot,
    pilotOwnerKey,
    captureIdentity: true,
    detachedOwner,
    daemon,
    settings,
    managedApprovals,
    queueLimits,
    entryGraceMs: 30000,
  });
  t.after(() => server.close());
  const parent = await server.connect();
  if (parentProviderId === 'codex') {
    parent.send({ type: 'configureSession', providerId: 'codex', model: 'inventory-model', effort: 'low' });
    await parent.wait(frame => frame.type === 'sessionConfigured');
  }
  parent.send({ type: 'send', text: 'Prepare inventory', ...(pilot && parentProviderId === 'claude' && { mode: 'edit' }) });
  const owner = (await parent.wait(f => f.type === 'sessionId')).id;
  await parent.wait(f => f.type === 'done');
  const token = server.spawns.find(f => f.type === 'identity' && f.id === owner).agentToken;
  const client = await server.connect();
  async function request(socket, message) {
    const requestId = randomUUID();
    const frame = { ...message, requestId };
    if (frame.type === 'getDetachedReceipt') {
      for (const field of ['expectedStoreId', 'expectedRevision', 'expectedMode', 'observedGrants']) delete frame[field];
    }
    socket.send(frame);
    return socket.wait(f => f.requestId === requestId);
  }
  const doc = { version: 1, goal: { title: 'Inventory', status: 'active', profile: 'normal',
    profileRevision: 1, createdAt: 1, updatedAt: 1 }, workers: {}, reviewCycles: [] };
  const scope = { company: company ?? (shadow ? 'scub111g' : 'inventory'), goal: 'stock' };
  const worker = { role: 'work', workspace: server.dir, providerId: 'codex', model: 'inventory-model',
    effort: 'low', mode: 'edit', title: 'Stock', profile: 'normal', sessionId: null };
  async function registerWorker(socket, bindingScope, key = 'worker', specification = worker, revision = 0, parentId = owner) {
    if (!revision) assert.equal((await request(socket, { type: 'updateAgentScope', ...bindingScope, expectedRevision: 0, data: doc })).ok, true);
    assert.equal((await request(socket, { type: 'reserveAgentTurn', ...bindingScope, key, fresh: true, worker: specification })).ok, true);
    await request(socket, { type: 'configureSession', providerId: 'codex', model: specification.model, effort: specification.effort });
    assert.equal((await request(socket, { type: 'linkAgents', ...bindingScope, key, child: null,
      parent: parentId, parentProviderId, expectedRevision: revision || 1, worker: specification })).pending, true);
    socket.send({ type: 'send', text: 'Prepare inventory', ...(pilot && { mode: specification.mode }) });
    const id = (await socket.wait(f => f.type === 'agentRegistration' && f.ok, daemon ? 8000 : undefined)).sessionId;
    await socket.wait(f => f.type === 'done');
    return id;
  }
  const id = await registerWorker(client, scope);
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const operation = { ...scope, key: 'worker', sessionId: id, operationId: randomUUID(), agentToken: token,
    expectedStoreId: snapshot.storeId, expectedRevision: snapshot.scopes.find(s => s.goal === scope.goal).revision,
    expectedMode: worker.mode, observedGrants: snapshot.edges.filter(e => e.to === id).map(e => e.grantId) };
  return { server, parent, client, request, operation, owner, registerWorker, worker };
}

for (const [fault, damage] of [
  ['empty settings', () => ''],
  ['trailing comma', raw => raw.replace(/}$/, ',}')],
  ['absent switch', raw => { const config = JSON.parse(raw); delete config.hubInterlock; return JSON.stringify(config); }],
  ['recreated store', raw => { const config = JSON.parse(raw); delete config.hubInterlock; return JSON.stringify(config); }],
]) {
  test(`SP-F1 daemon refuses a managed detached send after restart with ${fault}`, async t => {
    const { server, operation, request, owner } = await fixture(t, true, undefined, false, 'claude', undefined,
      false, undefined, 'scub111g', true);
    const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
    const file = path.join(server.dir, 'hub-interlock.sqlite');
    let store = new HubInterlockStore(file);
    store.recordFirst(operation.sessionId, 'plain');
    store.beginTransition(operation.sessionId, 'adopt', 'inventory-adopt', operation.company);
    store.resolveTransition(operation.sessionId, 'inventory-adopt', 'commit', {
      bindingGeneration: 1,
      mode: operation.expectedMode,
      selection: { providerId: 'codex', model: 'inventory-model', effort: 'low', thinking: true },
    });
    store.setCompanyMode(operation.company, 'hub', 1);
    if (fault === 'recreated store') {
      fs.unlinkSync(file);
      store = new HubInterlockStore(file);
      assert.equal(store.companyMode(operation.company).mode, 'frozen');
    }
    const raw = JSON.stringify({ ...JSON.parse(fs.readFileSync(server.config, 'utf8')), hubInterlock: true });
    fs.writeFileSync(server.config, raw);
    const damaged = damage(raw);
    fs.writeFileSync(server.config, damaged);

    // Restore only the already-proven caller across the process boundary.
    const preload = path.join(server.dir, 'fixture-caller.cjs');
    fs.writeFileSync(preload, `
      const channel = require(${JSON.stringify(require.resolve('../out/backend/channel'))});
      const caller = ${JSON.stringify({ sessionId: owner, workspaceDir: server.dir, selection: { providerId: 'claude' } })};
      const find = channel.findAgentState;
      channel.findAgentState = token => token === process.env.ARGUS_TEST_RESTORED_TOKEN ? caller : find(token);
    `);
    fs.writeFileSync(marker(server, 'count-attempts'), '');
    await server.restart({ preload, env: { ARGUS_TEST_RESTORED_TOKEN: operation.agentToken } });
    const socket = await server.connect();
    const reply = await request(socket, { type: 'sendDetached', ...operation, text: 'Review the inventory' });
    const preserveDamaged = fault === 'empty settings' || fault === 'trailing comma';
    assert.deepEqual({
      refused: !reply.ok,
      attempts: fs.existsSync(marker(server, 'attempts')),
      journalUnits: store.usedUnits(),
      ...(preserveDamaged && { settings: fs.readFileSync(server.config, 'utf8') }),
    }, {
      refused: true, attempts: false, journalUnits: 0,
      ...(preserveDamaged && { settings: damaged }),
    });
    if (fault === 'trailing comma') assert.match(fs.readFileSync(server.config, 'utf8'), /"hubInterlock":true/);
  });
}

const pilotBuild = {
  skip: !process.env.HUB_S3A_BUILD_DIR && 'Set HUB_S3A_BUILD_DIR to a verified S3a Hub build',
};

test('SP-S7.1b detached send refuses an ordinary projected super as pilot parent', async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 's71b-detached-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { AgentGraph } = require('../out/backend/agentGraph');
  const { detachedCommand } = require('../out/backend/detachedSend');
  const detachedOwner = require('../out/backend/detachedOwner');
  const hub = require('../out/backend/hubInterlock');
  const channel = require('../out/backend/channel');
  const graph = new AgentGraph(path.join(dir, 'graph.sqlite'));
  const company = 'scub111g', goal = 'stock', key = 'work';
  const node = (id, role) => ({ id, role, company, goal, providerId: 'codex', workspace: dir, title: role, createdAt: 1, updatedAt: 1 });
  const pilot = node('codex:pilot-super', 'orchestrator');
  const ordinary = node('codex:ordinary-super', 'orchestrator');
  const child = node('codex:stock-worker', 'work');
  graph.putNodes([pilot, ordinary, child]);
  graph.registerSuper(company, pilot.id, pilot.providerId, dir);
  graph.registerSuper(company, ordinary.id, ordinary.providerId, dir, undefined, () => true);
  graph.updateScope(company, goal, { version: 1,
    goal: { title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
    reviewCycles: [], workers: { [key]: { sessionId: child.id, role: child.role, providerId: child.providerId, workspace: dir,
      title: 'Stock worker', profile: 'normal', model: 'inventory-model', effort: 'low', mode: 'edit' } } }, 0);
  t.mock.method(detachedOwner, 'ownsDetachedStore', file => file === graph.file);
  graph.link(pilot.id, child.id, 'delegates');
  graph.link(ordinary.id, child.id, 'delegates');
  const before = graph.snapshot();

  // Exercise the parent gate with the ordinary role projected even on the pre-S7.1b test build.
  const identitySnapshot = graph.identitySnapshot.bind(graph);
  t.mock.method(graph, 'identitySnapshot', (resolve, projectSuper) =>
    identitySnapshot((snapshot, archived, ...evidence) => {
      if (projectSuper) snapshot.nodes.find(candidate => candidate.id === ordinary.id).role = 'super';
      return resolve(snapshot, archived, ...evidence);
    }, projectSuper));
  t.mock.method(hub, 'hubInterlockActive', () => true);
  t.mock.method(hub, 'hubInterlock', () => ({ store: { companyMode: () => ({ mode: 'hub' }) } }));
  const callers = new Map([pilot, ordinary].map(candidate => [candidate.id,
    { sessionId: candidate.id, workspaceDir: dir, selection: { providerId: 'codex' } }]));
  t.mock.method(channel, 'findAgentState', token => callers.get(token));
  t.mock.method(detachedOwner, 'detachedReceipts', () => ({}));
  // Stop before the adapter so its own supervisor check cannot mask the graph gate.
  const adapter = t.mock.method(hub, 'hubPilotService', () => { throw Error('pilot_adapter_entry'); });
  const send = parent => detachedCommand(graph, { type: 'sendDetached', company, goal, key, sessionId: child.id,
    agentToken: parent.id, text: 'Check stock' }, () => assert.fail('must not open a native session'), () => false);
  await assert.rejects(send(ordinary), { message: 'agent_forbidden' });
  assert.equal(adapter.mock.callCount(), 0);
  await assert.rejects(send(pilot), { message: 'pilot_adapter_entry' });
  assert.equal(adapter.mock.callCount(), 1);
  assert.deepEqual(graph.snapshot(), before);
});

async function pilotFixture(t, options = {}) {
  const build = path.resolve(process.env.HUB_S3A_BUILD_DIR);
  const out = path.resolve(__dirname, '../out');
  const { Ledger } = require(path.join(build, 'ledger.js'));
  const { startDaemon } = require(path.join(build, 'daemon.js'));
  const { readArgusGraph } = require(path.join(build, 'argus-graph.js'));
  const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 's3a-disposable-hub-'));
  let daemon;
  t.after(async () => { await daemon?.close(); fs.rmSync(data, { recursive: true, force: true }); });
  const key = randomBytes(32);
  const provider = options.provider ?? 'codex';
  const setup = await fixture(t, true, undefined, false, provider, { key, data }, true, options.pilotOwnerKey, undefined, options.daemon, options.settings);
  const { server, owner, operation, request, parent, registerWorker, worker } = setup;
  const { company, goal } = operation;
  const scopeToken = server.spawns.find(f => f.type === 'identity' && f.id === owner).scopeToken;
  assert.equal((await request(parent, { type: 'registerAgentSuper', company, agentToken: scopeToken })).ok, true);
  const review = await server.connect();
  if (!options.workOnly) await registerWorker(review, { company, goal }, 'review', { ...worker, role: 'review', mode: 'plan' }, operation.expectedRevision);
  const file = path.join(data, 'pilot-ledger.sqlite');
  new Ledger(file, false, { create: true }).close();
  const args = { data, ledgerPath: file, port: 0, registry: () => [company], keys: async () => key,
    commands: require(path.join(build, 'hub-commands.js')).hubCommands };
  daemon = await startDaemon(args);
  const confirmation = { quote: 'Use the isolated pilot inventory team.', quoteDate: '2026-12-18' };
  const orchestration = daemon.ledger.orchestration;
  const graph = readArgusGraph(path.join(server.dir, 'graph.sqlite'));
  const { selection } = await request(parent, { type: 'getSessionControl' });
  orchestration.teams.registerSuper(company, { sessionId: owner, provider, workspace: server.dir, mode: 'edit',
    model: selection.model, effort: selection.effort, thinking: selection.thinking }, confirmation, graph);
  const obligation = daemon.ledger.addObligation({ company, text: 'Inventory' }).id;
  assert.equal(daemon.ledger.linkObligationGoal({ id: obligation, company, goal }), true);
  orchestration.teams.confirmTeam(company, { obligationId: obligation, goal }, confirmation, graph);
  for (const workerKey of options.workOnly ? ['worker'] : ['worker', 'review']) {
    orchestration.teams.importBinding(company, { obligationId: obligation, workerKey }, confirmation, graph);
  }
  orchestration.setMode(company, 'shadow', confirmation);
  if (!options.pilotOwnerKey) orchestration.setMode(company, 'pilot', confirmation);
  const projection = orchestration.teams.projection(company);
  const store = new HubInterlockStore(path.join(server.dir, 'interlock.sqlite'));
  function adopt(binding) {
    const id = binding.sessionId;
    store.recordFirst(id, 'plain');
    store.beginTransition(id, 'adopt', `adopt:${id}`, company);
    store.resolveTransition(id, `adopt:${id}`, 'commit', { bindingGeneration: binding.bindingGeneration,
      selection: binding.selection, mode: binding.mode, node: binding.node });
  }
  if (!options.pilotOwnerKey) {
    for (const binding of [projection.super, ...projection.teams[0].bindings]) adopt(binding);
    store.setCompanyMode(company, 'hub', 1);
  }
  const controller = process.env.ARGUS_TEST_CONTROLLER || path.join(homedir(), '.agents', 'skills', 'orchestrate', 'scripts', 'control.js');
  const controllerEnv = { ...process.env, ARGUS_AGENT_TOKEN: operation.agentToken,
    ARGUS_DAEMON_FILE: path.join(server.dir, 'daemon.json'), ARGUS_ORCHESTRATOR_RUNS: path.join(server.dir, 'runs'),
    ARGUS_PROJECTS_ROOT: server.dir };
  const runController = (cli, env = controllerEnv) => promisify(execFile)(process.execPath,
    [controller, ...cli], { cwd: server.dir, env, windowsHide: true, timeout: 10000 });
  const control = async (action, workerKey, id, text = 'Check the pilot inventory') => {
    try {
      const { stdout } = await runController([action, '--company', company, '--goal', goal, '--key', workerKey, '--operation-id', id,
        ...(action === 'send' ? ['--detach', '--text', text] : [])]);
      return { exit: 0, receipt: JSON.parse(stdout) };
    } catch (error) { return { exit: error.code, receipt: error.stdout?.trim() ? JSON.parse(error.stdout) : undefined, stderr: error.stderr }; }
  };
  async function closeHub() { await daemon.close(); daemon = undefined; }
  async function reopenHub() { daemon = await startDaemon(args); }
  function rollback() {
    store.setCompanyMode(company, 'frozen', 2);
    daemon.ledger.orchestration.setMode(company, 'off', confirmation);
    for (const binding of [projection.super, ...projection.teams[0].bindings]) {
      const id = binding.sessionId;
      store.beginTransition(id, 'release', `release:${id}`, company);
      store.resolveTransition(id, `release:${id}`, 'commit');
      assert.equal(store.managedNode(id), undefined);
    }
    store.setCompanyMode(company, 'legacy', 3);
  }
  return { ...setup, review, company, goal, control, runController, controllerEnv, projection,
    data, key, obligation, store, adopt, closeHub, reopenHub, rollback, operations: orchestration.operations,
    enterHubPilot: () => orchestration.setPilot(company, true, confirmation),
    leaveHubPilot: () => orchestration.setPilot(company, false, confirmation) };
}

function pilotWire(server, fields) {
  const query = new URLSearchParams({ nonce: server.info.nonce, dir: server.dir, purpose: 's3a-pilot' });
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.info.port}/agent?${query}`);
    const timeout = setTimeout(() => { socket.terminate(); reject(Error('Expected s3aPilot websocket reply')); }, 2500);
    socket.on('error', error => { clearTimeout(timeout); reject(error); });
    socket.on('open', () => socket.send(JSON.stringify({ type: 's3aPilot', ...fields })));
    socket.on('message', raw => {
      const reply = JSON.parse(String(raw));
      if (reply.type !== 's3aPilot') return;
      clearTimeout(timeout);
      socket.close();
      resolve(reply);
    });
  });
}

let fixtureSupervisor;
function providerEndSupervisor() {
  if (fixtureSupervisor) return fixtureSupervisor;
  const { userInfo, tmpdir } = require('node:os');
  const home = fs.realpathSync.native(userInfo().homedir);
  assert.equal(home, fs.realpathSync.native(tmpdir()), 'supervisor build requires the guarded disposable home');
  assert.equal(home, fs.realpathSync.native(process.env.ARGUS_TEST_RUNTIME_HOME));
  const helper = path.join(home, 'fixture-provider-supervisor.exe');
  execFileSync('gcc', ['-O2', '-municode', path.join(__dirname, '../src/backend/native/argus-supervisor.c'), '-o', helper],
    { windowsHide: true });
  return fixtureSupervisor = helper;
}

async function providerEndPilot(t, provider = 'codex', direct = true, forwarding, { pipe, barrier, trusted = !forwarding, discovered } = {}) {
  const ownerKey = randomBytes(32).toString('hex');
  const names = ['PATH', 'ARGUS_TEST_FORWARD_DISCOVERED', 'ARGUS_TEST_DIRECT_CLAUDE', 'ARGUS_CODEX_BIN', 'ARGUS_TEST_FORWARDING_PROVIDER', 'ARGUS_TEST_FORWARD_PIPE', 'ARGUS_TEST_FORWARD_BARRIER', 'ARGUS_CODEX_SUPERVISOR', 'ARGUS_CLAUDE_SUPERVISOR'];
  const previous = names.map(name => [name, process.env[name]]);
  if (direct) process.env.ARGUS_TEST_DIRECT_CLAUDE = '1';
  if (direct && (!forwarding || pipe || discovered) && process.platform === 'win32') {
    process.env.ARGUS_CODEX_SUPERVISOR = process.env.ARGUS_CLAUDE_SUPERVISOR = providerEndSupervisor();
    process.env.ARGUS_CODEX_BIN = process.execPath;
  }
  if (forwarding) Object.assign(process.env, { ARGUS_CODEX_BIN: process.execPath, ARGUS_TEST_FORWARDING_PROVIDER: forwarding });
  if (discovered) {
    // Production default discovery: no override, the forwarding executable is first on PATH.
    delete process.env.ARGUS_CODEX_BIN;
    process.env.ARGUS_TEST_FORWARD_DISCOVERED = discovered;
    process.env.PATH = path.dirname(discovered) + ';' + process.env.PATH;
  }
  if (pipe) Object.assign(process.env, { ARGUS_TEST_FORWARD_PIPE: pipe, ARGUS_TEST_FORWARD_BARRIER: barrier });
  let pilot;
  try { pilot = await pilotFixture(t, { provider, pilotOwnerKey: ownerKey, daemon: true,
    settings: trusted ? { trustedProviderBinaries: [process.execPath] } : undefined }); }
  finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  pilot.enterHubPilot();
  const bindings = [pilot.projection.super, ...pilot.projection.teams[0].bindings];
  for (const binding of bindings) pilot.adopt(binding);
  pilot.store.setCompanyMode(pilot.company, 'hub', 1);
  const command = (action, fields = {}) => pilotWire(pilot.server, { action, ownerKey, ...fields });
  return { ...pilot, bindings, command, ownerKey };
}

function providerExited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

async function providerAdmission(pilot, offset) {
  await until(() => pilot.server.spawns.slice(offset).some(event => event.type === 'shadowReply' && event.method === 'admit'));
  return pilot.server.spawns.slice(offset).find(event => event.type === 'shadowReply' && event.method === 'admit').args.operationKey;
}

async function providerStart(server, offset, claude, sessionId) {
  let frame;
  await until(() => frame = server.spawns.slice(offset).find(event =>
    event.type === (claude ? 'nativeClaudeStart' : 'nativeStart') && (!sessionId || event.sessionId === sessionId)));
  if (!frame.pidFile) return frame;
  await until(() => fs.existsSync(frame.pidFile) && fs.statSync(frame.pidFile).size > 0);
  const pid = Number(fs.readFileSync(frame.pidFile, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== frame.pid, 'recorded the fixture provider, distinct from its supervisor');
  return { ...frame, pid };
}

const supervisedPilotBuild = { ...pilotBuild, skip: pilotBuild.skip || (process.platform !== 'win32' && 'Requires the Windows supervisor') };

test('SP-F2 correction executable launcher cannot release a running descendant', pilotBuild, async t => {
  const trace = path.join(require('node:os').tmpdir(), 'provider-heartbeat-' + randomUUID());
  const pilot = await providerEndPilot(t, 'codex', true, trace);
  const { server, store, operation, control, command } = pilot;
  const old = server.spawns.filter(event => event.type === 'nativeStart' && event.sessionId === operation.sessionId).at(-1);
  assert.ok(old?.pid);
  process.kill(old.pid);
  await until(() => providerExited(old.pid));
  fs.writeFileSync(trace + '.ready', '');
  const offset = server.spawns.length;
  try {
    await control('send', 'worker', 'forwarded-inventory', 'Hold inventory');
    const key = await providerAdmission(pilot, offset);
    const { launcher, worker } = JSON.parse(fs.readFileSync(trace + '.pids', 'utf8'));
    await until(() => providerExited(launcher) && store.journal(key)?.outcome);
    assert.equal((await command('freeze')).ok, true);
    const before = fs.statSync(trace).size;
    const released = await command('release', { sessionId: operation.sessionId });
    assert.equal(providerExited(worker), false);
    await until(() => fs.statSync(trace).size > before);
    assert.equal(released.code, 'hub_transition_outstanding', JSON.stringify({ ok: released.ok, code: released.code }));
    assert.equal(store.journal(key).outcome, 'provider_launcher_exit_unverified');
  } finally {
    if (fs.existsSync(trace + '.pids')) {
      const { worker } = JSON.parse(fs.readFileSync(trace + '.pids', 'utf8'));
      await until(() => fs.existsSync(trace + '.finished') && providerExited(worker), 8000);
    }
  }
});

// The disposable home the guard redirected HOME, TEMP and the runtime home to; checked before the first write into it.
function guardedHome({ home = require('node:os').userInfo().homedir, temp = require('node:os').tmpdir(),
  runtime = process.env.ARGUS_TEST_RUNTIME_HOME } = {}) {
  assert.equal(typeof runtime, 'string', 'the guarded runtime home is set');
  const real = fs.realpathSync.native(home);
  assert.equal(real, fs.realpathSync.native(temp), 'HOME and TEMP are the guarded disposable home');
  assert.equal(real, fs.realpathSync.native(runtime), 'HOME is the guarded runtime home');
  return real;
}

// A forwarding executable named codex.exe in a fresh folder of the guarded home. The guard runs before any write.
function discoveredForwarding(t, guard) {
  const home = guardedHome(guard);
  const bin = path.join(home, 'forwarding-discovered-' + randomUUID());
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.mkdirSync(bin);
  const discovered = path.join(bin, 'codex.exe');
  fs.copyFileSync(process.execPath, discovered);
  return { discovered, trace: path.join(home, 'discovered-forwarding-' + randomUUID()) };
}

test('SP-F2a the discovered-forwarding setup writes nothing when the guarded home is missing or mismatched', async t => {
  const { tmpdir } = require('node:os');
  const scratch = fs.mkdtempSync(path.join(tmpdir(), 'unguarded-home-'));
  const other = fs.mkdtempSync(path.join(tmpdir(), 'other-home-'));
  t.after(() => { for (const dir of [scratch, other]) fs.rmSync(dir, { recursive: true, force: true }); });
  for (const guard of [{ home: scratch, temp: scratch, runtime: undefined }, { home: scratch, temp: scratch, runtime: other },
    { home: scratch, temp: other, runtime: scratch }]) {
    assert.throws(() => discoveredForwarding(t, guard), assert.AssertionError);
    assert.deepEqual(fs.readdirSync(scratch), [], 'no write before the guard refused');
  }
});

test('SP-F2a a forwarded turn found by default discovery stays fenced until the owner settles it', supervisedPilotBuild, async t => {
  const { discovered, trace } = discoveredForwarding(t);
  const pilot = await providerEndPilot(t, 'codex', true, trace, { discovered });
  const { server, store, operation, control, command } = pilot;
  const old = server.spawns.filter(event => event.type === 'nativeStart' && event.sessionId === operation.sessionId).at(-1);
  assert.ok(old?.pid);
  process.kill(old.pid);
  await until(() => providerExited(old.pid));
  fs.writeFileSync(trace + '.ready', '');
  const offset = server.spawns.length;
  assert.equal((await control('send', 'worker', 'discovered-inventory', 'Hold inventory')).receipt?.status, 'admitted');
  const key = await providerAdmission(pilot, offset);
  const launch = () => server.spawns.slice(offset).find(event => event.type === 'forwardingLauncher');
  await until(() => launch());
  // The shim reports the path the resolver selected and passed to trust registration; the process it runs is process.execPath.
  assert.equal(path.resolve(launch().selected), path.resolve(discovered), 'the production resolver selected the discovered executable');
  await until(() => providerExited(launch().pid) && store.journal(key)?.outcome);
  // The close observer saw an unverified launcher exit for the same operation; no terminal result settled it.
  assert.equal(store.journal(key).state, 'admitted');
  assert.equal(store.journal(key).outcome, 'provider_launcher_exit_unverified');
  assert.equal((await command('freeze')).ok, true);
  const release = await command('release', { sessionId: operation.sessionId });
  assert.equal(release.code, 'hub_transition_outstanding', JSON.stringify({ ok: release.ok, code: release.code }));
  assert.equal(store.journal(key).state, 'admitted');
  assert.equal(store.journal(key).outcome, 'provider_launcher_exit_unverified');
  const quote = 'Close the forwarded inventory operation after verifying the old process.';
  let settled;
  await until(async () => (settled = await command('settle-journal', { operationId: key, quote, quoteDate: '2026-12-21' })).ok === true, 15000);
  await until(() => ['terminal', 'acknowledged'].includes(store.journal(key)?.state));
  assert.equal(store.journal(key).outcome, 'owner_lost');
  const db = new (require('node:sqlite').DatabaseSync)(store.file, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT op_key, previous_status, quote, quote_date FROM hub_owner_settlement WHERE op_key = ?')
      .all(key).map(row => ({ ...row })), [{ op_key: key, previous_status: 'admitted', quote, quote_date: '2026-12-21' }]);
  } finally { db.close(); }
});

for (const detached of [false, true]) test(
  'SP-F2 supervised forwarding fences an independent ' + (detached ? 'detached' : 'ordinary') + ' worker',
  supervisedPilotBuild, async t => {
    const trace = path.join(require('node:os').tmpdir(), 'outside-job-' + randomUUID());
    const pipe = '\\\\.\\pipe\\argus-test-' + randomUUID();
    const barrier = 'Outside job ' + randomUUID();
    const workers = [];
    const bridge = require('node:net').createServer(socket => {
      // A history or setup RPC can open its own launcher. Keep its replies off the turn's pipe.
      const heartbeat = trace + '-worker-' + workers.length;
      const worker = spawn(process.execPath, [path.join(__dirname, 'fixtures/delivery-provider.cjs'), 'rpc'], {
        detached, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, ARGUS_TEST_FORWARD_HEARTBEAT: heartbeat, ARGUS_TEST_FORWARD_BARRIER: barrier },
      });
      const closed = new Promise(resolve => worker.once('close', resolve));
      workers.push({ worker, socket, heartbeat, closed });
      socket.pipe(worker.stdin, { end: false });
      worker.stdout.pipe(socket);
      socket.on('error', () => {});
    });
    t.after(async () => {
      for (const { worker, socket } of workers) {
        socket.destroy();
        if (worker.exitCode === null && worker.signalCode === null) worker.kill();
      }
      await Promise.all(workers.map(({ closed }) => closed));
      await new Promise(resolve => bridge.close(resolve));
    });
    await new Promise((resolve, reject) => bridge.once('error', reject).listen(pipe, resolve));
    const pilot = await providerEndPilot(t, 'codex', true, trace, { pipe, barrier });
    const { server, store, owner, operation, control, command } = pilot;
    let parent;
    const session = detached ? operation.sessionId : owner;
    if (detached) {
      const original = await providerStart(server, 0, false, session);
      process.kill(original.pid);
      await until(() => providerExited(original.pid));
    } else {
      await server.restart();
    }
    fs.writeFileSync(trace + '.ready', '');
    const offset = server.spawns.length;
    if (detached) assert.equal((await control('send', 'worker', 'outside-job', barrier)).receipt?.status, 'admitted');
    else {
      parent = await server.connect(server.dir, owner);
      parent.send({ type: 'resumeSession', id: owner });
      await parent.wait(frame => frame.type === 'sessionLoaded');
      parent.send({ type: 'send', text: barrier, mode: 'edit' });
    }
    const fromSend = () => server.spawns.slice(offset).find(event => event.type === 'forwardingTurn' && 'codex:' + event.thread === session);
    await until(() => fromSend(), 10000).catch(error => {
      assert.fail(JSON.stringify({ message: error.message,
        events: server.spawns.slice(offset).map(({ type, method, thread }) => ({ type, method, thread })),
        frames: parent?.frames.map(({ type, text, reason, error }) => ({ type, text, reason, error })) }));
    });
    const holding = () => workers.find(({ heartbeat }) => fs.existsSync(heartbeat));
    await until(() => holding() && providerExited(fromSend().pid), 10000);
    const { worker, heartbeat, closed } = holding();
    const admission = () => server.spawns.slice(offset).find(event => event.type === 'shadowReply' && event.method === 'admit'
      && store.journal(event.args.operationKey)?.identityKey === session && store.journal(event.args.operationKey)?.outcome);
    await until(() => admission(), 10000);
    const key = admission().args.operationKey;
    assert.equal((await command('freeze')).ok, true);
    for (let attempt = 0; attempt < 2; ++attempt) {
      const before = fs.statSync(heartbeat).size;
      const release = await command('release', { sessionId: session });
      assert.equal(providerExited(worker.pid), false);
      await until(() => fs.statSync(heartbeat).size > before);
      assert.equal(release.code, 'hub_transition_outstanding');
      assert.equal(store.journal(key).state, 'admitted');
      assert.equal(store.journal(key).outcome, 'provider_launcher_exit_unverified');
    }
    fs.writeFileSync(heartbeat + '.stop', '');
    await closed;
    assert.ok(fs.existsSync(heartbeat + '.finished'));
  });

for (const provider of ['codex', 'claude']) test('SP-F2 unlisted supervised ' + provider + ' death stays fenced',
  supervisedPilotBuild, async t => {
    const pilot = await providerEndPilot(t, provider, true, undefined, { trusted: false });
    const { server, store, parent, owner, operation, control, command } = pilot;
    const offset = server.spawns.length;
    if (provider === 'claude') parent.send({ type: 'send', text: 'Hold inventory', mode: 'edit' });
    else assert.equal((await control('send', 'worker', 'unlisted-direct', 'Hold inventory')).receipt?.status, 'admitted');
    const key = await providerAdmission(pilot, offset);
    const native = await providerStart(server, offset, provider === 'claude');
    process.kill(native.pid);
    await until(() => store.journal(key)?.outcome);
    assert.equal(store.journal(key).outcome, 'provider_launcher_exit_unverified');
    assert.equal(store.journal(key).state, 'admitted');
    assert.equal((await command('freeze')).ok, true);
    assert.equal((await command('release', { sessionId: provider === 'claude' ? owner : operation.sessionId })).code, 'hub_transition_outstanding');
  });

for (const stage of ['admission', 'completion', 'close']) test('SP-F3 correction real Codex ' + stage + ' with a journal write error',
  supervisedPilotBuild, async t => {
    const pilot = await providerEndPilot(t);
    const { server, store, control, operation, operations, company } = pilot;
    const { DatabaseSync } = require('node:sqlite');
    const sql = (file, action) => {
      const db = new DatabaseSync(file);
      try { db.exec('PRAGMA busy_timeout=5000'); return action(db); } finally { db.close(); }
    };
    const execute = statement => sql(store.file, db => db.exec(statement));
    const state = stage === 'completion' ? 'terminal' : 'admitted';
    execute("CREATE TRIGGER f3_write_failure BEFORE UPDATE ON hub_dispatch_journal WHEN NEW.state='" + state
      + "' BEGIN SELECT RAISE(ABORT,'fixture write error'); END");
    const receipt = () => sql(path.join(server.dir, 'graph.sqlite.detached.sqlite'), db =>
      db.prepare('SELECT status,native,outcome FROM detached_send_v1 WHERE session=?').get(operation.sessionId));
    const offset = server.spawns.length;
    const initial = await control('send', 'worker', 'f3-held', stage === 'completion' ? 'Complete stocktake' : 'Hold inventory');
    assert.ok(initial.receipt, JSON.stringify(initial));
    const key = await providerAdmission(pilot, offset);
    const native = await providerStart(server, offset, false, operation.sessionId);
    if (stage === 'admission') {
      assert.equal(store.journal(key).state, 'intent');
      assert.equal(receipt().status, 'admitted');
      const turn = receipt().native;
      assert.equal(providerExited(native.pid), false);
      execute('DROP TRIGGER f3_write_failure');
      await until(() => store.journal(key).state === 'admitted');
      assert.equal(store.journal(key).nativeTurn, turn);
      return;
    }
    if (stage === 'close') {
      assert.equal(receipt().status, 'admitted');
      process.kill(native.pid);
      await until(() => store.journal(key).outcome === 'owner_lost');
      assert.equal(store.journal(key).nativeTurn, receipt().native);
    } else {
      await until(() => receipt()?.status === 'terminal');
      assert.equal(store.journal(key).state, 'admitted');
      assert.equal(providerExited(native.pid), false);
      assert.notEqual((await control('send', 'review', 'f3-pending')).exit, 0);
    }
    execute('DROP TRIGGER f3_write_failure');
    if (stage === 'completion') await until(() => ['terminal', 'acknowledged'].includes(store.journal(key)?.state));
    const next = await control('send', 'review', 'f3-recovered');
    assert.equal(next.receipt?.status, 'admitted', JSON.stringify(next));
    await until(() => receipt()?.status === 'terminal');
    const finished = receipt();
    assert.equal(finished.outcome, stage === 'close' ? 'interrupted' : 'success');
    assert.equal(finished.native, store.journal(key).nativeTurn);
    await until(() => operations.lookup(company, key).nativeTurn === finished.native);
    if (stage === 'completion') assert.equal(providerExited(native.pid), false);
    else {
      const mark = server.spawns.length;
      assert.equal((await control('send', 'worker', 'f3-same-worker')).receipt?.status, 'admitted');
      assert.equal(server.spawns.slice(mark).filter(event => event.type === 'nativeStart' && event.sessionId === operation.sessionId).length, 1);
    }
  });

for (const receivedResult of [false, true]) test(
  `SP-F2 correction retries terminal persistence after ${receivedResult ? 'result then close' : 'observed close'}`, supervisedPilotBuild, async t => {
    const pilot = await providerEndPilot(t, 'claude');
    const { server, store, parent, control, operations, company, owner } = pilot;
    const execute = sql => {
      const db = new (require('node:sqlite').DatabaseSync)(store.file);
      try { db.exec('PRAGMA busy_timeout=5000'); db.exec(sql); }
      finally { db.close(); }
    };
    execute(`
      CREATE TRIGGER fixture_terminal_busy BEFORE UPDATE OF state ON hub_dispatch_journal
      WHEN NEW.state='terminal' BEGIN SELECT RAISE(ABORT, 'fixture terminal write failed'); END`);
    parent.frames.length = 0;
    const offset = server.spawns.length;
    parent.send({ type: 'send', text: receivedResult ? 'Finish inventory before close' : 'Hold inventory', mode: 'edit' });
    const key = await providerAdmission(pilot, offset);
    await until(() => store.journal(key)?.state === 'admitted');
    const native = await providerStart(server, offset, true, owner);
    if (!receivedResult) process.kill(native.pid);
    await parent.wait(frame => frame.type === 'done');
    assert.equal(store.journal(key).state, 'admitted');
    if (!receivedResult) {
      assert.notEqual((await control('send', 'review', 'during-journal-failure')).exit, 0);
    }
    execute('DROP TRIGGER fixture_terminal_busy');
    await until(() => providerExited(native.pid) && ['terminal', 'acknowledged'].includes(store.journal(key)?.state));
    const next = await control('send', 'review', 'after-journal-failure');
    assert.equal(next.receipt?.status, 'admitted', JSON.stringify(next));
    const outcome = receivedResult ? 'success' : 'owner_lost';
    assert.equal(store.journal(key).outcome, outcome);
    assert.equal(operations.lookup(company, key).outcome, outcome);
  });

for (const provider of ['claude', 'codex']) test(
  `SP-F2 correction adopts the matching late ${provider} Hub outcome`, supervisedPilotBuild, async t => {
    const pilot = await providerEndPilot(t, provider);
    const { server, store, command, parent, control, operations, company, owner, operation } = pilot;
    const offset = server.spawns.length;
    if (provider === 'claude') parent.send({ type: 'send', text: 'Hold inventory', mode: 'edit' });
    else assert.equal((await control('send', 'worker', 'late-hub-fact', 'Hold inventory')).receipt?.status, 'admitted');
    const key = await providerAdmission(pilot, offset);
    await until(() => store.journal(key)?.state === 'admitted' && operations.lookup(company, key).state === 'admitted');
    const native = await providerStart(server, offset, provider === 'claude');
    process.kill(native.pid);
    await until(() => store.journal(key)?.outcome === 'owner_lost');
    const row = store.journal(key);
    operations.report({ operationKey: key, company, state: 'terminal', version: row.version + 1,
      nativeTurn: row.nativeTurn, outcome: 'success' });
    assert.equal((await command('freeze')).ok, true);
    assert.equal((await command('release', { sessionId: provider === 'claude' ? owner : operation.sessionId })).ok, true);
    assert.equal(store.journal(key).state, 'acknowledged');
    assert.equal(store.journal(key).outcome, 'success');
    assert.equal(operations.lookup(company, key).outcome, 'success');
  });

for (const scenario of ['Codex exit', 'Claude close', 'Claude stop fallback', 'launcher close', 'timeout', 'unusable reply', 'result then exit']) {
  test(`SP-F2 ${scenario} leaves the company able to send and release`, pilotBuild, async t => {
    const launcher = scenario === 'launcher close';
    if (process.platform !== 'win32' && (launcher || ['Codex exit', 'Claude close', 'result then exit'].includes(scenario))) {
      return t.skip('Tests Windows provider supervision');
    }
    const claude = launcher || scenario.startsWith('Claude');
    const pilot = await providerEndPilot(t, claude ? 'claude' : 'codex', !launcher);
    const { server, store, control, command, parent, bindings, request } = pilot;
    const text = scenario === 'timeout' ? 'Hold write reply' : scenario === 'unusable reply' ? 'Unusable write reply'
      : scenario === 'result then exit' ? 'Complete then disconnect' : 'Hold inventory';
    const start = server.spawns.length;
    const sending = claude
      ? Promise.resolve(parent.send({ type: 'send', text, mode: 'edit' }))
      : control('send', 'worker', 'observed-end', text);
    await until(() => server.spawns.slice(start).some(event => event.type === 'shadowReply' && event.method === 'admit'));
    const admission = server.spawns.slice(start).find(event => event.type === 'shadowReply' && event.method === 'admit');
    const key = admission.args.operationKey;
    await sending;
    if (scenario === 'Codex exit' || claude) {
      await until(() => store.journal(key)?.state === 'admitted');
      const native = await providerStart(server, start, claude);
      if (scenario === 'Claude stop fallback') {
        assert.equal((await request(parent, { type: 'stop' })).type, 'sessionStopAccepted');
      } else process.kill(native.pid);
    }
    // Forced retirement can kill the supervisor before its job-empty proof arrives.
    if (launcher || ['Claude stop fallback', 'timeout', 'unusable reply'].includes(scenario)) {
      await until(() => store.journal(key)?.outcome === 'provider_launcher_exit_unverified', 8000);
      assert.equal(store.journal(key).state, ['timeout', 'unusable reply'].includes(scenario) ? 'intent' : 'admitted');
      assert.notEqual((await control('send', 'review', 'while-launcher-unverified')).exit, 0);
      assert.equal((await command('settle-journal', { operationId: key, quote: 'Confirmed the old inventory process ended.',
        quoteDate: '2026-12-21' })).ok, true);
      assert.equal((await command('freeze')).ok, true);
      assert.equal((await command('hub')).ok, true, 'frozen reconciliation needs no fresh send');
    }
    if (scenario === 'result then exit') {
      const native = await providerStart(server, start, false);
      await until(() => {
        try { process.kill(native.pid, 0); return false; }
        catch (error) { if (error.code === 'ESRCH') return true; throw error; }
      });
    }
    await until(() => ['terminal', 'acknowledged'].includes(store.journal(key)?.state), 8000);
    assert.equal(store.journal(key).outcome, scenario === 'result then exit' ? 'success' : 'owner_lost');
    const next = await control('send', 'review', 'after-observed-end');
    assert.equal(next.receipt?.status, 'admitted', JSON.stringify(next));
    await until(() => !store.outstandingOperations(pilot.company).length);
    assert.equal((await command('freeze')).ok, true);
    for (const binding of bindings) assert.equal((await command('release', { sessionId: binding.sessionId })).ok, true);
    assert.equal((await command('legacy')).ok, true);
  });
}

test('SP-F2 owner settles only the named journal row and refuses a live provider', pilotBuild, async t => {
  const { server, control, store, command, bindings, ownerKey } = await providerEndPilot(t);
  const start = server.spawns.length;
  assert.equal((await control('send', 'worker', 'live-end', 'Hold inventory')).receipt?.status, 'admitted');
  const live = server.spawns.slice(start).find(event => event.type === 'shadowReply' && event.method === 'admit').args.operationKey;
  const stale = 'op:stale-inventory';
  store.reserve(stale, bindings.find(binding => binding.node.role === 'review').sessionId, 'fixture', { pid: process.pid, instance: 'fixture' });
  store.claimIntent(stale, () => undefined);
  const quote = 'Close the inventory operation after verifying the old process.';
  const settle = (operationId, fields = {}) => command('settle-journal', { operationId, quote, quoteDate: '2026-12-21', ...fields });
  assert.equal((await settle(live)).code, 'hub_journal_provider_alive');
  assert.equal((await settle(stale, { ownerKey: undefined })).code, 'hub_pilot_owner_required');
  const cli = spawn(process.execPath, [path.join(__dirname, '../scripts/hub-pilot.js'),
    'settle-journal', stale, '--quote', quote, '--quote-date', '2026-12-21'],
  { env: { ...process.env, ARGUS_DAEMON_FILE: path.join(server.dir, 'daemon.json') }, windowsHide: true });
  let stdout = '', stderr = '';
  cli.stdout.on('data', chunk => { stdout += chunk; });
  cli.stderr.on('data', chunk => { stderr += chunk; });
  cli.stdin.end(ownerKey + '\n');
  assert.equal(await new Promise(resolve => cli.once('close', resolve)), 0, stderr);
  assert.equal(JSON.parse(stdout).ok, true);
  assert.equal(store.journal(stale).outcome, 'owner_lost');
  assert.equal(store.journal(live).state, 'admitted');
  assert.equal((await settle(stale)).ok, false);
  const db = new (require('node:sqlite').DatabaseSync)(store.file, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT op_key, previous_status, native_turn, quote, quote_date FROM hub_owner_settlement')
      .all().map(row => ({ ...row })), [{ op_key: stale, previous_status: 'intent', native_turn: null, quote, quote_date: '2026-12-21' }]);
  } finally { db.close(); }
});

test('S3a cutover status works with both switches off and reports the latched shadow value', async t => {
  const ownerKey = randomBytes(32).toString('hex');
  const server = await privateQuestionServer({ pilotOwnerKey: ownerKey });
  t.after(() => server.close());
  const status = { action: 'status', ownerKey };
  const first = await pilotWire(server, status);
  assert.equal(first.ok, true);
  assert.deepEqual(first.status, { company: 'scub111g', mode: 'legacy', generation: 0, interlock: false,
    shadowEffective: false, detachedOwner: false, outstanding: [], bindings: [] });
  fs.writeFileSync(server.config, JSON.stringify({ hubShadow: true }));
  assert.deepEqual((await pilotWire(server, status)).status, first.status);
  assert.equal((await pilotWire(server, { ...status, action: 'freeze' })).code, 'hub_interlock_disabled');
  assert.equal(fs.existsSync(path.join(server.dir, 'hub-interlock.sqlite')), false);
});

for (const previous of ['admitted', 'dispatch-unknown']) {
  test(`S3a owner settles a stale ${previous} detached send exactly once`, async t => {
    const ownerKey = randomBytes(32).toString('hex');
    const { server, parent, client, operation, request } = await fixture(t, true, undefined, false, 'claude', undefined, false, ownerKey, 'scub111g');
    fs.writeFileSync(marker(server, 'settlement-idle'), '');
    const op = (extra = {}) => pilotWire(server, { action: 'settle-detached', ownerKey, operationId: operation.operationId,
      quote: 'Close the stale inventory turn.', quoteDate: '2024-02-29', ...extra });
    const lookup = async () => (await request(parent, { ...operation, type: 'getDetachedReceipt' })).receipt;
    const send = (operationId, text) => request(parent, { ...operation, operationId, type: 'sendDetached', text });
    assert.ok((await send(operation.operationId, 'Prepare inventory')).receipt?.turnId);
    await until(() => fs.existsSync(marker(server, 'terminal')));
    const original = await lookup();
    assert.equal(original.status, 'terminal');

    const { DatabaseSync } = require('node:sqlite');
    function receiptDb(action) {
      const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'));
      try { return action(db); } finally { db.close(); }
    }
    const row = () => ({ ...receiptDb(db => db.prepare('SELECT * FROM detached_send_v1 WHERE operation=?').get(operation.operationId)) });
    const native = previous === 'admitted' ? original.turnId : null;
    receiptDb(db => db.prepare('UPDATE detached_send_v1 SET status=?, native=?, outcome=NULL WHERE operation=?')
      .run(previous, native, operation.operationId));
    const current = row();
    const unchanged = async (code, extra) => {
      const before = row();
      assert.equal((await op(extra)).code, code);
      assert.deepEqual(row(), before);
    };
    await unchanged('detached_settle_current_boot');
    receiptDb(db => db.prepare('UPDATE detached_send_v1 SET boot=? WHERE operation=?').run('prior-fixture-boot', operation.operationId));
    assert.notEqual(row().boot, current.boot);
    await unchanged('detached_settle_not_found', { operationId: randomUUID() });
    await unchanged('detached_settle_quote_required', { quote: '   ' });
    await unchanged('detached_settle_bad_date', { quoteDate: '2025-02-29' });
    await unchanged('hub_pilot_owner_required', { agentToken: operation.agentToken });
    await unchanged('hub_pilot_owner_required', { ownerKey: undefined });

    if (previous === 'admitted') {
      await beginStreaming(client, 'Hold inventory');
      await unchanged('detached_settle_target_busy');
      client.send({ type: 'stop' });
      await client.wait(frame => frame.type === 'done');
    }
    assert.equal((await send(randomUUID(), 'Blocked by stale inventory')).error?.code, 'receipt_unresolved_dispatch');
    const before = writes(server);
    assert.equal((await lookup()).status, previous === 'admitted' ? 'outcome-unknown' : 'dispatch-unknown');
    const cli = spawn(process.execPath, [path.resolve(__dirname, '../scripts/hub-pilot.js'), 'settle-detached', operation.operationId,
      '--quote', 'Close the stale inventory turn.', '--quote-date', '2024-02-29'], {
      env: { ...process.env, ARGUS_DAEMON_FILE: path.join(server.dir, 'daemon.json') }, windowsHide: true,
    });
    cli.stdin.end(ownerKey + '\n');
    let stdout = '', stderr = '';
    cli.stdout.on('data', chunk => { stdout += chunk; });
    cli.stderr.on('data', chunk => { stderr += chunk; });
    const exit = await new Promise((resolve, reject) => { cli.once('error', reject); cli.once('close', resolve); });
    assert.equal(exit, 0, stderr || stdout);
    assert.ok(fs.existsSync(marker(server, 'settlement-read')));
    const settled = await lookup();
    assert.deepEqual(settled, { ...original, status: 'terminal', turnId: native, outcome: 'interrupted', ownerSettled: true });
    assert.deepEqual(await lookup(), settled);
    if (process.platform === 'win32' && process.env.ARGUS_TEST_SETTLEMENT_RUNBOOK) {
      const doc = fs.readFileSync(process.env.ARGUS_TEST_SETTLEMENT_RUNBOOK, 'utf8');
      const block = /```powershell\r?\n(\$SettlementReceiptChecked = \$false[\s\S]*?)\r?\n```/.exec(doc)?.[1];
      assert.ok(block, 'the runbook supplies an executable authorized lookup');
      const script = path.join(server.dir, 'settlement-lookup.ps1');
      fs.writeFileSync(script, [
        'param($S3aNodeExe,$PilotDiscovery,$ReviewWorkspace,$PilotGoal,$SettlementWorkerKey,$SettlementSessionId,$StaleDetachedId,$NativeId)',
        '$SettledTurnId = if ($NativeId -ne "missing-native-id") { $NativeId } else { $null }',
        block,
        'if (!$SettlementReceiptChecked) { exit 1 }',
      ].join('\r\n'));
      const env = { ...process.env, ARGUS_AGENT_TOKEN: operation.agentToken, ARGUS_DAEMON_FILE: path.join(server.dir, 'daemon.json') };
      const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
        process.execPath, path.join(server.dir, 'daemon.json'), server.dir, operation.goal, operation.key,
        operation.sessionId, operation.operationId];
      const options = { env, cwd: server.dir, windowsHide: true };
      await promisify(execFile)('powershell.exe', [...args, native ?? 'missing-native-id'], options);
      await assert.rejects(promisify(execFile)('powershell.exe', [...args, 'different-turn'], options),
        error => error.code === 1 && error.stderr.includes('Review receipt did not match the owner settlement'));
    }
    assert.deepEqual((await send(operation.operationId, 'Prepare inventory')).receipt, settled);
    await unchanged('detached_settle_status');
    const audit = receiptDb(db => db.prepare('SELECT * FROM detached_owner_settlement WHERE operation=?').all(operation.operationId));
    assert.equal(audit.length, 1);
    assert.deepEqual({ ...audit[0], settled_at: undefined }, { operation: operation.operationId, previous_status: previous,
      native, quote: 'Close the stale inventory turn.', quote_date: '2024-02-29', settled_at: undefined });
    assert.ok(Number.isSafeInteger(audit[0].settled_at) && audit[0].settled_at <= Date.now());
    assert.equal(writes(server), before);
    assert.ok((await send(randomUUID(), 'Resume inventory review')).receipt?.turnId);
    assert.equal(writes(server), before + 1);
    assert.equal(fs.existsSync(path.join(server.dir, 'interlock.sqlite')), false);
  });
}

async function staleSettlementFixture(t, interlock = false) {
  const ownerKey = randomBytes(32).toString('hex');
  const { server, parent, client, operation, request } = await fixture(t, true, undefined, false, 'claude', undefined, interlock, ownerKey, 'scub111g');
  fs.writeFileSync(marker(server, 'settlement-idle'), '');
  const reply = await request(parent, { ...operation, type: 'sendDetached', text: 'Prepare inventory' });
  assert.ok(reply.receipt?.turnId, JSON.stringify(reply));
  await until(() => fs.existsSync(marker(server, 'terminal')));
  const { DatabaseSync } = require('node:sqlite');
  const dbAction = action => {
    const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'));
    try { db.exec('PRAGMA busy_timeout=1000'); return action(db); } finally { db.close(); }
  };
  await until(() => dbAction(db => db.prepare('SELECT status FROM detached_send_v1 WHERE operation=?').get(operation.operationId)).status === 'terminal');
  dbAction(db => db.prepare("UPDATE detached_send_v1 SET boot='prior-boot',status='admitted',outcome=NULL WHERE operation=?").run(operation.operationId));
  const snapshot = () => dbAction(db => ({
    row: db.prepare('SELECT * FROM detached_send_v1 WHERE operation=?').get(operation.operationId),
    audit: db.prepare("SELECT 1 FROM sqlite_schema WHERE name='detached_owner_settlement'").get()
      ? db.prepare('SELECT * FROM detached_owner_settlement').all() : [],
  }));
  const settle = (extra = {}) => pilotWire(server, { action: 'settle-detached', ownerKey, operationId: operation.operationId,
    quote: 'Close the stale inventory turn.', quoteDate: '2024-02-29', ...extra });
  const refuses = async code => {
    const before = snapshot();
    assert.equal((await settle()).code, code);
    assert.deepEqual(snapshot(), before);
  };
  return { server, client, operation, snapshot, refuses, settle, ownerKey, dbAction };
}

test('S3a settlement refuses observed native activity even when the runtime is locally inactive', async t => {
  const { server, operation, refuses } = await staleSettlementFixture(t);
  fs.writeFileSync(marker(server, 'settlement-active'), operation.sessionId.slice('codex:'.length));
  await until(() => fs.existsSync(marker(server, 'settlement-observed')));
  await refuses('detached_settle_target_busy');
});

test('S3a settlement refuses a cold graph-only target after a private restart', async t => {
  const { server, refuses } = await staleSettlementFixture(t);
  await server.restart();
  await refuses('detached_settle_target_unproven');
});

test('S3a settlement fences starts during the idle read and rechecks the row before auditing', async t => {
  const { server, client, operation, snapshot, settle, dbAction } = await staleSettlementFixture(t);
  fs.writeFileSync(marker(server, 'settlement-hold'), '');
  fs.writeFileSync(marker(server, 'count-attempts'), '');
  const pending = settle();
  try {
    await until(() => fs.existsSync(marker(server, 'settlement-read')));
    client.send({ type: 'send', text: 'Do not start a competing inventory review' });
    await client.wait(frame => frame.type === 'providerNotice' && frame.message === 'detached_settle_target_busy');
    assert.equal(fs.existsSync(marker(server, 'attempts')), false);
    dbAction(db => db.prepare("UPDATE detached_send_v1 SET boot='different-prior-boot' WHERE operation=?").run(operation.operationId));
    const before = snapshot();
    fs.unlinkSync(marker(server, 'settlement-hold'));
    assert.equal((await pending).code, 'detached_settle_row_changed');
    assert.deepEqual(snapshot(), before);
  } finally {
    fs.rmSync(marker(server, 'settlement-hold'), { force: true });
    await pending;
  }
});

for (const mode of ['legacy', 'frozen', 'hub', 'replacement']) {
  test(`S3a settlement refuses enabled interlock in ${mode} without reading the store`, async t => {
    const { server, refuses } = await staleSettlementFixture(t, true);
    const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
    const file = path.join(server.dir, 'interlock.sqlite');
    new HubInterlockStore(file).setCompanyMode('scub111g', mode === 'replacement' ? 'hub' : mode, 1);
    if (mode === 'replacement') {
      fs.renameSync(file, file + '.prior');
      assert.equal(new HubInterlockStore(file).lostState, true);
    }
    const before = fs.readFileSync(file);
    await refuses('detached_settle_interlock_enabled');
    assert.deepEqual(fs.readFileSync(file), before);
  });
}

test('S3a settlement refuses a copied Hub receipt even with the interlock disabled', async t => {
  const { operation, refuses, dbAction } = await staleSettlementFixture(t);
  dbAction(db => {
    db.exec('ALTER TABLE detached_send_v1 ADD COLUMN hub_receipt TEXT');
    db.prepare('UPDATE detached_send_v1 SET hub_receipt=? WHERE operation=?').run('{"status":"admitted"}', operation.operationId);
  });
  await refuses('detached_settle_hub_receipt');
});

test('S3a settlement preserves PowerShell 5.1 quote text or refuses it without mutation', { skip: process.platform !== 'win32' }, async t => {
  const { server, operation, ownerKey, snapshot } = await staleSettlementFixture(t);
  const cli = path.resolve(__dirname, '../scripts/hub-pilot.js');
  const script = '$env:SETTLEMENT_KEY | & $env:SETTLEMENT_NODE $env:SETTLEMENT_CLI settle-detached $env:SETTLEMENT_OP --quote-base64 $env:SETTLEMENT_QUOTE --quote-date 2024-02-29; exit $LASTEXITCODE';
  async function invoke(quote) {
    try {
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, env: { ...process.env, ARGUS_DAEMON_FILE: path.join(server.dir, 'daemon.json'),
          SETTLEMENT_NODE: process.execPath, SETTLEMENT_CLI: cli, SETTLEMENT_OP: operation.operationId,
          SETTLEMENT_KEY: ownerKey, SETTLEMENT_QUOTE: Buffer.from(quote).toString('base64') },
      });
      return { exit: 0, ...JSON.parse(stdout) };
    } catch (error) {
      return { exit: error.code, ...JSON.parse(error.stdout || '{}') };
    }
  }
  const before = snapshot();
  assert.deepEqual(await invoke('Close "inventory" turn.'), { exit: 1, type: 's3aPilot', ok: false, code: 'detached_settle_quote_invalid' });
  assert.deepEqual(snapshot(), before);
  const quote = 'Закрыть проверку склада без повтора.';
  for (const invalid of ['Line\nbreak', 'End\u007f']) {
    assert.equal((await invoke(invalid)).code, 'detached_settle_quote_invalid');
    assert.deepEqual(snapshot(), before);
  }
  assert.equal((await invoke(quote)).exit, 0);
  assert.equal(snapshot().audit[0].quote, quote);
});

test('S3a cutover owner commands freeze, import, activate, report release blockers, and return to legacy', pilotBuild, async t => {
  const ownerKey = randomBytes(32).toString('hex');
  const pilot = await pilotFixture(t, { pilotOwnerKey: ownerKey });
  const { server, projection, company, store, operation, control, review } = pilot;
  const send = (action, extra = {}) => pilotWire(server, { action, ownerKey, ...extra });
  const ready = async (action, mode, generation) => {
    const reply = await send(action);
    assert.equal(reply.ok, true, reply.code);
    assert.deepEqual([reply.status.mode, reply.status.generation], [mode, generation]);
    return reply.status;
  };
  assert.equal((await send('freeze', { agentToken: operation.agentToken })).code, 'hub_pilot_owner_required');
  assert.equal((await send('freeze', { ownerKey: undefined })).code, 'hub_pilot_owner_required');
  assert.equal((await send('hub')).code, 'hub_company_transition_invalid');
  assert.equal((await ready('status', 'legacy', 0)).shadowEffective, true);
  await ready('freeze', 'frozen', 1);
  const bindings = [projection.super, ...projection.teams[0].bindings];
  const work = bindings.find(binding => binding.node.role === 'work');
  assert.equal((await send('hub')).code, 'hub_pilot_bindings_incomplete');
  assert.equal((await send('import', { sessionId: work.sessionId, bindingGeneration: 41 })).code, 'hub_binding_changed');
  pilot.enterHubPilot();
  // Negative control: without an idle answer from the attached runtime, the import is refused and nothing becomes pending.
  const refused = await send('import', { sessionId: work.sessionId, bindingGeneration: work.bindingGeneration });
  assert.equal(refused.code, 'hub_import_idle_unproven');
  assert.equal(store.identity(work.sessionId)?.state === 'pending', false);
  fs.writeFileSync(marker(server, 'import-idle'), '');
  // A switch into the idle work session from another entry of its workspace, held at its history read, owns the
  // workspace queue that a following send would wait in: the import is refused through the real ordered handler.
  // (A send released into the frozen company would be vetoed and retire the plain runtime, so none is queued here.)
  fs.writeFileSync(marker(server, 'approval-history'), JSON.stringify({ delayed: work.sessionId, [work.sessionId]: { initial: [] } }));
  fs.writeFileSync(marker(server, 'history-initial-hold'), '');
  const switching = await server.connect();
  switching.send({ type: 'resumeSession', id: work.sessionId, selectionRequestId: 'queued-switch' });
  await until(() => fs.existsSync(marker(server, 'history-initial-ready')));
  const queued = await send('import', { sessionId: work.sessionId, bindingGeneration: work.bindingGeneration });
  assert.equal(queued.code, 'hub_import_target_busy');
  assert.equal(store.identity(work.sessionId)?.state === 'pending', false);
  fs.unlinkSync(marker(server, 'history-initial-hold'));
  await switching.wait(frame => frame.type === 'sessionLoaded' && frame.selectionRequestId === 'queued-switch');
  fs.rmSync(marker(server, 'approval-history'), { force: true });
  for (const binding of bindings) {
    const reply = await send('import', { sessionId: binding.sessionId, bindingGeneration: binding.bindingGeneration,
      ...(binding.sessionId.startsWith('claude:') && { acknowledgeLocalIdle: true }) });
    assert.equal(reply.identity?.state, 'managed', `${binding.node.role}: ${reply.code}`);
  }
  fs.rmSync(marker(server, 'import-idle'), { force: true });
  await ready('hub', 'hub', 2);
  assert.equal((await send('release', { sessionId: work.sessionId })).code, 'hub_company_transition_invalid');
  const reviewBinding = bindings.find(binding => binding.node.role === 'review');
  const operationId = randomUUID();
  const count = review.frames.length;
  assert.equal((await control('send', reviewBinding.node.nodeKey, operationId)).receipt?.status, 'admitted');
  await review.wait(frame => frame.type === 'done' && review.frames.indexOf(frame) >= count, 5000);
  assert.equal((await control('receipt', reviewBinding.node.nodeKey, operationId)).receipt?.status, 'terminal');
  await ready('freeze', 'frozen', 3);
  const opKey = 'op:cutover-hold';
  const blockedId = 'cutover-hold';
  store.reserve(opKey, work.sessionId, 'fixture-digest', { pid: process.pid, instance: 'cutover-fixture' }, 'legacy-digest', undefined,
    { operationId: blockedId, binding: 'fixture-binding', revision: 1 });
  const blocked = await send('release', { sessionId: work.sessionId });
  const outstanding = [{ operationKey: opKey, operationId: blockedId, sessionId: work.sessionId, state: 'reserved' }];
  assert.equal(blocked.code, 'hub_transition_outstanding');
  assert.deepEqual(blocked.outstanding, outstanding);
  assert.ok((await send('status')).status.outstanding.some(row => row.operationKey === opKey));
  store.markAbandoned(opKey, 'fixture_finished');
  store.acknowledge(opKey);
  assert.equal((await send('legacy')).code, 'hub_pilot_bindings_remaining');
  for (const binding of bindings) {
    const reply = await send('release', { sessionId: binding.sessionId });
    assert.equal(reply.identity?.state, 'plain', reply.code);
  }
  pilot.leaveHubPilot();
  const cli = path.join(__dirname, '../scripts/hub-pilot.js');
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'legacy'], {
      env: { ...process.env, ARGUS_DAEMON_FILE: path.join(server.dir, 'daemon.json') }, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(Error(stderr)));
    child.stdin.end(ownerKey + '\n');
  });
  assert.deepEqual([output.status.mode, output.status.generation, output.status.outstanding], ['legacy', 4, []]);
  assert.deepEqual(store.companyNodes(company), []);
});

async function cutoverFixture(t, options = {}) {
  const ownerKey = randomBytes(32).toString('hex');
  const pilot = await pilotFixture(t, { ...options, pilotOwnerKey: ownerKey });
  const { server, data, key, company, obligation } = pilot;
  const { HubClient } = require(path.join(process.env.HUB_S3A_BUILD_DIR, 'hub-client.js'));
  const hub = new HubClient({ data, scope: company, role: 'mcp-proxy', surface: 'cli', keys: async () => key });
  t.after(() => hub.close());
  async function team(...argv) {
    const reply = await hub.call('cli.run', { argv: ['team', ...argv] });
    assert.equal(reply.code, 0, reply.stderr);
    return JSON.parse(reply.stdout);
  }
  async function hubMode(action, mode) {
    const approval = ['--quote', 'Approve the inventory trial transition.', '--quote-date', '2026-12-19'];
    assert.deepEqual(await team('pilot', action, ...approval), { company, mode });
  }
  function op(...args) {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, ARGUS_DAEMON_FILE: path.join(server.dir, 'daemon.json') };
      delete env.ARGUS_AGENT_TOKEN;
      delete env.ARGUS_AGENT_SCOPE_TOKEN;
      const child = spawn(process.execPath, [path.join(__dirname, '../scripts/hub-pilot.js'), ...args],
        { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', exit => {
        try { resolve({ exit, ...JSON.parse(stdout) }); } catch { reject(Error(stderr || 'Missing owner CLI response')); }
      });
      child.stdin.end(ownerKey + '\n');
    });
  }
  async function success(...args) {
    const reply = await op(...args);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply;
  }
  const view = await team('show', obligation);
  const work = view.teams[0].bindings.find(binding => binding.node.role === 'work');
  const review = view.teams[0].bindings.find(binding => binding.node.role === 'review');
  const bindings = [view.super, work, review];
  async function prepare() {
    await success('freeze');
    await hubMode('on', 'pilot');
    // The attached fake app-server answers the exact-thread idle read only while this marker exists.
    fs.writeFileSync(path.join(server.dir, 'detached-import-idle'), '');
    try {
      for (const item of bindings) {
        const result = await success('import', item.sessionId, String(item.bindingGeneration),
          ...(item.sessionId.startsWith('claude:') ? ['--acknowledge-local-idle'] : []));
        assert.equal(result.identity.state, 'managed');
      }
    } finally { fs.rmSync(path.join(server.dir, 'detached-import-idle'), { force: true }); }
  }
  return { ...pilot, op, success, prepare, hubMode, team, work, reviewBinding: review, superBinding: view.super };
}

test('R2 graph window restores both settled pilot receipts with their legacy fences', pilotBuild, async t => {
  const pilot = await cutoverFixture(t);
  const { server, company, operations, store, work, reviewBinding, superBinding } = pilot;
  for (const { sessionId } of [work, reviewBinding]) {
    const { snapshot } = await pilot.request(pilot.parent, { type: 'getAgentGraph' });
    const edge = snapshot.edges.find(edge => edge.from === pilot.owner && edge.to === sessionId);
    const result = await pilot.request(pilot.parent, { type: 'setAgentEdgePush',
      parent: edge.from, child: edge.to, kind: edge.kind, agentToken: pilot.operation.agentToken,
      expectedStoreRevision: snapshot.storeRevision, push: { questions: false, errors: false, turnEnd: false, milestones: [] } });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  await pilot.prepare();
  await pilot.success('hub');
  const settled = [];
  for (const binding of [work, reviewBinding]) {
    const id = randomUUID();
    const opKey = 'op:' + createHash('sha256').update('detached:' + id).digest('hex').slice(0, 48);
    const { receipt } = await pilot.control('send', binding.node.nodeKey, id, 'Check the completed inventory');
    assert.equal(receipt.status, 'admitted');
    const deadline = Date.now() + 8000;
    while (store.journal(opKey)?.state !== 'acknowledged') {
      assert.ok(Date.now() < deadline, 'pilot journal acknowledged');
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(operations.lookup(company, opKey).state, 'terminal');
    settled.push(opKey);
  }
  await pilot.success('freeze');
  for (const binding of [work, reviewBinding, superBinding]) await pilot.success('release', binding.sessionId);
  await pilot.hubMode('off', 'shadow');
  await pilot.success('legacy');
  const quote = ['--quote', 'Approve the fixture graph restore.', '--quote-date', '2026-12-19'];
  await pilot.team('shadow', 'off', ...quote);
  assert.equal((await pilot.team('graph-window', 'pause', ...quote)).paused, true);
  const readFences = () => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(store.file, { readOnly: true });
    try {
      return settled.map(key => ({ ...db.prepare(`SELECT j.state,j.units,f.confirmed,
        EXISTS(SELECT 1 FROM hub_existing_disposition e WHERE e.op_key=j.op_key) AS copied
        FROM hub_dispatch_journal j JOIN hub_legacy_fence f USING(op_key) WHERE j.op_key=?`).get(key) }));
    } finally { db.close(); }
  };
  const expected = settled.map(() => ({ state: 'acknowledged', units: 0, confirmed: 0, copied: 0 }));
  assert.deepEqual(readFences(), expected);
  let drain;
  const deadline = Date.now() + 8000;
  do {
    drain = await pilot.op('drain');
    if (drain.ok || !drain.graphDrain?.live && !drain.graphDrain?.admitting && !drain.graphDrain?.notifications) break;
    assert.ok(Date.now() < deadline, JSON.stringify(drain));
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (true);
  assert.equal(drain.ok, true, JSON.stringify(drain));
  assert.equal(drain.graphDrain.outstanding.copies, 0);
  await server.stop();
  const retained = fs.mkdtempSync(path.join(server.dir, 'retained-'));
  const members = fs.readdirSync(server.dir).filter(name => /^(graph|interlock)\.sqlite($|[.-])/.test(name));
  for (const name of members) fs.renameSync(path.join(server.dir, name), path.join(retained, name));
  const { graphFamilyOutstanding } = require('../out/backend/graphFamily.js');
  assert.equal(graphFamilyOutstanding(path.join(retained, 'graph.sqlite'), path.join(retained, 'interlock.sqlite'),
    path.join(retained, 'shadow.sqlite')).copies, 0);
  for (const name of members) fs.renameSync(path.join(retained, name), path.join(server.dir, name));
  await server.restart();
  assert.equal((await pilot.success('drain')).graphDrain.ready, true);
  assert.deepEqual(readFences(), expected);
  await pilot.success('resume-graph');
});

test('R2 graph window preserves a released worker during frozen input and admits it in legacy', pilotBuild, async t => {
  const pilot = await cutoverFixture(t);
  const { server, store, client, work, reviewBinding, superBinding } = pilot;
  await pilot.prepare();
  await pilot.success('hub');
  await pilot.success('freeze');
  await pilot.success('release', work.sessionId);
  const blocked = 'Check inventory while frozen';
  const offset = client.frames.length;
  client.send({ type: 'send', text: blocked, mode: 'edit' });
  await client.wait(frame => client.frames.indexOf(frame) >= offset && ['error', 'providerNotice'].includes(frame.type));
  assert.equal(store.identity(work.sessionId).state, 'plain');
  assert.equal(server.spawns.filter(event => event.type === 'nativeStart' && event.payload === blocked).length, 0);
  for (const binding of [reviewBinding, superBinding]) await pilot.success('release', binding.sessionId);
  await pilot.hubMode('off', 'shadow');
  await pilot.success('legacy');
  const allowed = 'Check inventory in legacy';
  const plain = client.frames.length;
  client.send({ type: 'send', text: allowed, mode: 'edit' });
  await client.wait(frame => client.frames.indexOf(frame) >= plain && frame.type === 'done');
  assert.equal(server.spawns.filter(event => event.type === 'nativeStart' && event.payload === allowed).length, 1);
});

test('R3 graph window freezes released Claude and Codex while another company stays plain', pilotBuild, async t => {
  const pilot = await cutoverFixture(t, { provider: 'claude' });
  const { server, parent, client, store, work, reviewBinding, superBinding } = pilot;
  const other = await server.connect(path.join(server.dir, 'ordinary-other-company'));
  other.send({ type: 'send', text: 'Prepare the stock ledger', mode: 'edit' });
  const otherId = (await other.wait(frame => frame.type === 'sessionId')).id;
  await other.wait(frame => frame.type === 'done');
  const { DatabaseSync } = require('node:sqlite');
  const graph = new DatabaseSync(path.join(server.dir, 'graph.sqlite'));
  try {
    const node = { id: otherId, company: 'Sonar', role: 'orchestrator', providerId: 'claude',
      workspace: path.join(server.dir, 'ordinary-other-company'), title: 'Other company',
      goal: 'ordinary-stock', createdAt: 1, updatedAt: 1 };
    graph.prepare('INSERT INTO graph_nodes VALUES (?,?)').run(node.id, JSON.stringify(node));
  } finally { graph.close(); }
  // The Claude super keeps an idle process after its turn; the local proof needs it stopped first.
  assert.equal((await pilot.request(parent, { type: 'stop' })).type, 'sessionStopAccepted');
  await pilot.prepare();
  await pilot.success('hub');
  await pilot.success('freeze');
  for (const binding of [superBinding, work, reviewBinding]) await pilot.success('release', binding.sessionId);
  async function send(panel, text, shouldWrite) {
    const offset = panel.frames.length;
    panel.send({ type: 'send', text, mode: 'edit' });
    const reply = await panel.wait(frame => panel.frames.indexOf(frame) >= offset && ['done', 'error', 'providerNotice'].includes(frame.type));
    const writes = server.spawns.filter(frame => ['nativeClaudeStart', 'nativeStart'].includes(frame.type) && frame.payload === text);
    assert.equal(writes.length, shouldWrite ? 1 : 0, JSON.stringify(reply));
    if (shouldWrite) assert.equal(reply.type, 'done');
    else assert.match(JSON.stringify(reply), /hub_company_frozen/);
  }
  await send(parent, 'Frozen inventory supervisor input', false);
  await send(client, 'Frozen inventory worker input', false);
  await send(other, 'Verify unrelated stock company', true);
  assert.equal(store.identity(superBinding.sessionId).state, 'plain');
  assert.equal(store.identity(work.sessionId).state, 'plain');
  await pilot.hubMode('off', 'shadow');
  await pilot.success('legacy');
  await send(parent, 'Legacy supervisor inventory input', true);
  await send(client, 'Legacy worker inventory input', true);
});

test('S3a R1-1 and R1-6: two complete pilot windows preserve receipts on unchanged bindings', pilotBuild, async t => {
  const pilot = await cutoverFixture(t);
  const { server, company, owner, operations, store, work, reviewBinding, superBinding } = pilot;
  let parent = pilot.parent;
  let controllerEnv = pilot.controllerEnv;
  const old = [];
  async function control(action, binding, id, label) {
    const { stdout } = await pilot.runController([action, '--company', company, '--goal', pilot.goal,
      '--key', binding.node.nodeKey, '--operation-id', id, ...(action === 'send' ? ['--detach', '--text', label] : [])], controllerEnv);
    return JSON.parse(stdout);
  }
  for (const cycle of [1, 2]) {
    await pilot.prepare();
    assert.equal((await pilot.success('hub')).status.generation, (cycle - 1) * 4 + 2);
    const mark = server.spawns.length;
    parent.send({ type: 'send', mode: 'edit', text: 'Hold inventory' });
    const admission = () => server.spawns.slice(mark).find(frame => frame.type === 'shadowReply' && frame.method === 'admit'
      && frame.args.principal === 'owner-ui');
    await until(() => admission() && operations.lookup(company, admission().args.operationKey).state === 'admitted');
    assert.equal(matchingStarts(server, owner, 'Hold inventory'), 1);
    for (const binding of [work, reviewBinding]) {
      const id = `window-${cycle}-${binding.node.role}`;
      const label = `Check ${binding.node.role} inventory in window ${cycle}`;
      const sent = await control('send', binding, id, label);
      assert.equal(sent.status, 'admitted');
      await until(() => server.spawns.some(frame => frame.type === 'shadowReply' && frame.method === 'report'
        && frame.args.state === 'terminal' && frame.args.nativeTurn === sent.turnId));
      const receipt = await control('receipt', binding, id);
      assert.deepEqual([receipt.status, receipt.turnId, matchingStarts(server, binding.sessionId, label)],
        ['terminal', sent.turnId, 1]);
      old.push({ binding, id, label, turnId: sent.turnId });
    }
    assert.equal((await pilot.request(parent, { type: 'stop' })).type, 'sessionStopAccepted');
    const ownerOp = admission().args.operationKey;
    await until(() => operations.lookup(company, ownerOp).state === 'terminal');
    assert.deepEqual([store.journal(ownerOp).state, store.journal(ownerOp).units], ['terminal', 3]);
    await pilot.success('freeze');
    const blocked = await pilot.op('release', owner);
    assert.equal(blocked.code, 'hub_transition_outstanding');
    assert.ok(blocked.outstanding.some(row => row.operationKey === ownerOp && row.state === 'terminal'));
    await server.restart();
    await until(() => store.journal(ownerOp).state === 'acknowledged');
    assert.equal(store.journal(ownerOp).units, 0);
    for (const binding of [work, reviewBinding, superBinding]) await pilot.success('release', binding.sessionId);
    await pilot.hubMode('off', 'shadow');
    assert.equal((await pilot.success('legacy')).status.generation, cycle * 4);

    parent = await server.connect(server.dir, owner);
    parent.send({ type: 'send', mode: 'edit', text: 'Check resumed inventory' });
    await parent.wait(frame => frame.type === 'done', 5000);
    // A restart leaves the workers cold; the next window imports them only once they are attached again.
    for (const binding of [work, reviewBinding]) {
      const attached = await server.connect(binding.node.workspace, binding.sessionId);
      attached.send({ type: 'send', mode: 'edit', text: `Attach ${binding.node.role} runtime after window ${cycle}` });
      await attached.wait(frame => frame.type === 'done', 5000);
    }
    await until(() => server.spawns.some(frame => frame.type === 'identity' && frame.id === owner));
    const caller = server.spawns.find(frame => frame.type === 'identity' && frame.id === owner);
    controllerEnv = { ...controllerEnv, ARGUS_AGENT_TOKEN: caller.agentToken };
    for (const { binding, id, label, turnId } of old) {
      const receipt = await control('receipt', binding, id);
      const replay = await control('send', binding, id, label);
      assert.deepEqual([receipt.status, receipt.turnId, replay.status, replay.turnId, matchingStarts(server, binding.sessionId, label)],
        ['terminal', turnId, 'terminal', turnId, 0]);
    }
    const fresh = `Check fresh legacy inventory after window ${cycle}`;
    const legacyId = `legacy-window-${cycle}`;
    const accepted = await control('send', work, legacyId, fresh);
    assert.ok(accepted.turnId);
    assert.equal(matchingStarts(server, work.sessionId, fresh), 1);
    const deadline = Date.now() + 5000;
    while ((await control('receipt', work, legacyId)).status !== 'terminal') {
      assert.ok(Date.now() < deadline, 'legacy send settled before the next cutover');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const plain = await server.connect(path.join(server.dir, 'ordinary'), undefined, `plain-${cycle}`);
    plain.send({ type: 'configureSession', providerId: 'codex', model: 'inventory-model', effort: 'low' });
    await plain.wait(frame => frame.type === 'sessionConfigured');
    const label = `Check ordinary shipping after window ${cycle}`;
    plain.send({ type: 'send', mode: 'edit', text: label });
    const plainId = (await plain.wait(frame => frame.type === 'sessionId')).id;
    await plain.wait(frame => frame.type === 'done', 5000);
    assert.equal(matchingStarts(server, plainId, label), 1);
  }
});

test('S3a R1-4: a pinned receipt lookup acknowledges a matching terminal fact before release', pilotBuild, async t => {
  const pilot = await cutoverFixture(t);
  const { server, reviewBinding: review, store, operations, company } = pilot;
  await pilot.prepare();
  await pilot.success('hub');
  fs.writeFileSync(path.join(server.dir, 'drop-terminal-ack'), '');
  const id = 'receiving-ack';
  const label = 'Check receiving acknowledgment';
  const sent = await pilot.control('send', review.node.nodeKey, id, label);
  assert.equal(sent.receipt?.status, 'admitted');
  const dropped = () => server.spawns.find(frame => frame.type === 'droppedTerminalAck' && frame.args.nativeTurn === sent.receipt.turnId);
  await until(dropped);
  const opKey = dropped().args.operationKey;
  assert.equal(operations.lookup(company, opKey).state, 'terminal');
  await pilot.success('freeze');
  assert.equal((await pilot.op('release', review.sessionId)).code, 'hub_transition_outstanding');
  const receipt = (await pilot.control('receipt', review.node.nodeKey, id)).receipt;
  assert.deepEqual([receipt.status, receipt.turnId], ['terminal', sent.receipt.turnId]);
  const replay = (await pilot.control('send', review.node.nodeKey, id, label)).receipt;
  assert.deepEqual([replay.status, replay.turnId], ['terminal', sent.receipt.turnId]);
  assert.equal(matchingStarts(server, review.sessionId, label), 1);
  assert.equal((await pilot.success('release', review.sessionId)).identity.state, 'plain');
  assert.deepEqual([store.journal(opKey).state, store.journal(opKey).units], ['acknowledged', 0]);
  assert.equal(store.journal(opKey).version, dropped().args.version + 1);
});

test('S3a R1-5: leaving Hub pilot after import keeps Argus frozen at activation', pilotBuild, async t => {
  const pilot = await cutoverFixture(t);
  await pilot.prepare();
  await pilot.hubMode('off', 'shadow');
  const reply = await pilot.op('hub');
  assert.equal(reply.code, 'pilot_mode_off', JSON.stringify(reply));
  const { status } = await pilot.success('status');
  assert.deepEqual([status.mode, status.generation], ['frozen', 1]);
  const label = 'Check shipment activation guard';
  assert.notEqual((await pilot.control('send', pilot.work.node.nodeKey, 'shadow-activation', label)).exit, 0);
  assert.equal(matchingStarts(pilot.server, pilot.work.sessionId, label), 0);
  assert.equal(pilot.server.spawns.filter(frame => frame.type === 'shadowCall' && frame.method === 'admit').length, 0);
});

test('S3a pinned controller admits Work and Review, refuses a cold outage and replays after rollback', pilotBuild, async t => {
  const setup = await pilotFixture(t);
  const { server, owner, operation, request, parent, review, company, goal, store, control, projection, closeHub, reopenHub, rollback } = setup;
  const native = () => server.spawns.filter(frame => frame.type === 'nativeStart').length;
  const before = native();
  await closeHub();
  const offline = await control('send', 'worker', 'pilot-work');
  assert.equal(offline.receipt?.outcome, 'hub_unavailable', JSON.stringify(offline));
  assert.equal(offline.exit, 2);
  assert.equal(native(), before);
  await reopenHub();
  parent.frames.length = 0;
  parent.send({ type: 'getServerInfo' });
  assert.equal((await parent.wait(frame => frame.type === 'serverInfo')).capabilities.agentGraph.teamAdapter, 1);
  const graphReply = await request(parent, { type: 'getAgentGraph' });
  const pilotScope = graphReply.snapshot.scopes.find(scope => scope.company === company && scope.goal === goal);
  assert.deepEqual(Object.keys(pilotScope.data.workers).sort(), ['review', 'worker']);
  assert.equal(graphReply.snapshot.edges.filter(edge => edge.from === owner && edge.grantId).length, 2);
  for (const [workerKey, id] of [['worker', 'pilot-work'], ['review', 'pilot-review']]) {
    const sent = await control('send', workerKey, id);
    assert.equal(sent.exit, 0, JSON.stringify(sent));
    assert.ok(sent.receipt.turnId);
    const deadline = Date.now() + 5000;
    while (true) {
      const report = server.spawns.find(frame => frame.type === 'shadowReply' && frame.method === 'report' && frame.args.state === 'terminal'
        && frame.args.nativeTurn === sent.receipt.turnId);
      if (report) break;
      assert.ok(Date.now() < deadline, 'terminal fact reached the private Hub');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal((await control('receipt', workerKey, id)).receipt.status, 'terminal');
  }
  assert.equal(native(), before + 2);
  const work = projection.teams[0].bindings.find(binding => binding.sessionId === operation.sessionId);
  const reserveFence = path.join(server.dir, 'pilot-readopt-before-reserve');
  fs.writeFileSync(reserveFence, work.sessionId);
  const reAdopted = await control('send', 'worker', 'pilot-entry-readopt');
  assert.equal(fs.existsSync(reserveFence), false);
  assert.equal(reAdopted.receipt?.outcome, 'hub_identity_changed', JSON.stringify(reAdopted));
  assert.equal(native(), before + 2);
  for (const [id, refusal] of [['pilot-readopt-frame', 'hub_identity_changed'], ['pilot-stop-frame', 'hub_cancelled'],
    ['pilot-regrant-frame', 'detached_binding_changed']]) {
    const pause = path.join(server.dir, 'detached-pause'), ready = path.join(server.dir, 'detached-ready');
    if (fs.existsSync(ready)) fs.unlinkSync(ready);
    fs.writeFileSync(pause, '');
    const sending = control('send', 'worker', id);
    let stop;
    try {
      await until(() => fs.existsSync(ready));
      if (refusal === 'hub_identity_changed') {
        // An ordinary release is already blocked by the outstanding reservation.
        // Inject a persisted version change to exercise the independent native-frame fence.
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(store.file);
        try { db.prepare('UPDATE hub_identity SET version=version+1 WHERE key=?').run(work.sessionId); }
        finally { db.close(); }
      } else if (refusal === 'hub_cancelled') {
        const generation = store.cancellation(work.sessionId);
        stop = request(setup.client, { type: 'stop' });
        await until(() => store.cancellation(work.sessionId) > generation);
      } else {
        fs.writeFileSync(path.join(server.dir, 'detached-pilot-regrant'), JSON.stringify({ owner, target: work.sessionId }));
      }
    } finally { fs.unlinkSync(pause); }
    if (stop) assert.equal((await stop).type, 'sessionStopAccepted');
    const refused = await sending;
    assert.equal(refused.receipt?.outcome, refusal, JSON.stringify(refused));
    assert.equal(native(), before + 2);
  }
  const holdAdmission = path.join(server.dir, 'pilot-hold-admission');
  fs.writeFileSync(holdAdmission, '');
  const stoppedDuringAdmission = control('send', 'review', 'pilot-stop-admission');
  try {
    await until(() => fs.existsSync(path.join(server.dir, 'pilot-admission-ready')));
    const cancelled = await request(review, { type: 'stop' });
    assert.equal(cancelled.type, 'sessionStopAccepted');
  } finally { fs.unlinkSync(holdAdmission); }
  const stopped = await stoppedDuringAdmission;
  assert.equal(stopped.receipt?.outcome, 'hub_cancelled', JSON.stringify(stopped));
  assert.equal(native(), before + 2);
  parent.frames.length = 0;
  parent.send({ type: 'send', mode: 'edit', text: 'Owner checks the isolated pilot' });
  await parent.wait(frame => frame.type === 'done');
  const ownerAdmit = server.spawns.find(frame => frame.type === 'shadowReply' && frame.method === 'admit' && frame.args.principal === 'owner-ui');
  assert.equal(ownerAdmit?.reply.result, 'authorized');
  await until(() => server.spawns.some(frame => frame.type === 'shadowReply' && frame.method === 'report'
    && frame.args.operationKey === ownerAdmit.args.operationKey && frame.args.state === 'terminal'));
  assert.equal(native(), before + 3);
  const proof = await control('receipt', 'review', 'pilot-review');
  const reviewId = projection.teams[0].bindings.find(binding => binding.node.role === 'review').sessionId;
  rollback();
  const replay = await control('send', 'review', 'pilot-review');
  assert.equal(replay.receipt.status, 'terminal');
  assert.equal(replay.receipt.turnId, proof.receipt.turnId);
  assert.equal(matchingStarts(server, reviewId, 'Check the pilot inventory'), 1);
  const ordinary = await server.connect();
  ordinary.send({ type: 'send', text: 'Verify ordinary capacity recovery' });
  await ordinary.wait(frame => frame.type === 'done');
  assert.ok(server.spawns.some(frame => frame.type === 'ordinaryCapacityWrite'));
});

function matchingStarts(server, sessionId, payload) {
  return server.spawns.filter(frame => frame.type === 'nativeStart' && frame.sessionId === sessionId
    && frame.payload?.replace(/^\u{1F916} /u, '') === payload).length;
}

test('S3a round 1: the real controller refuses fresh setup and the pilot command matrix', pilotBuild, async t => {
  const pilot = await pilotFixture(t, { workOnly: true });
  const { server, parent, operation, request, company, goal, runController, controllerEnv, closeHub } = pilot;
  const scope = { company, goal };
  const read = scopeFields => request(parent, { type: 'getAgentScope', ...scopeFields });
  const before = (await read(scope)).scope;
  const { ARGUS_AGENT_TOKEN: _token, ARGUS_AGENT_SCOPE_TOKEN: _scopeToken, ...ownerEnv } = controllerEnv;
  const total = () => server.spawns.filter(f => f.type === 'nativeStart').length;
  const nativeBefore = total();
  await closeHub();
  const fresh = ['run', '--company', company, '--goal', goal, '--key', 'second-review', '--role', 'review',
    '--model', 'inventory-model', '--effort', 'low', '--mode', 'plan', '--text', 'Pilot fresh setup must refuse'];
  await assert.rejects(runController(fresh, ownerEnv), /requires S3b/);
  const legacyEdit = { ...before.data, goal: { ...before.data.goal, title: 'Changed pilot title' } };
  const commands = [
    { type: 'updateAgentScope', expectedRevision: before.revision, data: legacyEdit },
    { type: 'reserveAgentTurn', fresh: true, key: 'second-review', worker: { ...pilot.worker, role: 'review', mode: 'plan' } },
    { type: 'reserveAgentTurn', fresh: false, key: 'worker' },
    { type: 'linkAgents', child: null, key: 'second-review' },
    { type: 'linkAgents', parent: pilot.owner, child: operation.sessionId, kind: 'delegates', omitCompany: true },
    { type: 'unlinkAgents', parent: pilot.owner, child: operation.sessionId, kind: 'delegates', omitCompany: true },
    { type: 'setAgentEdgePush', parent: pilot.owner, child: operation.sessionId, kind: 'delegates', omitCompany: true },
    { type: 'enableReviewSlots', expectedRevision: before.revision },
    { type: 'recordCorrection', deliverable: 'inventory', correctionId: 'round-two' },
    { type: 'sendWhenIdle', ...operation, text: 'No queued writes' },
    { type: 'requestRelay', sessionId: operation.sessionId, agentToken: operation.agentToken, operationId: 'pilot-relay', omitCompany: true },
    { type: 'cancelRelay', agentToken: operation.agentToken, operationId: 'pilot-relay', omitCompany: true },
    { type: 'archiveAgentScope', expectedStatus: 'done' }, { type: 'unarchiveAgentScope' }, { type: 'registerAgentSuper' },
  ];
  for (const { omitCompany, ...command } of commands) {
    const response = await request(parent, { ...(omitCompany ? {} : scope), ...command });
    assert.equal(response.error?.code, 'hub_s3b_only', JSON.stringify(response));
  }
  assert.deepEqual((await read(scope)).scope, before);
  assert.equal(total(), nativeBefore);
  assert.equal((await request(parent, { type: 'getAgentGraph' })).ok, true);
  assert.deepEqual((await request(parent, { type: 'getIdleQueue', ...scope })).entries, []);
  const plain = { company: 'inventory', goal: 'parallel' };
  const data = { ...before.data, workers: {} };
  // Unlike the base, caller identity now fences a pilot session even for an unrelated company.
  assert.equal((await request(parent, { type: 'updateAgentScope', ...plain, expectedRevision: 0, data })).error?.code, 'hub_s3b_only');
  const ordinary = await server.connect();
  assert.equal((await request(ordinary, { type: 'updateAgentScope', ...plain, expectedRevision: 0, data })).ok, true);
  const plainParent = await server.connect();
  plainParent.send({ type: 'configureSession', providerId: 'codex', model: 'inventory-model', effort: 'low' });
  await plainParent.wait(frame => frame.type === 'sessionConfigured');
  plainParent.send({ type: 'send', text: 'Prepare plain inventory' });
  const plainId = (await plainParent.wait(frame => frame.type === 'sessionId')).id;
  await plainParent.wait(frame => frame.type === 'done');
  await pilot.registerWorker(ordinary, plain, 'worker', pilot.worker, 1, plainId);
  assert.equal(total(), nativeBefore + 2);
});

test('S3a round 1: pinned controller sends Work during its owner turn and Review during Work', pilotBuild, async t => {
  const { server, owner, operation, control, request, parent, client, projection, operations, company } = await pilotFixture(t);
  const review = projection.teams[0].bindings.find(binding => binding.node.role === 'review');
  parent.send({ type: 'send', mode: 'edit', text: 'Hold inventory' });
  const ownerFact = () => server.spawns.find(f => f.type === 'shadowReply' && f.method === 'admit' && f.args.principal === 'owner-ui');
  await until(() => ownerFact() && operations.lookup(company, ownerFact().args.operationKey).state === 'admitted');
  const work = await control('send', 'worker', 'parallel-work', 'Hold inventory');
  assert.equal(work.exit, 0, JSON.stringify(work));
  assert.equal(work.receipt.status, 'admitted');
  const competing = await control('send', 'worker', 'parallel-work-conflict');
  assert.notEqual(competing.exit, 0);
  assert.equal(matchingStarts(server, operation.sessionId, 'Check the pilot inventory'), 0);
  const independent = await control('send', 'review', 'parallel-review');
  assert.equal(independent.exit, 0, JSON.stringify(independent));
  assert.equal(matchingStarts(server, owner, 'Hold inventory'), 1);
  assert.equal(matchingStarts(server, operation.sessionId, 'Hold inventory'), 1);
  assert.equal(matchingStarts(server, review.sessionId, 'Check the pilot inventory'), 1);
  assert.equal((await request(client, { type: 'stop' })).type, 'sessionStopAccepted');
  assert.equal((await request(parent, { type: 'stop' })).type, 'sessionStopAccepted');
});

test('S3a round 2: Claude supervises a pinned child and Stop fences its matching stdin frame', pilotBuild, async t => {
  const { server, owner, control, request, parent, store, operations, company } = await pilotFixture(t, { provider: 'claude', workOnly: true });
  const trace = () => server.spawns.filter(frame => frame.type === 'nativeClaudeStart' && frame.sessionId === owner);
  const stop = path.join(server.dir, 'detached-claude-stop-at-frame');
  fs.writeFileSync(stop, '');
  parent.frames.length = 0;
  parent.send({ type: 'send', mode: 'edit', text: 'Claude input fenced at its own stdin' });
  await parent.wait(frame => frame.type === 'done' && frame.interrupted);
  const fence = server.spawns.find(frame => frame.type === 'claudeFrameStop' && frame.sessionId === owner);
  assert.ok(fence?.pid);
  assert.equal(trace().some(frame => frame.payload === 'Claude input fenced at its own stdin'), false);
  await until(() => server.spawns.some(frame => frame.type === 'shadowReply' && frame.method === 'report' && frame.args.state === 'abandoned'));
  parent.send({ type: 'send', mode: 'edit', text: 'Hold inventory' });
  await until(() => trace().some(frame => frame.payload === 'Hold inventory'));
  assert.equal(trace().find(frame => frame.payload === 'Hold inventory').pid, fence.pid);
  const held = server.spawns.filter(frame => frame.type === 'shadowReply' && frame.method === 'admit' && frame.args.principal === 'owner-ui').at(-1);
  const child = await control('send', 'worker', 'claude-supervised-work');
  assert.equal(child.exit, 0, JSON.stringify(child));
  assert.ok(child.receipt.turnId);
  assert.equal(store.journal(held.args.operationKey).state, 'admitted');
  assert.equal(operations.lookup(company, held.args.operationKey).state, 'admitted');
  assert.equal((await request(parent, { type: 'stop' })).type, 'sessionStopAccepted');
});

for (const initial of ['terminal', 'admitted', 'restart']) test(`S3a Hub-only ${initial} receipt survives recovery without replaying native input`, pilotBuild, async t => {
  const { server, owner, parent, operation, request, company, store, control, operations, rollback } = await pilotFixture(t);
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const parentNode = snapshot.nodes.find(node => node.id === owner);
  const target = snapshot.nodes.find(node => node.id === operation.sessionId);
  const edge = snapshot.edges.find(edge => edge.from === owner && edge.to === target.id);
  const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const binding = store.managedNode(target.id).identity;
  const graphIdentity = hash([snapshot.storeId, company, operation.goal, operation.key, owner, parentNode.createdAt,
    target.id, target.createdAt, target.role, target.workspace, edge.kind, edge.grantId]);
  const operationId = 'remote-terminal';
  const payload = 'The Hub already knows this inventory turn';
  const operationKey = 'op:' + createHash('sha256').update('detached:' + operationId).digest('hex').slice(0, 48);
  const turn = 'remote-inventory-turn';
  const digest = hash(['send', payload, binding.mode, target.id, binding.bindingGeneration, graphIdentity]);
  assert.equal(operations.admit({ operationKey, company, identityKey: target.id, callerKey: owner, principal: 'agent', kind: 'start',
    bindingGeneration: binding.bindingGeneration, expectedMode: binding.mode,
    digest }).result, 'authorized');
  operations.report({ operationKey, company, state: initial === 'admitted' ? 'admitted' : 'terminal', version: 3, nativeTurn: turn,
    ...(initial !== 'admitted' && { outcome: 'success' }) });
  const { DatabaseSync } = require('node:sqlite');
  const ledger = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'), { readOnly: true });
  try { assert.equal(ledger.prepare('SELECT 1 FROM detached_send_v1 WHERE operation=?').get(operationId), undefined); }
  finally { ledger.close(); }
  if (initial === 'restart') {
    const revision = snapshot.scopes.find(scope => scope.company === company && scope.goal === operation.goal).revision;
    const legacyDigest = hash(['send', payload, snapshot.storeId, edge.grantId, revision, binding.mode,
      binding.selection.model, binding.selection.effort]);
    store.reserve(operationKey, target.id, digest, { pid: server.info.pid, instance: 'prior-pilot-process' }, legacyDigest,
      undefined, { operationId, binding: graphIdentity, revision });
    store.markUnknown(operationKey);
    await server.restart();
    await until(() => store.journal(operationKey).state === 'acknowledged');
    const reopened = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'), { readOnly: true });
    try {
      const mirrored = reopened.prepare('SELECT status,native,outcome FROM detached_send_v1 WHERE operation=?').get(operationId);
      assert.deepEqual({ ...mirrored }, { status: 'terminal', native: turn, outcome: 'success' });
    } finally { reopened.close(); }
    assert.equal(matchingStarts(server, target.id, payload), 0);
    return;
  }
  const first = await control('send', 'worker', operationId, payload);
  assert.equal(first.receipt?.turnId, turn, JSON.stringify(first));
  assert.equal(first.receipt?.status, initial);
  if (initial === 'admitted') {
    operations.report({ operationKey, company, state: 'terminal', version: 4, nativeTurn: turn, outcome: 'success' });
    const reconcile = await control('send', 'review', 'reconcile-before-release');
    assert.equal(reconcile.exit, 0, JSON.stringify(reconcile));
    await until(() => server.spawns.some(frame => frame.type === 'shadowReply' && frame.method === 'report'
      && frame.args.state === 'terminal' && frame.args.nativeTurn === reconcile.receipt.turnId));
    assert.equal(store.existingDisposition(operationKey).state, 'terminal');
  }
  rollback();
  const read = await control('receipt', 'worker', operationId);
  const retry = await control('send', 'worker', operationId, payload);
  assert.equal(matchingStarts(server, target.id, payload), 0, JSON.stringify({ read, retry }));
  const terminal = { ...first.receipt, status: 'terminal', outcome: 'success' };
  // Start the fresh operation before checking the stale receipt so both effects appear in red evidence.
  const freshText = 'Fresh inventory after releasing the copied turn';
  const fresh = await control('send', 'worker', 'fresh-after-copied-turn', freshText);
  assert.deepEqual(read.receipt, terminal, JSON.stringify({ read, fresh }));
  assert.deepEqual(retry.receipt, terminal);
  assert.equal(fresh.exit, 0, JSON.stringify(fresh));
  assert.equal(matchingStarts(server, target.id, freshText), 1);
});

test('S3a round 1: rollback counting isolates the Review payload from supervisor native traffic', pilotBuild, async t => {
  const { server, owner, parent, review, projection, control, rollback } = await pilotFixture(t);
  const sessionId = projection.teams[0].bindings.find(binding => binding.node.role === 'review').sessionId;
  const payload = 'Rollback count review payload';
  review.frames.length = 0;
  const sent = await control('send', 'review', 'review-count', payload);
  assert.equal(sent.exit, 0, JSON.stringify(sent));
  await review.wait(frame => frame.type === 'done');
  const original = await control('receipt', 'review', 'review-count');
  assert.equal(original.receipt?.status, 'terminal');
  rollback();
  const nativeBeforeNotice = server.spawns.filter(f => f.type === 'nativeStart').length;
  parent.frames.length = 0;
  parent.send({ type: 'send', text: 'Notice for the supervisor about a completed child', mode: 'edit' });
  await parent.wait(frame => frame.type === 'done');
  assert.ok(server.spawns.filter(f => f.type === 'nativeStart').length > nativeBeforeNotice);
  const replay = await control('send', 'review', 'review-count', payload);
  assert.equal(replay.receipt?.turnId, original.receipt?.turnId);
  assert.equal(matchingStarts(server, owner, 'Notice for the supervisor about a completed child'), 1);
  assert.equal(matchingStarts(server, sessionId, payload), 1);
});

function reviewSlotsFixture(setup) {
  const { server, parent, request, operation, owner } = setup;
  const scope = { company: operation.company, goal: operation.goal };
  const token = operation.agentToken;
  const read = async () => (await request(parent, { type: 'getAgentScope', ...scope })).scope;
  const enable = async () => request(parent, { type: 'enableReviewSlots', ...scope, agentToken: token,
    expectedRevision: (await read()).revision });
  async function reviewer(key, focus, expanded = true) {
    const socket = await server.connect();
    const claim = { ...scope, key, agentToken: token,
      ...(expanded && { workerSlotsVersion: 1, slotClaimId: randomUUID() }) };
    const worker = { role: 'review', workspace: server.dir, providerId: 'codex', model: 'inventory-model',
      effort: 'low', title: 'Inventory review', profile: 'normal', sessionId: null, mode: 'plan',
      ...(expanded && { focus }) };
    return {
      socket, claim, worker,
      reserve: (target = socket) => request(target, { ...claim, type: 'reserveAgentTurn', fresh: true, worker }),
      async prepare(expectedRevision) {
        assert.equal((await request(socket, { type: 'configureSession', agentToken: token,
          providerId: worker.providerId, model: worker.model, effort: worker.effort })).type, 'sessionConfigured');
        return this.link(expectedRevision);
      },
      link: expectedRevision => request(socket, { ...claim, type: 'linkAgents', child: null, parent: owner,
        parentProviderId: 'claude', worker, expectedRevision }),
      async start() {
        socket.send({ type: 'send', text: 'Review inventory', mode: 'plan', agentToken: token });
        const registration = await socket.wait(frame => frame.type === 'agentRegistration');
        assert.equal(registration.ok, true, JSON.stringify(registration));
        assert.equal(registration.key, key);
        await socket.wait(frame => frame.type === 'done');
        return registration.sessionId;
      },
    };
  }
  return { scope, token, read, enable, reviewer };
}

test('A1 version skew retains legacy one Review slot and rejects expansion on v1', async t => {
  const setup = await fixture(t, false);
  const { parent, request, server } = setup;
  const slots = reviewSlotsFixture(setup);
  parent.send({ type: 'getServerInfo' });
  assert.equal((await parent.wait(frame => frame.type === 'serverInfo')).capabilities.agentGraph.workerSlots, undefined);
  assert.equal((await slots.enable()).error.code, 'graph_worker_slots_unavailable');
  const first = await slots.reviewer('review', undefined, false);
  const second = await slots.reviewer('other-review', undefined, false);
  assert.equal((await first.reserve()).ok, true);
  assert.equal((await second.reserve()).ok, false);
  assert.equal((await first.prepare((await slots.read()).revision)).pending, true);
  const sessionId = await first.start();
  const resume = await server.connect(server.dir, sessionId);
  assert.equal((await request(resume, { type: 'reserveAgentTurn', ...slots.scope, key: 'review', agentToken: slots.token })).sessionId, sessionId);
});

test('A1 two claims bind in reverse order after unrelated and sibling revisions', async t => {
  const setup = await fixture(t, true, undefined, true);
  const { parent, request, owner, server } = setup;
  const slots = reviewSlotsFixture(setup);
  const legacy = await slots.read();
  const seeded = await request(parent, { type: 'updateAgentScope', ...slots.scope, expectedRevision: legacy.revision,
    data: { ...legacy.data, reviewCycles: [{ deliverable: 'inventory', count: 1 }] } });
  assert.equal(seeded.ok, true);
  assert.equal((await slots.enable()).scope.data.reviewSlots, 2);
  parent.send({ type: 'getServerInfo' });
  const capabilities = (await parent.wait(frame => frame.type === 'serverInfo')).capabilities.agentGraph;
  assert.deepEqual(capabilities.workerSlots, { version: 1, work: 1, review: 2 });
  assert.equal(capabilities.managedApproval, 1);
  assert.equal(capabilities.detachedSend, 2);
  assert.equal(capabilities.sendWhenIdle, 1);
  const left = await slots.reviewer('review-ledger', 'Ledger reconciliation');
  const right = await slots.reviewer('review-orders', 'Order validation');
  assert.equal((await left.reserve()).slotClaimId, left.claim.slotClaimId);
  assert.equal((await left.reserve()).slotClaimId, left.claim.slotClaimId);
  const conflicting = await slots.reviewer('review-ledger', 'Concurrent claim');
  assert.equal((await conflicting.reserve()).ok, false);
  assert.equal((await right.reserve()).slotClaimId, right.claim.slotClaimId);
  const revision = (await slots.read()).revision;
  assert.equal((await left.prepare(revision)).pending, true);
  assert.equal((await left.link(revision)).pending, true);
  assert.equal((await right.prepare(revision)).pending, true);
  const prepared = await slots.read();
  const changed = { ...prepared.data, goal: { ...prepared.data.goal, title: 'Audited stock' } };
  assert.equal((await request(parent, { type: 'updateAgentScope', ...slots.scope, agentToken: slots.token,
    expectedRevision: prepared.revision, data: changed })).error.code, 'graph_worker_slots_incompatible');
  assert.equal((await request(parent, { type: 'updateAgentScope', ...slots.scope, agentToken: slots.token,
    expectedRevision: prepared.revision, workerSlotsVersion: 1, data: changed })).ok, true);
  assert.equal((await request(right.socket, { type: 'send', text: 'Use a different session mode',
    agentToken: slots.token, mode: 'edit' })).code, 'agent_forbidden');
  const rightSession = await right.start();
  const leftSession = await left.start();
  assert.notEqual(rightSession, leftSession);
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  for (const [id, entry] of [[leftSession, left], [rightSession, right]]) {
    assert.deepEqual(snapshot.nodes.find(node => node.id === id).workerSlot, { key: entry.claim.key, focus: entry.worker.focus });
    assert.deepEqual(snapshot.edges.filter(edge => edge.to === id).map(edge => [edge.from, edge.kind]), [[owner, 'reviews']]);
  }
  const saved = await slots.read();
  assert.equal(saved.data.goal.title, 'Audited stock');
  assert.equal(saved.data.workers['review-ledger'].sessionId, leftSession);
  assert.equal(saved.data.workers['review-orders'].sessionId, rightSession);
  const empty = await server.connect();
  assert.equal((await left.reserve(empty)).sessionId, leftSession);
  assert.equal((await left.reserve(empty)).replayed, true);
  const third = await slots.reviewer('review-extra', 'Extra slot');
  assert.equal((await third.reserve()).ok, false);

  const attached = await server.connect(server.dir, rightSession);
  const resume = { type: 'reserveAgentTurn', ...slots.scope, key: right.claim.key };
  const sibling = server.spawns.find(frame => frame.type === 'identity' && frame.id === leftSession).agentToken;
  assert.equal((await request(attached, { ...resume, agentToken: sibling })).ok, false);
  assert.equal((await request(attached, { ...resume, agentToken: slots.token })).sessionId, rightSession);
  const tokenless = await request(attached, { type: 'send', text: 'Unassigned inventory work', mode: 'plan' });
  assert.equal(tokenless.code, 'agent_forbidden');
  const forged = await request(empty, { type: 'linkAgents', parent: leftSession, child: rightSession, kind: 'reviews' });
  assert.equal(forged.error.code, 'graph_forbidden');
  assert.equal((await request(parent, { type: 'unlinkAgents', parent: owner, child: leftSession,
    kind: 'reviews', agentToken: slots.token })).ok, true);
  const revoked = await server.connect(server.dir, leftSession);
  assert.equal((await request(revoked, { ...resume, key: left.claim.key, agentToken: slots.token })).ok, false);
  attached.frames.length = 0;
  attached.send({ type: 'send', text: 'Continue reviewing orders', mode: 'plan', agentToken: slots.token });
  await attached.wait(frame => frame.type === 'done');

  const correction = { type: 'recordCorrection', ...slots.scope, deliverable: 'inventory', correctionId: 'round-two', agentToken: slots.token };
  const counts = await Promise.all([request(parent, correction), request(empty, correction)]);
  assert.deepEqual(counts.map(frame => frame.count), [2, 2], JSON.stringify(counts));
  assert.equal((await request(parent, { ...correction, correctionId: 'round-three' })).count, 3);
  assert.equal((await request(parent, correction)).count, 3);
  assert.equal((await request(parent, { ...correction, correctionId: 'round-four' })).error.code, 'graph_review_cycle_limit');
  const expected = await slots.read();
  await server.restart();
  const reopened = await server.connect();
  assert.deepEqual((await request(reopened, { type: 'getAgentScope', ...slots.scope })).scope, expected);
});

test('A1 last-slot contention registers exactly one reviewer', async t => {
  const setup = await fixture(t);
  const slots = reviewSlotsFixture(setup);
  assert.equal((await slots.enable()).ok, true);
  const first = await slots.reviewer('review-ledger', 'Ledger');
  assert.equal((await first.reserve()).ok, true);
  assert.equal((await first.prepare((await slots.read()).revision)).pending, true);
  await first.start();
  const candidates = await Promise.all([slots.reviewer('review-orders', 'Orders'), slots.reviewer('review-stock', 'Stock')]);
  const claims = await Promise.all(candidates.map(candidate => candidate.reserve()));
  assert.equal(claims.filter(claim => claim.ok).length, 1);
  const winner = candidates[claims.findIndex(claim => claim.ok)];
  const before = setup.server.spawns.filter(frame => frame.type === 'nativeStart').length;
  assert.equal((await winner.prepare((await slots.read()).revision)).pending, true);
  await winner.start();
  assert.equal(setup.server.spawns.filter(frame => frame.type === 'nativeStart').length, before + 1);
});

test('A1 reconnect reclaims an unused key and fences a prepared claim', async t => {
  const setup = await fixture(t);
  const slots = reviewSlotsFixture(setup);
  assert.equal((await slots.enable()).ok, true);
  const first = await slots.reviewer('review-ledger', 'Ledger');
  const disconnect = socket => new Promise(resolve => { socket.ws.once('close', resolve); socket.ws.close(); });
  assert.equal((await first.reserve()).ok, true);
  await disconnect(first.socket);
  const next = await slots.reviewer('review-ledger', 'Ledger');
  next.claim.slotClaimId = first.claim.slotClaimId;
  assert.equal((await next.reserve()).ok, true);
  assert.equal((await next.prepare((await slots.read()).revision)).pending, true);
  await disconnect(next.socket);
  assert.equal((await slots.read()).data.workers['review-ledger'], undefined);
  const third = await slots.reviewer('review-ledger', 'Ledger');
  third.claim.slotClaimId = first.claim.slotClaimId;
  assert.equal((await third.reserve()).ok, true);
  assert.equal((await third.prepare((await slots.read()).revision)).pending, true);
  const hold = marker(setup.server, 'slot-start-hold');
  fs.writeFileSync(hold, '');
  third.socket.send({ type: 'send', text: 'Review inventory', mode: 'plan', agentToken: slots.token });
  await until(() => fs.existsSync(marker(setup.server, 'slot-start-ready')));
  await disconnect(third.socket);
  const replay = await setup.server.connect();
  assert.equal((await third.reserve(replay)).error.code, 'graph_worker_claim_needs_reconciliation');
  assert.equal((await slots.read()).data.workers['review-ledger'].sessionId, null);
  fs.unlinkSync(hold);
});

test('A1 stopped supervisor resumes the same identity and binds exactly one reviewer grant', async t => {
  const setup = await fixture(t);
  const { parent, request, owner } = setup;
  const slots = reviewSlotsFixture(setup);
  assert.equal((await slots.enable()).ok, true);
  await silenceOrdinaryReports(setup);
  parent.frames.length = 0;
  parent.send({ type: 'send', text: 'Hold inventory' });
  await parent.wait(frame => frame.type === 'thinking_start');
  await request(parent, { type: 'stop' });
  await parent.wait(frame => frame.type === 'done' && frame.interrupted);
  const stopped = (await request(parent, { type: 'getAgentGraph' })).snapshot.nodes.find(node => node.id === owner);
  assert.equal(stopped.userStopped, true);
  assert.equal(stopped.stopGeneration, 1);
  parent.frames.length = 0;
  parent.send({ type: 'send', text: 'Prepare inventory' });
  await parent.wait(frame => frame.type === 'done');
  const identity = await request(parent, { type: 'whoami', agentToken: slots.token });
  assert.equal(identity.sessionId, owner, 'resume must keep the original supervisor identity');
  const reviewer = await slots.reviewer('review-resumed', 'Ledger');
  const reserved = await reviewer.reserve();
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  assert.equal((await reviewer.prepare((await slots.read()).revision)).pending, true);
  const id = await reviewer.start();
  assert.match(id, /^codex:/);
  const scope = await slots.read();
  assert.equal(scope.data.workers['review-resumed'].sessionId, id);
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const resumed = snapshot.nodes.find(node => node.id === owner);
  assert.equal(resumed.userStopped, false);
  assert.equal(resumed.stopGeneration, 1);
  assert.equal(snapshot.nodes.filter(node => node.id === id).length, 1);
  const grants = snapshot.edges.filter(edge => edge.to === id);
  assert.deepEqual(grants.map(edge => [edge.from, edge.kind]), [[owner, 'reviews']]);
  assert.ok(grants[0].grantId);
});

test('A1 unrelated authenticated sessions cannot edit expanded goal or coordinator metadata', async t => {
  const setup = await fixture(t);
  const { server, parent, request, operation, owner } = setup;
  const slots = reviewSlotsFixture(setup);
  assert.equal((await slots.enable()).ok, true);
  const observer = await server.connect(path.join(server.dir, 'observer'));
  observer.send({ type: 'send', text: 'Inspect inventory' });
  const other = (await observer.wait(frame => frame.type === 'sessionId')).id;
  await observer.wait(frame => frame.type === 'done');
  const unrelated = server.spawns.find(frame => frame.type === 'identity' && frame.id === other).agentToken;
  const original = await slots.read();
  const changes = [
    { ...original.data, goal: { ...original.data.goal, title: 'Unrelated inventory' } },
    { ...original.data, goal: { ...original.data.goal, status: 'blocked' } },
    { ...original.data, coordinatorConfiguration: { sessionId: other, reason: 'Unrelated editor' } },
  ];
  const edit = { type: 'updateAgentScope', ...slots.scope, workerSlotsVersion: 1, expectedRevision: original.revision };
  for (const data of changes) {
    const reply = await request(observer, { ...edit, agentToken: unrelated, data });
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.deepEqual(await slots.read(), original);
  }
  const attached = await server.connect(server.dir, operation.sessionId);
  assert.equal((await request(attached, { type: 'reserveAgentTurn', ...slots.scope,
    key: operation.key, agentToken: slots.token })).ok, true);
  const binding = original.data.workers[operation.key];
  assert.equal((await request(attached, { ...edit, agentToken: slots.token,
    data: { ...original.data, workers: { ...original.data.workers, [operation.key]: { ...binding, title: 'Reserved inventory' } } } })).ok, true);
  const saved = await slots.read();
  assert.equal(saved.data.workers[operation.key].title, 'Reserved inventory');
  const host = await server.connect(server.dir, undefined, 'fixture-approved-operator');
  assert.equal((await request(host, { ...edit, expectedRevision: saved.revision,
    data: { ...saved.data, coordinatorConfiguration: { sessionId: owner } } })).ok, true);
});

test('A1 replays only the original immutable launch metadata without a second native start', async t => {
  const setup = await fixture(t);
  const { server, request } = setup;
  const slots = reviewSlotsFixture(setup);
  assert.equal((await slots.enable()).ok, true);
  const reviewer = await slots.reviewer('review-ledger', 'Ledger');
  assert.equal((await reviewer.reserve()).ok, true);
  assert.equal((await reviewer.prepare((await slots.read()).revision)).pending, true);
  const id = await reviewer.start();
  const attached = await server.connect(server.dir, id);
  const key = reviewer.claim.key;
  assert.equal((await request(attached, { type: 'reserveAgentTurn', ...slots.scope,
    key, agentToken: slots.token })).ok, true);
  const saved = await slots.read();
  const original = saved.data.workers[key];
  const update = { type: 'updateAgentScope', ...slots.scope, workerSlotsVersion: 1,
    expectedRevision: saved.revision, agentToken: slots.token };
  const edited = { ...original, mode: 'edit', title: 'Different review' };
  const edit = binding => request(attached, { ...update,
    data: { ...saved.data, workers: { ...saved.data.workers, [key]: binding } } });
  assert.equal((await edit({ ...edited, slotLaunch: { ...original.slotLaunch, mode: 'edit' } })).ok, false);
  assert.deepEqual(await slots.read(), saved);
  assert.equal((await edit(edited)).ok, true);
  assert.equal((await slots.read()).data.workers[key].mode, 'edit');
  const before = server.spawns.filter(frame => frame.type === 'nativeStart').length;
  const other = await server.connect();
  const replay = await reviewer.reserve(other);
  assert.equal(replay.sessionId, id);
  assert.equal(replay.replayed, true);
  for (const change of [{ mode: 'edit' }, { model: 'other-model' }, { title: 'Different review' }, { thinking: true },
    { workspace: path.join(server.dir, 'another-workspace') }, { focus: 'Orders' }, { providerId: 'claude' }]) {
    const reply = await request(other, { ...reviewer.claim, type: 'reserveAgentTurn', fresh: true,
      worker: { ...reviewer.worker, ...change } });
    assert.equal(reply.error?.code, 'graph_worker_conflict', JSON.stringify(reply));
  }
  assert.equal(server.spawns.filter(frame => frame.type === 'nativeStart').length, before);
});

for (const action of ['replay', 'recordCorrection']) test(`SP-S6 correction: review slot ${action} checks its stored pilot worker`, async t => {
  const setup = await fixture(t, true, undefined, false, 'claude', undefined, true);
  const { server, request, parent } = setup;
  const slots = reviewSlotsFixture(setup);
  assert.equal((await slots.enable()).ok, true);
  const reviewer = await slots.reviewer('review-ledger', 'Ledger');
  assert.equal((await reviewer.reserve()).ok, true);
  assert.equal((await reviewer.prepare((await slots.read()).revision)).pending, true);
  const id = await reviewer.start();
  const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
  const authority = new HubInterlockStore(path.join(server.dir, 'interlock.sqlite'));
  authority.beginTransition(id, 'adopt', 'slot-pilot', 'scub111g');
  authority.resolveTransition(id, 'slot-pilot', 'commit', { bindingGeneration: 1 });
  authority.setCompanyMode('scub111g', 'hub', 1);
  const before = await slots.read();
  const writes = server.spawns.filter(frame => frame.type === 'nativeStart').length;
  const result = action === 'replay' ? await reviewer.reserve(await server.connect())
    : await request(parent, { ...slots.scope, type: 'recordCorrection', agentToken: slots.token,
      deliverable: 'inventory', correctionId: 'inventory-fix' });
  assert.equal(result.error?.code, 'hub_s3b_only', JSON.stringify(result));
  assert.deepEqual(await slots.read(), before);
  assert.equal(server.spawns.filter(frame => frame.type === 'nativeStart').length, writes);
});

for (const scenario of ['activation', 'retained release', 'explicit cleanup', 'disconnect cleanup', 'ordinary cleanup']) {
  test(`SP-S6 delayed review slot handles ${scenario}`, async t => {
    const setup = await fixture(t, true, undefined, false, 'claude', undefined, true, undefined, 'scub111g');
    const { server, request, operation } = setup;
    const slots = reviewSlotsFixture(setup);
    const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
    const authority = new HubInterlockStore(path.join(server.dir, 'interlock.sqlite'));
    if (scenario !== 'activation') authority.setCompanyMode(slots.scope.company, 'hub', 1);
    assert.equal((await slots.enable()).ok, true);
    const slot = await slots.reviewer('review-delayed', 'Ledger');
    assert.equal((await slot.reserve()).ok, true);
    const revision = (await slots.read()).revision;
    assert.equal((await slot.prepare(revision)).pending, true);
    const prepared = await slots.read();
    const writes = () => server.spawns.filter(frame => frame.type === 'nativeStart').length;
    const before = writes();
    const sibling = operation.sessionId, company = slots.scope.company;
    const replay = scenario === 'activation' || scenario === 'retained release';
    if (scenario !== 'ordinary cleanup') {
      authority.beginTransition(sibling, 'adopt', 'adopt-sibling', company);
      authority.resolveTransition(sibling, 'adopt-sibling', 'commit', { bindingGeneration: 1,
        ...(scenario !== 'activation' && { node: { role: 'work', nodeKey: 'receiving', workspace: server.dir,
          parent: 'super', team: replay ? 'inventory-pilot' : slots.scope.goal } }) });
      if (scenario === 'activation') authority.setCompanyMode(company, 'hub', 2);
      if (scenario === 'retained release') {
        authority.beginTransition(sibling, 'release', 'release-sibling', company);
        assert.equal(authority.identity(sibling).state, 'pending');
      }
      assert.equal((await slot.reserve(await server.connect())).error?.code, 'hub_s3b_only');
    }
    if (replay) {
      assert.equal((await slot.link(revision)).error?.code, 'hub_s3b_only');
      assert.deepEqual(await slots.read(), prepared);
    } else {
      if (scenario === 'disconnect cleanup') {
        await new Promise(resolve => { slot.socket.ws.once('close', resolve); slot.socket.ws.close(); });
      } else assert.equal((await request(slot.socket, { type: 'releaseAgentTurn' })).ok, true);
      const after = await slots.read();
      if (scenario === 'ordinary cleanup') {
        assert.equal(after.data.workers[slot.claim.key], undefined);
        assert.equal(after.revision, prepared.revision + 1);
      } else assert.deepEqual(after, prepared);
      if (scenario !== 'ordinary cleanup') {
        authority.setCompanyMode(company, 'legacy', 3);
        assert.equal((await slot.reserve(await server.connect())).error?.code, 'graph_worker_claim_needs_reconciliation');
      }
    }
    assert.equal(writes(), before);
  });
}

test('A1 shared controller negotiates expansion, runs and resumes exact reviewer keys', async t => {
  const controller = process.env.ARGUS_TEST_CONTROLLER ||
    path.join(homedir(), '.agents', 'skills', 'orchestrate', 'scripts', 'control.js');
  if (!fs.existsSync(controller)) return t.skip('Shared controller checkout is unavailable');
  const setup = await fixture(t);
  const control = (fixture, action, ...args) => promisify(execFile)(process.execPath,
    [controller, action, '--company', 'inventory', '--goal', 'stock', ...args], {
      cwd: fixture.server.dir,
      env: { ...process.env, ARGUS_AGENT_TOKEN: fixture.operation.agentToken,
        ARGUS_DAEMON_FILE: path.join(fixture.server.dir, 'daemon.json'),
        ARGUS_ORCHESTRATOR_RUNS: path.join(fixture.server.dir, 'runs'),
        ARGUS_PROJECTS_ROOT: fixture.server.dir },
      windowsHide: true, timeout: 10000,
    });
  const legacy = await fixture(t, false);
  await assert.rejects(control(legacy, 'goal', '--review-slots', '2'), /does not support expanded worker slots/);
  assert.equal(JSON.parse((await control(setup, 'goal', '--review-slots', '2')).stdout).reviewSlots, 2);
  const model = ['--role', 'review', '--model', 'inventory-model', '--effort', 'low',
    '--text', 'Review inventory', '--mode', 'plan'];
  const ledger = ['--key', 'review-ledger', '--focus', 'Ledger', '--claim-id', 'ledger-claim', ...model];
  await control(setup, 'run', ...ledger);
  await control(setup, 'run', '--key', 'review-orders', '--focus', 'Orders', '--claim-id', 'orders-claim', ...model);
  const status = async () => JSON.parse((await control(setup, 'status')).stdout);
  const original = (await status()).workers.filter(worker => worker.role === 'review');
  assert.deepEqual(original.map(worker => [worker.key, worker.focus, worker.parentIds]), [
    ['review-ledger', 'Ledger', [setup.owner]], ['review-orders', 'Orders', [setup.owner]],
  ]);
  const before = setup.server.spawns.filter(frame => frame.type === 'nativeStart').length;
  const replay = JSON.parse((await control(setup, 'run', ...ledger)).stdout);
  assert.equal(replay.sessionId, original[0].sessionId);
  assert.equal(replay.replayed, true);
  for (const change of [['--mode', 'edit'], ['--model', 'other-model'], ['--title', 'Different review'], ['--thinking', 'true'],
    ['--workspace', path.join(setup.server.dir, 'another-workspace')]]) {
    await assert.rejects(control(setup, 'run', ...ledger, ...change), /launch metadata conflicts/);
  }
  assert.equal(setup.server.spawns.filter(frame => frame.type === 'nativeStart').length, before);
  await control(setup, 'send', '--key', 'review-orders', ...model);
  assert.deepEqual((await status()).workers.filter(worker => worker.role === 'review').map(worker => worker.sessionId),
    original.map(worker => worker.sessionId));
  const correction = ['--deliverable', 'inventory', '--correction-id', 'round-one'];
  assert.equal(JSON.parse((await control(setup, 'review-cycle', ...correction)).stdout).correctionCycles, 1);
  assert.equal(JSON.parse((await control(setup, 'review-cycle', ...correction)).stdout).correctionCycles, 1);
});

test('bound Codex detached send returns native proof, survives lost reply, and protects the receipt', async t => {
  const { server, parent, client, request, operation } = await fixture(t);
  parent.send({ type: 'getServerInfo' });
  const info = await parent.wait(frame => frame.type === 'serverInfo');
  assert.equal(info.capabilities?.agentGraph?.detachedSend, 2);
  const message = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
  const receipt = { ...operation, type: 'getDetachedReceipt' };
  const lost = await server.connect();
  lost.send({ ...message, requestId: randomUUID() });
  lost.ws.close();
  let initial;
  for (let i = 0; i < 60; i++) {
    initial = await request(parent, receipt);
    if (initial.receipt?.status === 'admitted') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(initial.receipt?.status, 'admitted', JSON.stringify(initial));
  assert.equal(initial.receipt.sessionId, operation.sessionId);
  assert.ok(initial.receipt.turnId);
  assert.deepEqual((await request(parent, message)).receipt, initial.receipt);
  assert.equal((await request(parent, { ...message, text: 'Different' })).ok, false);
  assert.equal((await request(parent, { ...receipt, agentToken: 'invalid' })).ok, false);
  assert.equal((await request(parent, { ...message, operationId: randomUUID() })).ok, false);
  client.send({ type: 'stop' });
  await client.wait(f => f.type === 'done' && f.interrupted);
  const final = (await request(parent, receipt)).receipt;
  assert.equal(final.turnId, initial.receipt.turnId);
  assert.equal(final.outcome, 'interrupted');
  assert.equal(final.status, 'terminal');
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('A9 only the current direct supervisor can inspect and answer a disconnected approval', async t => {
  const { server, parent, client, request, operation, owner, registerWorker } = await fixture(t, true, undefined, true);
  const unrelated = await server.connect();
  const unrelatedId = await registerWorker(unrelated, { company: operation.company, goal: 'orders' });
  const otherToken = server.spawns.find(frame => frame.type === 'identity' && frame.id === unrelatedId).agentToken;
  const liveObserver = await server.connect(server.dir, operation.sessionId);
  client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
  const first = (await liveObserver.wait(frame => frame.type === 'interaction' && frame.request)).request;
  const command = 'node --test stock.test.cjs; node --test orders.test.cjs';
  assert.equal(first.operation?.command, undefined, 'the live observer must receive a summary');
  assert.equal(first.detail, undefined);
  assert.ok(liveObserver.frames.some(frame => frame.type === 'tool_start'));
  assert.equal(JSON.stringify(liveObserver.frames).includes(command), false);
  client.ws.terminate();
  liveObserver.ws.terminate();
  const attached = await server.connect(server.dir, operation.sessionId);
  attached.send({ type: 'webviewReady' });
  const replay = await attached.wait(frame => frame.type === 'interaction' && frame.request?.id === first.id);
  assert.equal(JSON.stringify(attached.frames).includes(command), false);
  const status = await request(attached, { type: 'getSessionControl' });
  const journal = await request(parent, { type: 'watchSession', full: true, sessionId: operation.sessionId });
  const graph = await request(parent, { type: 'getAgentGraph', sessionId: operation.sessionId });
  assert.equal(status.pendingInteraction.id, first.id);
  assert.equal(graph.observation.pendingInteraction.id, first.id);
  assert.ok(journal.events.some(event => event.data.id === first.id));
  for (const view of [replay.request, status.pendingInteraction, journal, graph]) {
    assert.equal(JSON.stringify(view).includes(command), false);
    assert.equal(JSON.stringify(view).includes('inventory-tests'), false);
    assert.equal(JSON.stringify(view).includes('Review inventory batch details'), false);
  }
  const discovery = await server.connect(path.join(server.dir, 'approval-supervisor'));
  discovery.send({ type: 'getServerInfo' });
  assert.equal((await discovery.wait(frame => frame.type === 'serverInfo')).capabilities.agentGraph.managedApproval, 1);
  const lookup = { type: 'getPendingApproval', version: 1, ...operation, interactionId: first.id };
  assert.equal((await request(discovery, { ...lookup, agentToken: undefined })).ok, false);
  const edge = { parent: owner, child: operation.sessionId, kind: 'delegates' };
  for (const agentToken of [otherToken, undefined]) {
    assert.equal((await request(unrelated, { type: 'linkAgents', ...edge, parent: unrelatedId, agentToken })).ok, false);
    assert.equal((await request(unrelated, { type: 'unlinkAgents', ...edge, agentToken })).ok, false);
    assert.equal((await request(discovery, { ...lookup, agentToken })).ok, false);
  }
  const { approval } = await request(discovery, lookup);
  assert.equal(approval.operation.command, command);
  assert.equal(approval.operation.cwd, path.join(server.dir, 'inventory-tests'));
  const answer = { type: 'providerResponse', id: first.id, approvalProof: approval.proof,
    agentToken: operation.agentToken, response: { decision: 'accept' } };
  assert.notEqual((await request(attached, { ...answer, agentToken: otherToken })).type, 'providerResponseAccepted');
  const bypassId = randomUUID();
  attached.send({ type: 'toolAnswer', requestId: bypassId, id: first.id, answers: { decision: 'accept' } });
  const bypass = await attached.wait(frame => frame.requestId === bypassId ||
    frame.type === 'interaction' && frame.request && frame.request.id !== first.id);
  assert.equal(bypass.code, 'agent_forbidden', 'legacy toolAnswer cannot bypass approval proof');
  assert.notEqual((await request(attached, { ...answer, agentToken: undefined })).type, 'providerResponseAccepted');
  assert.notEqual((await request(attached, { ...answer, approvalProof: undefined })).type, 'providerResponseAccepted');
  assert.equal((await request(attached, answer)).type, 'providerResponseAccepted');
  const second = (await attached.wait(frame => frame.type === 'interaction' && frame.request && frame.request.id !== first.id)).request;
  assert.notEqual((await request(attached, answer)).type, 'providerResponseAccepted');
  const followUp = { ...lookup, interactionId: second.id };
  const next = (await request(discovery, followUp)).approval;
  assert.equal(next.operation.command, 'node --test follow-up.test.cjs');
  const decline = { ...answer, id: second.id, approvalProof: next.proof, response: { decision: 'decline' } };
  assert.ok((await request(parent, { type: 'unlinkAgents', ...edge, agentToken: operation.agentToken })).ok);
  assert.equal((await request(discovery, followUp)).ok, false);
  assert.notEqual((await request(attached, decline)).type, 'providerResponseAccepted');
  assert.equal((await request(parent, { type: 'linkAgents', ...edge })).ok, false);
  assert.equal((await request(parent, { type: 'linkAgents', ...edge, agentToken: operation.agentToken })).ok, false);
  const operator = await server.connect(server.dir, undefined, 'fixture-approved-operator');
  assert.ok((await request(operator, { type: 'linkAgents', ...edge })).ok);
  assert.notEqual((await request(attached, decline)).type, 'providerResponseAccepted');
  const fresh = (await request(discovery, followUp)).approval;
  assert.equal((await request(attached, { ...decline, approvalProof: fresh.proof })).type, 'providerResponseAccepted');
  await attached.wait(frame => frame.type === 'done');
  assert.deepEqual(server.spawns.filter(frame => frame.type === 'nativeAnswer').map(({ id, decision }) => [id, decision]),
    [[941, 'accept'], [942, 'decline']]);
  assert.ok(server.spawns.some(frame => frame.type === 'approvalPolicy' && frame.approval === 'on-request' && frame.sandbox === 'readOnly'));
});

test('A9 does not activate on a v1 streaming graph', async t => {
  const { server, client, parent, request, operation, owner } = await fixture(t, false, undefined, true);
  parent.send({ type: 'getServerInfo' });
  assert.equal((await parent.wait(frame => frame.type === 'serverInfo')).capabilities.agentGraph.managedApproval, undefined);
  const edge = { parent: owner, child: operation.sessionId, kind: 'delegates' };
  assert.equal((await request(parent, { type: 'unlinkAgents', ...edge })).ok, true);
  assert.equal((await request(parent, { type: 'linkAgents', ...edge })).ok, true);
  client.frames.length = 0;
  client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
  const first = (await client.wait(frame => frame.type === 'interaction' && frame.request)).request;
  assert.equal(first.operation.command, 'node --test stock.test.cjs; node --test orders.test.cjs');
  assert.equal((await request(parent, { type: 'getPendingApproval', version: 1, ...operation, interactionId: first.id })).ok, false);
  await sleep(2300);
  assert.deepEqual(approvalWakes(server), []);
  assert.equal((await request(client, { type: 'providerResponse', id: first.id, response: { decision: 'accept' } })).type, 'providerResponseAccepted');
  const second = (await client.wait(frame => frame.type === 'interaction' && frame.request?.id && frame.request.id !== first.id)).request;
  assert.equal((await request(client, { type: 'providerResponse', id: second.id, response: { decision: 'decline' } })).type, 'providerResponseAccepted');
  await client.wait(frame => frame.type === 'done');
  assert.deepEqual(approvalWakes(server), []);
});

function approvalWakes(server) {
  return server.spawns.filter(frame => frame.type === 'nativeApprovalWake');
}

test('A9 wake-up delivers each proven approval once after the streaming controller disconnects', async t => {
  const { server, parent, client, request, operation, owner, registerWorker } = await fixture(t, true, undefined, true);
  const unrelated = await server.connect();
  const unrelatedId = await registerWorker(unrelated, { company: operation.company, goal: 'orders' });
  const unrelatedToken = server.spawns.find(frame => frame.type === 'identity' && frame.id === unrelatedId).agentToken;
  fs.writeFileSync(marker(server, 'repeat-approval-events'), '');
  client.send({ type: 'send', text: 'Verify delayed inventory batch', mode: 'plan' });
  await until(() => fs.existsSync(path.join(server.dir, 'waiting-inventory-approval')));
  await new Promise(resolve => { client.ws.once('close', resolve); client.ws.terminate(); });
  assert.deepEqual(approvalWakes(server), []);
  fs.writeFileSync(path.join(server.dir, 'release-inventory-approval'), '');
  let observer;
  let previous;
  const nativeAnswers = () => server.spawns.filter(frame => frame.type === 'nativeAnswer' && frame.decision);
  for (const [index, decision] of ['accept', 'decline'].entries()) {
    await until(() => approvalWakes(server).length > index);
    if (!observer) {
      observer = await server.connect(server.dir, operation.sessionId);
      observer.send({ type: 'webviewReady' });
    }
    const { request: pending } = await observer.wait(frame =>
      frame.type === 'interaction' && frame.request && frame.request.id !== previous);
    const wakes = approvalWakes(server);
    assert.equal(wakes.length, index + 1);
    assert.equal(wakes[index].target, owner);
    assert.equal(wakes[index].text, `🤖 Managed worker approval pending. Next action: inspect --company inventory --goal stock --key worker --approval-id ${pending.id}`);
    assert.equal(nativeAnswers().length, index);
    assert.equal(pending.operation, undefined);
    assert.equal(unrelated.frames.some(frame => JSON.stringify(frame).includes('Managed worker approval pending.')), false);
    const lookup = { type: 'getPendingApproval', version: 1, ...operation, interactionId: pending.id };
    const answer = { type: 'providerResponse', id: pending.id, response: { decision } };
    for (const agentToken of [undefined, unrelatedToken]) {
      assert.equal((await request(observer, { ...lookup, agentToken })).ok, false);
      assert.notEqual((await request(observer, { ...answer, agentToken })).type, 'providerResponseAccepted');
    }
    const { approval } = await request(parent, lookup);
    assert.match(approval.operation.command, index ? /follow-up\.test\.cjs/ : /stock\.test\.cjs/);
    assert.equal(approval.operation.cwd, path.join(server.dir, 'inventory-tests'));
    const authenticated = { ...answer, agentToken: operation.agentToken, approvalProof: approval.proof };
    previous = pending.id;
    assert.equal((await request(observer, authenticated)).type, 'providerResponseAccepted');
    assert.notEqual((await request(observer, authenticated)).type, 'providerResponseAccepted');
  }
  await observer.wait(frame => frame.type === 'done');
  await until(() => nativeAnswers().length === 2);
  assert.deepEqual(nativeAnswers().map(({ id, decision }) => [id, decision]), [[941, 'accept'], [942, 'decline']]);
  assert.equal(approvalWakes(server).length, 2);
});

for (const cancel of ['revoke', 'stop', 'resolve']) {
  test(`A9 wake-up cancels a queued notice on ${cancel}`, async t => {
    const { server, client, parent, request, operation, owner } = await fixture(t, true, undefined, true);
    client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
    const { request: pending } = await client.wait(frame => frame.type === 'interaction' && frame.request);
    const lookup = { type: 'getPendingApproval', version: 1, ...operation, interactionId: pending.id };
    const { approval } = await request(parent, lookup);
    assert.ok(approval);
    if (cancel === 'revoke') {
      const removed = await request(parent, { type: 'unlinkAgents', parent: owner, child: operation.sessionId,
        kind: 'delegates', agentToken: operation.agentToken });
      assert.equal(removed.ok, true);
    } else if (cancel === 'stop') {
      client.send({ type: 'stop' });
      await client.wait(frame => frame.type === 'done' && frame.interrupted);
    } else {
      const accepted = await request(client, { type: 'providerResponse', id: pending.id, agentToken: operation.agentToken,
        approvalProof: approval.proof, response: { decision: 'decline' } });
      assert.equal(accepted.type, 'providerResponseAccepted');
      await client.wait(frame => frame.type === 'done');
    }
    assert.equal((await request(parent, lookup)).ok, false);
    await sleep(2300);
    assert.deepEqual(approvalWakes(server), []);
  });
}

test('A9 wake-up cannot submit under a grant replaced while the native send is pending', async t => {
  const { server, client, parent, request, operation, owner } = await fixture(t, true, undefined, true);
  const hold = marker(server, 'approval-admission-hold');
  fs.writeFileSync(hold, '');
  client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
  const { request: pending } = await client.wait(frame => frame.type === 'interaction' && frame.request);
  const lookup = { type: 'getPendingApproval', version: 1, ...operation, interactionId: pending.id };
  const original = (await request(parent, lookup)).approval;
  assert.ok(original);
  await until(() => fs.existsSync(marker(server, 'approval-admission-ready')));
  const edge = { parent: owner, child: operation.sessionId, kind: 'delegates' };
  assert.equal((await request(parent, { type: 'unlinkAgents', ...edge, agentToken: operation.agentToken })).ok, true);
  const operator = await server.connect(server.dir, undefined, 'fixture-approved-operator');
  assert.equal((await request(operator, { type: 'linkAgents', ...edge })).ok, true);
  const current = (await request(parent, lookup)).approval;
  assert.ok(current);
  assert.notEqual(current.proof, original.proof);
  fs.unlinkSync(hold);
  await until(() => fs.existsSync(marker(server, 'approval-admission-returned')));
  assert.deepEqual(approvalWakes(server), []);
});

for (const provider of ['claude', 'codex']) {
  test(`A9 wake-up excludes ${provider} notice from capacity and manual retry`, async t => {
    const setup = await fixture(t, true, undefined, true, provider);
    const { server, client, parent, request, operation, owner } = setup;
    await silenceOrdinaryReports(setup);
    fs.writeFileSync(server.config, JSON.stringify({ watchdogEnabled: true, watchdogTimeout: 60,
      errorRetryPatterns: 'Inventory capacity unavailable', errorRetryMaxRetries: 1, errorRetryDelay: 1 }));
    fs.writeFileSync(path.join(server.dir, 'capacity-on-approval-notice'), '');
    const start = parent.frames.length;
    client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
    await until(() => approvalWakes(server).length === 1);
    await parent.wait((frame) => parent.frames.indexOf(frame) >= start &&
      (frame.errorRetry || frame.type === 'error'));
    assert.equal((await request(parent, { type: 'unlinkAgents', parent: owner, child: operation.sessionId,
      kind: 'delegates', agentToken: operation.agentToken })).ok, true);
    await sleep(1400);
    assert.equal(approvalWakes(server).length, 1, 'generic capacity retry must not replay the notice');
    parent.send({ type: 'retry' });
    await request(parent, { type: 'getSessionControl' });
    await sleep(300);
    assert.equal(approvalWakes(server).length, 1, 'manual retry must not replay the notice');
    assert.equal(server.spawns.filter(frame => frame.type === 'nativeAnswer' && frame.decision).length, 0);

    parent.send({ type: 'send', text: 'Verify ordinary capacity recovery' });
    const ordinary = () => server.spawns.filter(frame => frame.type === 'ordinaryCapacityWrite').length;
    await until(() => ordinary() === 2);
    await parent.wait(frame => frame.errorRetry === true);
    await until(() => parent.frames.filter(frame => frame.type === 'error').length >= 2);
    parent.send({ type: 'retry' });
    await until(() => ordinary() >= 3);
  });
}

test('A9 wake-up excludes a stalled notice from the Claude watchdog', async t => {
  const setup = await fixture(t, true, undefined, true);
  const { server, client, parent } = setup;
  await silenceOrdinaryReports(setup);
  fs.writeFileSync(server.config, JSON.stringify({ watchdogEnabled: true, watchdogTimeout: 1,
    watchdogAutoRetries: 1, watchdogRetryDelay: 1 }));
  fs.writeFileSync(path.join(server.dir, 'stall-approval-notice'), '');
  client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
  await until(() => approvalWakes(server).length === 1);
  const watchdog = await parent.wait(frame => frame.type === 'retry_status' && (frame.timedOut || frame.autoRetry === 1), 9000);
  await sleep(1300);
  assert.equal(approvalWakes(server).length, 1);
  assert.equal(watchdog.timedOut, true);
  assert.equal(watchdog.autoRetry, 0);
  assert.equal(server.spawns.filter(frame => frame.type === 'nativeAnswer' && frame.decision).length, 0);
});

function publishedWakes(socket) {
  return socket.frames.filter(frame => (frame.type === 'message' ? frame.message.content :
    frame.type === 'user_inject' ? frame.text : '')?.includes('Managed worker approval pending.'));
}

async function silenceOrdinaryReports({ parent, request, owner, operation }) {
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const configured = await request(parent, { type: 'setAgentEdgePush', parent: owner, child: operation.sessionId,
    kind: 'delegates', agentToken: operation.agentToken, expectedStoreRevision: snapshot.storeRevision,
    push: { questions: false, errors: false, turnEnd: false, milestones: [] } });
  assert.equal(configured.ok, true);
}

for (const active of [false, true]) {
  for (const cancel of ['stop', 'revoke', 'regrant', 'resolve']) {
    test(`A9 wake-up Codex ${active ? 'active' : 'idle'} native boundary rejects ${cancel}`, async t => {
      const setup = await fixture(t, true, undefined, true, 'codex');
      const { server, client, parent, request, operation, owner } = setup;
      await silenceOrdinaryReports(setup);
      if (active) {
        parent.frames.length = 0;
        parent.send({ type: 'send', text: 'Hold inventory' });
        await parent.wait(frame => frame.type === 'text_chunk');
        assert.equal((await request(parent, { type: 'getSessionControl' })).active, true);
      }
      const hold = marker(server, 'approval-write-hold');
      fs.writeFileSync(hold, '');
      client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
      const { request: pending } = await client.wait(frame => frame.type === 'interaction' && frame.request);
      await until(() => fs.existsSync(marker(server, 'approval-write-ready')));
      assert.equal(fs.readFileSync(marker(server, 'approval-write-ready'), 'utf8'), active ? 'turn/steer' : 'turn/start');
      const edge = { parent: owner, child: operation.sessionId, kind: 'delegates' };
      if (cancel === 'stop') {
        client.send({ type: 'stop' });
        await client.wait(frame => frame.type === 'done' && frame.interrupted);
      } else if (cancel === 'resolve') {
        const lookup = { type: 'getPendingApproval', version: 1, ...operation, interactionId: pending.id };
        const { approval } = await request(parent, lookup);
        const result = await request(client, { type: 'providerResponse', id: pending.id, agentToken: operation.agentToken,
          approvalProof: approval.proof, response: { decision: 'decline' } });
        assert.equal(result.type, 'providerResponseAccepted');
        await client.wait(frame => frame.type === 'done' && !frame.interrupted);
      } else {
        assert.equal((await request(parent, { type: 'unlinkAgents', ...edge, agentToken: operation.agentToken })).ok, true);
        if (cancel === 'regrant') {
          const operator = await server.connect(server.dir, undefined, 'fixture-approved-operator');
          assert.equal((await request(operator, { type: 'linkAgents', ...edge })).ok, true);
        }
      }
      fs.unlinkSync(hold);
      await until(() => fs.existsSync(marker(server, 'approval-write-returned')));
      await request(parent, { type: 'getSessionControl' });
      assert.deepEqual(approvalWakes(server), []);
      assert.deepEqual(publishedWakes(parent), []);
      const decisions = server.spawns.filter(frame => frame.type === 'nativeAnswer' && frame.decision);
      assert.deepEqual(decisions.map(frame => frame.decision), cancel === 'resolve' ? ['decline'] : []);
    });
  }
  for (const cancel of ['stop', 'revoke', 'regrant', 'resolve']) {
    test(`A9 wake-up Claude ${active ? 'active' : 'idle'} stdin boundary rejects ${cancel}`, async t => {
      const setup = await fixture(t, true, undefined, true);
      const { server, client, parent, request, operation, owner } = setup;
      await silenceOrdinaryReports(setup);
      if (active) {
        parent.frames.length = 0;
        parent.send({ type: 'send', text: 'Hold inventory' });
        await parent.wait(frame => frame.type === 'thinking_start');
      }
      fs.writeFileSync(marker(server, 'approval-claude-boundary'), JSON.stringify({ parent: owner, child: operation.sessionId, cancel }));
      client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
      await until(() => fs.existsSync(marker(server, 'approval-claude-reached')));
      await request(parent, { type: 'getSessionControl' });
      assert.deepEqual(approvalWakes(server), []);
      assert.deepEqual(publishedWakes(parent), []);
      assert.equal(server.spawns.filter(frame => frame.type === 'nativeAnswer' && frame.decision).length, 0);
    });
  }
}

for (const provider of ['claude', 'codex']) {
  test(`A9 wake-up ${provider} active native boundary admits a current notice once`, async t => {
    const setup = await fixture(t, true, undefined, true, provider);
    const { server, client, parent, owner } = setup;
    await silenceOrdinaryReports(setup);
    parent.frames.length = 0;
    parent.send({ type: 'send', text: 'Hold inventory' });
    await parent.wait(frame => frame.type === 'thinking_start');
    client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
    const notice = await parent.wait(frame => frame.type === 'user_inject' && frame.text.includes('Managed worker approval pending.'), 5000);
    await until(() => approvalWakes(server).length === 1);
    assert.equal(approvalWakes(server)[0].target, owner);
    assert.equal(approvalWakes(server)[0].text, notice.text);
    assert.equal(publishedWakes(parent).length, 1);
    assert.equal(server.spawns.filter(frame => frame.type === 'nativeAnswer' && frame.decision).length, 0);
  });
}

async function productionCatalogTitle(server, request, sessionId) {
  const observer = await server.connect();
  const start = server.spawns.length;
  const reads = () => server.spawns.slice(start).flatMap(frame =>
    frame.type === 'productionCatalogTitles' ? frame.titles : []);
  try {
    assert.equal((await request(observer, { type: 'getAgentGraph', subscribe: true })).ok, true);
    await until(() => reads().some(row => row.id === sessionId));
    return reads().find(row => row.id === sessionId).title;
  } finally {
    await new Promise(resolve => { observer.ws.once('close', resolve); observer.ws.terminate(); });
  }
}

for (const revoke of [true, false]) {
  test(`A9 Codex catalog preserves an empty supervisor title for a ${revoke ? 'rejected' : 'current'} notice`, async t => {
    const setup = await fixture(t, true, undefined, true, 'codex');
    const { server, client, parent, request, operation, owner } = setup;
    await silenceOrdinaryReports(setup);
    const catalog = path.join(server.dir, 'argus-provider-sessions.json');
    const records = JSON.parse(fs.readFileSync(catalog, 'utf8'));
    records.find(row => row.id === owner).title = '';
    fs.writeFileSync(catalog, JSON.stringify(records));
    fs.writeFileSync(marker(server, 'production-codex-titles'), '');
    assert.equal(await productionCatalogTitle(server, request, owner), '');

    const hold = marker(server, 'approval-write-hold');
    fs.writeFileSync(hold, '');
    const start = parent.frames.length;
    client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
    await until(() => fs.existsSync(marker(server, 'approval-write-ready')));
    assert.equal(fs.readFileSync(marker(server, 'approval-write-ready'), 'utf8'), 'turn/start');
    const preparedTitle = await productionCatalogTitle(server, request, owner);
    if (revoke) {
      const result = await request(parent, { type: 'unlinkAgents', parent: owner, child: operation.sessionId,
        kind: 'delegates', agentToken: operation.agentToken });
      assert.equal(result.ok, true);
    }
    fs.unlinkSync(hold);
    await until(() => fs.existsSync(marker(server, 'approval-write-returned')));
    if (!revoke) await parent.wait(frame => parent.frames.indexOf(frame) >= start && frame.type === 'done');
    await request(parent, { type: 'getSessionControl' });
    assert.equal(approvalWakes(server).length, Number(!revoke));
    assert.equal(publishedWakes(parent).length, Number(!revoke));
    if (!revoke) {
      assert.equal(approvalWakes(server)[0].target, owner);
      assert.equal(publishedWakes(parent)[0].message.content, approvalWakes(server)[0].text);
    }
    assert.equal(preparedTitle, '');
    assert.equal(await productionCatalogTitle(server, request, owner), '');

    const ordinary = 'Review the stocktake';
    const ordinaryStart = parent.frames.length;
    parent.send({ type: 'send', text: ordinary });
    await parent.wait(frame => parent.frames.indexOf(frame) >= ordinaryStart && frame.type === 'done');
    assert.equal(await productionCatalogTitle(server, request, owner), ordinary);
  });
}

test('ordinary Claude watchdog retries its stalled ordinary input once through native stdin', async t => {
  const setup = await fixture(t);
  const { server, parent } = setup;
  await silenceOrdinaryReports(setup);
  fs.writeFileSync(server.config, JSON.stringify({ watchdogEnabled: true, watchdogTimeout: 1,
    watchdogAutoRetries: 1, watchdogRetryDelay: 1 }));
  const input = 'Test provider watchdog hold';
  parent.send({ type: 'send', text: input });
  await parent.wait(frame => frame.type === 'retry_status' && frame.autoRetry === 1 && !frame.timedOut, 12000);
  await parent.wait(frame => frame.type === 'retry_status' && frame.autoRetry === 1 && frame.timedOut, 16000);
  const writes = server.spawns.filter(frame => frame.type === 'ordinaryWatchdogWrite');
  assert.deepEqual(writes.map(frame => frame.text), [input, input]);
});

const inventoryCommand = 'node --test inventory-history.test.cjs';
function inventoryHistory(id, cwd) {
  return {
    id, role: 'assistant', content: '',
    blocks: [{ type: 'tool', call: {
      id: id + '-tool', kind: 'command', name: 'commandExecution', input: { command: inventoryCommand, cwd },
    } }],
  };
}

test('A9 discards delayed deep-link replay across a session switch and keeps the new pagination source', async t => {
  const { server, client, operation } = await fixture(t, true, undefined, true);
  const managed = operation.sessionId;
  const ordinary = 'claude:' + randomUUID();
  const cwd = path.join(server.dir, 'private-history-cwd');
  fs.writeFileSync(marker(server, 'approval-history'), JSON.stringify({
    delayed: managed,
    [managed]: { initial: [inventoryHistory('stale-initial', cwd)], earlier: [inventoryHistory('stale-page', cwd)] },
    [ordinary]: {
      initial: [{ id: 'current-initial', role: 'assistant', content: 'Current inventory' }],
      earlier: [{ id: 'current-page', role: 'assistant', content: 'Previous inventory' }],
    },
  }));
  client.send({ type: 'send', text: 'Verify inventory batch', mode: 'plan' });
  await client.wait(frame => frame.type === 'interaction' && frame.request);
  fs.writeFileSync(marker(server, 'history-initial-hold'), '');
  const viewer = await server.connect(server.dir, managed);
  viewer.send({ type: 'webviewReady' });
  await until(() => fs.existsSync(marker(server, 'history-initial-ready')));
  viewer.send({ type: 'resumeSession', id: ordinary, selectionRequestId: 'inventory-switch' });
  const selected = await viewer.wait(frame => frame.type === 'sessionLoaded' && frame.selectionRequestId === 'inventory-switch');
  fs.unlinkSync(marker(server, 'history-initial-hold'));
  await until(() => fs.existsSync(marker(server, 'history-initial-returned')));
  viewer.send({ type: 'loadEarlier', id: ordinary, before: selected.before, revision: 1 });
  const earlier = await viewer.wait(frame => frame.type === 'historyPage' && frame.revision === 1);
  assert.equal(viewer.frames.filter(frame => frame.type === 'sessionLoaded').length, 1);
  assert.deepEqual(earlier.messages.map(message => message.id), ['current-page']);
  assert.equal(JSON.stringify(viewer.frames).includes(inventoryCommand), false);
  assert.equal(JSON.stringify(viewer.frames).includes('private-history-cwd'), false);
});

test('A9 discards a pending provider page as soon as a new selection starts', async t => {
  const { server, operation } = await fixture(t, true, undefined, true);
  const managed = operation.sessionId;
  const ordinary = 'claude:' + randomUUID();
  const cwd = path.join(server.dir, 'private-history-cwd');
  fs.writeFileSync(marker(server, 'approval-history'), JSON.stringify({
    delayed: ordinary,
    [managed]: { initial: [inventoryHistory('managed-initial', cwd)], earlier: [inventoryHistory('managed-page', cwd)] },
    [ordinary]: { initial: [{ id: 'ordinary-initial', role: 'assistant', content: 'Current inventory' }] },
  }));
  const viewer = await server.connect();
  viewer.send({ type: 'resumeSession', id: managed, selectionRequestId: 'managed-selection' });
  const selected = await viewer.wait(frame => frame.type === 'sessionLoaded' && frame.selectionRequestId === 'managed-selection');
  assert.equal(JSON.stringify(selected).includes(inventoryCommand), false);
  assert.equal(JSON.stringify(selected).includes('private-history-cwd'), false);
  fs.writeFileSync(marker(server, 'history-page-hold'), '');
  viewer.send({ type: 'loadEarlier', id: managed, before: selected.before, revision: 1 });
  await until(() => fs.existsSync(marker(server, 'history-page-ready')));
  fs.writeFileSync(marker(server, 'history-initial-hold'), '');
  viewer.send({ type: 'resumeSession', id: ordinary, selectionRequestId: 'ordinary-selection' });
  await until(() => fs.existsSync(marker(server, 'history-initial-ready')));
  fs.unlinkSync(marker(server, 'history-page-hold'));
  await until(() => fs.existsSync(marker(server, 'history-page-returned')));
  fs.unlinkSync(marker(server, 'history-initial-hold'));
  await viewer.wait(frame => frame.type === 'sessionLoaded' && frame.selectionRequestId === 'ordinary-selection');
  assert.equal(viewer.frames.some(frame => frame.type === 'historyPage' && frame.revision === 1), false);
  viewer.send({ type: 'resumeSession', id: managed, selectionRequestId: 'managed-return' });
  const reopened = await viewer.wait(frame => frame.type === 'sessionLoaded' && frame.selectionRequestId === 'managed-return');
  viewer.send({ type: 'loadEarlier', id: managed, before: reopened.before, revision: 2 });
  const page = await viewer.wait(frame => frame.type === 'historyPage' && frame.revision === 2);
  assert.deepEqual(page.messages.map(message => message.id), ['managed-page']);
  assert.deepEqual(page.messages[0].blocks[0].call.input, {});
  assert.equal(JSON.stringify(page).includes(inventoryCommand), false);
  assert.equal(JSON.stringify(page).includes('private-history-cwd'), false);
});

test('A9 projects native child history by the child identity after native parentage validation', async t => {
  const { server, request, operation } = await fixture(t, true, undefined, true);
  const viewer = await server.connect();
  await request(viewer, { type: 'configureSession', providerId: 'codex', model: 'inventory-model', effort: 'low' });
  viewer.send({ type: 'send', text: 'Prepare inventory' });
  const parent = (await viewer.wait(frame => frame.type === 'sessionId')).id;
  await viewer.wait(frame => frame.type === 'done');
  const child = operation.sessionId.slice('codex:'.length);
  const ordinaryChild = 'ordinary-child';
  fs.writeFileSync(marker(server, 'native-child'), JSON.stringify({
    parent: parent.slice('codex:'.length), child, ordinaryChild, command: inventoryCommand,
    cwd: path.join(server.dir, 'private-history-cwd'),
  }));
  for (const childId of [child, ordinaryChild, 'unrelated-child']) {
    viewer.send({ type: 'getSubagentThread', id: parent, childId });
    const reply = await viewer.wait(frame => frame.type === 'subagentThread' && frame.childId === childId);
    if (childId === 'unrelated-child') {
      assert.match(reply.error, /not part of this conversation/);
      continue;
    }
    assert.ok(reply.messages.some(message => message.blocks?.some(block => block.call?.name === 'commandExecution')));
    assert.equal(JSON.stringify(reply).includes(inventoryCommand), childId === ordinaryChild);
    assert.equal(JSON.stringify(reply).includes('private-history-cwd'), childId === ordinaryChild);
  }
});

// A10 review round 2, finding 2.3: a non-host observer of a managed worker gets a summary of every command,
// a real one and a legacy record without a kind, but the full response of an MCP call, even one whose tool
// is named like the command item type. Live broadcast, active snapshot and saved history.
test('A10 a managed observer keeps MCP responses named like commands and still gets command summaries', async t => {
  const { server, client, operation } = await fixture(t, true, undefined, true);
  const managed = operation.sessionId;
  const privateCommand = 'node --test private-stock.test.cjs';
  const shapes = frames => {
    const calls = new Map();
    for (const frame of frames) {
      if (frame.type === 'tool_end') calls.set(frame.call.id, frame.call);
      for (const message of frame.messages ?? []) for (const block of message.blocks ?? []) if (block.call) calls.set(block.call.id, block.call);
    }
    return calls;
  };
  const assertProjected = (label, frames, ids) => {
    const calls = shapes(frames);
    for (const id of ids.commands) assert.deepEqual([calls.get(id)?.input, calls.get(id)?.result], [{}, undefined], `${label}: ${id} is summarized`);
    for (const [id, tail] of ids.mcp) assert.match(calls.get(id)?.result ?? '', new RegExp(tail), `${label}: ${id} keeps its response`);
    for (const secret of [privateCommand, 'private stock output', 'private legacy output']) assert.equal(JSON.stringify(frames).includes(secret), false, `${label}: no ${secret}`);
  };
  const named = { id: 'saved-named', kind: 'mcp', name: 'commandExecution', input: { sku: 'saved-named' }, result: 'units=3 TAIL-saved-named', outcome: 'success' };
  fs.writeFileSync(marker(server, 'approval-history'), JSON.stringify({ [managed]: { initial: [{ id: 'saved-reply', role: 'assistant', content: '', blocks: [
    { type: 'tool', call: { id: 'saved-command', kind: 'command', name: 'commandExecution', input: { command: privateCommand }, result: 'private stock output' } },
    { type: 'tool', call: { id: 'saved-legacy', name: 'commandExecution', input: { command: privateCommand }, result: 'private legacy output' } },
    { type: 'tool', call: named },
  ] }] } }));
  const viewer = await server.connect();
  viewer.send({ type: 'resumeSession', id: managed, selectionRequestId: 'saved-stock' });
  const saved = await viewer.wait(frame => frame.type === 'sessionLoaded' && frame.selectionRequestId === 'saved-stock');
  assertProjected('saved history', [saved], { commands: ['saved-command', 'saved-legacy'], mcp: [['saved-named', 'TAIL-saved-named']] });
  fs.unlinkSync(marker(server, 'approval-history'));

  const live = { commands: ['stock-command'], mcp: [['stock-level', 'TAIL-level'], ['stock-named', 'TAIL-named']] };
  const observer = await server.connect(server.dir, managed);
  client.send({ type: 'send', text: 'Check managed stock' });
  await observer.wait(frame => frame.type === 'tool_end' && frame.call?.id === 'stock-named');
  assertProjected('live broadcast', observer.frames, live);
  const late = await server.connect(server.dir, managed);
  late.send({ type: 'webviewReady' });
  await late.wait(frame => frame.type === 'tool_end' && frame.call?.id === 'stock-named');
  assertProjected('active snapshot', late.frames, live);
});

async function until(predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!await predicate()) {
    assert.ok(Date.now() < end, 'fixture reached the expected boundary');
    await sleep(10);
  }
}
function marker(server, name) {
  return path.join(server.dir, 'detached-' + name);
}
function writes(server) {
  const file = marker(server, 'writes');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0;
}

function shadowCoverage(server) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(server.dir, 'shadow.sqlite'), { readOnly: true });
  try {
    return db.prepare(`SELECT COALESCE(a.reason, o.failure, o.state) AS disposition, COUNT(*) AS count
      FROM shadow_attempts a LEFT JOIN shadow_ops o ON o.op_key=a.op_key GROUP BY disposition ORDER BY disposition`)
      .all().map(row => ({ ...row }));
  } finally { db.close(); }
}

function assertLegacyAdmission(reply, operation) {
  assert.ok(reply.ok, JSON.stringify(reply));
  const { turnId, ...receipt } = reply.receipt;
  assert.ok(turnId);
  assert.deepEqual(receipt, { version: 1, operationId: operation.operationId, sessionId: operation.sessionId,
    assignmentRevision: operation.expectedRevision, status: 'admitted', outcome: null });
}

for (const fault of ['off', 'import', 'store', 'down']) {
  test('M2b real detached admission survives shadow ' + fault, async t => {
    const { server, parent, client, request, operation } = await fixture(t, true, undefined, true, 'claude',
      { key: randomBytes(32), off: fault === 'off', fault });
    if (fault === 'store') fs.mkdirSync(path.join(server.dir, 'shadow.sqlite'));
    const reply = await request(parent, { ...operation, type: 'sendDetached', text: 'Hold inventory' });
    assertLegacyAdmission(reply, operation);
    assert.equal(writes(server), 1);
    client.send({ type: 'stop' });
    await client.wait(f => f.type === 'done' && f.interrupted);
    const end = await request(parent, { ...operation, type: 'getDetachedReceipt' });
    assert.equal(end.receipt.status, 'terminal');
    assert.equal(writes(server), 1);
    if (fault === 'off') assert.equal(fs.existsSync(path.join(server.dir, 'shadow.sqlite')), false);
    else {
      const reason = fault === 'down' ? 'shadow_projection_hub_unavailable' : 'shadow_observer_unavailable';
      await until(() => server.spawns.some(f => f.type === 'shadowLog' && f.text.includes(reason)));
    }
  });
}

test('M2b shadow exclusive setup lock keeps detached send and lookup responsive', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { HubShadowStore } = require('../out/backend/hubShadowStore');
  const { server, parent, request, operation } = await fixture(t, true, undefined, true, 'claude',
    { key: randomBytes(32), fault: 'down' });
  const shadowFile = path.join(server.dir, 'shadow.sqlite');
  new HubShadowStore(shadowFile);
  const db = new DatabaseSync(shadowFile);
  try {
    db.exec('BEGIN EXCLUSIVE');
    const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
    assertLegacyAdmission(await request(parent, send), operation);
    const lookup = await request(parent, { ...operation, type: 'getDetachedReceipt' });
    assert.equal(lookup.receipt.status, 'admitted');
    assert.equal(writes(server), 1);
    await until(() => server.spawns.some(f => f.type === 'shadowLog' && f.text.includes('shadow_observer_unavailable')));
  } finally { db.close(); }
});

const pinnedHubRelease = '2026-12-18t21-47-16-789z-98af7819';
test('M2b exact Hub release records real detached sends, replays, occupancy, and skips', {
  skip: !process.env.HUB_RELEASE_DIR && 'Set HUB_RELEASE_DIR to the pinned release dist/src',
}, async t => {
  const { pathToFileURL } = require('node:url');
  const { DatabaseSync } = require('node:sqlite');
  const release = fs.realpathSync(process.env.HUB_RELEASE_DIR);
  assert.equal(path.basename(path.resolve(release, '../..')), pinnedHubRelease);
  const hubImport = name => import(pathToFileURL(path.join(release, name + '.js')).href);
  const [{ startDaemon }, { Ledger }, { readArgusGraph }] = await Promise.all([
    hubImport('daemon'), hubImport('ledger'), hubImport('argus-graph'),
  ]);
  const root = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(root, { recursive: true });
  const data = fs.mkdtempSync(path.join(root, 'shadow-hub-'));
  const ledgerPath = path.join(data, 'test.sqlite');
  const key = randomBytes(32);
  let daemon;
  t.after(async () => {
    await daemon?.close();
    fs.rmSync(data, { recursive: true, force: true });
  });
  new Ledger(ledgerPath, false, { create: true }).close();
  daemon = await startDaemon({ data, ledgerPath, port: 0, registry: () => ['scub111g'], keys: async () => key });
  const { server, request, parent, client, operation, owner, registerWorker } = await fixture(t, true, undefined, true, 'claude',
    { data, key, fault: 'lost-replies' });
  assert.equal(server.spawns.filter(f => f.type === 'shadowLog' && f.text.includes('shadow_effective on')).length, 1);
  const company = operation.company;
  const graph = readArgusGraph(path.join(server.dir, 'graph.sqlite'));
  graph.supers.set(company, owner);
  const confirm = { quote: 'Compare inventory dispatch on disposable data.', quoteDate: '2026-12-18' };
  const { teams, operations } = daemon.ledger.orchestration;
  const obligation = daemon.ledger.addObligation({ company, text: 'Compare stock availability' }).id;
  assert.equal(daemon.ledger.linkObligationGoal({ company, id: obligation, goal: operation.goal }), true);
  teams.registerSuper(company, { sessionId: owner, provider: 'claude', workspace: server.dir, mode: 'full-access' }, confirm, graph);
  teams.confirmTeam(company, { obligationId: obligation, goal: operation.goal }, confirm, graph);
  const { binding } = teams.importBinding(company, { obligationId: obligation, workerKey: operation.key }, confirm, graph);
  daemon.ledger.orchestration.setShadow(company, true);

  // A refused pre-journal request with this ID must never replace the later valid operation.
  const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
  assert.equal((await request(parent, { ...send, expectedMode: 'x'.repeat(100) })).ok, false);
  fs.writeFileSync(path.join(server.dir, 'hold-projection'), '');
  assertLegacyAdmission(await request(parent, send), operation);
  assert.equal(writes(server), 1);
  const replies = method => server.spawns.filter(f => f.type === 'shadowReply' && f.method === method);
  await until(() => server.spawns.some(f => f.type === 'shadowCall' && f.method === 'team.projection'));
  assert.equal(replies('shadow.observe').length, 0);
  fs.unlinkSync(path.join(server.dir, 'hold-projection'));
  await until(() => replies('shadow.observe').length === 2);
  const first = replies('shadow.observe');
  assert.equal(JSON.stringify(first[0].args), JSON.stringify(first[1].args));
  assert.equal(first[0].args.bindingGeneration, binding.bindingGeneration);
  assert.deepEqual(first.map(f => [f.reply.recorded, f.reply.would]), [[true, 'authorize'], [false, 'authorize']]);
  assert.equal((await request(parent, { ...send, text: 'Conflicting inventory request' })).ok, false);
  assert.equal((await request(parent, { ...send, type: 'sendWhenIdle', operationId: randomUUID(), text: '' })).ok, false);

  const busy = { ...send, operationId: randomUUID() };
  assert.equal((await request(parent, busy)).ok, false);
  await until(() => replies('shadow.observe').length === 3);
  assert.equal(replies('shadow.observe')[2].reply.wouldCode, 'target_busy');
  assert.equal(writes(server), 1);

  // A contended evidence store cannot hold up the native terminal event or change the legacy receipt.
  const db = new DatabaseSync(path.join(server.dir, 'shadow.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=1000');
    db.exec('BEGIN IMMEDIATE');
    client.send({ type: 'stop' });
    await client.wait(f => f.type === 'done' && f.interrupted);
    await until(() => server.spawns.some(f => f.type === 'shadowLog' && /shadow_local_evidence_failed/.test(f.text)));
    assert.equal((await request(parent, { ...operation, type: 'getDetachedReceipt' })).receipt.status, 'terminal');
  } finally { db.close(); }
  assert.equal(replies('report').length, 0);
  const lookup = () => request(parent, { ...operation, type: 'getDetachedReceipt' });
  await lookup();
  await until(() => replies('report').length >= 1);
  if (replies('report').length === 1) await lookup();
  await until(() => replies('report').length >= 2);
  assert.equal(JSON.stringify(replies('report')[0].args), JSON.stringify(replies('report')[1].args));
  assert.deepEqual(replies('report').map(f => f.reply.applied), [true, false]);
  assert.equal(operations.shadowReport(company).open.length, 0);

  const next = { ...send, operationId: randomUUID() };
  assertLegacyAdmission(await request(parent, next), next);
  await until(() => replies('shadow.observe').length === 4);
  assert.equal(replies('shadow.observe')[3].reply.would, 'authorize');
  assert.equal(writes(server), 2);

  const unbound = await server.connect();
  const missingGoal = { company, goal: 'unprojected' };
  const missingId = await registerWorker(unbound, missingGoal);
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const missing = { ...send, ...missingGoal, operationId: randomUUID(), sessionId: missingId,
    expectedRevision: snapshot.scopes.find(s => s.goal === missingGoal.goal).revision,
    observedGrants: snapshot.edges.filter(e => e.to === missingId).map(e => e.grantId) };
  assertLegacyAdmission(await request(parent, missing), missing);
  await until(() => server.spawns.some(f => f.type === 'shadowSkipCommitted'
    && f.reason === 'shadow_no_binding' && f.key === 'detached:' + missing.operationId));
  const report = operations.shadowReport(company);
  assert.deepEqual([report.observed, report.matching, report.unexplained], [3, 3, 0]);
  // The Hub reply precedes the local shadow store update.
  await until(() => shadowCoverage(server).some(row => row.disposition === 'observed' && row.count === 3));
  assert.deepEqual(shadowCoverage(server), [
    { disposition: 'observed', count: 3 },
    { disposition: 'shadow_invalid_or_stale_input', count: 1 },
    { disposition: 'shadow_no_binding', count: 1 },
    { disposition: 'shadow_queued_outside_cohort', count: 1 },
    { disposition: 'shadow_unmapped_result', count: 1 },
  ]);
  assert.equal(writes(server), 3);

  // A real authenticated Hub refusal still cannot change a new successful legacy send.
  daemon.ledger.orchestration.setShadow(company, false);
  const beforeStop = new Set(client.frames);
  client.send({ type: 'stop' });
  await client.wait(f => f.type === 'done' && f.interrupted && !beforeStop.has(f));
  const refusedShadow = { ...next, operationId: randomUUID() };
  assertLegacyAdmission(await request(parent, refusedShadow), refusedShadow);
  await until(() => server.spawns.some(f => f.type === 'shadowLog' && f.text.includes('shadow_hub_off:unknown_method')
    && f.text.includes(refusedShadow.operationId)));
  assert.equal(writes(server), 4);
});

for (const [window, expected, count] of [
  ['prepared', 'not-dispatched', 0],
  ['intent', 'dispatch-unknown', 0],
  ['lost-proof', 'dispatch-unknown', 1],
  ['accepted', 'outcome-unknown', 1],
  ['completed', 'terminal', 1],
]) {
  test('restart and authorized retry after ' + window, async t => {
    const { server, parent, request, operation, owner } = await fixture(t);
    const send = { ...operation, type: 'sendDetached', text: window === 'completed' ? 'Prepare inventory' : 'Hold inventory' };
    if (window === 'prepared' || window === 'intent') {
      fs.writeFileSync(marker(server, window === 'prepared' ? 'pause' : 'crash-before-write'), '');
      parent.send({ ...send, requestId: randomUUID() });
      await until(() => fs.existsSync(marker(server, window === 'prepared' ? 'ready' : 'intent')));
    } else {
      if (window === 'lost-proof') fs.writeFileSync(marker(server, 'drop-proof'), '');
      const reply = await request(parent, send);
      assert.ok(reply.ok, JSON.stringify(reply));
      if (window === 'completed') await until(() => fs.existsSync(marker(server, 'terminal')));
    }
    assert.equal(writes(server), count);
    await server.restart();
    const restored = await server.connect(server.dir, owner);
    restored.send({ type: 'resumeSession', id: owner });
    await restored.wait(f => f.type === 'sessionLoaded');
    restored.send({ type: 'send', text: 'Prepare inventory' });
    await restored.wait(f => f.type === 'done');
    await until(() => server.spawns.some(f => f.type === 'identity' && f.id === owner));
    const newToken = server.spawns.find(f => f.type === 'identity' && f.id === owner).agentToken;
    const lookup = { ...operation, type: 'getDetachedReceipt' };
    assert.equal((await request(restored, lookup)).ok, false);
    const recovered = await request(restored, { ...lookup, agentToken: newToken });
    assert.equal(recovered.receipt?.status, expected, JSON.stringify(recovered));
    if (window === 'completed') assert.equal(recovered.receipt.outcome, 'success');
    assert.deepEqual((await request(restored, { ...send, agentToken: newToken })).receipt, recovered.receipt);
    assert.equal(writes(server), count);
  });
}

test('revocation during preparation denies native write and lookup', async t => {
  const { server, parent, request, operation, owner } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  const pending = request(parent, { ...operation, type: 'sendDetached', text: 'Hold inventory' });
  await until(() => fs.existsSync(marker(server, 'ready')));
  assert.ok((await request(parent, { type: 'unlinkAgents', parent: owner, child: operation.sessionId, kind: 'delegates' })).ok);
  fs.unlinkSync(marker(server, 'pause'));
  assert.equal((await pending).ok, false);
  assert.equal(writes(server), 0);
  assert.equal((await request(parent, { ...operation, type: 'getDetachedReceipt' })).ok, false);
});

test('a pending provider approval remains reachable after detach', async t => {
  const { parent, client, request, operation, server } = await fixture(t);
  const send = { ...operation, type: 'sendDetached', text: 'Test detached approval' };
  assert.equal((await request(parent, { ...send, autoApprove: true })).ok, false);
  const response = await request(parent, send);
  assert.ok(response.ok, JSON.stringify(response));
  const interaction = (await client.wait(f => f.type === 'interaction' && f.request)).request;
  assert.equal(interaction.kind, 'approval');
  assert.equal((await request(parent, { ...operation, type: 'getDetachedReceipt' })).receipt.status, 'needs-input');
  assert.equal((await request(parent, { ...send, operationId: randomUUID() })).ok, false);
  const control = await request(client, { type: 'getSessionControl' });
  assert.equal(control.pendingInteraction.id, interaction.id);
  assert.equal(writes(server), 1);
});

test('only a matching native terminal event can settle the receipt', async t => {
  const { parent, client, request, operation, server } = await fixture(t);
  const send = { ...operation, type: 'sendDetached', text: 'Test detached unrelated completion' };
  const proof = (await request(parent, send)).receipt;
  assert.equal(proof.status, 'admitted');
  const control = await request(client, { type: 'getSessionControl' });
  assert.equal(control.activeTurnId, proof.turnId);
  assert.equal((await request(parent, { ...operation, type: 'getDetachedReceipt' })).receipt.status, 'admitted');
  client.send({ type: 'stop' });
  await client.wait(f => f.type === 'done' && f.interrupted);
  const failed = { ...send, operationId: randomUUID(), text: 'Test detached failure' };
  assert.ok((await request(parent, failed)).ok);
  const receipt = (await request(parent, { ...operation, operationId: failed.operationId, type: 'getDetachedReceipt' })).receipt;
  assert.equal(receipt.status, 'terminal');
  assert.equal(receipt.outcome, 'error');
  assert.notEqual(receipt.turnId, proof.turnId);
  assert.equal(writes(server), 2);
});

test('another controller reserving the worker during validation prevents start and steer', async t => {
  const { server, parent, client, request, operation } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
  const pending = request(parent, send);
  await until(() => fs.existsSync(marker(server, 'ready')));
  const reserved = await request(client, { type: 'reserveAgentTurn', company: operation.company,
    goal: operation.goal, key: operation.key, agentToken: operation.agentToken });
  assert.equal(reserved.ok, true);
  fs.unlinkSync(marker(server, 'pause'));
  await pending;
  const lookup = await request(parent, { ...operation, type: 'getDetachedReceipt' });
  assert.equal(lookup.receipt.status, 'refused');
  assert.equal(writes(server), 0);
  assert.equal(fs.existsSync(marker(server, 'steers')), false);
});

test('concurrent retries consume one caller operation and one native write', async t => {
  const { server, parent, request, operation } = await fixture(t);
  const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
  const results = await Promise.all(Array.from({length: 8}, () => request(parent, send)));
  assert.ok(results.every(r => r.ok && r.receipt.operationId === operation.operationId));
  assert.ok(results.some(r => r.receipt.status === 'admitted'));
  assert.equal(writes(server), 1);
  assert.equal(fs.existsSync(marker(server, 'steers')), false);
  const lookup = { ...operation, type: 'getDetachedReceipt' };
  assert.equal((await request(parent, { ...lookup, company:'other' })).ok, false);
  assert.equal((await request(parent, { ...lookup, key:'other' })).ok, false);
});

test('a native completion arriving before the RPC reply is joined to its matching turn ID', async t => {
  const { parent, request, operation, server } = await fixture(t);
  const result = await request(parent, { ...operation, type: 'sendDetached', text: 'Test detached early completion' });
  assert.equal(result.receipt.status, 'terminal');
  assert.equal(result.receipt.outcome, 'success');
  assert.ok(result.receipt.turnId);
  assert.equal(writes(server), 1);
});

test('an ambiguous send suppresses automatic retry even for a configured retriable error', async t => {
  const { server, parent, client, request, operation } = await fixture(t);
  const settings = JSON.parse(fs.readFileSync(server.config, 'utf8'));
  fs.writeFileSync(server.config, JSON.stringify({
    ...settings, watchdogEnabled: true, errorRetryEnabled: true, errorRetryMaxRetries: 1,
    errorRetryDelay: 1, errorRetryPatterns: 'Lost synthetic RPC acknowledgment',
  }));
  fs.writeFileSync(marker(server, 'count-attempts'), '');
  fs.writeFileSync(marker(server, 'drop-proof'), '');
  const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
  const result = await request(parent, send);
  assert.equal(result.receipt?.status, 'dispatch-unknown');
  assert.equal(result.receipt.turnId, null);
  await sleep(1500);
  assert.equal(client.frames.some(f => f.type === 'retry_status' && f.errorRetry), false);
  assert.equal(fs.readFileSync(marker(server, 'attempts'), 'utf8'), 'start\n');
  assert.deepEqual((await request(parent, send)).receipt, result.receipt);
});

for (const [text, expected] of [
  ['Test retained completion', 'terminal'],
  ['Test evicted completion', 'outcome-unknown'],
]) {
  test('bounded early completion history reports ' + expected, async t => {
    const { parent, request, operation, server } = await fixture(t);
    const send = { ...operation, type: 'sendDetached', text };
    const receipt = (await request(parent, send)).receipt;
    assert.equal(receipt.status, expected);
    assert.ok(receipt.turnId);
    assert.equal(receipt.outcome, expected === 'terminal' ? 'success' : null);
    assert.deepEqual((await request(parent, send)).receipt, receipt);
    assert.equal(writes(server), 1);
  });
}

test('two live ordinary backends sharing a graph both refuse detached commands', async t => {
  const { server, parent, operation, request } = await fixture(t, false);
  const second = await privateQuestionServer({ graphFile: path.join(server.dir, 'graph.sqlite') });
  t.after(() => second.close());
  const other = await second.connect();
  for (const socket of [parent, other]) {
    socket.send({ type: 'getServerInfo' });
    assert.equal((await socket.wait(f => f.type === 'serverInfo')).capabilities.agentGraph.detachedSend, undefined);
    for (const type of ['sendDetached', 'getDetachedReceipt']) {
      const reply = await request(socket, { ...operation, type, ...(type === 'sendDetached' && { text: 'Hold inventory' }) });
      assert.equal(reply.error.code, 'detached_owner_unavailable');
    }
  }
  assert.equal(writes(server), 0);
});

test('an assignment changed after selection is rejected before claim', async t => {
  const { server, parent, operation, request } = await fixture(t);
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const scope = snapshot.scopes.find(s => s.company === operation.company && s.goal === operation.goal);
  scope.data.workers.worker.mode = 'full-access';
  const update = await request(parent, { type: 'updateAgentScope', company: operation.company, goal: operation.goal,
    expectedRevision: scope.revision, data: scope.data });
  assert.ok(update.ok, JSON.stringify(update));
  const result = await request(parent, { ...operation, type: 'sendDetached', text: 'Hold inventory' });
  assert.equal(result.error?.code, 'detached_binding_changed');
  assert.equal(writes(server), 0);
  const { DatabaseSync } = require('node:sqlite');
  const ledger = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'), { readOnly: true });
  try { assert.equal(ledger.prepare('SELECT count(*) AS count FROM detached_send_v1').get().count, 0); }
  finally { ledger.close(); }
});

test('same timestamp revoke and regrant cannot revive a prepared dispatch', async t => {
  const { server, parent, operation, request, owner } = await fixture(t);
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const original = snapshot.edges.find(e => e.to === operation.sessionId);
  fs.writeFileSync(marker(server, 'pause'), '');
  const pending = request(parent, { ...operation, type: 'sendDetached', text: 'Hold inventory' });
  await until(() => fs.existsSync(marker(server, 'ready')));
  const relationship = { parent: owner, child: operation.sessionId, kind: original.kind };
  try {
    fs.writeFileSync(marker(server, 'grant-clock'), String(original.createdAt));
    assert.ok((await request(parent, { ...relationship, type: 'unlinkAgents' })).ok);
    const regrant = await request(parent, { ...relationship, type: 'linkAgents' });
    assert.equal(regrant.edge.createdAt, original.createdAt);
    assert.notEqual(regrant.edge.grantId, original.grantId);
  } finally { fs.unlinkSync(marker(server, 'pause')); }
  await pending;
  assert.equal(writes(server), 0);
});

test('a fresh supervisor answers only the proven turn approval', async t => {
  const { server, parent, operation, request, client } = await fixture(t);
  const sent = await request(parent, { ...operation, type: 'sendDetached', text: 'Inspect approvals' });
  assert.ok(sent.receipt?.turnId);
  const fresh = await server.connect(server.dir, operation.sessionId);
  const reservation = await request(fresh, { type: 'reserveAgentTurn', company: operation.company,
    goal: operation.goal, key: operation.key, agentToken: operation.agentToken });
  assert.ok(reservation.ok, JSON.stringify(reservation));
  const control = await request(fresh, { type: 'getSessionControl', agentToken: operation.agentToken });
  assert.equal(control.pendingInteraction?.operation?.command, 'current request');
  assert.equal(client.frames.some(f => f.request?.operation?.command === 'obsolete request'), false);
  const answer = { type: 'providerResponse', agentToken: operation.agentToken, id: control.pendingInteraction.id, response: { decision: 'accept' } };
  const accepted = await request(fresh, answer);
  assert.equal(accepted.type, 'providerResponseAccepted');
  await until(() => fs.existsSync(marker(server, 'terminal')));
  assert.equal((await request(parent, { ...operation, type: 'getDetachedReceipt' })).receipt.outcome, 'success');
  assert.notEqual((await request(fresh, answer)).type, 'providerResponseAccepted');
  const answers = server.spawns.filter(f => f.type === 'nativeAnswer');
  assert.deepEqual(answers.map(f => [f.id, f.rejected, f.decision]), [[901, true, undefined], [902, false, 'accept']]);
  assert.equal(writes(server), 1);
});

test('real receipt writer contention delays durable terminal publication without killing provider', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { server, parent, operation, client, request } = await fixture(t);
  const send = { ...operation, type: 'sendDetached', text: 'Complete stocktake' };
  const sent = (await request(parent, send)).receipt;
  assert.equal(sent.status, 'admitted');
  const lookup = { ...operation, type: 'getDetachedReceipt' };
  const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'));
  client.frames.length = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    await sleep(2300);
    const status = (await request(parent, lookup)).receipt;
    assert.equal(status.status, 'terminal-persistence-pending');
    assert.equal(client.frames.some(f => ['done', 'error'].includes(f.type)), false);
  } finally { db.close(); }
  await until(() => fs.existsSync(marker(server, 'terminal')));
  const terminal = (await request(parent, lookup)).receipt;
  assert.equal(terminal.outcome, 'success');
  assert.equal(terminal.turnId, sent.turnId);
  await client.wait(f => f.type === 'done');
  assert.equal(client.frames.some(f => f.type === 'error'), false);
  assert.equal(writes(server), 1);
  const pid = server.spawns.filter(f => f.type === 'nativeStart').at(-1).pid;
  client.frames.length = 0;
  client.send({ type: 'send', text: 'Prepare inventory' });
  await client.wait(f => f.type === 'done');
  assert.equal(server.spawns.filter(f => f.type === 'nativeStart').at(-1).pid, pid);
});

for (const terminal of ['success', 'error', 'error without detail']) for (const interrupt of ['reject', 'silent']) {
  test(`A6 Stop waits for locked ${terminal} receipt with ${interrupt} interrupt`, async t => {
    const { DatabaseSync } = require('node:sqlite');
    const { server, parent, operation, client, request } = await fixture(t);
    const outcome = terminal === 'success' ? 'success' : 'error';
    const errorDetail = terminal === 'error without detail' ? null : 'Inventory terminal failure';
    fs.writeFileSync(server.config, JSON.stringify({ watchdogEnabled: true, errorRetryDelay: 1,
      errorRetryPatterns: 'Inventory terminal failure|Inventory interrupt refused|Provider turn failed' }));
    const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
    const sent = (await request(parent, send)).receipt;
    assert.equal(sent.status, 'admitted');
    const lookup = { ...operation, type: 'getDetachedReceipt' };
    const watch = { type: 'watchSession', sessionId: operation.sessionId };
    const initialJournal = await request(parent, watch);
    assert.equal(initialJournal.ok, true);
    const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'));
    fs.writeFileSync(marker(server, 'stop-race'), JSON.stringify({ outcome, errorDetail, interrupt }));
    client.frames.length = 0;
    const nativeStarts = () => server.spawns.filter(frame => frame.type === 'nativeStart').length;
    await until(() => nativeStarts() >= 2);
    const startsBeforeStop = nativeStarts();
    let stopped, premature;
    try {
      db.exec('BEGIN IMMEDIATE');
      const requestId = randomUUID();
      client.send({ type: 'stop', requestId });
      stopped = () => client.wait(frame => frame.type === 'sessionStopAccepted' && frame.requestId === requestId, 2000);
      await until(() => fs.existsSync(marker(server, 'stop-race-interrupts')));
      // The silent fixture reports its terminal partway into Stop's budget. Hold
      // the lock across the fallback while leaving time for bounded storage retry.
      await sleep(interrupt === 'silent' ? 5200 : 1350);
      premature = client.frames.filter(frame => ['done', 'error', 'retry_status', 'sessionStopAccepted'].includes(frame.type))
        .map(frame => ({ type: frame.type, interrupted: frame.interrupted }));
      assert.equal(db.prepare('SELECT status FROM detached_send_v1 WHERE operation = ?').get(operation.operationId).status, 'admitted');
    } finally { db.close(); }
    await until(() => fs.existsSync(marker(server, 'terminal')));
    const result = (await request(parent, lookup)).receipt;
    assert.equal(result.status, 'terminal');
    assert.equal(result.turnId, sent.turnId);
    assert.equal(result.outcome, outcome);
    assert.deepEqual(premature, [], `terminal publication and Stop acceptance must wait for durable ${outcome}`);
    await client.wait(frame => frame.type === 'done', 4000);
    await stopped();
    const journal = await request(parent, { ...watch, since: initialJournal.next });
    assert.equal(journal.ok, true);
    assert.deepEqual(journal.events.filter(event => event.kind === 'end').map(event => event.data.outcome), [result.outcome]);
    const errorText = errorDetail ?? 'Provider turn failed';
    const journalTerminal = journal.events.filter(event => ['error', 'end'].includes(event.kind));
    assert.deepEqual(journalTerminal.map(event => event.kind), outcome === 'error' ? ['error', 'end'] : ['end']);
    if (outcome === 'error') assert.equal(journalTerminal[0].data.text, errorText);
    assert.deepEqual(client.frames.filter(frame => frame.type === 'done').map(frame => frame.interrupted), [false]);
    assert.deepEqual(client.frames.filter(frame => frame.type === 'error').map(frame => frame.text), outcome === 'error' ? [errorText] : []);
    assert.deepEqual((await request(parent, send)).receipt, result);
    await sleep(1100);
    assert.equal(client.frames.some(frame => frame.type === 'retry_status'), false);
    assert.equal(writes(server), 1);
    assert.equal(nativeStarts(), startsBeforeStop);
    assert.equal(fs.readFileSync(marker(server, 'stop-race-interrupts'), 'utf8'), 'interrupt\n');
  });
}

test('a paused exclusive writer rejects a second backend with a different runtime home', async t => {
  const { server, parent, operation, request } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
  const pending = request(parent, send);
  await until(() => fs.existsSync(marker(server, 'ready')));
  const graphFile = path.join(server.dir, 'graph.sqlite');
  try {
    await assert.rejects(privateQuestionServer({ graphFile, detachedOwner: true }).then(peer => peer.close()), /detached_owner_identity_changed/);
    await assert.rejects(privateQuestionServer({ graphFile }).then(peer => peer.close()), /graph_runtime_protected/);
    const current = await request(parent, { ...operation, type: 'getDetachedReceipt' });
    assert.equal(current.receipt.status, 'prepared');
    assert.equal((await request(parent, send)).receipt.status, 'prepared');
  } finally { fs.unlinkSync(marker(server, 'pause')); }
  assert.equal((await pending).receipt.status, 'admitted');
  assert.equal(writes(server), 1);
});

test('caller must bind the observed store, mode and grant even at the current scope revision', async t => {
  const { server, parent, operation, request } = await fixture(t);
  const send = { ...operation, type: 'sendDetached', text: 'Hold inventory' };
  const changes = [{ expectedStoreId: randomUUID() }, { expectedMode: 'plan' }, { observedGrants: [randomUUID()] }];
  for (const change of changes) {
    assert.equal((await request(parent, { ...send, ...change })).error?.code, 'detached_binding_changed');
  }
  assert.equal(writes(server), 0);
  const admitted = (await request(parent, send)).receipt;
  assert.ok(admitted.turnId);
  for (const change of [...changes, { expectedRevision: operation.expectedRevision - 1 }]) {
    assert.equal((await request(parent, { ...send, ...change })).ok, false);
  }
  assert.deepEqual((await request(parent, send)).receipt, admitted);
  assert.equal(writes(server), 1);
});

test('terminal storage retry exhaustion remains visible without a false success or provider error', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { server, parent, operation, client, request } = await fixture(t);
  const send = { ...operation, type: 'sendDetached', text: 'Complete stocktake' };
  const sent = (await request(parent, send)).receipt;
  client.frames.length = 0;
  const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'));
  let receipt;
  try {
    db.exec('BEGIN IMMEDIATE');
    const deadline = Date.now() + 9000;
    do {
      await sleep(120);
      receipt = (await request(parent, { ...operation, type: 'getDetachedReceipt' })).receipt;
    } while (receipt.status !== 'terminal-persistence-failed' && Date.now() < deadline);
  } finally { db.close(); }
  assert.equal(receipt.status, 'terminal-persistence-failed');
  assert.equal(receipt.turnId, sent.turnId);
  assert.equal(client.frames.some(f => f.type === 'error' || f.type === 'done'), false);
  assert.equal(writes(server), 1);
});

test('an existing streaming graph is ineligible for automatic ownership conversion', async t => {
  const { server } = await fixture(t, false);
  const file = path.join(server.dir, 'graph.sqlite');
  // A different runtime home can acquire its own legacy lease while the first backend lives.
  const second = await privateQuestionServer({ graphFile: file, detachedOwner: true,
    providerPreload: path.join(__dirname, 'fixtures/delivery-spawn.cjs') });
  t.after(() => second.close());
  const socket = await second.connect();
  socket.send({ type: 'getServerInfo' });
  assert.equal((await socket.wait(f => f.type === 'serverInfo')).capabilities.agentGraph.detachedSend, undefined);
  socket.send({ type: 'send', text: 'Prepare inventory' });
  await socket.wait(f => f.type === 'done');
  assert.equal(fs.existsSync(file + '.owner-anchor'), false);
});

test('losing the physical lease anchor withdraws capability and fences an already prepared send', async t => {
  const { server, parent, operation, request } = await fixture(t);
  const anchor = path.join(server.dir, 'graph.sqlite.owner-anchor');
  fs.writeFileSync(marker(server, 'pause'), '');
  const pending = request(parent, { ...operation, type: 'sendDetached', text: 'Hold inventory' });
  await until(() => fs.existsSync(marker(server, 'ready')));
  fs.unlinkSync(anchor);
  fs.writeFileSync(anchor, 'replacement');
  fs.unlinkSync(marker(server, 'pause'));
  assert.equal((await pending).ok, false);
  const observer = await server.connect();
  observer.send({ type: 'getServerInfo' });
  assert.equal((await observer.wait(f => f.type === 'serverInfo')).capabilities.agentGraph.detachedSend, undefined);
  assert.equal((await request(parent, { ...operation, type: 'getDetachedReceipt' })).error.code, 'detached_owner_unavailable');
  assert.equal(writes(server), 0);
});

test('correlated terminal evidence outlives the native provider during a storage retry', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { server, parent, operation, client, request } = await fixture(t);
  const sent = (await request(parent, { ...operation, type: 'sendDetached', text: 'Complete then disconnect' })).receipt;
  const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'));
  client.frames.length = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    await sleep(900);
    assert.equal(client.frames.some(f => f.type === 'done' || f.type === 'error'), false);
  } finally { db.close(); }
  await until(() => fs.existsSync(marker(server, 'terminal')));
  const receipt = (await request(parent, { ...operation, type: 'getDetachedReceipt' })).receipt;
  assert.equal(receipt.turnId, sent.turnId);
  assert.equal(receipt.outcome, 'success');
  assert.equal(writes(server), 1);
});

async function capability(socket) {
  socket.send({ type: 'getServerInfo' });
  return (await socket.wait(f => f.type === 'serverInfo')).capabilities.agentGraph.detachedSend;
}

for (const protectedBefore of [false, true]) {
  test('v1 activation preserves the original protection and streaming binding (' + protectedBefore + ')', async t => {
    const { DatabaseSync } = require('node:sqlite');
    const { server, operation, request } = await fixture(t, false);
    const file = path.join(server.dir, 'graph.sqlite');
    const markerRow = () => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_runtime_mode'").get() !== undefined;
      } finally { db.close(); }
    };
    if (protectedBefore) await server.restart({ exclusive: true });
    const before = fs.readFileSync(file);
    assert.equal(markerRow(), protectedBefore);

    await server.restart({ detachedOwner: true, exclusive: true });
    assert.equal(await capability(await server.connect()), undefined);
    assert.equal(markerRow(), protectedBefore);
    assert.equal(fs.existsSync(file + '.owner-anchor'), false);
    assert.equal(fs.existsSync(file + '.detached.sqlite'), false);
    assert.deepEqual(fs.readFileSync(file), before);

    if (protectedBefore) {
      await assert.rejects(server.restart({ detachedOwner: false, exclusive: false }), /graph_runtime_protected/);
    }
    await server.restart({ detachedOwner: false, exclusive: protectedBefore });
    const worker = await server.connect(server.dir, operation.sessionId);
    const { snapshot } = await request(worker, { type: 'getAgentGraph' });
    assert.equal(snapshot.storeId, operation.expectedStoreId);
    assert.equal(snapshot.scopes.find(s => s.goal === operation.goal).data.workers.worker.sessionId, operation.sessionId);
    assert.ok(snapshot.edges.some(e => e.to === operation.sessionId && e.kind === 'delegates'));
    worker.send({ type: 'resumeSession', id: operation.sessionId });
    await worker.wait(f => f.type === 'sessionLoaded');
    worker.send({ type: 'send', text: 'Prepare inventory' });
    await worker.wait(f => f.type === 'done');
    assert.equal((await request(worker, { type: 'getSessionControl' })).sessionId, operation.sessionId);
  });
}

async function restoreSupervisor(server, owner) {
  const socket = await server.connect(server.dir, owner);
  socket.send({ type: 'resumeSession', id: owner });
  await socket.wait(f => f.type === 'sessionLoaded');
  socket.send({ type: 'send', text: 'Prepare inventory' });
  await socket.wait(f => f.type === 'done');
  await until(() => server.spawns.some(f => f.type === 'identity' && f.id === owner));
  return { socket, agentToken: server.spawns.find(f => f.type === 'identity' && f.id === owner).agentToken };
}

for (const loss of ['deleted', 'replaced']) {
  test('detached receipt ledger ' + loss + ' after stop cannot replay a past operation', async t => {
    const { server, parent, operation, request, owner } = await fixture(t);
    const send = { ...operation, type: 'sendDetached', text: 'Prepare inventory' };
    await request(parent, send);
    await until(() => fs.existsSync(marker(server, 'terminal')));
    assert.equal(writes(server), 1);
    await server.stop();
    const ledger = path.join(server.dir, 'graph.sqlite.detached.sqlite');
    if (loss === 'replaced') {
      fs.renameSync(ledger, ledger + '.old');
      // Preserve the valid schema and identity metadata, while replacing history.
      fs.copyFileSync(ledger + '.old', ledger);
      const { DatabaseSync } = require('node:sqlite');
      const stale = new DatabaseSync(ledger);
      try { stale.exec('DELETE FROM detached_send_v1'); } finally { stale.close(); }
    } else fs.unlinkSync(ledger);

    await server.restart();
    const { socket, agentToken } = await restoreSupervisor(server, owner);
    const replay = await request(socket, { ...send, agentToken });
    assert.equal(writes(server), 1, 'no extra native start for the same operation');
    assert.equal(replay.error?.code, 'detached_owner_unavailable');
    assert.equal(await capability(socket), undefined);
    assert.equal((await request(socket, { ...operation, agentToken, type: 'getDetachedReceipt' })).error?.code, 'detached_owner_unavailable');
    if (loss === 'deleted') assert.equal(fs.existsSync(ledger), false);
  });
}

test('a fresh v2 owner provisions the empty ledger before capability and keeps it across restart', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { server, operation, request, owner } = await fixture(t);
  const ledger = path.join(server.dir, 'graph.sqlite.detached.sqlite');
  function contents() {
    const db = new DatabaseSync(ledger, { readOnly: true });
    try {
      return { id: db.prepare('SELECT id FROM detached_ledger').get().id,
        count: db.prepare('SELECT count(*) AS count FROM detached_send_v1').get().count };
    } finally { db.close(); }
  }
  const before = contents();
  assert.ok(before.id);
  assert.equal(before.count, 0);
  await server.restart();
  assert.deepEqual(contents(), before);
  const { socket, agentToken } = await restoreSupervisor(server, owner);
  assert.equal(await capability(socket), 2);
  const send = { ...operation, agentToken, type: 'sendDetached', text: 'Prepare inventory' };
  const admitted = await request(socket, send);
  assert.ok(admitted.receipt?.turnId);
  await until(() => fs.existsSync(marker(server, 'terminal')));
  const replay = await request(socket, send);
  assert.equal(replay.receipt.turnId, admitted.receipt.turnId);
  assert.equal(replay.receipt.outcome, 'success');
  assert.deepEqual(contents(), { id: before.id, count: 1 });
  assert.equal(writes(server), 1);
});

test('a ledger removed while a request is prepared fences native dispatch and capability', async t => {
  const { server, parent, operation, request } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  const pending = request(parent, { ...operation, type: 'sendDetached', text: 'Hold inventory' });
  await until(() => fs.existsSync(marker(server, 'ready')));
  const ledger = path.join(server.dir, 'graph.sqlite.detached.sqlite');
  fs.unlinkSync(ledger);
  fs.unlinkSync(marker(server, 'pause'));
  assert.equal((await pending).ok, false);
  assert.equal(await capability(parent), undefined);
  assert.equal(fs.existsSync(ledger), false);
  assert.equal(writes(server), 0);
});

test('startup recovers a hot receipt journal left by a killed SQLite writer', { timeout: 15000 }, async t => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { DatabaseSync } = require('node:sqlite');
  const { server, parent, operation, request, owner } = await fixture(t);
  const send = { ...operation, type: 'sendDetached', text: 'Prepare inventory' };
  assert.ok((await request(parent, send)).receipt?.turnId);
  await until(() => fs.existsSync(marker(server, 'terminal')));
  const lookup = { ...operation, type: 'getDetachedReceipt' };
  const original = (await request(parent, lookup)).receipt;
  assert.equal(original.outcome, 'success');
  const ledger = path.join(server.dir, 'graph.sqlite.detached.sqlite');
  const readLedgerId = () => {
    const db = new DatabaseSync(ledger, { readOnly: true });
    try { return db.prepare('SELECT id FROM detached_ledger').get().id; }
    finally { db.close(); }
  };
  const ledgerId = readLedgerId();
  const before = fs.statSync(ledger, { bigint: true });
  await server.stop();

  // Spill dirty pages before the crash so SQLite must undo an uncommitted change.
  const writer = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA cache_size=1; PRAGMA cache_spill=ON; BEGIN IMMEDIATE');
    db.exec("UPDATE detached_ledger SET id='uncommitted'; DELETE FROM detached_send_v1");
    db.exec('CREATE TABLE spill (value BLOB)');
    db.exec('WITH RECURSIVE pages(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM pages WHERE n<32) INSERT INTO spill SELECT randomblob(4096) FROM pages');
    process.send('spilled');
    setInterval(() => {}, 1000);
  `, ledger], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const exited = once(writer, 'exit');
  try {
    const [status] = await Promise.race([
      once(writer, 'message', { signal: AbortSignal.timeout(3000) }),
      exited.then(() => { throw Error('SQLite writer exited before the crash boundary'); }),
    ]);
    assert.equal(status, 'spilled');
    assert.equal(writer.kill('SIGKILL'), true);
  } finally {
    if (writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL');
    await exited;
  }
  assert.deepEqual(await exited, [null, 'SIGKILL']);

  const journal = ledger + '-journal';
  assert.equal(fs.readFileSync(journal).subarray(0, 8).toString('hex'), 'd9d505f920a163d7');
  assert.throws(readLedgerId, error => error.errcode === 776);
  assert.equal(writes(server), 1);

  await server.restart();
  const { socket, agentToken } = await restoreSupervisor(server, owner);
  assert.equal(await capability(socket), 2);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(readLedgerId(), ledgerId);
  const after = fs.statSync(ledger, { bigint: true });
  assert.deepEqual([after.dev, after.ino], [before.dev, before.ino]);
  assert.deepEqual((await request(socket, { ...lookup, agentToken })).receipt, original);
  assert.deepEqual((await request(socket, { ...send, agentToken })).receipt, original);
  assert.equal(writes(server), 1);
});

test('startup with a locked receipt ledger keeps detach off until a clean restart', { timeout: 15000 }, async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { server } = await fixture(t);
  const ledger = path.join(server.dir, 'graph.sqlite.detached.sqlite');
  await server.stop();
  const writer = new DatabaseSync(ledger);
  try {
    writer.exec('BEGIN EXCLUSIVE');
    // The fixture's bounded startup still succeeds with a live SQLite writer.
    await server.restart();
    assert.equal(await capability(await server.connect()), undefined);
  } finally { writer.close(); }
  assert.equal(await capability(await server.connect()), undefined);
  await server.restart();
  assert.equal(await capability(await server.connect()), 2);
});

test('A3 queues behind a busy streaming turn and dispatches FIFO with exact replay', async t => {
  const { server, parent, client, operation, request } = await fixture(t);
  client.send({ type: 'send', text: 'Complete stocktake' });
  const after = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  await until(() => client.frames.filter(f => f.type === 'thinking_start').length >= 2);
  await sleep(100);
  const first = await request(parent, after);
  assert.equal(first.receipt?.status, 'queued', JSON.stringify(first));
  assert.deepEqual((await request(parent, after)).receipt, first.receipt);
  const second = { ...after, operationId: randomUUID() };
  assert.equal((await request(parent, second)).receipt.status, 'queued');
  assert.equal(writes(server), 0);
  await until(() => writes(server) === 2);
  const lookup = input => request(parent, { ...input, text: undefined, type: 'getDetachedReceipt' });
  await until(() => client.frames.filter(f => f.type === 'done').length >= 4);
  assert.equal((await lookup(after)).receipt.outcome, 'success');
  assert.equal((await lookup(second)).receipt.outcome, 'success');
  assert.equal(fs.existsSync(marker(server, 'steers')), false);
});

function queueState(server, operation) {
  const { DatabaseSync } = require('node:sqlite');
  // The daemon may hold the write lock right after a native write: wait up to 5 seconds on SQLITE_BUSY.
  const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'), { readOnly: true, timeout: 5000 });
  try { return db.prepare('SELECT state, text IS NULL AS erased, evidence, seq FROM detached_idle WHERE operation=?').get(operation); }
  finally { db.close(); }
}

async function beginStreaming(client, text) {
  client.frames.length = 0;
  client.send({ type: 'send', text });
  await client.wait(f => f.type === 'text_chunk' || f.type === 'interaction' && f.request);
  await sleep(30);
}

for (const reason of ['stop', 'failure', 'grant', 'mode']) {
  test('A3 clears queued payload on ' + reason, async t => {
    const { server, parent, client, operation, request, owner } = await fixture(t);
    await beginStreaming(client, reason === 'failure' ? 'Fail stocktake' : 'Hold inventory');
    const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
    assert.equal((await request(parent, send)).receipt.status, 'queued');
    if (reason === 'stop') {
      assert.equal((await request(client, { type: 'stop' })).type, 'sessionStopAccepted');
    } else if (reason === 'failure') {
      // The provider records terminal evidence before emitting this error. Start the
      // SQLite observer after that write so this test exercises ordinary cancellation.
      await client.wait(frame => frame.type === 'error' && frame.text?.includes('Synthetic failure'));
    } else if (reason === 'grant') {
      const relationship = { parent: owner, child: operation.sessionId, kind: 'delegates' };
      assert.ok((await request(parent, { ...relationship, type: 'unlinkAgents' })).ok);
      assert.ok((await request(parent, { ...relationship, type: 'linkAgents' })).ok);
    } else if (reason === 'mode') {
      const { snapshot } = await request(parent, { type: 'getAgentGraph' });
      const scope = snapshot.scopes.find(s => s.goal === operation.goal);
      scope.data.workers.worker.mode = 'full-access';
      assert.ok((await request(parent, { type: 'updateAgentScope', company: operation.company, goal: operation.goal,
        expectedRevision: scope.revision, data: scope.data })).ok);
    }
    await until(() => queueState(server, operation.operationId)?.state === 'cancelled');
    assert.equal(queueState(server, operation.operationId).erased, 1);
    assert.equal(writes(server), 0);
  });
}

test('A3 waits for the existing approval and exact successful completion', async t => {
  const { server, parent, client, operation, request } = await fixture(t);
  await beginStreaming(client, 'Test detached approval');
  const prompt = await client.wait(f => f.type === 'interaction' && f.request);
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, send)).receipt.status, 'queued');
  await sleep(150);
  assert.equal(writes(server), 0);
  const answer = await request(client, { type: 'providerResponse', id: prompt.request.id, response: { decision: 'accept' } });
  assert.equal(answer.type, 'providerResponseAccepted');
  await until(() => writes(server) === 1);
  assert.equal(queueState(server, operation.operationId).erased, 1);
});

test('A3 quota allows exact replay and rejects overflow before creating a receipt', async t => {
  const { server, parent, client, operation, request } = await fixture(t, true, { TARGET_COUNT: 1, TARGET_BYTES: 40 });
  await beginStreaming(client, 'Hold inventory');
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, { ...send, text: 'Inspect the staged inventory manifest before recording the result' })).error.code, 'idle_queue_full');
  const first = (await request(parent, send)).receipt;
  assert.equal(first.status, 'queued');
  assert.deepEqual((await request(parent, send)).receipt, first);
  assert.equal((await request(parent, { ...send, text: 'Review inventory' })).error.code, 'receipt_payload_conflict');
  assert.equal((await request(parent, { ...send, type: 'sendDetached' })).error.code, 'receipt_payload_conflict');
  const other = randomUUID();
  assert.equal((await request(parent, { ...send, operationId: other })).error.code, 'idle_queue_full');
  assert.equal((await request(parent, { ...operation, operationId: other, type: 'getDetachedReceipt' })).error.code, 'receipt_unavailable');
  assert.equal(queueState(server, other), undefined);
});

test('A3 restart waits for exact authenticated re-arm and durable success', async t => {
  const { server, parent, client, operation, request, owner } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  await beginStreaming(client, 'Complete stocktake');
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, send)).receipt.status, 'queued');
  await until(() => fs.existsSync(marker(server, 'ready')));
  assert.equal(queueState(server, operation.operationId).evidence, 'success');
  await server.restart();
  fs.unlinkSync(marker(server, 'pause'));
  const { socket, agentToken } = await restoreSupervisor(server, owner);
  await sleep(150);
  assert.equal(writes(server), 0);
  assert.equal((await request(socket, send)).ok, false);
  assert.equal((await request(socket, { ...operation, agentToken, type: 'getDetachedReceipt' })).receipt.status, 'queued');
  assert.equal((await request(socket, { ...send, agentToken })).receipt.status, 'queued');
  await until(() => writes(server) === 1);
  assert.equal(queueState(server, operation.operationId).erased, 1);
});

test('A3 holds an unproved predecessor across restart until expiry', async t => {
  const { server, parent, client, operation, request, owner } = await fixture(t, true, { TTL_SECONDS: 3 });
  await beginStreaming(client, 'Hold inventory');
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, send)).receipt.status, 'queued');
  await server.restart();
  const { socket, agentToken } = await restoreSupervisor(server, owner);
  assert.equal((await request(socket, { ...send, agentToken })).receipt.status, 'queued');
  await until(() => queueState(server, operation.operationId).state === 'expired');
  assert.equal(queueState(server, operation.operationId).erased, 1);
  assert.equal(writes(server), 0);
});

test('A3 loses a pre-native race to a normal manual send', async t => {
  const { server, parent, client, operation, request } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, send)).receipt.status, 'queued');
  await until(() => fs.existsSync(marker(server, 'ready')));
  const before = server.spawns.filter(f => f.type === 'nativeStart').length;
  client.send({ type: 'send', text: 'Hold inventory' });
  await sleep(100);
  fs.unlinkSync(marker(server, 'pause'));
  await until(() => server.spawns.filter(f => f.type === 'nativeStart').length === before + 1);
  assert.equal(writes(server), 0);
  assert.equal(fs.existsSync(marker(server, 'steers')), false);
  assert.equal(queueState(server, operation.operationId).state, 'cancelled');
  assert.equal(queueState(server, operation.operationId).erased, 1);
});

test('A3 ledger loss pauses a prepared queue head', async t => {
  const { server, parent, operation, request } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, send)).receipt.status, 'queued');
  await until(() => fs.existsSync(marker(server, 'ready')));
  const ledger = path.join(server.dir, 'graph.sqlite.detached.sqlite');
  fs.renameSync(ledger, ledger + '.held');
  fs.unlinkSync(marker(server, 'pause'));
  await sleep(1200);
  assert.equal(writes(server), 0);
  parent.send({ type: 'getServerInfo' });
  assert.equal((await parent.wait(f => f.type === 'serverInfo')).capabilities.agentGraph.sendWhenIdle, undefined);
  assert.equal((await request(parent, send)).error.code, 'detached_owner_unavailable');
  assert.equal(fs.existsSync(ledger), false);
});

test('A3 dispatch uncertainty never retries a queued operation', async t => {
  const { server, parent, operation, request, owner } = await fixture(t);
  fs.writeFileSync(marker(server, 'drop-proof'), '');
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, send)).receipt.status, 'queued');
  await until(() => writes(server) === 1);
  await server.restart();
  const { socket, agentToken } = await restoreSupervisor(server, owner);
  assert.equal((await request(socket, { ...send, agentToken })).receipt.status, 'dispatch-unknown');
  assert.equal(queueState(server, operation.operationId).erased, 1);
  assert.equal(writes(server), 1);
});

test('A3 conservatively holds a completed predecessor with a persistent async question', async t => {
  const { server, parent, client, operation, request, owner } = await fixture(t);
  await beginStreaming(client, 'Question before closing stocktake');
  const send = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' };
  assert.equal((await request(parent, send)).receipt.status, 'queued');
  await client.wait(f => f.type === 'interaction' && f.request?.async);
  await client.wait(f => f.type === 'done');
  assert.equal(queueState(server, operation.operationId).evidence, null);
  assert.equal(writes(server), 0);
  await server.restart();
  const { socket, agentToken } = await restoreSupervisor(server, owner);
  assert.equal((await request(socket, { ...send, agentToken })).receipt.status, 'queued');
  await sleep(1250);
  assert.equal(writes(server), 0);
});

test('A3 stop remains durable while its ledger is unavailable', async t => {
  const { server, parent, client, operation, request } = await fixture(t);
  fs.writeFileSync(marker(server, 'pause'), '');
  assert.equal((await request(parent, { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory' })).receipt.status, 'queued');
  await until(() => fs.existsSync(marker(server, 'ready')));
  const ledger = path.join(server.dir, 'graph.sqlite.detached.sqlite');
  fs.renameSync(ledger, ledger + '.held');
  fs.unlinkSync(marker(server, 'pause'));
  assert.equal((await request(client, { type: 'stop' })).type, 'sessionStopAccepted');
  // Ordinary manual input clears userStopped before the scheduler can read its old row.
  client.frames.length = 0;
  client.send({ type: 'send', text: 'Prepare inventory' });
  await client.wait(f => f.type === 'done');
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const worker = snapshot.nodes.find(node => node.id === operation.sessionId);
  assert.equal(worker.userStopped, false);
  assert.equal(worker.stopGeneration, 1);
  fs.renameSync(ledger + '.held', ledger);
  await until(() => queueState(server, operation.operationId).state === 'cancelled');
  assert.equal(queueState(server, operation.operationId).erased, 1);
  assert.equal(writes(server), 0);
});

for (const barrier of ['anchor', 'receipt lock']) {
  test('A3 review durable cancellation under ' + barrier, async t => {
    const { DatabaseSync } = require('node:sqlite');
    const { server, parent, client, operation, request, owner } = await fixture(t);
    const send = { ...operation, type: 'sendWhenIdle', text: 'Inspect pending inventory' };
    fs.writeFileSync(marker(server, 'pause'), '');
    assert.equal((await request(parent, send)).receipt.status, 'queued');
    await until(() => fs.existsSync(marker(server, 'ready')));
    const anchor = path.join(server.dir, 'graph.sqlite.owner-anchor');
    const db = barrier === 'receipt lock' ? new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite')) : null;
    try {
      if (db) db.exec('BEGIN IMMEDIATE');
      else {
        fs.renameSync(anchor, anchor + '.held');
        const stop = request(client, { type: 'stop' });
        fs.unlinkSync(marker(server, 'pause'));
        assert.equal((await stop).type, 'sessionStopAccepted');
      }
      client.frames.length = 0;
      const startsBeforeManual = server.spawns.filter(frame => frame.type === 'nativeStart').length;
      client.send({ type: 'send', text: 'Prepare inventory' });
      if (db) {
        await sleep(150);
        fs.unlinkSync(marker(server, 'pause'));
      }
      await client.wait(f => f.type === 'done');
      await until(() => server.spawns.filter(frame => frame.type === 'nativeStart').length === startsBeforeManual + 1);
      await server.stop();
    } finally {
      if (db) db.close();
      else fs.renameSync(anchor + '.held', anchor);
    }
    await server.restart();
    const { socket, agentToken } = await restoreSupervisor(server, owner);
    await request(socket, { ...send, agentToken });
    await sleep(1300);
    assert.equal(writes(server), 0);
    assert.equal(fs.existsSync(marker(server, 'steers')), false);
    assert.equal(queueState(server, operation.operationId).state, 'cancelled');
    assert.equal(queueState(server, operation.operationId).erased, 1);
    const { snapshot } = await request(socket, { type: 'getAgentGraph' });
    assert.equal(snapshot.nodes.find(node => node.id === operation.sessionId).stopGeneration, 1);
  });
}

test('A3 review cancelled preparation does not publish text as the empty catalog title', async t => {
  const { server, parent, client, operation, request } = await fixture(t);
  const file = path.join(server.dir, 'argus-provider-sessions.json');
  const records = JSON.parse(fs.readFileSync(file, 'utf8'));
  records.find(row => row.id === operation.sessionId).title = '';
  fs.writeFileSync(file, JSON.stringify(records));
  fs.writeFileSync(marker(server, 'pause'), '');
  const text = 'Inspect distinctive inventory batch';
  assert.equal((await request(parent, { ...operation, type: 'sendWhenIdle', text })).receipt.status, 'queued');
  await until(() => fs.existsSync(marker(server, 'ready')));
  const stop = request(client, { type: 'stop' });
  await until(async () => (await request(parent, { type: 'getAgentGraph' })).snapshot.nodes
    .some(node => node.id === operation.sessionId && node.userStopped));
  fs.unlinkSync(marker(server, 'pause'));
  assert.equal((await stop).type, 'sessionStopAccepted');
  await until(() => queueState(server, operation.operationId).state === 'cancelled');
  assert.equal(writes(server), 0);
  assert.equal(fs.readFileSync(file, 'utf8').includes(text), false);
});

test('A3 review queue status reveals only the current direct supervisor metadata', async t => {
  const { server, parent, client, operation, request } = await fixture(t);
  await beginStreaming(client, 'Hold inventory');
  const text = 'Inspect exclusive inventory list';
  assert.equal((await request(parent, { ...operation, type: 'sendWhenIdle', text })).receipt.status, 'queued');
  const status = { type: 'getIdleQueue', company: operation.company, goal: operation.goal, agentToken: operation.agentToken };
  const visible = await request(parent, status);
  assert.equal(visible.entries.length, 1);
  assert.equal(visible.entries[0].operationId, operation.operationId);
  assert.equal(visible.entries[0].status, 'queued');
  assert.equal(JSON.stringify(visible).includes(text), false);
  assert.equal((await request(parent, { ...status, agentToken: undefined })).ok, false);
  assert.deepEqual((await request(parent, { ...status, company: 'other-company' })).entries, []);
  const other = await server.connect(path.join(server.dir, 'other-owner'));
  other.send({ type: 'send', text: 'Prepare inventory' });
  const id = (await other.wait(f => f.type === 'sessionId')).id;
  await other.wait(f => f.type === 'done');
  const token = server.spawns.find(f => f.type === 'identity' && f.id === id).agentToken;
  assert.deepEqual((await request(other, { ...status, agentToken: token })).entries, []);
  assert.deepEqual((await request(parent, { ...status, goal: 'other-goal' })).entries, []);
  const owner = server.spawns.find(f => f.type === 'identity' && f.agentToken === operation.agentToken).id;
  assert.ok((await request(parent, { type: 'unlinkAgents', parent: owner, child: operation.sessionId, kind: 'delegates' })).ok);
  assert.deepEqual((await request(parent, status)).entries, []);
});

test('SP-S6 an existing ordinary goal queue remains readable during the company pilot', async t => {
  const { server, parent, client, operation, request } = await fixture(t, true, undefined, false, 'claude', undefined, true, undefined, 'scub111g');
  await beginStreaming(client, 'Hold inventory');
  const queued = await request(parent, { ...operation, type: 'sendWhenIdle', text: 'Inspect receiving stock' });
  assert.equal(queued.receipt?.status, 'queued');
  const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
  const store = new HubInterlockStore(path.join(server.dir, 'interlock.sqlite'));
  const id = 'codex:bound-pilot-stock';
  store.recordFirst(id, 'plain');
  store.beginTransition(id, 'adopt', 'bind-stock', 'scub111g');
  store.resolveTransition(id, 'bind-stock', 'commit', { bindingGeneration: 1, node: {
    team: 'pilot-stock', nodeKey: 'worker', role: 'work', workspace: server.dir, parent: 'super',
  } });
  store.setCompanyMode('scub111g', 'hub', 1);
  const fields = { type: 'getIdleQueue', company: 'scub111g', agentToken: operation.agentToken };
  assert.deepEqual((await request(parent, { ...fields, goal: 'pilot-stock' })).entries, []);
  const visible = await request(parent, { ...fields, goal: operation.goal });
  assert.deepEqual(visible.entries?.map(entry => entry.operationId), [operation.operationId]);
});

// SP-S7.3: the real Codex provider, the real interlock and the real ledger; one ordinary goal, a bound pilot goal, hub mode.
function pilotHubMode(server) {
  const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
  const store = new HubInterlockStore(path.join(server.dir, 'interlock.sqlite'));
  const id = 'codex:bound-pilot-stock';
  store.recordFirst(id, 'plain');
  store.beginTransition(id, 'adopt', 'bind-stock', 'scub111g');
  store.resolveTransition(id, 'bind-stock', 'commit', { bindingGeneration: 1, node: {
    team: 'pilot-stock', nodeKey: 'worker', role: 'work', workspace: server.dir, parent: 'super',
  } });
  store.setCompanyMode('scub111g', 'hub', 1);
  return store;
}

test('SP-S7.3 an ordinary worker takes a detached send and a queued successor through the real provider in hub mode', async t => {
  const { server, parent, client, operation, request } = await fixture(t, true, undefined, false, 'claude', undefined, true, undefined, 'scub111g');
  const store = pilotHubMode(server);
  const lookup = input => request(parent, { ...input, text: undefined, type: 'getDetachedReceipt' });
  const immediate = { ...operation, type: 'sendDetached', text: 'Prepare inventory', operationId: randomUUID() };
  const sent = await request(parent, immediate);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await until(() => writes(server) === 1);
  await until(async () => (await lookup(immediate)).receipt?.status === 'terminal');
  assert.deepEqual([(await lookup(immediate)).receipt.outcome, writes(server)], ['success', 1]);
  assert.deepEqual((await request(parent, immediate)).receipt, (await lookup(immediate)).receipt, 'the replay writes nothing');
  assert.equal(writes(server), 1);
  // The queue: a successor behind a running turn, released by that turn's success.
  await beginStreaming(client, 'Complete stocktake');
  const successor = { ...operation, type: 'sendWhenIdle', text: 'Prepare inventory', operationId: randomUUID() };
  const queued = await request(parent, successor);
  assert.equal(queued.receipt?.status, 'queued', JSON.stringify(queued));
  assert.equal(queueState(server, successor.operationId).state, 'queued');
  assert.equal(writes(server), 1, 'the queued row waits for the running turn');
  await until(() => writes(server) === 2);
  await until(async () => (await lookup(successor)).receipt?.status === 'terminal');
  assert.equal((await lookup(successor)).receipt.outcome, 'success');
  assert.equal(queueState(server, successor.operationId).erased, 1);
  assert.deepEqual((await request(parent, successor)).receipt, (await lookup(successor)).receipt, 'the replay writes nothing');
  await sleep(150);
  assert.equal(writes(server), 2);
  // The same ordinary goal is refused again once the pilot owns it: zero writes, and the queue is refused for a bound goal.
  store.recordFirst(operation.sessionId, 'plain');
  store.beginTransition(operation.sessionId, 'adopt', 'bind-ordinary', 'scub111g');
  store.resolveTransition(operation.sessionId, 'bind-ordinary', 'commit', { bindingGeneration: 1, node: {
    team: operation.goal, nodeKey: 'worker', role: 'work', workspace: server.dir, parent: 'super',
  } });
  assert.equal((await request(parent, { ...immediate, operationId: randomUUID() })).ok, false);
  assert.equal((await request(parent, { ...successor, operationId: randomUUID() })).ok, false);
  await sleep(150);
  assert.equal(writes(server), 2, 'a bound goal gets no local write');
});

async function fiveQueueTargets(t) {
  const { server, parent, operation, request, owner } = await fixture(t);
  const assignments = [operation];
  const { snapshot } = await request(parent, { type: 'getAgentGraph' });
  const template = snapshot.scopes.find(scope => scope.goal === operation.goal).data;
  for (let index = 1; index <= 4; index++) {
    const scope = { company: operation.company, goal: 'inventory-lot-' + index };
    const workspace = path.join(server.dir, scope.goal);
    const client = await server.connect(workspace);
    const worker = { ...template.workers.worker, workspace, sessionId: null };
    const data = { ...template, workers: {} };
    assert.ok((await request(client, { type: 'updateAgentScope', ...scope, expectedRevision: 0, data })).ok);
    assert.ok((await request(client, { type: 'reserveAgentTurn', ...scope, key: 'worker', fresh: true, worker })).ok);
    await request(client, { type: 'configureSession', providerId: 'codex', model: worker.model, effort: worker.effort });
    assert.equal((await request(client, { type: 'linkAgents', ...scope, key: 'worker', child: null,
      parent: owner, parentProviderId: 'claude', expectedRevision: 1, worker })).pending, true);
    client.send({ type: 'send', text: 'Prepare inventory' });
    const id = (await client.wait(f => f.type === 'agentRegistration' && f.ok)).sessionId;
    await client.wait(f => f.type === 'done');
    const updated = (await request(parent, { type: 'getAgentGraph' })).snapshot;
    assignments.push({ ...operation, ...scope, sessionId: id, operationId: randomUUID(),
      expectedRevision: updated.scopes.find(s => s.goal === scope.goal).revision,
      observedGrants: updated.edges.filter(e => e.to === id).map(e => e.grantId) });
  }
  return { server, parent, request, assignments };
}

test('A3 review four blocked heads leave a slot for the fifth target', async t => {
  const { server, parent, request, assignments } = await fiveQueueTargets(t);
  fs.writeFileSync(marker(server, 'blocked-targets'), JSON.stringify(assignments.slice(0, 4).map(row => row.sessionId)));
  for (const assignment of assignments) {
    const response = await request(parent, { ...assignment, type: 'sendWhenIdle', text: 'Review inventory' });
    assert.equal(response.receipt?.status, 'queued', JSON.stringify(response));
  }
  await until(() => queueState(server, assignments[4].operationId)?.state === 'dispatched');
  await until(() => writes(server) === 1);
  assert.equal(writes(server), 1);
  for (const assignment of assignments.slice(0, 4)) {
    assert.equal(queueState(server, assignment.operationId).state, 'queued');
  }
});

test('A3 review four unresolved dispatch receipts leave a slot for the fifth target', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { server, parent, request, assignments } = await fiveQueueTargets(t);
  const db = new DatabaseSync(path.join(server.dir, 'graph.sqlite.detached.sqlite'));
  try {
    const older = assignments.slice(0, 4);
    const healthy = assignments[4];
    const seed = db.prepare(`INSERT INTO detached_send_v1 (operation,session,binding,digest,revision,boot,status)
      VALUES (?,?,?,?,?,?,'dispatch-unknown')`);
    for (const assignment of older) seed.run(randomUUID(), assignment.sessionId, 'fixture', 'fixture', 1, 'prior-boot');

    for (const assignment of assignments) {
      const response = await request(parent, { ...assignment, type: 'sendWhenIdle', text: 'Review inventory' });
      assert.equal(response.receipt?.status, 'queued', JSON.stringify(response));
    }
    const queued = db.prepare('SELECT state, expires FROM detached_idle WHERE operation=?');
    const unresolved = db.prepare("SELECT status FROM detached_send_v1 WHERE session=? AND boot='prior-boot' AND status='dispatch-unknown'");
    await until(() => queued.get(healthy.operationId).state === 'dispatched' && writes(server) === 1);
    for (const assignment of older) {
      const head = queued.get(assignment.operationId);
      assert.equal(head.state, 'queued');
      assert.ok(head.expires > Date.now());
      assert.equal(unresolved.get(assignment.sessionId)?.status, 'dispatch-unknown');
    }
    assert.equal(fs.existsSync(marker(server, 'steers')), false);
  } finally { db.close(); }
});

test('A3 review terminal receipt alone cannot release a successor after restart', async t => {
  const { server, parent, client, operation, request, owner } = await fixture(t);
  await beginStreaming(client, 'Complete stocktake');
  const first = { ...operation, type: 'sendWhenIdle', text: 'Complete stocktake' };
  const next = { ...operation, operationId: randomUUID(), type: 'sendWhenIdle', text: 'Review inventory' };
  assert.equal((await request(parent, first)).receipt.status, 'queued');
  assert.equal((await request(parent, next)).receipt.status, 'queued');
  await until(() => writes(server) === 1);
  fs.writeFileSync(marker(server, 'drop-idle-evidence'), '');
  await until(() => fs.existsSync(marker(server, 'terminal')));
  const firstReceipt = await request(parent, { ...operation, type: 'getDetachedReceipt' });
  assert.equal(firstReceipt.receipt.outcome, 'success');
  assert.equal(queueState(server, next.operationId).evidence, null);

  await server.restart();
  fs.unlinkSync(marker(server, 'drop-idle-evidence'));
  const { socket, agentToken } = await restoreSupervisor(server, owner);
  assert.equal((await request(socket, { ...next, agentToken })).receipt.status, 'queued');
  await sleep(1250);
  assert.equal(writes(server), 1);
  assert.equal(queueState(server, next.operationId).evidence, null);
});
