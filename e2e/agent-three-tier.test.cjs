const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { privateQuestionServer } = require('./fixtures/private-question-server.cjs');
const { AgentGraph, DEFAULT_EDGE_PUSH } = require('../out/backend/agentGraph');
const { projectAgentTiers } = require('../out/backend/agentTierProjection');

const company = 'inventory';
const goal = 'stock';
const document = () => ({
  version: 1,
  goal: { title: 'Inventory', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
  reviewCycles: [],
  workers: {},
});
const node = (id, role, workspace, companyName = company, goalKey = goal) => ({
  id, role, providerId: 'claude', workspace, company: companyName, goal: goalKey, title: role, createdAt: 1, updatedAt: 1,
});
const binding = (role, workspace) => ({
  role, workspace, providerId: 'claude', title: role, profile: 'normal', model: '', effort: '', sessionId: null,
});

test('registration promotes once, preserves direct edges and fences a replaced super at bind', async t => {
  const server = await privateQuestionServer();
  t.after(() => server.close());
  const file = path.join(server.dir, 'transaction.sqlite');
  const graph = new AgentGraph(file);
  const root = node('primary', 'orchestrator', server.dir, company, 'supervisor');
  const next = node('replacement', 'orchestrator', server.dir, company, 'supervisor');
  const direct = node('direct', 'work', server.dir, company, 'receiving');
  graph.putNodes([root, next, direct]);
  graph.link(root.id, direct.id, 'delegates');
  const scope = graph.updateScope(company, goal, document(), 0);
  graph.registerSuper(company, root.id, root.providerId, root.workspace);
  const promoted = graph.snapshot();
  assert.equal(promoted.nodes.find(n => n.id === root.id).role, 'super');
  assert.equal(promoted.edges[0].to, direct.id);
  graph.registerSuper(company, root.id, root.providerId, root.workspace);
  assert.deepEqual(graph.snapshot(), promoted);
  graph.requireTaskLaunch(company, goal, root, scope.revision);
  graph.registerSuper(company, next.id, next.providerId, next.workspace);
  const replaced = graph.snapshot();
  const task = node('task', 'orchestrator', server.dir);
  assert.throws(() => graph.bindTaskOrchestrator(company, goal, 'task', root, task, binding('orchestrator', server.dir), scope.revision),
    /graph_task_super_required/);
  assert.deepEqual(graph.snapshot(), replaced);
  const saved = graph.bindTaskOrchestrator(company, goal, 'task', next, task, binding('orchestrator', server.dir), scope.revision);
  assert.equal(saved.data.workers.task.sessionId, task.id);
  assert.deepEqual(graph.snapshot().edges.find(edge => edge.to === task.id).push, DEFAULT_EDGE_PUSH);
  assert.throws(() => graph.bindTaskOrchestrator(company, goal, 'another', next, node('another', 'orchestrator', server.dir), binding('orchestrator', server.dir), saved.revision),
    /graph_task_orchestrator_exists/);
  assert.deepEqual(new AgentGraph(file).snapshot(), graph.snapshot());
});

async function request(client, message) {
  const requestId = randomUUID();
  client.send({ company, goal, ...message, requestId });
  return client.wait(frame => frame.requestId === requestId);
}

async function verifyDashboard(server) {
  const { chromium } = require('playwright');
  const origin = `http://127.0.0.1:${server.info.port}`;
  const browser = await chromium.launchPersistentContext(path.join(server.dir, 'browser'), {
    executablePath: process.env.ARGUS_TIER_BROWSER,
    headless: true,
    args: ['--disable-background-networking', '--disable-extensions', '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1'],
  });
  try {
    await browser.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await browser.routeWebSocket(/.*/, route => {
      const url = new URL(route.url());
      if (url.hostname === '127.0.0.1' && url.port === String(server.info.port)) route.connectToServer();
      else route.close();
    });
    const page = browser.pages()[0];
    const query = new URLSearchParams({ view: 'agents', dir: server.dir });
    await page.goto(`${origin}/?${query}`);
    await page.getByText('Three-tier hierarchy', { exact: true }).click();
    const tree = page.getByRole('region', { name: 'Three-tier hierarchy' });
    const root = tree.locator(':scope > ul > li');
    const task = root.locator(':scope > ul > li').filter({ hasText: /Orchestrator/ });
    await task.locator(':scope > ul > li').filter({ hasText: /Review/ }).waitFor();
    assert.equal(await task.locator(':scope > ul > li').filter({ hasText: /Work/ }).count(), 1);
    assert.equal(await root.locator(':scope > ul > li').filter({ hasText: /Work$/, hasNotText: /Orchestrator/ }).count(), 1);
    await page.getByRole('button', { name: 'Company goals' }).click();
    const stock = page.getByRole('region', { name: 'inventory: Inventory', exact: true });
    await stock.getByRole('button', { name: /^Super/ }).waitFor({ timeout: 5000 });
    assert.equal(await stock.getByRole('button', { name: /^Orchestrator/ }).count(), 1);
    assert.equal(await stock.getByRole('button').count(), 4, 'one super, one task orchestrator and two worker buttons');
  } finally {
    await browser.close();
  }
}

async function privateTier(t, options = {}) {
  const server = await privateQuestionServer({ ...options, captureIdentity: true, providerPreload: path.join(__dirname, 'fixtures/delivery-spawn.cjs') });
  t.after(() => server.close());
  assert.equal(JSON.parse(fs.readFileSync(path.join(server.dir, 'daemon.json'))).pid, server.info.pid);
  const observer = await server.connect();
  async function identity(id) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = server.spawns.find(frame => frame.type === 'identity' && frame.id === id);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('synthetic provider did not report its session identity');
  }
  async function startRoot(companyName) {
    const client = await server.connect(server.dir, undefined, randomUUID());
    client.send({ type: 'send', text: 'Prepare inventory' });
    const { id } = await client.wait(f => f.type === 'sessionId');
    await client.wait(f => f.type === 'done');
    new AgentGraph(path.join(server.dir, 'graph.sqlite')).putNodes([node(id, 'orchestrator', server.dir, companyName, 'supervisor')]);
    return { client, id, ...await identity(id) };
  }
  async function reserve(parent, role, key, overrides = {}) {
    const client = await server.connect(server.dir, undefined, randomUUID());
    const worker = binding(role, server.dir);
    const credentials = { agentToken: parent.agentToken, scopeToken: parent.scopeToken };
    const reply = await request(client, { type: 'reserveAgentTurn', key, fresh: true, worker, ...credentials, ...overrides });
    return { client, worker, credentials, reply };
  }
  async function prepareChild(parent, role, key, goalKey) {
    const { client, worker, credentials, reply } = await reserve(parent, role, key, { goal: goalKey });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    await request(client, { type: 'configureSession', providerId: 'claude', model: '', effort: '', ...credentials });
    const { scope } = await request(observer, { type: 'getAgentScope', goal: goalKey });
    const pending = await request(client, { type: 'linkAgents', goal: goalKey, parent: parent.id, child: null, key, worker, ...credentials, expectedRevision: scope.revision });
    assert.equal(pending.ok, true, JSON.stringify(pending.error));
    return client;
  }
  async function spawnChild(parent, role, key, text, goalKey = goal) {
    const client = await prepareChild(parent, role, key, goalKey);
    client.send({ type: 'send', text, agentToken: parent.agentToken });
    const registered = await client.wait(f => f.type === 'agentRegistration');
    assert.equal(registered.ok, true, JSON.stringify(registered.error));
    return { client, id: registered.sessionId, ...await identity(registered.sessionId) };
  }
  const command = (client, type, extra = {}) => request(client, { type, ...extra });
  return { server, observer, startRoot, reserve, prepareChild, spawnChild, command };
}

