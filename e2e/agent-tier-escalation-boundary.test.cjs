const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const out = process.env.ARGUS_TEST_OUT;
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));

test('a worker question reaches its direct parent, not the registered super', async t => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP, 'tier-escalation-'));
  const graph = new AgentGraph(path.join(dir, 'graph.sqlite'));
  const ids = ['claude:super-test', 'claude:task-test', 'claude:worker-test'];
  const make = (id, role) => ({ id, role, providerId: 'claude', company: 'inventory', goal: 'stock', workspace: 'D:/synthetic', title: role, createdAt: 1, updatedAt: 1 });
  graph.putNodes([make(ids[0], 'orchestrator'), make(ids[1], 'orchestrator'), make(ids[2], 'work')]);
  graph.registerSuper('inventory', ids[0], 'claude', 'D:/synthetic');
  graph.link(ids[0], ids[1], 'delegates'); graph.link(ids[1], ids[2], 'delegates');
  assert.equal(graph.snapshot({ projectSuper: true }).nodes.find(node => node.id === ids[0]).role, 'super');
  const states = ids.map(id => { const state = createSessionState('D:/synthetic'); state.sessionId = id; state.cliDone = true; return state; });
  const sent = [];
  const delivery = new AgentDelivery(graph, { states: () => states, now: () => 0,
    acquire: node => ({ state: states.find(state => state.sessionId === node.id), release() {} }),
    send: async (state, input, admission) => { assert.equal(admission.valid(), true); admission.admitted(); sent.push({ target: state.sessionId, text: input.text }); },
  }, { coalesce: 0, interval: 0 });
  t.after(() => { delivery.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const question = { id: 'question-one', kind: 'question', title: 'Choose an option' };
  states[2].interaction = question; delivery.observe(states[2], { type: 'interaction', request: question });
  await delivery.flush(); await delivery.flush();
  assert.deepEqual(sent.map(item => item.target), [ids[1]]);
  assert.match(sent[0].text, /question pending/); assert.ok(sent[0].text.includes(ids[2])); assert.ok(!sent[0].text.includes(question.id));
  const edges = graph.snapshot().edges;
  assert.equal(edges.find(edge => edge.from === ids[1]).reverse.questionId, question.id);
  assert.equal(edges.find(edge => edge.from === ids[0]).reverse, null);
  states[2].interaction = null; delivery.observe(states[2], { type: 'interaction_resolved', id: question.id });
  assert.equal(graph.snapshot().edges.find(edge => edge.from === ids[1]).reverse.awaitingReply, false);
});
