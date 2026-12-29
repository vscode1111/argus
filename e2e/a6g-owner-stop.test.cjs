const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

let root, priorConfig, priorApprovals, AgentDelivery, AgentGraph, createSessionState, approval;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-stop-'));
  priorConfig = process.env.ARGUS_CONFIG;
  priorApprovals = process.env.ARGUS_MANAGED_APPROVALS;
  process.env.ARGUS_CONFIG = path.join(root, 'settings.json');
  process.env.ARGUS_MANAGED_APPROVALS = '1';
  fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ hubInterlock: true }));
  ({ AgentDelivery } = require('../out/backend/agentDelivery'));
  ({ AgentGraph } = require('../out/backend/agentGraph'));
  ({ createSessionState } = require('../out/backend/sessionState'));
  approval = require('../out/backend/managedApproval');
  assert.equal(require('../out/backend/hubInterlock').hubInterlockEnabled(), true);
});

after(() => {
  if (priorConfig === undefined) delete process.env.ARGUS_CONFIG;
  else process.env.ARGUS_CONFIG = priorConfig;
  if (priorApprovals === undefined) delete process.env.ARGUS_MANAGED_APPROVALS;
  else process.env.ARGUS_MANAGED_APPROVALS = priorApprovals;
  assert.equal(path.dirname(fs.realpathSync.native(root)), fs.realpathSync.native(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true });
});

test('SP-A6g a failed owner Stop holds automatic delivery after owner input', async () => {
  const blockedWrites = [];
  const resumedWrites = [];
  for (const route of ['child', 'approval', 'super']) {
    const graph = new AgentGraph(path.join(root, route + '.sqlite'));
    const parentId = 'codex:inventory-parent';
    const childId = 'codex:inventory-worker';
    const node = (id, role) => ({ id, role, providerId: 'codex', workspace: root, company: 'inventory',
      goal: 'stock', title: 'Inventory', createdAt: 1, updatedAt: 1 });
    graph.link(parentId, childId, 'delegates', [node(parentId, 'orchestrator'), node(childId, 'work')]);
    if (route === 'super') graph.registerSuper('inventory', parentId, 'codex', root);
    const session = id => {
      const state = createSessionState(root);
      state.sessionId = id;
      state.selection.providerId = 'codex';
      state.cliDone = true;
      return state;
    };
    let parent = session(parentId);
    const child = session(childId);
    const writes = [];
    const delivery = new AgentDelivery(graph, {
      states: () => [parent, child],
      acquire: () => ({ state: parent, release: () => true }),
      send: async (state, _input, admission) => {
        assert.equal(state, parent);
        if (!admission.valid()) return;
        admission.admitted();
        writes.push(route);
      },
    }, { coalesce: 0, interval: 0 }, route === 'super');
    const resolveApproval = approval.managedApprovalWakeups;
    if (route === 'approval') {
      graph.sealedVersion = true;
      approval.managedApprovalWakeups = () => [{ node: node(parentId, 'orchestrator'),
        sessionId: childId, company: 'inventory', goal: 'stock', key: 'worker', identity: 'inventory-assignment' }];
    }
    const saveStop = graph.setUserStopped.bind(graph);
    graph.setUserStopped = (id, stopped) => {
      if (id === parentId && stopped) throw Object.assign(Error('database is locked'), { errcode: 5 });
      return saveStop(id, stopped);
    };
    try {
      assert.throws(() => delivery.stop(parent), /database is locked/);
      assert.equal(!!graph.snapshot().nodes.find(current => current.id === parentId).userStopped, false);
      delivery.observe(parent, { type: 'done', interrupted: true });
      delivery.manual(parent);
      assert.equal(!!graph.snapshot().nodes.find(current => current.id === parentId).userStopped, false);
      const childEnded = () => {
        delivery.observe(child, { type: 'thinking_start' });
        delivery.observe(child, { type: 'done' });
      };
      if (route === 'child') childEnded();
      if (route === 'approval') {
        child.interaction = { id: randomUUID(), kind: 'approval', operation: { kind: 'command' } };
        delivery.observe(child, { type: 'interaction', request: child.interaction });
        assert.equal(delivery.approvals.get(child)?.targets.length, 1, 'the fixture queued an approval wake-up');
      }
      if (route === 'super') {
        const accepted = delivery.acceptSuper({ company: 'inventory', batchId: 'batch', items: [{ id: 'item' }] },
          () => 'Inventory receipt');
        assert.deepEqual(accepted.receipt, { sessionId: parentId, queued: true });
      }
      await delivery.flush();
      blockedWrites.push(...writes.splice(0));

      // Once the stopped session entry ends, a later entry can deliver fresh work.
      parent = session(parentId);
      if (route === 'child') childEnded();
      await delivery.flush();
      resumedWrites.push(...writes);
    } finally {
      approval.managedApprovalWakeups = resolveApproval;
      delivery.dispose();
    }
  }
  assert.deepEqual(blockedWrites, [], 'a failed owner Stop must block later automatic wake-ups after owner input');
  assert.deepEqual(resumedWrites, ['child', 'approval', 'super'], 'an ended session must release its in-memory Stop');
});

