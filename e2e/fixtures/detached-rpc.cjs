// Private wire fixture. Pause actual RPC boundaries, keeping all markers under the disposable graph root.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { AppServerRpc } = require('../../out/backend/providers/rpc');
const { DetachedReceipts } = require('../../out/backend/detachedReceipt');
const { hasAutomaticMarker } = require('../../out/backend/automaticMarker');
const channel = require('../../out/backend/channel');
const root = path.dirname(process.env.ARGUS_GRAPH_DB);
const file = name => path.join(root, 'detached-' + name);
const setting = name => fs.existsSync(file(name));
if (process.env.ARGUS_HUB_INTERLOCK_DB) {
  const execution = require('../../out/backend/providers/claudeExecution');
  const { cancelHubStart } = require('../../out/backend/hubInterlock');
  const handleSend = execution.handleSend;
  execution.handleSend = function(state, input, ...args) {
    if (!setting('claude-stop-at-frame')) return handleSend.call(this, state, input, ...args);
    const log = state.sendLog;
    const current = state.currentProc;
    state.sendLog = (level, message, ...fields) => {
      log(level, message, ...fields);
      if (message.startsWith('stdin:') && current?.pid && state.currentProc === current) {
        fs.unlinkSync(file('claude-stop-at-frame'));
        cancelHubStart(state);
        process.send({ type: 'claudeFrameStop', sessionId: state.sessionId, pid: current.pid });
      }
    };
    try { return handleSend.call(this, state, input, ...args); }
    finally { state.sendLog = log; }
  };
}
const request = AppServerRpc.prototype.request;
const settlementRpcs = new Map();
// Threads each app-server connection has itself started or resumed turns on.
const ownThreads = new WeakMap();
const settlementProbe = setInterval(() => {
  if (!setting('settlement-active')) return;
  const threadId = fs.readFileSync(file('settlement-active'), 'utf8');
  const rpc = settlementRpcs.get(threadId);
  if (!rpc) return;
  fs.unlinkSync(file('settlement-active'));
  rpc.onMessage('thread/status/changed', { threadId, status: { type: 'active' } });
  rpc.onMessage('turn/started', { threadId, turn: { id: 'observed-turn', status: 'inProgress' } });
  fs.writeFileSync(file('settlement-observed'), '');
}, 20);
settlementProbe.unref();
AppServerRpc.prototype.request = async function(method, params, before, after, proof) {
  if (!ownThreads.has(this)) ownThreads.set(this, new Set());
  if ((method === 'turn/start' || method === 'thread/resume') && typeof params?.threadId === 'string') ownThreads.get(this).add(params.threadId);
  if (method === 'turn/start' && params.input?.some(part => part.text?.endsWith('Hold write reply'))) {
    const timer = global.setTimeout;
    global.setTimeout = (callback, ms, ...args) => timer(callback, ms === 30000 ? 60 : ms, ...args);
    try { return request.call(this, method, params, before, after, proof); }
    finally { global.setTimeout = timer; }
  }
  if (method === 'turn/start' && setting('settlement-idle')) settlementRpcs.set(params.threadId, this);
  if (method === 'thread/read' && settlementRpcs.get(params.threadId) === this && setting('settlement-idle')) {
    fs.writeFileSync(file('settlement-read'), '');
    while (setting('settlement-hold')) await new Promise(resolve => setTimeout(resolve, 5));
    return { thread: { id: params.threadId, cwd: root, status: { type: 'idle' } } };
  }
  // An attached idle runtime for an owner import: the app-server reports its own thread idle, and any other thread not loaded.
  if (method === 'thread/read' && setting('import-idle')) {
    return ownThreads.get(this).has(params.threadId)
      ? { thread: { id: params.threadId, cwd: root, status: { type: 'idle' } } }
      : { thread: { id: params.threadId, cwd: root, status: { type: 'notLoaded' } } };
  }
  if (method === 'thread/start' && setting('slot-start-hold')) {
    fs.writeFileSync(file('slot-start-ready'), '');
    while (setting('slot-start-hold')) await new Promise(resolve => setTimeout(resolve, 5));
  }
  if (setting('approval-write-hold') && ['turn/start', 'turn/steer'].includes(method) &&
      params.input?.some(item => item.text?.includes('Managed worker approval pending.'))) {
    fs.writeFileSync(file('approval-write-ready'), method);
    while (setting('approval-write-hold')) await new Promise(resolve => setTimeout(resolve, 5));
    try { return await request.call(this, method, params, before, after, proof); }
    finally { fs.writeFileSync(file('approval-write-returned'), ''); }
  }
  if (method === 'thread/read' && setting('native-child')) {
    const { parent, child, ordinaryChild, command, cwd } = JSON.parse(fs.readFileSync(file('native-child'), 'utf8'));
    if (params.threadId === parent) {
      const items = [child, ordinaryChild].map(agentThreadId => ({ type: 'subAgentActivity', kind: 'started', agentThreadId }));
      return { thread: { turns: [{ id: 'parent-turn', items }] } };
    }
    if ([child, ordinaryChild].includes(params.threadId)) {
      const item = { id: 'inventory-command', type: 'commandExecution', command, cwd, status: 'completed' };
      return { thread: { parentThreadId: parent, turns: [{ id: 'child-turn', items: [item] }] } };
    }
  }
  if (method === 'turn/start' && setting('count-attempts')) {
    const publish = after;
    after = () => {
      fs.appendFileSync(file('attempts'), 'start\n');
      publish?.();
    };
  }
  if (method === 'turn/steer') {
    return request.call(this, method, params, before, () => {
      fs.appendFileSync(file('steers'), 'steer\n');
      after?.();
    }, proof);
  }
  // In the pilot both an owner turn and a detached turn carry native proof callbacks.
  const ownerPilotTurn = process.env.ARGUS_HUB_INTERLOCK_DB &&
    !params.input?.some(item => typeof item.text === 'string' && hasAutomaticMarker(item.text));
  if (method !== 'turn/start' || !proof || ownerPilotTurn) return request.call(this, method, params, before, after, proof);
  if (setting('pause')) {
    fs.writeFileSync(file('ready'), '');
    while (setting('pause')) await new Promise(r => setTimeout(r, 5));
  }
  if (setting('pilot-regrant')) {
    const { owner, target } = JSON.parse(fs.readFileSync(file('pilot-regrant'), 'utf8'));
    fs.unlinkSync(file('pilot-regrant'));
    const graph = require('../../out/backend/agentGraphRequests').agentGraphService().store;
    graph.unlink(owner, target, 'delegates');
    graph.link(owner, target, 'delegates');
  }
  return request.call(this, method, params, () => {
    before();
    const db = new DatabaseSync(process.env.ARGUS_GRAPH_DB + '.detached.sqlite', {readOnly:true});
    try {
      if (!db.prepare("SELECT 1 FROM detached_send_v1 WHERE status='dispatch-unknown'").get()) throw Error('Missing durable write intent');
    } finally { db.close(); }
    if (setting('crash-before-write')) {
      fs.writeFileSync(file('intent'), '');
      // The parent kills the private process tree here, between intent commit and stdin.write.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000);
      throw Error('Fixture crash deadline expired');
    }
  }, () => {
    fs.appendFileSync(file('writes'), 'write\n');
    after?.();
  }, result => {
    if (setting('drop-proof')) throw Error('Lost synthetic RPC acknowledgment');
    proof(result);
  });
};