test('private synthetic three-tier chain routes questions, responses and turn ends directly', { timeout: 45000 }, async t => {
  const { server, observer, startRoot, reserve, prepareChild, spawnChild, command } = await privateTier(t);
  const root = await startRoot(company);
  assert.equal((await command(observer, 'updateAgentScope', { expectedRevision: 0, data: document() })).ok, true);
  assert.equal((await reserve(root, 'orchestrator', 'task')).reply.error.code, 'graph_task_super_required');
  assert.equal((await reserve(root, 'orchestrator', 'task', { scopeToken: undefined })).reply.error.code, 'graph_task_scope_credential_required');
  assert.equal((await command(observer, 'registerAgentSuper', { agentToken: root.scopeToken })).ok, true);
  const receiving = document();
  receiving.goal.title = 'Receiving';
  assert.equal((await command(observer, 'updateAgentScope', { goal: 'receiving', expectedRevision: 0, data: receiving })).ok, true);
  const direct = await spawnChild(root, 'work', 'direct', 'Prepare inventory', 'receiving');
  await direct.client.wait(f => f.type === 'done');
  assert.equal((await command(observer, 'updateAgentScope', { company: 'shipping', expectedRevision: 0, data: document() })).ok, true);
  assert.equal((await reserve(root, 'orchestrator', 'task', { company: 'shipping' })).reply.error.code, 'graph_task_company_mismatch');

  const task = await spawnChild(root, 'orchestrator', 'task', 'Prepare inventory');
  await task.client.wait(f => f.type === 'done');
  const scope = await (await fetch(`http://127.0.0.1:${server.info.port}/agent/scope`, {
    headers: { Authorization: `Bearer ${task.scopeToken}` },
  })).json();
  assert.deepEqual(scope, { status: 'verified', sessionId: task.id, company, role: 'orchestrator', goal });
  assert.equal((await reserve(root, 'orchestrator', 'another')).reply.error.code, 'graph_task_orchestrator_exists');
  assert.equal((await reserve(task, 'orchestrator', 'nested')).reply.error.code, 'graph_task_nesting_forbidden');
  assert.equal((await reserve(root, 'work', 'grandchild')).reply.error.code, 'graph_task_goal_owner_required');

  const review = await spawnChild(task, 'review', 'review', 'Prepare inventory');
  await review.client.wait(f => f.type === 'done');
  await t.test('bound task transfer refusals preserve the graph and create no receipt', () => {
    const graph = new AgentGraph(path.join(server.dir, 'graph.sqlite'));
    const standby = node(`claude:${randomUUID()}`, 'orchestrator', server.dir);
    const replacement = node(`claude:${randomUUID()}`, 'orchestrator', server.dir);
    graph.putNodes([standby, replacement]);
    const originalConfiguration = graph.readScope(company, goal).data.orchestratorConfiguration;
    const configureOwner = orchestratorConfiguration => {
      const scope = graph.readScope(company, goal);
      graph.updateScope(company, goal, { ...scope.data, orchestratorConfiguration }, scope.revision);
    };
    const refuseTransfer = (source, target, key, error) => {
      const before = graph.snapshot();
      const { storeId, storeRevision } = before;
      const scopeRevision = before.scopes.find(scope => scope.company === company && scope.goal === goal).revision;
      const identity = id => ({ id, providerId: 'claude', workspace: server.dir });
      const input = { company, goal, source: identity(source), target: identity(target), selection: { key }, storeId, storeRevision, scopeRevision };
      const digest = '0'.repeat(64);
      const operationId = randomUUID();
      const receipt = { operationId, company, goal, storeId, storeRevision, scopeRevision, requestJson: JSON.stringify({ input, digest }) };
      assert.throws(() => graph.transferIdleTransaction(input, digest, receipt, () => assert.fail('inadmissible transfer reached runtime admission')),
        { message: error });
      assert.deepEqual(graph.snapshot(), before);
      assert.equal(graph.readTransferReceipt(storeId, operationId), null);
    };

    configureOwner({ sessionId: task.id });
    refuseTransfer(task.id, replacement.id, 'review', 'graph_transfer_identity_conflict');
    configureOwner({ sessionId: standby.id });
    refuseTransfer(standby.id, task.id, 'review', 'graph_transfer_identity_conflict');
    refuseTransfer(standby.id, replacement.id, 'task', 'graph_transfer_binding_conflict');
    configureOwner(originalConfiguration);
    graph.removeNode(standby.id);
    graph.removeNode(replacement.id);
  });
  const work = await spawnChild(task, 'work', 'work', 'Choose inventory');
  const workQuestion = (await work.client.wait(f => f.type === 'interaction' && f.request)).request;
  const isPush = (frame, source, event) => {
    const text = frame.type === 'user_inject' ? frame.text : frame.type === 'message' && frame.message.content;
    return typeof text === 'string' && text.includes(`watch --session ${source}`) && text.includes(event);
  };
  const push = (client, source, event, since = 0) =>
    client.wait(frame => client.frames.indexOf(frame) >= since && isPush(frame, source, event), 10000);
  const workReport = await push(task.client, work.id, 'question pending');
  const picture = await command(observer, 'getAgentGraph', { goal: undefined });
  assert.ok(picture.snapshot.edges.find(edge => edge.from === task.id && edge.to === work.id).reverse.questionId);
  assert.equal(picture.snapshot.edges.some(edge => edge.from === root.id && edge.to === work.id), false);
  assert.equal(root.client.frames.some(frame => isPush(frame, work.id, 'question pending')), false);
  const tree = projectAgentTiers(picture.snapshot).roots[0];
  assert.equal(tree.sessionId, root.id);
  assert.equal(tree.orchestrators[0].sessionId, task.id);
  assert.deepEqual(tree.orchestrators[0].workers.map(worker => worker.sessionId).sort(), [work.id, review.id].sort());
  assert.equal(tree.directWorkers[0].sessionId, direct.id);

  for (const type of ['send', 'steer', 'providerResponse', 'stop']) {
    const denied = await request(work.client, { type, text: 'Stock', id: workQuestion.id, agentToken: root.agentToken });
    assert.equal(denied.code, 'agent_forbidden', type);
  }
  assert.equal((await command(observer, 'getAgentGraph', { sessionId: work.id, agentToken: root.agentToken })).observation.sessionId, work.id);
  const answer = (client, question, parent) => request(client, {
    type: 'providerResponse', id: question.id, agentToken: parent?.agentToken,
    response: { answers: { [question.questions[0].id]: question.questions[0].options[0] } },
  });
  await task.client.wait(f => f.type === 'done' && task.client.frames.indexOf(f) > task.client.frames.indexOf(workReport));
  const beforeEscalation = task.client.frames.length;
  task.client.send({ type: 'send', text: 'Choose inventory' });
  const escalation = (await task.client.wait(f => f.type === 'interaction' && f.request && task.client.frames.indexOf(f) >= beforeEscalation)).request;
  await push(root.client, task.id, 'question pending');
  const beforeTaskAnswer = root.client.frames.length;
  assert.equal((await answer(task.client, escalation, root)).type, 'providerResponseAccepted');
  await push(root.client, task.id, 'turn ended', beforeTaskAnswer);
  const beforeWorkAnswer = task.client.frames.length;
  assert.equal((await answer(work.client, workQuestion, task)).type, 'providerResponseAccepted');
  const workEnd = await push(task.client, work.id, 'turn ended', beforeWorkAnswer);
  await task.client.wait(f => f.type === 'done' && task.client.frames.indexOf(f) > task.client.frames.indexOf(workEnd));
  assert.equal(root.client.frames.some(frame => isPush(frame, work.id, 'turn ended')), false);

  const archive = agentToken => command(observer, 'archiveAgentScope', { agentToken });
  const beforeRootQuestion = root.client.frames.length;
  root.client.send({ type: 'send', text: 'Choose inventory' });
  const rootQuestion = (await root.client.wait(f => f.type === 'interaction' && f.request && root.client.frames.indexOf(f) >= beforeRootQuestion)).request;
  const taskFrames = task.client.frames.length;
  task.client.send({ type: 'send', text: 'Choose inventory' });
  const parked = (await task.client.wait(f => f.type === 'interaction' && f.request && task.client.frames.indexOf(f) >= taskFrames)).request;
  assert.equal((await archive()).error?.code, 'graph_scope_archive_worker_busy');
  assert.equal((await archive(task.scopeToken)).error?.code, 'graph_scope_archive_worker_busy');
  assert.equal((await command(observer, 'getAgentGraph', { sessionId: task.id })).observation.pendingInteraction.id, parked.id);
  assert.equal((await answer(task.client, parked, root)).type, 'providerResponseAccepted');
  await task.client.wait(f => f.type === 'done' && task.client.frames.indexOf(f) >= taskFrames);
  assert.equal((await archive(task.scopeToken)).error?.code, 'graph_scope_archive_push_pending');
  const beforeReport = root.client.frames.length;
  assert.equal((await answer(root.client, rootQuestion)).type, 'providerResponseAccepted');
  const drained = await push(root.client, task.id, 'turn ended', beforeReport);
  await root.client.wait(f => f.type === 'done' && root.client.frames.indexOf(f) > root.client.frames.indexOf(drained));

  const continuation = await server.connect(server.dir, task.id, company + ':task');
  continuation.send({ type: 'getServerInfo' });
  assert.equal((await continuation.wait(frame => frame.type === 'serverInfo')).sessionId, task.id);
  const reserveContinuation = () => command(continuation, 'reserveAgentTurn', { key: 'task', fresh: false, agentToken: root.agentToken });
  assert.equal((await reserveContinuation()).ok, true);
  assert.equal((await archive(task.scopeToken)).error?.code, 'graph_scope_archive_worker_busy', 'a reservation before input is not finalization');
  const beforeOtherTurn = task.client.frames.length;
  const beforeOtherReport = root.client.frames.length;
  task.client.send({ type: 'send', text: 'Complete stocktake' });
  await task.client.wait(f => f.type === 'thinking_start' && task.client.frames.indexOf(f) >= beforeOtherTurn);
  assert.equal((await archive(task.scopeToken)).error?.code, 'graph_scope_archive_worker_busy', 'an unrelated turn cannot borrow the reservation');
  const otherReport = await push(root.client, task.id, 'turn ended', beforeOtherReport);
  await root.client.wait(f => f.type === 'done' && root.client.frames.indexOf(f) > root.client.frames.indexOf(otherReport));

  assert.equal((await reserveContinuation()).ok, true);
  const beforeFinalization = continuation.frames.length;
  continuation.send({ type: 'send', text: 'Hold inventory', agentToken: root.agentToken });
  await continuation.wait(f => f.type === 'thinking_start' && continuation.frames.indexOf(f) >= beforeFinalization);
  assert.equal((await archive()).error?.code, 'graph_scope_archive_worker_busy');
  assert.equal((await command(review.client, 'reserveAgentTurn', { key: 'review', fresh: false, agentToken: task.agentToken })).ok, true);
  assert.equal((await archive(task.scopeToken)).error?.code, 'graph_scope_archive_worker_busy', 'the other member still holds its reservation');
  assert.equal((await command(review.client, 'releaseAgentTurn')).ok, true);
  const archived = await archive(task.scopeToken);
  assert.equal(archived.ok, true, JSON.stringify(archived.error));
  const foreignGoal = await command(observer, 'updateAgentScope', { goal: 'foreign', expectedRevision: 0, data: document(), agentToken: task.agentToken });
  assert.equal(foreignGoal.error.code, 'graph_task_goal_owner_required');
  const restored = await command(observer, 'unarchiveAgentScope', { agentToken: task.scopeToken });
  assert.equal(restored.ok, true, JSON.stringify(restored.error));
  assert.deepEqual(Object.values(restored.scope.data.workers).map(worker => worker.sessionId).sort(), [task.id, work.id, review.id].sort());
  const stop = await request(task.client, { type: 'stop', agentToken: root.agentToken, expectedSessionId: task.id, expectedWorkspace: server.dir });
  assert.equal(stop.type, 'sessionStopAccepted');
  assert.equal(stop.sessionId, task.id);
  if (process.env.ARGUS_TIER_BROWSER) await verifyDashboard(server);
  assert.equal((await command(observer, 'updateAgentScope', { goal: 'audit', expectedRevision: 0, data: document() })).ok, true);
  const racing = await prepareChild(root, 'orchestrator', 'task', 'audit');
  assert.equal((await reserve(root, 'orchestrator', 'parallel', { goal: 'audit' })).reply.error.code, 'graph_task_orchestrator_exists');
  const replacement = await startRoot(company);
  assert.equal((await command(observer, 'registerAgentSuper', { agentToken: replacement.scopeToken })).ok, true);
  assert.equal((await reserve(root, 'orchestrator', 'replaced')).reply.error.code, 'graph_task_super_required');
  assert.equal((await request(racing, { type: 'send', text: 'Prepare audit', agentToken: root.agentToken })).code, 'agent_forbidden');
  assert.deepEqual((await command(observer, 'getAgentScope', { goal: 'audit' })).scope.data.workers, {});
  assert.equal((await request(racing, { type: 'releaseAgentTurn' })).ok, true);
  const recovered = await spawnChild(replacement, 'orchestrator', 'task', 'Prepare audit', 'audit');
  await recovered.client.wait(f => f.type === 'done');
  server.verifySpawn();
});