test('SP-A6g an older durable Stop cannot settle a later failed Stop', async () => {
  const graph = new AgentGraph(path.join(root, 'repeated-stop.sqlite'));
  const register = (id, role) => ({
    id, role, providerId: 'codex', workspace: root, company: 'inventory',
    goal: 'stock', title: 'Inventory', createdAt: 1, updatedAt: 1,
  });
  const parent = createSessionState(root);
  const child = createSessionState(root);
  parent.sessionId = 'codex:pallets-parent';
  child.sessionId = 'codex:pallets-worker';
  parent.selection.providerId = child.selection.providerId = 'codex';
  graph.link(parent.sessionId, child.sessionId, 'delegates', [
    register(parent.sessionId, 'orchestrator'), register(child.sessionId, 'work'),
  ]);
  graph.sealedVersion = true;
  const writes = [];
  const delivery = new AgentDelivery(graph, {
    states: () => [parent, child],
    acquire: () => ({ state: parent, release: () => true }),
    send: async (_state, input, admission) => {
      if (!admission.valid()) return;
      admission.admitted();
      writes.push(input.text);
    },
  }, { coalesce: 0, interval: 0 });
  const saved = () => graph.snapshot().nodes.find(node => node.id === parent.sessionId);
  const childEnded = async () => {
    delivery.observe(child, { type: 'thinking_start' });
    delivery.observe(child, { type: 'done' });
    await delivery.flush();
  };
  const saveStop = graph.setUserStopped.bind(graph);
  let locked = false;
  graph.setUserStopped = (id, stopped, committed) => {
    if (locked) throw Object.assign(Error('database is locked'), { errcode: 5 });
    return saveStop(id, stopped, committed);
  };
  try {
    delivery.stop(parent);
    const generation = saved().stopGeneration;
    assert.equal(saved().userStopped, true);
    locked = true;
    assert.throws(() => delivery.stop(parent), /database is locked/);
    const staleAttempt = delivery.pendingStopId?.(parent);
    assert.throws(() => delivery.stop(parent), /database is locked/);
    locked = false;
    assert.equal(saved().stopGeneration, generation);
    // A graph refresh still sees the first Stop persisted.
    graph.recordForward(parent.sessionId, child.sessionId, 'Check the shelf count');
    delivery.manual(parent);
    await childEnded();
    assert.deepEqual(writes, [], 'an older durable Stop must not expose a failed later Stop to automatic delivery');

    const latestAttempt = delivery.pendingStopId(parent);
    assert.equal(typeof latestAttempt, 'string');
    assert.notEqual(staleAttempt, latestAttempt);
    assert.equal(delivery.resume(parent, staleAttempt), false, 'a stale action cannot release a newer Stop');
    assert.equal(delivery.resume({ ...parent }, latestAttempt), false, 'an old or foreign entry cannot release the Stop');
    locked = true;
    assert.throws(() => delivery.resume(parent, latestAttempt), /database is locked/);
    assert.equal(delivery.pendingStopId(parent), latestAttempt);
    locked = false;
    assert.equal(delivery.resume(parent, latestAttempt), true);
    assert.equal(saved().stopGeneration, generation);
    await childEnded();
    assert.equal(writes.length, 1, 'an explicit owner resume releases the latest failed Stop');

    locked = true;
    assert.throws(() => delivery.stop(parent), /database is locked/);
    locked = false;
    const removeObserver = graph.onChange(() => { throw Error('graph observer failed'); });
    try {
      assert.throws(() => delivery.stop(parent), /graph observer failed/);
    } finally {
      removeObserver();
    }
    assert.equal(saved().stopGeneration, generation + 1);
    delivery.manual(parent);
    await childEnded();
    assert.equal(writes.length, 2, 'a successful latest Stop hands off to the durable flag');
  } finally {
    delivery.dispose();
  }
});