const sessions = require('../../out/backend/session');
const attachClient = sessions.attachClientHandlers;
sessions.attachClientHandlers = function(ws, channel, model, hooks) {
  const operator = hooks.panelId === 'fixture-approved-operator';
  attachClient(ws, channel, model, operator ? { ...hooks, hostWorkerControl: () => true } : hooks);
};

const history = require('../../out/backend/sessionHistory');
const loadHistory = history.loadSessionHistory;
const { AgentDelivery } = require('../../out/backend/agentDelivery');
const observeDelivery = AgentDelivery.prototype.observe;
AgentDelivery.prototype.observe = function(state, event) {
  observeDelivery.call(this, state, event);
  if (setting('repeat-approval-events') && ['interaction', 'approvalTurnProven'].includes(event.type)) {
    observeDelivery.call(this, state, event);
  }
};
const registry = require('../../out/backend/providers/registry');
const nativeInput = require('../../out/backend/providers/nativeInput');
const requireWritableInput = nativeInput.requireWritableInput;
nativeInput.requireWritableInput = function(input) {
  if (setting('approval-claude-boundary')) {
    const { parent, child, cancel } = JSON.parse(fs.readFileSync(file('approval-claude-boundary'), 'utf8'));
    const source = channel.listAgentStates().find(state => state.sessionId === child);
    const target = channel.listAgentStates().find(state => state.sessionId === parent);
    if (target?.currentProc?.stdin === input && source?.interaction) {
      fs.unlinkSync(file('approval-claude-boundary'));
      const store = require('../../out/backend/agentGraphRequests').agentGraphService().store;
      if (cancel === 'stop') {
        store.setUserStopped(child, true);
      } else if (cancel === 'resolve') {
        source.runtime.rpc.onMessage('serverRequest/resolved', { threadId: child.slice('codex:'.length), requestId: 941 });
      } else {
        store.unlink(parent, child, 'delegates');
        if (cancel === 'regrant') store.link(parent, child, 'delegates');
      }
      fs.writeFileSync(file('approval-claude-reached'), '');
    }
  }
  return requireWritableInput(input);
};
const getRuntime = registry.runtime;
const wrappedRuntimes = new WeakSet();
registry.runtime = function(state) {
  const runtime = getRuntime(state);
  if (setting('approval-admission-hold') && !wrappedRuntimes.has(runtime)) {
    wrappedRuntimes.add(runtime);
    const send = runtime.send;
    runtime.send = async function(input, admission) {
      if (!input.text?.includes('Managed worker approval pending.')) return send.call(this, input, admission);
      fs.writeFileSync(file('approval-admission-ready'), '');
      while (setting('approval-admission-hold')) await new Promise(resolve => setTimeout(resolve, 5));
      try { return await send.call(this, input, admission); }
      finally { fs.writeFileSync(file('approval-admission-returned'), ''); }
    };
  }
  return runtime;
};
async function historyBoundary(name, value) {
  fs.writeFileSync(file(name + '-ready'), '');
  while (setting(name + '-hold')) await new Promise(resolve => setTimeout(resolve, 5));
  setImmediate(() => fs.writeFileSync(file(name + '-returned'), ''));
  return value;
}

