const cp = require('node:child_process');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const original = cp.execFileSync;
cp.execFileSync = (binary, args, options) => binary === 'where' ? process.env.RUNTIME_FIXTURE_CMD + '\r\n' : original(binary, args, options);
const out = process.env.RUNTIME_FIXTURE_OUT;
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery'));
const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
const registry = require(path.join(out, 'backend/providers/registry'));
require(path.join(out, 'backend/providers/codex')).codexProvider.validate = async () => {};
const graph = new AgentGraph(process.env.RUNTIME_FIXTURE_GRAPH);
// This fixture controls both synthetic processes; it does not establish real legacy exclusion.
const authority = new SuperRuntimeOwnership(graph, () => true);
registry.installRuntimeOwnership(authority);
const state = createSessionState(process.env.RUNTIME_FIXTURE_DIR);
state.sessionId = process.env.RUNTIME_FIXTURE_SESSION;
state.selection.providerId = process.env.RUNTIME_FIXTURE_PROVIDER;
state.sendLog = () => {}; state.broadcast = () => {}; state.resetStaleTimer = () => {}; state.watchdog = { state: {} }; state.cliDone = true;
let writes = 0;
const delivery = new AgentDelivery(graph, { states: () => [state], superAdmission: authority,
  acquire: () => ({ state, release: () => true }),
  send: async (target, input, admission) => { await registry.runtime(target).send(input, admission); writes++; } }, { interval: 0 }, true);
function pending() { const db = new DatabaseSync(process.env.RUNTIME_FIXTURE_GRAPH, { readOnly: true }); try { return db.prepare('SELECT count(*) AS n FROM super_pending').get().n; } finally { db.close(); } }
process.on('message', async message => {
  try {
    if (message.prepare) {
      const result = delivery.acceptSuper({ company: process.env.RUNTIME_FIXTURE_COMPANY, batchId: 'batch', items: [{ id: 'item' }] }, () => 'Inventory notice');
      await delivery.flush(); process.send({ phase: 'pending', receipt: result.receipt, pending: pending(), writes });
    } else if (message.handover) {
      await delivery.flush(); await delivery.flush(); process.send({ phase: 'handover', pending: pending(), writes });
    } else if (message.abnormal) {
      const node = graph.superTargets().get(process.env.RUNTIME_FIXTURE_COMPANY), binding = authority.binding(node);
      const proc = state.currentProc || state.runtime?.rpc?.proc;
      if (!binding || !proc) throw Error('missing owned synthetic process');
      const closed = once(proc, 'close'); proc.kill(); await closed;
      state.runtime?.dispose();
      await pause(200);
      process.send({ phase: 'abnormal', active: authority.store.isActive(binding.owner), verified: binding.evidence.verify(node.id, binding.owner) });
    } else if (message.stop) {
      delivery.dispose(); state.runtime?.dispose(); process.disconnect();
    }
  } catch (error) { process.send({ error: String(error.stack || error) }); }
});
