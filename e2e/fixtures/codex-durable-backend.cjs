const path = require('node:path');
const out = process.env.DURABLE_OUT, home = process.env.DURABLE_HOME;
require('node:os').homedir = () => home;
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
const registry = require(path.join(out, 'backend/providers/registry'));
const { saveSession } = require(path.join(out, 'backend/providers/store'));
require(path.join(out, 'backend/providers/codex')).codexProvider.validate = async () => {};
const graph = new AgentGraph(process.env.DURABLE_GRAPH);
const node = graph.superTargets().get('inventory');
const authority = new SuperRuntimeOwnership(graph, () => true); // Synthetic fixture fence only.
registry.installRuntimeOwnership(authority);
const state = createSessionState(home), events = [];
state.sessionId = node.id; state.selection.providerId = 'codex'; state.cliDone = true;
state.sendLog = () => {}; state.broadcast = raw => events.push(JSON.parse(raw)); state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
saveSession({ id: node.id, cwd: home, title: 'Inventory', selection: state.selection, updatedAt: 1 });
let runtime, extraRpc;
process.on('message', async message => {
  try {
    if (message.start) {
      runtime = registry.runtime(state);
      await runtime.send({ text: 'Inventory input' });
      for (let i = 0; i < 200 && !events.some(event => event.type === 'done'); i++) await new Promise(resolve => setTimeout(resolve, 20));
      if (!events.some(event => event.type === 'done')) throw Error('provider did not finish');
      const binding = authority.binding(node);
      process.send({ owner: binding.owner, observer: runtime.rpc.proc.pid, kind: binding.evidence.constructor.name });
    } else if (message.secondLaunch) {
      const { AppServerRpc } = require(path.join(out, 'backend/providers/rpc'));
      extraRpc = new AppServerRpc(undefined, undefined, state, authority.binding(node));
      await extraRpc.start();
      process.send({ observer: extraRpc.proc.pid });
    } else if (message.dispose) {
      runtime.dispose(); state.runtime = undefined;
      process.send({ disposed: true });
    } else if (message.stop) { extraRpc?.dispose(); runtime?.dispose(); process.disconnect(); }
  } catch (error) { process.send({ error: String(error.stack || error) }); }
});