history.loadSessionHistory = async function(id, cwd) {
  if (!setting('approval-history')) return loadHistory(id, cwd);
  const fixture = JSON.parse(fs.readFileSync(file('approval-history'), 'utf8'));
  const entry = fixture[id];
  if (!entry) return loadHistory(id, cwd);
  const page = { messages: entry.initial };
  if (entry.earlier) {
    page.source = {
      cursor: 'earlier',
      load: async () => historyBoundary('history-page', { messages: entry.earlier }),
    };
  }
  return setting('history-initial-hold') && id === fixture.delayed
    ? historyBoundary('history-initial', page)
    : page;
};
const idleTerminal = DetachedReceipts.prototype.idleTerminal;
DetachedReceipts.prototype.idleTerminal = function(...args) {
  if (setting('drop-idle-evidence')) throw Error('Synthetic successor-evidence write failure');
  idleTerminal.apply(this, args);
};

const terminal = DetachedReceipts.prototype.terminal;
DetachedReceipts.prototype.terminal = function(...args) {
  terminal.apply(this, args);
  fs.writeFileSync(file('terminal'), '');
};

const { AgentGraphService } = require('../../out/backend/agentGraphRequests');
const getSnapshot = AgentGraphService.prototype.get;
AgentGraphService.prototype.get = async function(...args) {
  await getSnapshot.apply(this, args);
  if (setting('change-observed-mode')) {
    fs.unlinkSync(file('change-observed-mode'));
    const scope = this.store.readScope('inventory', 'stock');
    scope.data.workers.work.mode = 'full-access';
    this.store.updateScope(scope.company, scope.goal, scope.data, scope.revision);
  }
};

const { AgentGraph } = require('../../out/backend/agentGraph');
const link = AgentGraph.prototype.link;
AgentGraph.prototype.link = function(...args) {
  if (!setting('grant-clock')) return link.apply(this, args);
  const now = Date.now;
  try {
    const frozen = Number(fs.readFileSync(file('grant-clock'), 'utf8'));
    Date.now = () => frozen;
    return link.apply(this, args);
  } finally { Date.now = now; }
};

const listStates = channel.listAgentStates;
channel.listAgentStates = function() {
  const states = listStates();
  if (setting('blocked-targets')) {
    const blocked = JSON.parse(fs.readFileSync(file('blocked-targets'), 'utf8'));
    for (const state of states) {
      if (blocked.includes(state.sessionId)) state.pendingBgTasks.set('inventory-hold', Date.now());
    }
  }
  return states;
};
