const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const { once } = require('node:events');
const originalExec = cp.execFileSync;
cp.execFileSync = (binary, args, options) => binary === 'where' ? process.env.DURABLE_FIXTURE_CMD + '\r\n' : originalExec(binary, args, options);
const out = process.env.DURABLE_OUT, home = process.env.DURABLE_HOME;
require('node:os').homedir = () => home;
const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
const { createClaudeSession } = require(path.join(out, 'backend/providers/claude'));
const { SupervisorEvidence } = require(path.join(out, 'backend/supervisorEvidence'));
const registry = require(path.join(out, 'backend/providers/registry'));
const graph = new AgentGraph(process.env.DURABLE_GRAPH), node = graph.superTargets().get('inventory');
const authority = new SuperRuntimeOwnership(graph, () => true); // Synthetic fixture fence only.
registry.installRuntimeOwnership(authority);
function makeState() {
  const state = createSessionState(home), events = [];
  state.sessionId = node.id; state.selection.providerId = 'claude';
  state.selection.appendSystemPrompt = 'Inventory "north" 50% ! \\folder\\'; state.cliDone = true;
  state.sendLog = () => {}; state.broadcast = raw => events.push(JSON.parse(raw)); state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
  return { state, events };
}
const { state, events } = makeState(); let runtime;
async function send(text) {
  events.length = 0; await runtime.send({ text });
  for (let i = 0; i < 250 && !events.some(event => event.type === 'done'); i++) await new Promise(resolve => setTimeout(resolve, 20));
  if (events.some(event => event.type === 'error')) throw Error('provider error: ' + JSON.stringify(events));
  if (!events.some(event => event.type === 'done')) throw Error('provider did not finish: ' + JSON.stringify(events));
}
process.on('message', async message => {
  try {
    if (message.start) {
      runtime = process.env.DURABLE_BASELINE === '1' ? createClaudeSession(state) : registry.runtime(state); await send('Inspect inventory');
      if (process.env.DURABLE_BASELINE === '1') { process.send({ observer: state.currentProc.pid, kind: 'baseline' }); return; }
      const binding = authority.binding(node);
      process.send({ owner: binding.owner, observer: state.currentProc.pid, kind: binding.evidence.constructor.name });
    } else if (message.reuse) {
      const previous = state.currentProc.pid; await send('Inspect again');
      process.send({ reused: previous === state.currentProc.pid, observer: state.currentProc.pid });
    } else if (message.second) {
      const previous = state.currentProc; fs.writeFileSync(process.env.DURABLE_EOF_TRIGGER, 'exit');
      const closed = once(previous, 'close'); previous.stdin.end(); await closed; fs.unlinkSync(process.env.DURABLE_EOF_TRIGGER);
      if (state.currentProc === previous) { state.currentProc = undefined; state.currentProcKey = undefined; }
      await send('Replacement input'); process.send({ observer: state.currentProc.pid });
    } else if (message.bypass) {
      const binding = authority.binding(node), other = makeState(), bad = createClaudeSession(other.state, { owner: binding.owner, store: binding.store, evidence: new SupervisorEvidence(binding.owner) });
      let error = ''; try { await bad.send({ text: 'Refused input' }); } catch (e) { error = String(e.message); }
      bad.dispose(); process.send({ errorText: error });
    } else if (message.stale) {
      const { DatabaseSync } = require('node:sqlite'), binding = authority.binding(node), db = new DatabaseSync(process.env.DURABLE_GRAPH);
      let sendError = '', injectError = '', responseError = '';
      try {
        db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run('stale-generation', node.id);
        try { await runtime.send({ text: 'Rejected reuse' }); } catch (e) { sendError = String(e.message); }
        state.cliDone = false;
        try { await runtime.send({ text: 'Rejected injection' }); } catch (e) { injectError = String(e.message); }
        try { runtime.respond('question', {}); } catch (e) { responseError = String(e.message); }
      } finally {
        state.cliDone = true;
        db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run(binding.owner.generation, node.id); db.close();
      }
      process.send({ sendError, injectError, responseError });
    } else if (message.dispose) {
      fs.writeFileSync(process.env.DURABLE_EOF_TRIGGER, 'exit'); runtime.dispose(); state.runtime = undefined; process.send({ disposed: true });
    }
  } catch (error) { process.send({ error: String(error.stack || error) }); }
});