for (const sameSocket of [true, false]) {
  test(`owner archive after a reserved answer from ${sameSocket ? 'the reserving socket' : 'another socket'}`, { timeout: 25000 }, async t => {
    const { server, observer, startRoot, spawnChild, command } = await privateTier(t, { answerDelayMs: 1200 });
    const root = await startRoot(company);
    assert.equal((await command(observer, 'updateAgentScope', { expectedRevision: 0, data: document() })).ok, true);
    assert.equal((await command(observer, 'registerAgentSuper', { agentToken: root.scopeToken })).ok, true);
    const task = await spawnChild(root, 'orchestrator', 'task', 'Choose inventory');
    const { request: question } = await task.client.wait(frame => frame.type === 'interaction' && frame.request);
    const report = await root.client.wait(frame => frame.type === 'message' &&
      frame.message?.content?.includes(task.id) && frame.message.content.includes('question pending'), 10000);
    await root.client.wait(frame => frame.type === 'done' && root.client.frames.indexOf(frame) > root.client.frames.indexOf(report));

    const reserved = await server.connect(server.dir, task.id, 'task-continuation');
    assert.equal((await command(reserved, 'reserveAgentTurn', { key: 'task', agentToken: root.agentToken })).ok, true);
    const control = () => command(reserved, 'getSessionControl');
    assert.equal((await control()).pendingInteraction.id, question.id);
    const archive = () => command(observer, 'archiveAgentScope', { agentToken: task.scopeToken });
    const answer = await command(sameSocket ? reserved : task.client, 'providerResponse', {
      id: question.id, agentToken: root.agentToken,
      response: { answers: { [question.questions[0].id]: question.questions[0].options[0] } },
    });
    assert.equal(answer.type, 'providerResponseAccepted');
    const resumed = await control();
    assert.equal(resumed.pendingInteraction, null);
    assert.equal(resumed.active, true);

    const archived = await archive();
    if (sameSocket) {
      assert.equal(archived.ok, true, JSON.stringify(archived.error));
      assert.equal((await command(observer, 'getAgentScope')).scope, null);
      assert.equal((await command(observer, 'unarchiveAgentScope', { agentToken: task.scopeToken })).ok, true);
    } else {
      assert.equal(archived.error?.code, 'graph_scope_archive_worker_busy');
      assert.equal((await command(observer, 'getAgentScope')).scope.data.workers.task.sessionId, task.id);
    }
  });
}
