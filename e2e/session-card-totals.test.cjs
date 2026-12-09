const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-card-totals-'));
process.env.ARGUS_CONFIG = path.join(root, 'config.json');
process.env.ARGUS_STATS_DB = path.join(root, 'stats.sqlite');
const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const stats = require(path.join(out, 'backend/sessionStats'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
test('recorded totals exclude idle gaps and survive reopen, with active request included once', async t => {
  const previousPerformance = globalThis.performance; let clock = 1000;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  t.after(() => { Object.defineProperty(globalThis, 'performance', { configurable: true, value: previousPerformance }); stats.closeStatsDatabase(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const provider of ['claude', 'codex']) {
    const s = createSessionState(root); s.sessionId = provider+':fixture'; s.selection = { providerId: provider, model: 'sample', effort: '', thinking: false };
    const missing = stats.readSessionTotals([s.sessionId], [s])[s.sessionId]; assert.equal(missing, undefined);
    stats.beginRequest(s); clock += 1000; let active = stats.readSessionTotals([s.sessionId], [s])[s.sessionId]; assert.equal(active.requests, 1); assert.equal(active.running, true); assert.equal(active.durationMs, 1000);
    stats.noteRequestEvent(s, { type: 'done' }); stats.noteRequestEvent(s, { type: 'done' });
    clock += 100000; stats.beginRequest(s); clock += 2500; stats.noteRequestEvent(s, { type: 'done' });
    const ended = stats.readSessionTotals([s.sessionId], [s])[s.sessionId]; assert.equal(ended.requests, 2); assert.equal(ended.running, false); assert.equal(ended.durationMs, 3500);
    stats.closeStatsDatabase(); assert.deepEqual(stats.readSessionTotals([s.sessionId], [s])[s.sessionId], ended);
  }
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { AgentGraphService } = require(path.join(out, 'backend/agentGraphRequests'));
  const graph = new AgentGraph(path.join(root, 'graph.sqlite'));
  graph.putNodes(['claude', 'codex'].map(provider => ({ id: provider+':fixture', providerId: provider, role: 'work', workspace: root, company: 'inventory', goal: 'stock', title: 'Worker', createdAt: 1, updatedAt: 1 })));
  const service = new AgentGraphService(graph, () => [], async () => []); t.after(() => service.dispose());
  const snapshot = await service.current();
  for (const provider of ['claude','codex']) assert.deepEqual(snapshot.nodes.find(node => node.id === provider+':fixture').sessionTotals, { requests: 2, durationMs: 3500, running: false });
});
