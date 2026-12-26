const os = require('node:os'), cp = require('node:child_process'), path = require('node:path');
os.homedir = () => process.env.REHEARSAL_HOME;
require('./runtime-home.cjs')(process.env.REHEARSAL_HOME);
const original = cp.execFileSync;
cp.execFileSync = (binary, args, options) => binary === 'where' ? process.env.REHEARSAL_CLAUDE_CMD + '\r\n' : original(binary, args, options);
const out = process.env.REHEARSAL_OUT;
const { startServer } = require(path.join(out, 'backend/index'));
require(path.join(out, 'backend/sessions')).findWorkspaceForSession = () => process.env.REHEARSAL_HOME;
require(path.join(out, 'backend/providers/codex')).codexProvider.validate = async () => {};
const { agentGraphService } = require(path.join(out, 'backend/agentGraphRequests'));
const { SuperRuntimeOwnership } = require(path.join(out, 'backend/superRuntimeOwnership'));
if (process.env.REHEARSAL_PROVIDER === 'codex') {
  const state = require(path.join(out, 'backend/sessionState')).createSessionState(process.env.REHEARSAL_HOME);
  state.selection.providerId = 'codex';
  require(path.join(out, 'backend/providers/store')).saveSession({ id: process.env.REHEARSAL_SESSION, cwd: process.env.REHEARSAL_HOME,
    title: 'Inventory', selection: state.selection, updatedAt: 1 });
}
const authority = new SuperRuntimeOwnership(agentGraphService().store, () => process.env.REHEARSAL_FENCE === 'synthetic-true');
startServer({ port: 0, dispatchSuper: false, superRuntimeOwnership: authority }).then(server => {
  process.send({ port: server.port, nonce: server.nonce, pid: process.pid, node: process.versions.node, electron: process.versions.electron || null });
  process.on('message', message => {
    if (message.stop) {
      for (const state of require(path.join(out, 'backend/channel')).listAgentStates()) state.runtime?.dispose();
      server.close();
      setTimeout(() => process.exit(0), 1200);
    }
  });
}).catch(error => { process.send({ error: String(error.stack || error) }); process.exitCode = 1; });
