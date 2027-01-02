// Hub-local interlock wiring in session.ts, over a real server with a scripted Codex transport:
// Stop ordering against queued sends, the Stop rule for every handler that ends work, and
// sessions the Hub has not committed staying out of every listing, attach and replay path.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-interlock-session-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_ORCHESTRATOR_RUNS = path.join(dir, 'runs');
process.env.ARGUS_USAGE_POLL = '0';
process.env.ARGUS_MODEL_REFRESH = '0';
// listAllSessions scans the home folder's transcripts: point it at an empty one.
process.env.USERPROFILE = process.env.HOME = path.join(dir, 'home');
fs.mkdirSync(process.env.HOME);
require('./fixtures/runtime-home.cjs')(process.env.HOME);

const { startServer } = require(path.join(out, 'backend/index'));
const { providers } = require(path.join(out, 'backend/providers/registry'));
const { CodexSession } = require(path.join(out, 'backend/providers/codex'));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock, HubUnavailable, installHubInterlockForTest } = require(path.join(out, 'backend/hubInterlock'));
const agentDelivery = require(path.join(out, 'backend/agentDelivery'));
const { listAgentStates } = require(path.join(out, 'backend/channel'));
const sessionHistory = require(path.join(out, 'backend/sessionHistory'));

// Process-wide, installed before any test: a termination aimed at a fake process never reaches the OS, even from a
// timer that outlives the test that armed it. after() asserts none was attempted and none is still armed.
const FAKE_PIDS = new Set([4343, 998001]);
const escapedKills = [];
const osExecFileSync = cp.execFileSync;
cp.execFileSync = function guardedExecFileSync(binary, args, options) {
  if (binary === 'taskkill' && FAKE_PIDS.has(Number(args?.[args.indexOf('/PID') + 1]))) { escapedKills.push(args.join(' ')); return ''; }
  return osExecFileSync.call(this, binary, args, options);
};

const UI_ORIGIN = 'http://localhost:5173';
const sockets = [], runtimes = [], calls = [];
const native = providers().find(p => p.descriptor.id === 'codex');
const previous = { create: native.createSession, validate: native.validate };
let server, store, interlock, turn = 0, validateGate, startGate, atCodexFrame, resumeGate;
const admits = [];
let hubCalls = 0;
let holding = false, held = [];
const hubDouble = {
  admit(request) {
    hubCalls++;
    admits.push(request);
    const reply = { result: 'authorized', operationKey: request.operationKey, windowMs: 30000, bindingGeneration: request.bindingGeneration };
    return holding ? new Promise(resolve => held.push(() => resolve(reply))) : Promise.resolve(reply);
  },
  decide: () => { hubCalls++; return Promise.reject(new HubUnavailable()); },
  report: async () => { hubCalls++; },
};
const holdHub = () => { holding = true; };
const releaseHub = () => { holding = false; for (const next of held.splice(0)) next(); };

before(async () => {
  const rpc = {
    pid: 4343, start: async () => { const gate = startGate; startGate = undefined; if (gate) await gate.promise; }, dispose: () => {}, respond() {}, reject() {},
    request: async (method, input, beforeWrite, afterWrite, onResult) => {
      const frameHold = atCodexFrame?.(method);
      if (frameHold) await frameHold;
      beforeWrite?.();
      calls.push({ method, input });
      if (method === 'thread/resume' && resumeGate) {
        const gate = resumeGate;
        resumeGate = undefined;
        await gate.promise;
      }
      afterWrite?.();
      const result = method === 'thread/start' ? { thread: { id: randomUUID() } } : method === 'thread/resume' ? { thread: { id: input.threadId } }
        : method === 'turn/start' ? { turn: { id: `hub-session-turn-${++turn}` } } : {};
      onResult?.(result);
      if (method === 'turn/interrupt') {
        const target = runtimes.find(r => r.threadId === input.threadId);
        setImmediate(() => target?.receive('turn/completed', { threadId: input.threadId, turn: { id: target.activeTurnId, status: 'interrupted' } }));
      }
      return result;
    },
  };
  // A held validation keeps configureSession awaiting inside the ordered queue.
  native.validate = async () => { const gate = validateGate; validateGate = undefined; if (gate) await gate.promise; };
  native.createSession = state => { const r = new CodexSession(state, rpc, native.validate); runtimes.push(r); return r; };
  store = new HubInterlockStore(path.join(dir, 'interlock.sqlite'));
  interlock = new HubInterlock({ store, hub: hubDouble, evidenceOf: id => {
    if (unavailableMembership.has(id)) throw Error('Fixture membership unavailable');
    return correctionMembership.has(id) ? { kind: 'company', company: 'correction-stock', ...(twoScopeMembership.has(id) && { multipleScopes: true }) } : { kind: 'none' };
  } });
  installHubInterlockForTest(interlock);
  server = await startServer({ port: 0 });
});
after(async () => {
  const states = listAgentStates();
  const armed = states.filter(state => state.stopKillTimer).length;
  native.createSession = previous.create; native.validate = previous.validate;
  installHubInterlockForTest(undefined);
  for (const ws of sockets) ws.terminate();
  for (const runtime of runtimes) { try { runtime.dispose(); } catch { /* scripted transport */ } }
  server?.close();
  require(path.join(out, 'backend/sessionStats')).closeStatsDatabase();
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  // The guard stays until no timer can fire through the restored OS call: each one still armed is cleared first.
  let late = 0;
  for (const state of states) if (state.stopKillTimer) { clearTimeout(state.stopKillTimer); state.stopKillTimer = null; late++; }
  cp.execFileSync = osExecFileSync;
  assert.deepEqual([escapedKills, armed, late], [[], 0, 0], 'a termination of a fake process escaped its test, or a Stop kill timer outlived the suite');
});

async function until(predicate, label, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${typeof label === 'function' ? label() : label}`);
    await new Promise(r => setTimeout(r, 10));
  }
}
const settle = (ms = 150) => new Promise(r => setTimeout(r, ms));
// Keep row-owned scopes until their teardown has read them, then reclaim them before the next row.
beforeEach(() => {
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
  const db = new (require('node:sqlite').DatabaseSync)(graph.file);
  try { db.prepare("DELETE FROM graph_scopes WHERE goal LIKE 'rl-%-task'").run(); } finally { db.close(); }
});
function deferred() { let resolve; const promise = new Promise(ok => { resolve = ok; }); return { promise, resolve }; }
function socketUrl(params) {
  const url = new URL(`ws://127.0.0.1:${server.port}/agent`);
  url.searchParams.set('nonce', server.nonce); url.searchParams.set('dir', dir);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url;
}
async function open(params, origin) {
  const ws = new WebSocket(socketUrl(params), origin ? { headers: { Origin: origin } } : undefined);
  ws.seen = []; ws.on('message', raw => ws.seen.push(JSON.parse(raw.toString())));
  sockets.push(ws);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return ws;
}
const panel = (name, origin = UI_ORIGIN) => open({ panel: `${name}-${randomUUID()}` }, origin);
const send = (ws, message) => ws.send(JSON.stringify(message));
const turnStarts = () => calls.filter(call => call.method === 'turn/start').length;
const interrupts = () => calls.filter(call => call.method === 'turn/interrupt').length;
async function reply(ws, predicate, label) {
  await until(() => ws.seen.some(predicate), label);
  return ws.seen.find(predicate);
}
// The first frame after this request that is its reply: the named type (echoing the request ID
// when the reply carries one) or a notice for it. Not every handler echoes the request ID.
// The close code of a connection the server refuses right after the upgrade, or 'open' when it stays up.
async function closeCodeOf(params, origin) {
  const ws = await open(params, origin);
  return new Promise(resolve => { ws.once('close', code => resolve(code)); setTimeout(() => resolve('open'), 1000); });
}
async function request(ws, message, type) {
  const requestId = randomUUID(), mark = ws.seen.length;
  send(ws, { ...message, requestId });
  const answers = m => m.type === type && (m.requestId === undefined || m.requestId === requestId)
    || m.type === 'providerNotice' && (m.requestId === requestId || m.requestId === undefined && m.code);
  await until(() => ws.seen.slice(mark).some(answers), type);
  return ws.seen.slice(mark).find(answers);
}
async function configure(ws) {
  const mark = ws.seen.length;
  send(ws, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await until(() => ws.seen.slice(mark).some(m => m.type === 'sessionConfigured' || m.type === 'providerError'), 'configureSession');
}
async function firstTurn(ws, text, configured = false) {
  if (!configured) await configure(ws);
  const startsBefore = turnStarts();
  send(ws, { type: 'send', text, mode: 'plan' });
  await until(() => turnStarts() === startsBefore + 1, 'first turn/start');
  const runtime = runtimes[runtimes.length - 1];
  await until(() => runtime.state.sessionId, 'session id');
  return runtime;
}
const complete = async runtime => {
  runtime.receive('turn/completed', { threadId: runtime.threadId, turn: { id: runtime.activeTurnId, status: 'completed' } });
  await until(() => !runtime.busy, 'turn end');
};
function makeManaged(sessionId, selection) {
  if (!store.identity(sessionId)) store.recordFirst(sessionId, 'plain');
  store.beginTransition(sessionId, 'adopt', `T-${sessionId}`, 'acme');
  store.resolveTransition(sessionId, `T-${sessionId}`, 'commit', { bindingGeneration: 1, selection: { ...selection }, mode: 'plan' });
}
async function managedOwner(name) {
  const owner = await panel(name);
  const runtime = await firstTurn(owner, `${name} first plain turn`);
  await complete(runtime);
  makeManaged(runtime.state.sessionId, runtime.state.selection);
  return { owner, runtime, sessionId: runtime.state.sessionId, state: runtime.state };
}
const runtimeOf = state => state.runtime;

// --- Finding 1: Stop ordering ---------------------------------------------------------------

test('an owner Stop queued after a send fences that send, and is accepted before the Hub answers', async () => {
  const { owner, sessionId, state } = await managedOwner('ordered-stop');
  const startsBefore = turnStarts(), admitsBefore = admits.length;
  // configureSession waits on validation inside the ordered queue, so the send and the Stop
  // behind it are handled back to back once it resolves.
  const validation = validateGate = deferred();
  send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  holdHub();
  const stopId = randomUUID();
  send(owner, { type: 'send', text: 'managed start, then stopped', mode: 'plan' });
  send(owner, { type: 'stop', requestId: stopId });
  validation.resolve();
  await reply(owner, m => m.type === 'sessionStopAccepted' && m.requestId === stopId, 'Stop accepted');
  assert.ok(held.length <= 1, 'the Stop waited for the Hub');
  releaseHub();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'the send queued before the Stop was written after it');
  const asked = admits.slice(admitsBefore);
  for (const admission of asked) assert.equal(store.journal(admission.operationKey).state, 'abandoned');
  assert.equal(runtimeOf(state)?.busy ?? false, false);
  // Control: without the Stop the same managed send is written.
  send(owner, { type: 'send', text: 'managed start', mode: 'plan' });
  await until(() => turnStarts() === startsBefore + 1, () => 'managed turn/start ' + JSON.stringify(owner.seen.filter(m => /notice|error|done/i.test(m.type)).slice(-4)));
  assert.equal(store.identity(sessionId).state, 'managed');
  await complete(runtimeOf(state));
});

// The reviewer's held-switch order: the send is held at the Hub first, then a model switch waits on validation, then
// Stop arrives behind it. The Hub answers while the switch still waits: the arrival fence keeps the start out.
test('an owner Stop behind a held model switch fences the send the Hub is still admitting', async () => {
  const { owner, sessionId, state } = await managedOwner('arrival-fence');
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(sessionId);
  holdHub();
  send(owner, { type: 'send', text: 'managed start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const validation = validateGate = deferred();
  send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  const stopId = randomUUID();
  send(owner, { type: 'stop', requestId: stopId });
  await settle(30);
  releaseHub();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'no start went out while the Stop waited behind the switch');
  validation.resolve();
  await reply(owner, m => m.type === 'sessionStopAccepted' && m.requestId === stopId, 'Stop accepted');
  assert.equal(store.cancellation(sessionId), generation + 1);
  assert.equal(store.journal(admits[admitsBefore].operationKey).state, 'abandoned');
  assert.equal(runtimeOf(state)?.busy ?? false, false);
});

// An expanded worker without an approval host cannot be stopped by a tokenless UI: the Stop is refused, so arriving
// it must not fence the start that is being admitted.
test('a Stop refused for an expanded worker without an approval host fences nothing', async t => {
  const { owner, sessionId, state } = await managedOwner('expanded-exclusion');
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(sessionId);
  holdHub();
  send(owner, { type: 'send', text: 'managed start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  // The session becomes an expanded worker while its start is being admitted.
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService();
  const original = graph.isExpandedWorker;
  graph.isExpandedWorker = id => id === sessionId || original.call(graph, id);
  t.after(() => { graph.isExpandedWorker = original; });
  const answer = await request(owner, { type: 'stop' }, 'sessionStopAccepted');
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
  releaseHub();
  await until(() => turnStarts() === startsBefore + 1, 'the held start went out');
  assert.equal(store.cancellation(sessionId), generation);
  graph.isExpandedWorker = original;
  await complete(runtimeOf(state));
});

// The arrival fence only runs for a Stop that will certainly target the pending work. Each exclusion keeps the
// held start alive: it goes out once the Hub answers.
async function heldStartThen(name, act) {
  const ctx = await managedOwner(name);
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(ctx.sessionId);
  holdHub();
  send(ctx.owner, { type: 'send', text: `${name}: managed start, held at the Hub`, mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const answer = await act(ctx);
  releaseHub();
  await until(() => turnStarts() === startsBefore + 1, 'the held start went out');
  assert.equal(store.cancellation(ctx.sessionId), generation, 'nothing advanced the cancellation');
  await complete(runtimeOf(ctx.state));
  return answer;
}

test('a Stop queued behind a new-session request does not fence the old session\'s held start', async () => {
  await heldStartThen('retarget-exclusion', async ({ owner }) => {
    const validation = validateGate = deferred();
    send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
    await settle(30);
    send(owner, { type: 'newSession' });
    const stopId = randomUUID();
    send(owner, { type: 'stop', requestId: stopId });
    await settle(30);
    return () => validation.resolve();
  }).then(resolve => resolve());
});

test('a Stop whose expected target is rejected fences nothing', async () => {
  const answer = await heldStartThen('expected-exclusion', ({ owner, sessionId }) =>
    request(owner, { type: 'stop', expectedSessionId: sessionId, expectedWorkspace: path.join(dir, 'elsewhere') }, 'sessionStopAccepted'));
  assert.equal(answer.code, 'agent_forbidden');
});

// R4-7: each field that makes the ordered handler check the target excludes the arrival fence on its own. Removing
// any one exclusion fences a start this rejected Stop never owned.
test('a UI Stop carrying an invalid agent token is refused and fences nothing', async () => {
  const answer = await heldStartThen('token-exclusion', ({ owner }) =>
    request(owner, { type: 'stop', agentToken: 'not-a-token' }, 'sessionStopAccepted'));
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a Stop naming only a wrong expected session is refused and fences nothing', async () => {
  const answer = await heldStartThen('expected-session-exclusion', ({ owner }) =>
    request(owner, { type: 'stop', expectedSessionId: `codex:${randomUUID()}` }, 'sessionStopAccepted'));
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a Stop naming only a wrong expected workspace is refused and fences nothing', async () => {
  const answer = await heldStartThen('expected-workspace-exclusion', ({ owner }) =>
    request(owner, { type: 'stop', expectedWorkspace: path.join(dir, 'elsewhere') }, 'sessionStopAccepted'));
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a strict-link Stop that names no expected target is refused and fences nothing', async () => {
  const answer = await heldStartThen('strict-exclusion', async ({ sessionId }) => {
    const strict = await open({ purpose: 'dashboard-target', session: sessionId, provider: 'codex' }, UI_ORIGIN);
    return request(strict, { type: 'stop' }, 'sessionStopAccepted');
  });
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden']);
});

test('a Stop from a client whose session selection was refused fences nothing', async () => {
  const answer = await heldStartThen('blocked-exclusion', async ({ owner }) => {
    const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
    const viewer = await open({ panel: panelId }, UI_ORIGIN);
    send(viewer, { type: 'resumeSession', id: `codex:${randomUUID()}` });
    await reply(viewer, m => m.type === 'providerNotice' || m.type === 'sessionLoaded', 'resume answered');
    return request(viewer, { type: 'stop' }, 'sessionStopAccepted');
  });
  assert.equal(answer.type, 'providerNotice');
});

test('a tokenless non-UI Stop is refused and fences nothing', async () => {
  const answer = await heldStartThen('script-exclusion', ({ owner }) => {
    const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
    return open({ panel: panelId }).then(script => request(script, { type: 'stop' }, 'sessionStopAccepted'));
  });
  assert.deepEqual([answer.type, answer.code], ['providerNotice', 'hub_stop_forbidden']);
});

// A browsing client's queued send moves it to the browsed session's entry, so its Stop behind that send targets the
// browsed session. Arriving, that Stop must not fence the owner's held start in the entry it is leaving. The browsed
// session is a Claude transcript in the test's own home folder, and its CLI is a fake: nothing reaches the OS.
function browsedClaudeTranscript() {
  const uuid = randomUUID();
  const folder = path.join(process.env.HOME, '.claude', 'projects', path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(folder, `${uuid}.jsonl`), [
    { type: 'user', uuid: randomUUID(), sessionId: uuid, cwd: dir, timestamp: at, message: { role: 'user', content: 'browsed question' } },
    { type: 'assistant', uuid: randomUUID(), sessionId: uuid, cwd: dir, timestamp: at,
      message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'browsed answer' }] } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
  return `claude:${uuid}`;
}
function fakeClaudeSpawn(t) {
  const writes = [], kills = [], modes = [];
  let args = [];
  const proc = new EventEmitter();
  proc.pid = 998001; proc.killed = false; proc.kill = () => true;
  proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
  // Like the real CLI, an interrupt is acknowledged with the interrupted turn's result, which retires the Stop's
  // fallback kill; the double never leaves that timer armed behind the test.
  proc.stdin = Object.assign(new EventEmitter(), { writable: true, end() {}, write: data => {
    writes.push(String(data));
    const flag = args.indexOf('--permission-mode');
    modes.push(flag === -1 ? undefined : args[flag + 1]);
    if (String(data).includes('"subtype":"interrupt"')) setImmediate(() => proc.stdout.emit('data', Buffer.from(JSON.stringify(
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: '' }) + '\n')));
    return true;
  } });
  const realSpawn = cp.spawn, realExec = cp.execFileSync;
  cp.spawn = (_binary, options) => { args = options; return proc; };
  cp.execFileSync = (binary, args, options) => {
    if (binary === 'where') return process.execPath + '\r\n';
    if (binary !== 'taskkill') return realExec(binary, args, options);
    if (Number(args[args.indexOf('/PID') + 1]) === proc.pid) { kills.push(proc.pid); return ''; }
    throw Error('test double refuses to terminate a process it did not create');
  };
  t.after(() => { cp.spawn = realSpawn; cp.execFileSync = realExec; });
  return { writes, kills, proc, permissionMode: index => modes[index], finish: () => proc.stdout.emit('data', Buffer.from(
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' }) + '\n')) };
}

const correctionMembership = new Set();
const twoScopeMembership = new Set();
const pilotCompany = 'scub111g';
const pilotGoal = 'bound-inventory';
const pilotWorker = 'codex:bound-inventory-worker';
const pilotSuper = 'codex:bound-inventory-owner';
const scopeData = { version: 1, goal: { title: 'Inventory', status: 'active', profile: 'normal',
  profileRevision: 1, createdAt: 1, updatedAt: 1 }, workers: {}, reviewCycles: [] };

function isolatedPilot(t, superMetadata = true) {
  const authority = new HubInterlockStore(path.join(dir, `pilot-${randomUUID()}.sqlite`));
  for (const [id, node] of [
    [pilotSuper, { role: 'super', nodeKey: 'super', workspace: dir }],
    [pilotWorker, { role: 'work', nodeKey: 'worker', team: pilotGoal, workspace: dir, parent: 'super' }],
  ]) {
    authority.recordFirst(id, 'plain');
    authority.beginTransition(id, 'adopt', id, pilotCompany);
    authority.resolveTransition(id, id, 'commit', { bindingGeneration: 1, ...(id !== pilotSuper || superMetadata ? { node } : {}) });
  }
  authority.setCompanyMode(pilotCompany, 'hub', 1);
  installHubInterlockForTest(new HubInterlock({ store: authority, hub: hubDouble, pilotCompany }));
  t.after(() => installHubInterlockForTest(interlock));
  return authority;
}

test('SP-S6 baseline: a bound goal keeps the pilot refusals and empty reads', async t => {
  isolatedPilot(t);
  const ws = await panel('bound-goal');
  const fields = { company: pilotCompany, goal: pilotGoal };
  for (const type of ['registerAgentSuper', 'updateAgentScope', 'reserveAgentTurn', 'linkAgents', 'requestRelay']) {
    const result = await request(ws, { type, ...fields, fresh: true }, 'agentGraph');
    assert.deepEqual(result.error, { code: 'hub_s3b_only', message: 'This pilot command requires S3b' });
  }
  for (const [type, key] of [['getIdleQueue', 'entries'], ['filterLegacyAgentGoals', 'goals'], ['listArchivedAgentScopes', 'archived']]) {
    const result = await request(ws, { type, ...fields, goals: [pilotGoal] }, 'agentGraph');
    assert.deepEqual([result.ok, result[key]], [true, []]);
  }
});

test('SP-S6 legacy goal registers, updates, reserves and writes the initial worker input', async t => {
  const parent = await panel('ordinary-pilot-company-parent');
  const runtime = await firstTurn(parent, 'Prepare receiving');
  await complete(runtime);
  isolatedPilot(t);
  const { agentGraphService } = require(path.join(out, 'backend/agentGraphRequests'));
  const graph = agentGraphService().store;
  const id = runtime.state.sessionId;
  const goal = 'ordinary-receiving', fields = { company: pilotCompany, goal };
  graph.putNodes([{ id, ...fields, role: 'orchestrator', providerId: 'codex', workspace: dir, title: 'Receiving', createdAt: 1, updatedAt: 1 }]);
  const registered = await request(parent, { ...fields, type: 'registerAgentSuper', agentToken: runtime.state.agentScopeToken }, 'agentGraph');
  assert.deepEqual([registered.ok, registered.sessionId], [true, id]);
  const agentToken = runtime.state.agentToken;
  const scoped = await request(parent, { ...fields, type: 'updateAgentScope', agentToken,
    data: { ...scopeData, orchestratorConfiguration: { sessionId: id } }, expectedRevision: 0 }, 'agentGraph');
  assert.equal(scoped.ok, true, JSON.stringify(scoped));
  const workerWs = await panel('ordinary-pilot-company-worker');
  const worker = { role: 'work', providerId: 'claude', model: '', effort: '', workspace: dir,
    title: 'Receiving', profile: 'normal', sessionId: null };
  const target = { ...fields, key: 'worker', worker, agentToken };
  const reserved = await request(workerWs, { ...target, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  const { selection } = await request(workerWs, { type: 'getSessionControl' }, 'sessionControl');
  if (selection.providerId !== 'claude' || selection.model !== '' || selection.effort !== '') {
    const configured = await request(workerWs, { type: 'configureSession', agentToken, providerId: 'claude', model: '', effort: '' }, 'sessionConfigured');
    assert.equal(configured.type, 'sessionConfigured', JSON.stringify(configured));
  }
  const linked = await request(workerWs, { ...target, type: 'linkAgents', child: null, parent: id, expectedRevision: scoped.scope.revision }, 'agentGraph');
  assert.equal(linked.pending, true, JSON.stringify(linked));
  const fake = fakeClaudeSpawn(t);
  const before = admits.length;
  send(workerWs, { type: 'send', agentToken, mode: 'edit', text: 'Count the receiving stock' });
  await until(() => fake.writes.length === 1, 'legacy worker input');
  const workerId = randomUUID();
  fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: workerId }) + '\n'));
  const registration = await reply(workerWs, f => f.type === 'agentRegistration', 'legacy worker registration');
  assert.equal(registration.ok, true);
  // This fixture checks the initial input, not the upstream report it would schedule.
  graph.unlink(id, registration.sessionId, 'delegates');
  fake.finish();
  await reply(workerWs, f => f.type === 'done', 'legacy worker completion');
  assert.equal(fake.writes.length, 1);
  assert.equal(admits.length, before);
});

test('SP-S6 pilot sessions remain fenced from an unrelated goal and from other callers', async t => {
  const parent = await panel('unrelated-pilot-company-goal');
  const runtime = await firstTurn(parent, 'Prepare inventory');
  await complete(runtime);
  const actor = await panel('pilot-identity');
  const pilot = await firstTurn(actor, 'Prepare pilot inventory');
  await complete(pilot);
  const authority = isolatedPilot(t);
  authority.recordFirst(pilot.state.sessionId, 'plain');
  authority.beginTransition(pilot.state.sessionId, 'adopt', 'pilot-caller', pilotCompany);
  authority.resolveTransition(pilot.state.sessionId, 'pilot-caller', 'commit', { bindingGeneration: 1 });
  const fields = { company: pilotCompany, goal: 'unrelated' };
  const commands = [
    { type: 'linkAgents', parent: runtime.state.sessionId, child: pilotWorker, kind: 'delegates' },
    { type: 'requestRelay', sessionId: pilotWorker, agentToken: runtime.state.agentToken },
    { type: 'reserveAgentTurn', sessionId: pilotWorker, key: 'worker', fresh: false },
    { type: 'updateAgentScope', agentToken: pilot.state.agentToken, data: scopeData, expectedRevision: 0 },
    { type: 'registerAgentSuper', agentToken: pilot.state.agentScopeToken },
  ];
  for (const command of commands) {
    const result = await request(parent, { ...fields, ...command }, 'agentGraph');
    assert.equal(result.error?.code, 'hub_s3b_only', JSON.stringify(result));
  }
  const result = await request(actor, { ...fields, type: 'updateAgentScope', data: scopeData, expectedRevision: 0 }, 'agentGraph');
  assert.equal(result.error?.code, 'hub_s3b_only');
});

test('SP-S6 scoped reads expose legacy goals and archives and fail closed on unreadable bindings', async t => {
  const authority = isolatedPilot(t);
  const ws = await panel('pilot-scoped-reads');
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
  for (const goal of [pilotGoal, 'archived-receiving']) {
    graph.updateScope(pilotCompany, goal, scopeData, 0);
    graph.archiveScope(pilotCompany, goal, () => null);
  }
  const legacy = await request(ws, { type: 'filterLegacyAgentGoals', company: pilotCompany, goals: [pilotGoal, 'receiving'] }, 'agentGraph');
  assert.deepEqual(legacy.goals, ['receiving']);
  const archived = await request(ws, { type: 'listArchivedAgentScopes', company: pilotCompany }, 'agentGraph');
  assert.deepEqual(archived.archived.map(scope => scope.goal), ['archived-receiving']);
  t.mock.method(authority, 'companyBindings', () => { throw Error('Fixture store unreadable'); });
  const refused = await request(ws, { type: 'updateAgentScope', company: pilotCompany, goal: 'receiving', data: scopeData, expectedRevision: 0 }, 'agentGraph');
  assert.equal(refused.error?.code, 'hub_identity_unavailable');
  assert.equal(graph.readScope(pilotCompany, 'receiving'), undefined);
});

// SP-S7.1a: in a pilot company an ordinary super registers in its own slot. The company slot, the one table the Hub
// reads for supers, keeps the pilot super; the schema version does not change.
function registrationRows(file) {
  const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
  try {
    const rows = table => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
      ? db.prepare(`SELECT company, sessionId FROM ${table} ORDER BY company`).all().map(row => ({ ...row })) : [];
    return { pilot: rows('graph_super_registration'), ordinary: rows('graph_super_registration_ordinary'),
      schema: db.prepare('SELECT schema_version FROM graph_meta').get().schema_version };
  } finally { db.close(); }
}
async function ordinaryRegistration(t, label, metadata = true) {
  const parent = await panel(label);
  const runtime = await firstTurn(parent, 'Prepare receiving');
  await complete(runtime);
  const authority = isolatedPilot(t, metadata);
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { handleAgentCommand } = require(path.join(out, 'backend/agentCommands'));
  const file = path.join(dir, `${label}-${metadata}.sqlite`);
  const graph = new AgentGraph(file);
  const id = runtime.state.sessionId;
  graph.putNodes([pilotSuper, id].map(sessionId => ({ id: sessionId, company: pilotCompany, providerId: 'codex',
    workspace: dir, role: 'orchestrator', goal: 'inventory', title: 'Inventory', createdAt: 1, updatedAt: 1 })));
  graph.registerSuper(pilotCompany, pilotSuper, 'codex', dir);
  const before = registrationRows(file);
  const frames = [];
  const ws = { readyState: 1, send: raw => frames.push(JSON.parse(raw)) };
  await handleAgentCommand(ws, { getClientState: () => runtime.state }, { type: 'registerAgentSuper',
    requestId: 'ordinary-super', company: pilotCompany, goal: 'receiving', agentToken: runtime.state.agentScopeToken }, graph, () => {});
  assert.deepEqual([frames[0].ok, frames[0].sessionId], [true, id], JSON.stringify(frames[0]));
  const caller = { id, providerId: 'codex', workspace: runtime.state.workspaceDir };
  return { authority, graph, file, id, runtime, before, caller, handleAgentCommand };
}

for (const metadata of [true, false]) test(`SP-S7.1a an ordinary registration takes its own slot and never replaces the pilot super (node metadata ${metadata})`, {
  skip: !process.env.HUB_S3A_BUILD_DIR && 'Set HUB_S3A_BUILD_DIR to a verified S3a Hub build',
}, async t => {
  const { graph, file, id, before } = await ordinaryRegistration(t, 'ordinary-super-slot', metadata);
  const after = registrationRows(file);
  assert.deepEqual(before.pilot, [{ company: pilotCompany, sessionId: pilotSuper }]);
  assert.deepEqual(after.pilot, before.pilot);
  assert.deepEqual(after.ordinary, [{ company: pilotCompany, sessionId: id }]);
  assert.equal(after.schema, before.schema);
  // The Hub's own reader still sees exactly one super for the company: the pilot super.
  const { readArgusGraph } = require(path.join(process.env.HUB_S3A_BUILD_DIR, 'argus-graph.js'));
  assert.deepEqual([...readArgusGraph(file).supers], [[pilotCompany, pilotSuper]]);
  assert.deepEqual([graph.isRegisteredSuper(pilotSuper), graph.isRegisteredSuper(id)], [true, true]);
  assert.equal(graph.snapshot().nodes.find(node => node.id === pilotSuper).role, 'super');
});

test('SP-S7.1a an ordinary super launches an ordinary goal and never a pilot goal', async t => {
  const { authority, graph, runtime, caller, handleAgentCommand } = await ordinaryRegistration(t, 'ordinary-super-launch');
  graph.updateScope(pilotCompany, 'receiving', scopeData, 0);
  const frames = [];
  const ws = { readyState: 1, send: raw => frames.push(JSON.parse(raw)) };
  let moves = 0;
  const channel = { getClientState: () => runtime.state, moveToNewSession: () => { moves++; throw Error('synthetic_new_entry_boundary'); } };
  const worker = { role: 'orchestrator', providerId: 'codex', workspace: dir, title: 'Receiving', profile: 'normal', model: '', effort: '', sessionId: null };
  await handleAgentCommand(ws, channel, { type: 'reserveAgentTurn', requestId: 'launch', company: pilotCompany, goal: 'receiving',
    key: 'task', fresh: true, worker, agentToken: runtime.state.agentToken, scopeToken: runtime.state.agentScopeToken }, graph, () => {});
  assert.deepEqual([moves, frames.at(-1).error?.code], [1, 'synthetic_new_entry_boundary'], 'the launch check passed');
  // A pilot goal is refused inside the launch check itself, so a goal bound after the command gate is still refused.
  const { pilotScope } = require(path.join(out, 'backend/hubInterlock'));
  const pilotGoalOf = pilotScope(authority, pilotCompany).goal;
  graph.updateScope(pilotCompany, pilotGoal, scopeData, 0);
  assert.throws(() => graph.requireTaskLaunch(pilotCompany, pilotGoal, caller, undefined, pilotGoalOf), /hub_s3b_only/);
  const revision = graph.snapshot().storeRevision;
  const child = { id: 'codex:pilot-goal-task', company: pilotCompany, goal: pilotGoal, providerId: 'codex', workspace: dir,
    role: 'orchestrator', title: 'Task', createdAt: 1, updatedAt: 1 };
  assert.throws(() => graph.bindTaskOrchestrator(pilotCompany, pilotGoal, 'task', caller, child, worker,
    graph.readScope(pilotCompany, pilotGoal).revision, pilotGoalOf), /hub_s3b_only/);
  assert.equal(graph.snapshot().storeRevision, revision);
  // Without a pilot reading an ordinary super launches nothing; with it the ordinary goal passes.
  assert.throws(() => graph.requireTaskLaunch(pilotCompany, 'receiving', caller), /hub_s3b_only/);
  assert.doesNotThrow(() => graph.requireTaskLaunch(pilotCompany, 'receiving', caller, undefined, pilotGoalOf));
});

test('SP-S7.1a an old binary sees no ordinary super; replacement and removal keep the pilot slot', {
  skip: !process.env.ARGUS_OLD_INTERLOCK_OUT && 'Set ARGUS_OLD_INTERLOCK_OUT to the 1bbb427 build',
}, async t => {
  // Set but missing (a fresh worktree has no private build): say so, rather than fail inside a child process.
  assert.ok(fs.existsSync(path.join(process.env.ARGUS_OLD_INTERLOCK_OUT, 'backend/hubInterlockStore.js')),
    `ARGUS_OLD_INTERLOCK_OUT must be the out directory of a private 1bbb427 build; backend/hubInterlockStore.js is missing under ${process.env.ARGUS_OLD_INTERLOCK_OUT}`);
  const { graph, file, id, caller } = await ordinaryRegistration(t, 'ordinary-super-lifecycle');
  graph.updateScope(pilotCompany, 'receiving', scopeData, 0);
  // A binary that predates the ordinary slot treats the ordinary super as unregistered: fail closed.
  const { AgentGraph: OldGraph } = require(path.join(process.env.ARGUS_OLD_INTERLOCK_OUT, 'backend/agentGraph'));
  const old = new OldGraph(file);
  assert.deepEqual([old.isRegisteredSuper(id), old.isRegisteredSuper(pilotSuper)], [false, true]);
  assert.throws(() => old.requireTaskLaunch(pilotCompany, 'receiving', caller), /graph_task_super_required/);
  // A second ordinary candidate replaces the first by today's rules; the pilot super stays put even when it asks.
  const second = 'codex:ordinary-second';
  graph.putNodes([{ id: second, company: pilotCompany, providerId: 'codex', workspace: dir, role: 'orchestrator',
    goal: 'inventory', title: 'Inventory', createdAt: 1, updatedAt: 1 }]);
  graph.registerSuper(pilotCompany, second, 'codex', dir, undefined, () => true);
  graph.registerSuper(pilotCompany, pilotSuper, 'codex', dir, undefined, () => true);
  assert.deepEqual(registrationRows(file).pilot, [{ company: pilotCompany, sessionId: pilotSuper }]);
  assert.deepEqual(registrationRows(file).ordinary, [{ company: pilotCompany, sessionId: second }]);
  assert.deepEqual(graph.snapshot().nodes.filter(node => [id, second, pilotSuper].includes(node.id)).map(node => [node.id, node.role]).sort(),
    [[pilotSuper, 'super'], [second, 'orchestrator'], [id, 'orchestrator']].sort());
  graph.removeNode(second);
  assert.deepEqual(registrationRows(file).ordinary, []);
  assert.equal(graph.isRegisteredSuper(second), false);
  assert.deepEqual(registrationRows(file).pilot, [{ company: pilotCompany, sessionId: pilotSuper }]);
});

// SP-S7.1a correction 1: the slot choice in every cell where its answer differs from e056092 or a neighbor. One
// standalone registration through the real handler; the graph, the company and the authority state vary per row.
async function slotRegistration(t, label, { mode, holder, company = pilotCompany, goal = 'inventory', prepare } = {}) {
  const ws = await panel(label);
  const runtime = await firstTurn(ws, 'Prepare receiving');
  await complete(runtime);
  const authority = isolatedPilot(t);
  if (mode) authority.setCompanyMode(pilotCompany, mode, 2);
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { handleAgentCommand } = require(path.join(out, 'backend/agentCommands'));
  const file = path.join(dir, `${label}-${randomUUID()}.sqlite`);
  const graph = new AgentGraph(file);
  const id = runtime.state.sessionId;
  graph.putNodes([id, ...(holder ? [holder] : [])].map(sessionId => ({ id: sessionId, company, providerId: 'codex', workspace: dir,
    role: 'orchestrator', goal: sessionId === id ? goal : 'inventory', title: 'Inventory', createdAt: 1, updatedAt: 1 })));
  if (holder) graph.registerSuper(company, holder, 'codex', dir);
  prepare?.(authority, id);
  const before = registrationRows(file), revision = graph.snapshot().storeRevision;
  const frames = [];
  await handleAgentCommand({ readyState: 1, send: raw => frames.push(JSON.parse(raw)) }, { getClientState: () => runtime.state },
    { type: 'registerAgentSuper', requestId: label, company, agentToken: runtime.state.agentScopeToken }, graph, () => {});
  return { id, graph, file, before, revision, rows: registrationRows(file), reply: frames[0].ok ? 'ok' : frames[0].error?.code };
}
const hubSupers = file => [...require(path.join(process.env.HUB_S3A_BUILD_DIR, 'argus-graph.js')).readArgusGraph(file).supers];
const hubReader = { skip: !process.env.HUB_S3A_BUILD_DIR && 'Set HUB_S3A_BUILD_DIR to a verified S3a Hub build' };

test('SP-S7.1a a coordinator the pilot is importing cannot take the ordinary slot', hubReader, async t => {
  // A pending import before its binding row exists: pilotScope().session misses it, the candidate check does not.
  for (const mode of ['frozen', 'hub']) {
    const { reply, before, rows, file } = await slotRegistration(t, `ordinary-pending-import-${mode}`, { mode: mode === 'hub' ? undefined : mode,
      holder: pilotSuper, prepare: (authority, id) => {
        authority.recordFirst(id, 'plain');
        authority.beginTransition(id, 'import', `ordinary-pending-import-${mode}`, pilotCompany);
        assert.equal(authority.identity(id).state, 'pending');
        assert.equal(authority.companyBindings(pilotCompany).some(binding => binding.identityKey === id), false);
      } });
    assert.deepEqual({ reply, rows, hub: hubSupers(file) }, { reply: 'hub_s3b_only', rows: before, hub: [[pilotCompany, pilotSuper]] }, mode);
  }
});

// Every candidate state between a pending identity and a bound one, against an empty company slot in hub and frozen
// mode, where no incumbent refusal can hide a candidate routed to the company slot.
const launchBound = (authority, id) => {
  const launch = randomUUID();
  authority.beginTransition(`launch:${launch}`, 'launch', launch, pilotCompany);
  authority.bindLaunchSession(`launch:${launch}`, id);
  return launch;
};
const launchAborted = (authority, id) => { const launch = launchBound(authority, id); authority.resolveTransition(`launch:${launch}`, launch, 'abort'); };
const managedElsewhere = (authority, id) => {
  const adopt = `adopt-${randomUUID()}`;
  authority.recordFirst(id, 'plain');
  authority.beginTransition(id, 'adopt', adopt, 'inventory');
  authority.resolveTransition(id, adopt, 'commit', { bindingGeneration: 1,
    node: { role: 'work', nodeKey: `node-${randomUUID().slice(0, 8)}`, workspace: dir, team: 'stock' } });
};
const protectedCandidates = {
  'pending import': (authority, id) => { authority.recordFirst(id, 'plain'); authority.beginTransition(id, 'import', `import-${randomUUID()}`, pilotCompany); },
  'pending adopt (transition)': (authority, id) => { authority.recordFirst(id, 'plain'); authority.beginTransition(id, 'adopt', `adopt-${randomUUID()}`, pilotCompany); },
  'launch bound, pending': (authority, id) => { launchBound(authority, id); },
  'launch quarantined (hidden)': (authority, id) => { authority.quarantineLaunchSession(`launch:${randomUUID()}`, id); },
  'launch committed, then released (launch ID)': (authority, id) => {
    const launch = launchBound(authority, id), release = `release-${randomUUID()}`;
    authority.resolveTransition(`launch:${launch}`, launch, 'commit', { bindingGeneration: 1 });
    authority.beginTransition(id, 'release', release, pilotCompany);
    authority.resolveTransition(id, release, 'commit');
  },
  'launch aborted, owner revealed (launch ID)': (authority, id) => { launchAborted(authority, id); authority.ownerRevealLaunch(id, authority.identity(id).version); },
  'managed in another company (binding generation)': managedElsewhere,
  'pending release in another company (managed prior state)': (authority, id) => {
    managedElsewhere(authority, id);
    authority.beginTransition(id, 'release', `release-${randomUUID()}`, 'inventory');
  },
  // The fence A8-a leaves after an import an older build began from unknown (written as e2e/hub-ordinary.test.cjs does).
  'retained fence (unknown prior state)': (authority, id) => {
    authority.recordFirst(id, 'unknown');
    const db = new (require('node:sqlite').DatabaseSync)(authority.file);
    try { db.prepare("UPDATE hub_identity SET state='unknown', prior_state='unknown' WHERE key=?").run(id); } finally { db.close(); }
    assert.deepEqual([authority.identity(id).state, authority.identity(id).priorState], ['unknown', 'unknown']);
  },
};
for (const [state, prepare] of Object.entries(protectedCandidates)) test(`SP-S7.1a a candidate not disjoint from the pilot takes neither slot: ${state}`, hubReader, async t => {
  for (const mode of ['hub', 'frozen']) {
    const { id, graph, file, before, rows, reply } = await slotRegistration(t, `protected-${mode}`, { mode: mode === 'hub' ? undefined : mode, prepare });
    assert.deepEqual([reply, rows, hubSupers(file), graph.snapshot().nodes.find(node => node.id === id).role],
      ['hub_s3b_only', before, [], 'orchestrator'], `${state}, ${mode}`);
  }
});

// A failed identity read inside the registration write refuses and writes nothing. The command gate reads the
// candidate's identity once; the write reads it twice (pilot.session, then the record).
for (const failAt of [2, 3]) test(`SP-S7.1a a failed identity read inside the registration write refuses (read ${failAt})`, async t => {
  let reads = 0;
  const { before, rows, reply } = await slotRegistration(t, `ordinary-readfail-${failAt}`, { prepare: (authority, id) => {
    const original = authority.identity.bind(authority);
    t.mock.method(authority, 'identity', key => { if (key === id && ++reads === failAt) throw Error('fixture identity read failure'); return original(key); });
  } });
  assert.deepEqual([reply, rows, reads], ['hub_identity_unavailable', before, failAt]);
});

// Call 1 of each read is the command gate's; the later calls are made inside the registration write.
for (const [method, failAt] of [['companyMode', 2], ['companyMode', 3], ['companyBindings', 2]]) {
  test(`SP-S7.1a a failed ${method} read inside the registration write refuses (call ${failAt})`, async t => {
    let calls = 0;
    const { before, rows, reply } = await slotRegistration(t, `ordinary-${method}-${failAt}`, { prepare: authority => {
      const original = authority[method].bind(authority);
      t.mock.method(authority, method, (...args) => { if (++calls === failAt) throw Error('fixture store read failure'); return original(...args); });
    } });
    assert.deepEqual([reply, rows, calls], ['hub_identity_unavailable', before, failAt]);
  });
}

test('SP-S7.1a the pilot scope is read again inside the registration write', async t => {
  // A team binding for the candidate's goal lands between the command gate and the registration's write.
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { before, rows, reply } = await slotRegistration(t, 'ordinary-late-team', { prepare: authority => {
    const original = AgentGraph.prototype.registerSuper;
    AgentGraph.prototype.registerSuper = function (...args) {
      const worker = 'codex:ordinary-late-worker', adopt = `adopt-${randomUUID()}`;
      authority.recordFirst(worker, 'plain');
      authority.beginTransition(worker, 'adopt', adopt, pilotCompany);
      authority.resolveTransition(worker, adopt, 'commit', { bindingGeneration: 1,
        node: { role: 'work', nodeKey: 'ordinary-late', team: 'inventory', workspace: dir, parent: 'super' } });
      return original.apply(this, args);
    };
    t.after(() => { AgentGraph.prototype.registerSuper = original; });
  } });
  assert.deepEqual([reply, rows], ['hub_s3b_only', before]);
});

test('SP-S7.1a a coordinator whose own goal is a pilot goal never takes the ordinary slot', hubReader, async t => {
  const { file, before, rows, reply } = await slotRegistration(t, 'ordinary-pilot-goal', { goal: pilotGoal });
  assert.deepEqual([reply, rows, hubSupers(file)], ['hub_s3b_only', before, []]);
});

test('SP-S7.1a in hub mode a registration never takes an empty company slot', hubReader, async t => {
  const { id, graph, file, rows, reply } = await slotRegistration(t, 'ordinary-empty-slot');
  assert.deepEqual([reply, rows.pilot, rows.ordinary, hubSupers(file), graph.superTargets().size],
    ['ok', [], [{ company: pilotCompany, sessionId: id }], [], 0]);
});

test('SP-S7.1a in frozen mode a registration is refused and the company slot keeps a holder that is not imported yet', hubReader, async t => {
  // Q1 (b), until a staged-import check exists: an ordinary-only super registers only in hub mode or legacy.
  const holder = 'codex:frozen-slot-holder';
  const { file, before, rows, reply } = await slotRegistration(t, 'ordinary-frozen-slot', { mode: 'frozen', holder });
  assert.deepEqual([reply, rows, hubSupers(file)], ['hub_s3b_only', before, [[pilotCompany, holder]]]);
});

test('SP-S7.1a another company registers in the company slot while the pilot runs', async t => {
  const { id, rows, reply } = await slotRegistration(t, 'ordinary-other-company', { company: 'inventory' });
  assert.deepEqual([reply, rows.pilot, rows.ordinary], ['ok', [{ company: 'inventory', sessionId: id }], []]);
});

const pilotSuperNode = () => ({ id: pilotSuper, company: pilotCompany, role: 'orchestrator', providerId: 'codex', workspace: dir,
  goal: 'inventory', title: 'Inventory', createdAt: 1, updatedAt: 1 });
function serviceGraphWithPilotSuper() {
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
  if (!graph.snapshot().nodes.some(node => node.id === pilotSuper)) graph.putNodes([pilotSuperNode()]);
  graph.registerSuper(pilotCompany, pilotSuper, 'codex', dir);
  return graph;
}

test('SP-S7.1a an ordinary registration keeps the session a coordinator of its own scopes', async t => {
  const parent = await panel('ordinary-keeps-role');
  const runtime = await firstTurn(parent, 'Prepare receiving');
  await complete(runtime);
  isolatedPilot(t);
  const graph = serviceGraphWithPilotSuper();
  const id = runtime.state.sessionId, token = runtime.state.agentScopeToken, goal = 'ordinary-keeps-role';
  const workerId = 'codex:ordinary-keeps-role-worker';
  graph.putNodes([{ id, company: pilotCompany, goal, role: 'orchestrator', providerId: 'codex', workspace: dir, title: 'Coordinator', createdAt: 1, updatedAt: 1 },
    { id: workerId, company: pilotCompany, goal, role: 'work', providerId: 'codex', workspace: dir, title: 'Worker', createdAt: 1, updatedAt: 1 }]);
  graph.updateScope(pilotCompany, goal, { ...scopeData, orchestratorConfiguration: { sessionId: id },
    workers: { worker: { role: 'work', providerId: 'codex', model: '', effort: '', workspace: dir, title: 'Worker', profile: 'normal', sessionId: workerId } } }, 0);
  graph.link(id, workerId, 'delegates');
  t.after(() => graph.unlink(id, workerId, 'delegates'));
  const scopeOf = async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/agent/scope`, { headers: { Authorization: `Bearer ${token}` } });
    const body = await response.json();
    return [response.status, body.status, body.role, body.goal];
  };
  const lifecycle = async type => { const result = await request(parent, { type, company: pilotCompany, goal, agentToken: token }, 'agentGraph'); return result.ok ? 'ok' : result.error?.code; };
  const view = async () => ({ scope: await scopeOf(), archive: await lifecycle('archiveAgentScope'), unarchive: await lifecycle('unarchiveAgentScope'),
    role: graph.snapshot().nodes.find(node => node.id === id).role, projected: graph.snapshot({ projectSuper: true }).nodes.find(node => node.id === id).role });
  const coordinator = { scope: [200, 'verified', 'orchestrator', goal], archive: 'ok', unarchive: 'ok', role: 'orchestrator', projected: 'orchestrator' };
  assert.deepEqual(await view(), coordinator);
  const registered = await request(parent, { type: 'registerAgentSuper', company: pilotCompany, agentToken: token }, 'agentGraph');
  assert.equal(registered.ok, true, JSON.stringify(registered));
  assert.equal(registrationRows(graph.file).ordinary.some(row => row.sessionId === id), true);
  const visible = await request(parent, { type: 'getAgentGraph', company: pilotCompany, goal }, 'agentGraph');
  assert.deepEqual(visible.snapshot.nodes.map(node => [node.id, node.role, node.ordinarySuper]), [[id, 'super', true]]);
  assert.deepEqual(await view(), { ...coordinator, projected: 'super' });
});

async function ordinarySuperOnServer(t, label) {
  const parent = await panel(`${label}-parent`);
  const runtime = await firstTurn(parent, 'Prepare receiving');
  await complete(runtime);
  const authority = isolatedPilot(t);
  const graph = serviceGraphWithPilotSuper();
  const id = runtime.state.sessionId;
  graph.putNodes([{ id, company: pilotCompany, goal: `${label}-coordination`, role: 'orchestrator', providerId: 'codex', workspace: dir,
    title: 'Coordination', createdAt: 1, updatedAt: 1 }]);
  const registered = await request(parent, { type: 'registerAgentSuper', company: pilotCompany, agentToken: runtime.state.agentScopeToken }, 'agentGraph');
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const rows = registrationRows(graph.file);
  assert.deepEqual([rows.pilot.map(row => row.sessionId), rows.ordinary.map(row => row.sessionId)], [[pilotSuper], [id]]);
  return { authority, runtime, graph, id };
}
// Reserve, link, first input, native ID and graph binding of a Claude task orchestrator under the ordinary super `id`.
// Answers the reservation's refusal code, or 'ok' once the task is bound.
async function launchTask(t, label, runtime, graph, id, goal) {
  const fields = { company: pilotCompany, goal };
  const taskWs = await panel(label);
  const worker = { role: 'orchestrator', providerId: 'claude', model: '', effort: '', workspace: dir, title: 'Task', profile: 'normal', sessionId: null };
  const credentials = { agentToken: runtime.state.agentToken, scopeToken: runtime.state.agentScopeToken };
  const reserved = await request(taskWs, { ...fields, key: 'task', worker, ...credentials, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
  if (!reserved.ok) return reserved.error?.code;
  const { selection } = await request(taskWs, { type: 'getSessionControl' }, 'sessionControl');
  if (selection.providerId !== 'claude' || selection.model !== '' || selection.effort !== '') {
    const configured = await request(taskWs, { type: 'configureSession', ...credentials, providerId: 'claude', model: '', effort: '' }, 'sessionConfigured');
    assert.equal(configured.type, 'sessionConfigured', JSON.stringify(configured));
  }
  const linked = await request(taskWs, { ...fields, key: 'task', worker, ...credentials, type: 'linkAgents', child: null, parent: id,
    expectedRevision: graph.readScope(pilotCompany, goal).revision }, 'agentGraph');
  assert.equal(linked.pending, true, JSON.stringify(linked));
  const fake = fakeClaudeSpawn(t);
  send(taskWs, { type: 'send', agentToken: runtime.state.agentToken, mode: 'edit', text: 'Plan the receiving task' });
  await until(() => fake.writes.length === 1, 'task input');
  fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
  const registration = await reply(taskWs, f => f.type === 'agentRegistration', 'task registration');
  assert.equal(registration.ok, true, JSON.stringify(registration));
  const snapshot = graph.snapshot();
  assert.deepEqual([graph.readScope(pilotCompany, goal).data.workers.task?.sessionId,
    snapshot.edges.some(edge => edge.from === id && edge.to === registration.sessionId && edge.kind === 'delegates'),
    snapshot.nodes.find(node => node.id === registration.sessionId)?.role], [registration.sessionId, true, 'orchestrator']);
  graph.unlink(id, registration.sessionId, 'delegates');
  fake.finish();
  await reply(taskWs, f => f.type === 'done', 'task completion');
  return 'ok';
}

test('SP-S7.1a an ordinary super launches a task orchestrator into an ordinary goal through the server', async t => {
  const { runtime, graph, id } = await ordinarySuperOnServer(t, 'ordinary-launch');
  graph.updateScope(pilotCompany, 'ordinary-launch-task', scopeData, 0);
  assert.equal(await launchTask(t, 'ordinary-launch-task', runtime, graph, id, 'ordinary-launch-task'), 'ok');
});

test('SP-S7.1a an ordinary-only super launches no task orchestrator while frozen and launches again after the thaw', async t => {
  // Q1 (b), until a staged-import check exists: an ordinary-only task launch needs a positive hub-mode read.
  const { authority, runtime, graph, id } = await ordinarySuperOnServer(t, 'ordinary-freeze');
  const goal = 'ordinary-freeze-task';
  graph.updateScope(pilotCompany, goal, scopeData, 0);
  authority.setCompanyMode(pilotCompany, 'frozen', 2);
  const before = graph.snapshot();
  assert.equal(await launchTask(t, 'ordinary-freeze-frozen', runtime, graph, id, goal), 'hub_s3b_only');
  const after = graph.snapshot();
  assert.deepEqual([after.storeRevision, after.nodes.length, after.edges.length, graph.readScope(pilotCompany, goal).data.workers],
    [before.storeRevision, before.nodes.length, before.edges.length, {}]);
  authority.setCompanyMode(pilotCompany, 'hub', 3);
  assert.equal(await launchTask(t, 'ordinary-freeze-thawed', runtime, graph, id, goal), 'ok');
});

test('SP-S7.1a an ordinary-only super launches no task orchestrator in legacy', async t => {
  // The ordinary row stays as Q4 (a)'s standing slot; a launch from it is refused before anything is reserved.
  const { authority, runtime, graph, id } = await ordinarySuperOnServer(t, 'ordinary-legacy');
  const goal = 'ordinary-legacy-task';
  graph.updateScope(pilotCompany, goal, scopeData, 0);
  authority.setCompanyMode(pilotCompany, 'legacy', 2);
  const before = JSON.stringify(graph.snapshot());
  assert.equal(await launchTask(t, 'ordinary-legacy-task', runtime, graph, id, goal), 'hub_s3b_only');
  assert.equal(JSON.stringify(graph.snapshot()), before);
  assert.deepEqual(registrationRows(graph.file).ordinary.map(row => row.sessionId), [id]);
});

// One launch, stepwise, with the pilot company frozen just before the link, the first input or the bind. Each stage
// must refuse with nothing written and no native write, then the thaw restores the launch.
async function stagedLaunch(t, label, { authority, runtime, graph, id }, goal, { at, tokenless = false }) {
  const freeze = () => authority.setCompanyMode(pilotCompany, 'frozen', 2);
  const thaw = () => authority.setCompanyMode(pilotCompany, 'hub', 3);
  const state = () => JSON.stringify([graph.snapshot(), registrationRows(graph.file)]);
  const fields = { company: pilotCompany, goal }, seen = {};
  const taskWs = await panel(label);
  const worker = { role: 'orchestrator', providerId: 'claude', model: '', effort: '', workspace: dir, title: 'Task', profile: 'normal', sessionId: null };
  const credentials = { agentToken: runtime.state.agentToken, scopeToken: runtime.state.agentScopeToken };
  const reserved = await request(taskWs, { ...fields, key: 'task', worker, ...credentials, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  const { selection } = await request(taskWs, { type: 'getSessionControl' }, 'sessionControl');
  if (selection.providerId !== 'claude' || selection.model !== '' || selection.effort !== '') {
    const configured = await request(taskWs, { type: 'configureSession', ...credentials, providerId: 'claude', model: '', effort: '' }, 'sessionConfigured');
    assert.equal(configured.type, 'sessionConfigured', JSON.stringify(configured));
  }
  const link = () => request(taskWs, { ...fields, key: 'task', worker, ...credentials, type: 'linkAgents', child: null, parent: id,
    expectedRevision: graph.readScope(pilotCompany, goal).revision }, 'agentGraph');
  if (at === 'link') {
    freeze();
    const before = state(), linked = await link();
    Object.assign(seen, { frozen: linked.pending ? 'pending' : linked.error?.code, unchanged: state() === before });
    thaw();
    if (linked.pending) return seen;
  }
  const linked = await link();
  assert.equal(linked.pending, true, JSON.stringify(linked));
  const fake = fakeClaudeSpawn(t);
  const input = async () => {
    const writes = fake.writes.length, mark = taskWs.seen.length;
    send(taskWs, { type: 'send', ...(tokenless ? {} : { agentToken: runtime.state.agentToken }), mode: 'edit', text: 'Plan the receiving task' });
    await until(() => fake.writes.length > writes || taskWs.seen.slice(mark).some(f => f.type === 'providerNotice'), 'input answer');
    await settle();
    const notice = taskWs.seen.slice(mark).find(f => f.type === 'providerNotice');
    return fake.writes.length > writes ? 'written' : `refused:${notice?.code}`;
  };
  if (at === 'input') {
    freeze();
    const before = state(), answer = await input();
    Object.assign(seen, { frozen: answer, frozenWrites: fake.writes.length, unchanged: state() === before });
    thaw();
    if (answer === 'written') { fake.finish(); return seen; }
  }
  seen.input = await input();
  seen.writes = fake.writes.length;
  let before;
  if (at === 'bind') { freeze(); before = state(); }
  fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
  const registration = await reply(taskWs, f => f.type === 'agentRegistration', 'task registration');
  if (at === 'bind') {
    await settle();
    Object.assign(seen, { frozen: registration.ok ? 'ok' : registration.error?.code, unchanged: state() === before, kills: fake.kills.length });
    thaw();
    if (registration.ok) graph.unlink(id, registration.sessionId, 'delegates');
    return seen;
  }
  seen.registration = registration.ok ? 'ok' : registration.error?.code;
  const snapshot = graph.snapshot();
  seen.bound = [graph.readScope(pilotCompany, goal).data.workers.task?.sessionId === registration.sessionId,
    snapshot.edges.some(edge => edge.from === id && edge.to === registration.sessionId && edge.kind === 'delegates'),
    snapshot.nodes.find(node => node.id === registration.sessionId)?.role];
  if (registration.ok) graph.unlink(id, registration.sessionId, 'delegates');
  fake.finish();
  await reply(taskWs, f => f.type === 'done', 'task completion');
  return seen;
}
const launched = { input: 'written', writes: 1, registration: 'ok', bound: [true, true, 'orchestrator'] };

test('SP-S7.1a a freeze before the link refuses the link of an ordinary-only task launch', async t => {
  const owner = await ordinarySuperOnServer(t, 'ordinary-stage-link');
  owner.graph.updateScope(pilotCompany, 'ordinary-stage-link-task', scopeData, 0);
  assert.deepEqual(await stagedLaunch(t, 'ordinary-stage-link-task', owner, 'ordinary-stage-link-task', { at: 'link' }),
    { frozen: 'hub_s3b_only', unchanged: true, ...launched });
});

for (const tokenless of [false, true]) test(`SP-S7.1a a freeze before the first input refuses it with no native write (${tokenless ? 'local panel' : 'agent token'})`, async t => {
  const label = `ordinary-stage-input-${tokenless ? 'panel' : 'token'}`;
  const owner = await ordinarySuperOnServer(t, label);
  owner.graph.updateScope(pilotCompany, `${label}-task`, scopeData, 0);
  assert.deepEqual(await stagedLaunch(t, `${label}-task`, owner, `${label}-task`, { at: 'input', tokenless }),
    { frozen: 'refused:agent_forbidden', frozenWrites: 0, unchanged: true, ...launched });
});

test('SP-S7.1a a freeze before the bind refuses the binding and stops the child', async t => {
  const owner = await ordinarySuperOnServer(t, 'ordinary-stage-bind');
  const goal = 'ordinary-stage-bind-task';
  owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
  assert.deepEqual(await stagedLaunch(t, goal, owner, goal, { at: 'bind' }),
    { input: 'written', writes: 1, frozen: 'graph_assignment_failed', unchanged: true, kills: 1 });
  assert.equal(await launchTask(t, 'ordinary-stage-bind-again', owner.runtime, owner.graph, owner.id, goal), 'ok');
});

// A task launch ends its launch check once the child has its native session ID: the bind checks the same authority in
// its own write, and later inputs reach the running child. Owners in the company slot, with the interlock active.
async function companySuperOnServer(t, label, company, mode) {
  const parent = await panel(`${label}-parent`);
  const runtime = await firstTurn(parent, 'Prepare receiving');
  await complete(runtime);
  const authority = isolatedPilot(t);
  if (mode) authority.setCompanyMode(pilotCompany, mode, 2);
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
  const id = runtime.state.sessionId;
  graph.putNodes([{ id, company, goal: `${label}-coordination`, role: 'orchestrator', providerId: 'codex', workspace: dir,
    title: 'Coordination', createdAt: 1, updatedAt: 1 }]);
  const registered = await request(parent, { type: 'registerAgentSuper', company, agentToken: runtime.state.agentScopeToken }, 'agentGraph');
  assert.equal(registered.ok, true, JSON.stringify(registered));
  // Leave no company slot row behind for the rows that count them.
  t.after(() => { const db = new (require('node:sqlite').DatabaseSync)(graph.file); try { db.prepare('DELETE FROM graph_super_registration WHERE sessionId=?').run(id); } finally { db.close(); } });
  const rows = registrationRows(graph.file);
  assert.deepEqual([rows.pilot.some(row => row.company === company && row.sessionId === id), rows.ordinary.some(row => row.sessionId === id)], [true, false]);
  return { authority, runtime, graph, id, company };
}
const launchModels = { codex: { model: 'scub-model', effort: '' }, claude: { model: '', effort: '' } };
const launchWorker = provider => ({ role: 'orchestrator', providerId: provider, ...launchModels[provider], workspace: dir, title: 'Task', profile: 'normal', sessionId: null });
// Reserve, configure and link one task orchestrator exactly as the controller does.
async function linkedTask(label, { runtime, graph, id, company }, goal, provider) {
  const fields = { company, goal }, taskWs = await panel(label), worker = launchWorker(provider);
  const credentials = { agentToken: runtime.state.agentToken, scopeToken: runtime.state.agentScopeToken };
  const reserved = await request(taskWs, { ...fields, key: 'task', worker, ...credentials, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  const configured = await request(taskWs, { type: 'configureSession', ...credentials, providerId: provider, ...launchModels[provider] }, 'sessionConfigured');
  assert.equal(configured.type, 'sessionConfigured', JSON.stringify(configured));
  const linked = await request(taskWs, { ...fields, key: 'task', worker, ...credentials, type: 'linkAgents', child: null, parent: id,
    expectedRevision: graph.readScope(company, goal).revision }, 'agentGraph');
  assert.equal(linked.pending, true, JSON.stringify(linked));
  return taskWs;
}
const launchNotices = (ws, mark) => ws.seen.slice(mark).filter(f => f.type === 'providerNotice').map(f => `${f.code ?? ''}:${f.message}`);
const launchSaid = (ws, mark) => ws.seen.slice(mark).filter(f => ['providerNotice', 'error', 'agentRegistration'].includes(f.type))
  .map(f => f.type === 'agentRegistration' ? `registration:${f.ok ? 'ok' : f.error?.code}` : `${f.type}:${f.code ?? f.message ?? f.text}`);
const launchOwners = {
  'company super of another company, pilot in hub mode': (t, label) => companySuperOnServer(t, label, 'inventory'),
  'company super of the pilot company in legacy': (t, label) => companySuperOnServer(t, label, pilotCompany, 'legacy'),
};
for (const [who, make] of Object.entries(launchOwners)) {
  test(`SP-S7.1a a Codex task child starts its first turn and a second input reaches the running turn (${who})`, async t => {
    const label = `launch-codex-${who.split(' ').slice(-2).join('-')}`, owner = await make(t, label), goal = `${label}-task`;
    owner.graph.updateScope(owner.company, goal, scopeData, 0);
    const taskWs = await linkedTask(label, owner, goal, 'codex');
    const before = calls.length, mark = taskWs.seen.length;
    send(taskWs, { type: 'send', agentToken: owner.runtime.state.agentToken, mode: 'plan', text: 'Plan the receiving task' });
    await until(() => taskWs.seen.slice(mark).some(f => f.type === 'providerNotice') || calls.slice(before).some(c => c.method === 'turn/start'), 'first input answer');
    await settle();
    const native = calls.slice(before).map(c => c.method), notices = launchNotices(taskWs, mark);
    const registration = taskWs.seen.slice(mark).find(f => f.type === 'agentRegistration');
    const bound = owner.graph.readScope(owner.company, goal).data.workers.task?.sessionId;
    let followUp;
    if (native.includes('turn/start')) {
      const again = calls.length, mark2 = taskWs.seen.length;
      send(taskWs, { type: 'send', agentToken: owner.runtime.state.agentToken, mode: 'plan', text: 'One more fact' });
      await until(() => calls.slice(again).some(c => c.method === 'turn/steer') || taskWs.seen.slice(mark2).some(f => f.type === 'providerNotice'), 'second input answer');
      await settle(50);
      followUp = [calls.slice(again).map(c => c.method), launchNotices(taskWs, mark2)];
      await complete(runtimes.find(r => r.state.sessionId === bound));
    }
    if (bound) owner.graph.unlink(owner.id, bound, 'delegates');
    assert.deepEqual([registration?.ok, !!bound && bound === registration?.sessionId, native, notices, followUp],
      [true, true, ['thread/start', 'turn/start'], [], [['turn/steer'], []]]);
  });
  test(`SP-S7.1a a Claude task child takes one message during its first turn from the agent token, the launching panel and the owner's tab (${who})`, async t => {
    const label = `launch-claude-${who.split(' ').slice(-2).join('-')}`, owner = await make(t, label), goal = `${label}-task`;
    owner.graph.updateScope(owner.company, goal, scopeData, 0);
    const taskWs = await linkedTask(label, owner, goal, 'claude'), fake = fakeClaudeSpawn(t);
    send(taskWs, { type: 'send', agentToken: owner.runtime.state.agentToken, mode: 'edit', text: 'Plan the receiving task' });
    await until(() => fake.writes.length === 1, 'task input');
    fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
    const registration = await reply(taskWs, f => f.type === 'agentRegistration', 'task registration');
    const ownerTab = await open({ session: registration.sessionId }, UI_ORIGIN);
    await settle();
    const follow = async (ws, extra) => {
      const writes = fake.writes.length, mark = ws.seen.length;
      send(ws, { type: 'send', ...extra, mode: 'edit', text: 'One more fact' });
      await until(() => fake.writes.length > writes || launchNotices(ws, mark).length > 0, 'second input answer');
      await settle(50);
      return [fake.writes.length - writes, launchNotices(ws, mark)];
    };
    const seen = [registration.ok, await follow(taskWs, { agentToken: owner.runtime.state.agentToken }), await follow(taskWs, {}), await follow(ownerTab, {})];
    owner.graph.unlink(owner.id, registration.sessionId, 'delegates');
    fake.finish();
    await reply(taskWs, f => f.type === 'done', 'task completion');
    assert.deepEqual(seen, [true, [1, []], [1, []], [1, []]]);
  });
}

// The same launch through the agent token or the local panel; the owner and the super write during the first turn.
async function launchWithMidTurnInputs(t, label, owner, goal, provider, token) {
  const steps = {}, taskWs = await linkedTask(label, owner, goal, provider), { runtime, graph, id, company } = owner;
  const fake = provider === 'claude' ? fakeClaudeSpawn(t) : undefined;
  const wire = () => fake ? fake.writes.length : calls.length;
  const codexSince = mark => calls.slice(mark).filter(call => call.input?.threadId !== runtime.threadId);
  const wireSince = mark => fake ? fake.writes.slice(mark).map(() => 'stdin') : codexSince(mark).map(call => call.method);
  const deliveredText = mark => fake
    ? fake.writes.slice(mark).flatMap(frame => JSON.parse(frame).message?.content?.map(block => block.text) ?? [])
    : codexSince(mark).flatMap(call => call.input?.input?.map(block => block.text) ?? []);
  const input = async (ws, text, useToken) => {
    const mark = wire(), seen = ws.seen.length;
    send(ws, { type: 'send', ...(useToken ? { agentToken: runtime.state.agentToken } : {}), mode: 'edit', text });
    // No swallowed timeout: a message that never arrives fails the row.
    await until(() => (fake ? wire() > mark : wireSince(mark).some(method => /^turn\//.test(method))) || ws.seen.slice(seen).some(f => f.type === 'providerNotice' && f.error), 'answer', 2000);
    await settle(100);
    const notice = ws.seen.slice(seen).find(f => f.type === 'providerNotice' && f.error);
    return { frames: wireSince(mark), text: deliveredText(mark), notice: notice && (notice.code ?? notice.message) };
  };
  steps.input = await input(taskWs, 'Plan the receiving task', token);
  if (fake && steps.input.frames.length) {
    fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
    await reply(taskWs, f => f.type === 'agentRegistration', 'task registration');
  }
  const registration = taskWs.seen.find(f => f.type === 'agentRegistration');
  steps.registration = registration ? registration.ok ? 'ok' : registration.error?.code : 'none';
  const bound = graph.readScope(company, goal).data.workers.task?.sessionId;
  steps.bound = !!bound && bound === registration?.sessionId;
  if (!bound) return steps;
  // A real Claude child writes a transcript; the owner's tab resolves the child's workspace from it.
  if (fake) rltranscript(String(bound).replace(/^claude:/, ''));
  const ownerTab = await open({ panel: `${label}-owner-${randomUUID()}`, session: bound }, UI_ORIGIN);
  send(ownerTab, { type: 'webviewReady' });
  await settle(100);
  steps.ownerMidTurn = await input(ownerTab, 'Also count the returns', false);
  steps.superMidTurn = await input(taskWs, 'Report the first count', true);
  if (fake) fake.finish();
  else {
    const own = runtimes.find(r => r.state.sessionId === bound);
    if (own.busy) own.receive('turn/completed', { threadId: own.threadId, turn: { id: own.activeTurnId, status: 'completed' } });
  }
  await settle(100);
  if (graph.snapshot().edges.some(edge => edge.from === id && edge.to === bound)) graph.unlink(id, bound, 'delegates');
  return steps;
}
const midTurnRow = (name, provider, token, make) => test(`SP-S7.1a a task launch with a ${provider} child from the ${token ? 'agent token' : 'local panel'} takes inputs during its first turn (${name})`, async t => {
  const label = `midturn-${name.replace(/\W+/g, '-')}-${provider}-${token ? 'token' : 'panel'}`, owner = await make(t, label), goal = `${label}-task`;
  owner.graph.updateScope(owner.company, goal, scopeData, 0);
  const steps = await launchWithMidTurnInputs(t, label, owner, goal, provider, token);
  assert.deepEqual({ registration: steps.registration, bound: steps.bound, started: steps.input.frames.includes(provider === 'claude' ? 'stdin' : 'turn/start'),
    notice: steps.input.notice, ownerMidTurn: steps.ownerMidTurn?.notice, superMidTurn: steps.superMidTurn?.notice },
  { registration: 'ok', bound: true, started: true, notice: undefined, ownerMidTurn: undefined, superMidTurn: undefined });
  assert.deepEqual([steps.ownerMidTurn.frames.length, steps.superMidTurn.frames.length], [1, 1], JSON.stringify(steps));
  assert.deepEqual([steps.input.text, steps.ownerMidTurn.text, steps.superMidTurn.text],
    [['Plan the receiving task'], ['Also count the returns'], ['Report the first count']]);
});
for (const provider of ['codex', 'claude']) for (const token of [true, false]) {
  midTurnRow('company super of another company', provider, token, (t, label) => companySuperOnServer(t, label, `other-${provider}-${token ? 'token' : 'panel'}`));
}
for (const provider of ['codex', 'claude']) midTurnRow('company super of scub111g in legacy', provider, true, (t, label) => companySuperOnServer(t, label, pilotCompany, 'legacy'));

// An ordinary-only task launch whose first input was accepted in hub mode and failed before the child had a session ID.
// Every entry that can still use the open reservation asks the launch authority again before the first native frame.
async function failedFirstLaunch(t, label) {
  const owner = await ordinarySuperOnServer(t, label), goal = `${label}-task`;
  owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
  const taskWs = await linkedTask(label, { ...owner, company: pilotCompany }, goal, 'claude');
  // The first process cannot start: a per-turn error, no native session, the message kept for Retry.
  const fake = fakeClaudeSpawn(t), working = cp.spawn;
  let broken = true;
  cp.spawn = (...args) => { if (broken) throw Error('spawn UNKNOWN'); return working(...args); };
  return { owner, goal, taskWs, fake, token: owner.runtime.state.agentToken, repair: () => { broken = false; } };
}
for (const mode of ['frozen', 'legacy']) for (const entry of ['send', 'retry', 'retry with the agent token']) {
  test(`SP-S7.1a ${mode}: ${entry} on a reservation whose first input failed before a session ID writes nothing`, async t => {
    const { owner, goal, taskWs, fake, token, repair } = await failedFirstLaunch(t, `failed-first-${mode}-${entry.replaceAll(' ', '-')}`);
    send(taskWs, { type: 'send', agentToken: token, mode: 'edit', text: 'Plan the receiving task' });
    await reply(taskWs, f => f.type === 'done', 'failed first turn');
    owner.authority.setCompanyMode(pilotCompany, mode, 2);
    repair();
    send(taskWs, entry === 'send' ? { type: 'send', mode: 'edit', text: 'Plan the receiving task' } : { type: 'retry', ...(entry === 'retry' ? {} : { agentToken: token }) });
    await settle(400);
    const writes = fake.writes.length;
    if (writes) {
      fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
      await settle();
    }
    assert.deepEqual([writes, owner.graph.readScope(pilotCompany, goal).data.workers.task?.sessionId ?? 'none'], [0, 'none']);
  });
}
test('SP-S7.1a frozen: the automatic error retry of a first input that failed before a session ID writes nothing', async t => {
  const config = require(path.join(out, 'backend/config')), kept = config.readConfig(true);
  assert.equal(config.writeConfig({ ...kept, watchdogEnabled: true, errorRetryPatterns: 'Failed to start Claude CLI', errorRetryMaxRetries: 1, errorRetryDelay: 1 }), true);
  t.after(() => config.writeConfig(kept));
  const { owner, goal, taskWs, fake, token, repair } = await failedFirstLaunch(t, 'failed-first-automatic');
  send(taskWs, { type: 'send', agentToken: token, mode: 'edit', text: 'Plan the receiving task' });
  await reply(taskWs, f => f.type === 'retry_status' && f.errorRetry, 'scheduled retry');
  owner.authority.setCompanyMode(pilotCompany, 'frozen', 2);
  repair();
  const at = taskWs.seen.length;
  await settle(1600);
  const writes = fake.writes.length;
  assert.ok(taskWs.seen.slice(at).some(f => f.type === 'providerNotice' && /Input is no longer eligible for this session/.test(f.message ?? '')), 'refusal notice');
  if (writes) {
    fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
    await settle();
  }
  assert.deepEqual([writes, owner.graph.readScope(pilotCompany, goal).data.workers.task?.sessionId ?? 'none'], [0, 'none']);
});

// The same with a freeze after the entry check: while the provider process starts, after a failed first input, during
// an automatic error retry, or while a first Claude input runs without a session ID.
async function frozenEntryLaunch(t, label, provider) {
  const owner = await ordinarySuperOnServer(t, label), goal = `${label}-task`;
  owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
  const taskWs = await linkedTask(label, { ...owner, company: pilotCompany }, goal, provider);
  const fake = provider === 'claude' ? fakeClaudeSpawn(t) : undefined;
  const wire = () => fake ? fake.writes.length : calls.length;
  const since = mark => fake ? fake.writes.slice(mark).map(() => 'stdin') : calls.slice(mark).map(call => call.method);
  const freeze = () => owner.authority.setCompanyMode(pilotCompany, 'frozen', 2);
  const input = token => send(taskWs, { type: 'send', ...(token ? { agentToken: owner.runtime.state.agentToken } : {}), mode: 'edit', text: 'Plan the receiving task' });
  const answered = async mark => { try { await until(() => taskWs.seen.slice(mark).some(f => ['providerNotice', 'error', 'agentRegistration'].includes(f.type)), 'answer', 2500); } catch { /* no answer */ } await settle(150); };
  return { ...owner, taskWs, goal, fake, wire, since, freeze, input, answered };
}
for (const token of [true, false]) test(`SP-S7.1a a Codex task child frozen while its provider process starts writes no frame (${token ? 'agent token' : 'local panel'})`, async t => {
  const l = await frozenEntryLaunch(t, `entry-start-${token ? 'token' : 'panel'}`, 'codex');
  const gate = startGate = deferred(), frames = l.wire(), mark = l.taskWs.seen.length;
  l.input(token);
  await until(() => startGate === undefined, 'provider start');
  l.freeze();
  gate.resolve();
  await l.answered(mark);
  assert.deepEqual([l.since(frames), l.graph.readScope(pilotCompany, l.goal).data.workers.task?.sessionId ?? 'none'], [[], 'none']);
});
const failFirst = {
  codex: async l => { const failed = Promise.reject(Error('fixture start failure')); failed.catch(() => {}); startGate = { promise: failed };
    const mark = l.taskWs.seen.length; l.input(true); await until(() => l.taskWs.seen.slice(mark).some(f => f.type === 'error'), 'first failure'); await settle(100); },
  claude: async l => { const mark = l.taskWs.seen.length; l.input(true); await until(() => l.fake.writes.length === 1, 'first write'); l.fake.proc.emit('close', 1);
    await until(() => l.taskWs.seen.slice(mark).some(f => f.type === 'error'), 'first failure'); await settle(100); },
};
for (const provider of ['codex', 'claude']) for (const token of [true, false]) test(`SP-S7.1a ${provider}: Retry while frozen after a first input that failed without a session ID writes nothing (${token ? 'agent token' : 'local panel'})`, async t => {
  const l = await frozenEntryLaunch(t, `entry-retry-${provider}-${token ? 'token' : 'panel'}`, provider);
  await failFirst[provider](l);
  l.freeze();
  const frames = l.wire(), mark = l.taskWs.seen.length;
  l.input(token);
  await l.answered(mark);
  const sent = l.since(frames), retryFrames = l.wire(), retryMark = l.taskWs.seen.length;
  send(l.taskWs, { type: 'retry', ...(token ? { agentToken: l.runtime.state.agentToken } : {}) });
  await l.answered(retryMark);
  const retried = l.since(retryFrames);
  if (l.fake && retried.length) {
    l.fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
    await l.answered(retryMark);
  }
  assert.deepEqual([sent, retried, l.graph.readScope(pilotCompany, l.goal).data.workers.task?.sessionId ?? 'none'], [[], [], 'none']);
});
for (const provider of ['codex', 'claude']) test(`SP-S7.1a ${provider}: the automatic error retry while frozen after a first input that failed without a session ID writes nothing`, async t => {
  const config = require(path.join(out, 'backend/config')), previousConfig = config.readConfig();
  config.writeConfig({ ...previousConfig, errorRetryDelay: 1, errorRetryPatterns: 'fixture capacity' });
  t.after(() => config.writeConfig(previousConfig));
  const l = await frozenEntryLaunch(t, `entry-auto-${provider}`, provider);
  const mark = l.taskWs.seen.length;
  if (provider === 'codex') { const failed = Promise.reject(Error('fixture capacity')); failed.catch(() => {}); startGate = { promise: failed }; l.input(true); }
  else { l.input(true); await until(() => l.fake.writes.length === 1, 'first write'); l.fake.proc.stderr.emit('data', Buffer.from('fixture capacity')); l.fake.proc.emit('close', 1); }
  await until(() => l.taskWs.seen.slice(mark).some(f => f.type === 'retry_status' || f.type === 'error'), 'retry scheduled');
  const scheduled = l.taskWs.seen.slice(mark).some(f => f.type === 'retry_status');
  l.freeze();
  const frames = l.wire(), after = l.taskWs.seen.length;
  await settle(1800);
  const written = l.since(frames), noticed = l.taskWs.seen.slice(after).some(f => f.type === 'providerNotice' && /Input is no longer eligible for this session/.test(f.message ?? ''));
  for (const state of listAgentStates()) if (state.workspaceDir === dir) state.errorRetry?.cancel(false);
  assert.deepEqual([scheduled, written, noticed], [true, [], true]);
});
test('SP-S7.1a a Claude task child frozen before its session ID takes no second send and no steer', async t => {
  const l = await frozenEntryLaunch(t, 'entry-second', 'claude');
  l.input(true);
  await until(() => l.fake.writes.length === 1, 'first write');
  l.freeze();
  const sendMark = l.taskWs.seen.length, frames = l.wire();
  l.input(false);
  await l.answered(sendMark);
  const second = l.since(frames), steerMark = l.taskWs.seen.length, steerFrames = l.wire();
  send(l.taskWs, { type: 'steer', mode: 'edit', text: 'Also count the returns' });
  await l.answered(steerMark);
  const steer = l.since(steerFrames);
  l.fake.proc.emit('close', 1);
  await settle(100);
  for (const state of listAgentStates()) state.errorRetry?.cancel(false);
  assert.deepEqual([second, steer, launchSaid(l.taskWs, sendMark).filter(line => line.startsWith('registration'))], [[], [], []]);
});

// A local-panel Codex launch checks the authority again once its app server has started.
for (const tokenless of [false, true]) for (const mode of ['frozen', 'legacy']) {
  test(`SP-S7.1a ${mode} during the Codex app-server start refuses the first input from the ${tokenless ? 'local panel' : 'agent token'}`, async t => {
    const label = `codex-start-${mode}-${tokenless ? 'panel' : 'token'}`, owner = await ordinarySuperOnServer(t, label), goal = `${label}-task`;
    owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
    const taskWs = await linkedTask(label, { ...owner, company: pilotCompany }, goal, 'codex');
    const gate = startGate = deferred(), before = calls.length;
    send(taskWs, { type: 'send', ...(tokenless ? {} : { agentToken: owner.runtime.state.agentToken }), mode: 'plan', text: 'Plan the receiving task' });
    await until(() => startGate === undefined, 'app-server start');
    owner.authority.setCompanyMode(pilotCompany, mode, 2);
    gate.resolve();
    await settle(400);
    assert.deepEqual([calls.slice(before).map(c => c.method), owner.graph.readScope(pilotCompany, goal).data.workers.task?.sessionId ?? 'none'], [[], 'none']);
  });
}

// The same recheck covers a fresh worker reservation: its goal becoming a pilot goal during the app-server start refuses
// the local panel's first input (the provider asks the slot guard again through the control admission).
test('SP-S7.1a a pilot binding for the goal during the Codex app-server start refuses a worker\'s first input from the local panel', async t => {
  const label = 'codex-start-worker', owner = await ordinarySuperOnServer(t, label), goal = `${label}-coordination`;
  owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
  const fields = { company: pilotCompany, goal }, taskWs = await panel(label), worker = { ...launchWorker('codex'), role: 'work' };
  const reserved = await request(taskWs, { ...fields, key: 'late', worker, agentToken: owner.runtime.state.agentToken, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  const configured = await request(taskWs, { type: 'configureSession', agentToken: owner.runtime.state.agentToken, providerId: 'codex', ...launchModels.codex }, 'sessionConfigured');
  assert.equal(configured.type, 'sessionConfigured', JSON.stringify(configured));
  const linked = await request(taskWs, { ...fields, key: 'late', worker, agentToken: owner.runtime.state.agentToken, type: 'linkAgents', child: null, parent: owner.id,
    expectedRevision: owner.graph.readScope(pilotCompany, goal).revision }, 'agentGraph');
  assert.equal(linked.pending, true, JSON.stringify(linked));
  const gate = startGate = deferred(), before = calls.length;
  send(taskWs, { type: 'send', mode: 'plan', text: 'Count the returns' });
  await until(() => startGate === undefined, 'app-server start');
  const member = `codex:${label}-member`, adopt = `adopt-${randomUUID()}`;
  owner.authority.recordFirst(member, 'plain');
  owner.authority.beginTransition(member, 'adopt', adopt, pilotCompany);
  owner.authority.resolveTransition(member, adopt, 'commit', { bindingGeneration: 1, node: { role: 'work', nodeKey: `${label}-member`, team: goal, workspace: dir, parent: 'super' } });
  gate.resolve();
  await settle(400);
  assert.deepEqual([calls.slice(before).map(c => c.method), owner.graph.readScope(pilotCompany, goal).data.workers.late?.sessionId ?? 'none'], [[], 'none']);
});

// Reserve a work child so the real socket binds its graph assignment when the provider gives it an ID.
async function delegatedWorker(t, label, mode, providerId = 'codex') {
  const owner = await ordinarySuperOnServer(t, label), goal = `${label}-coordination`;
  owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
  if (mode === 'frozen') owner.authority.setCompanyMode(pilotCompany, mode, 2);
  const ws = await panel(label), agentToken = owner.runtime.state.agentToken;
  const worker = { ...launchWorker(providerId), role: 'work' };
  const target = { company: pilotCompany, goal, key: 'worker', worker, agentToken };
  t.after(() => ws.close());
  return { ...owner, ws, target, goal, mode };
}

async function linkDelegatedWorker({ ws, target, graph, id }) {
  const reserved = await request(ws, { ...target, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
  assert.deepEqual([reserved.ok, reserved.sessionId], [true, null], JSON.stringify(reserved));
  const configured = await request(ws, { type: 'configureSession', agentToken: target.agentToken,
    providerId: target.worker.providerId, ...launchModels[target.worker.providerId] }, 'sessionConfigured');
  assert.equal(configured.type, 'sessionConfigured', JSON.stringify(configured));
  const linked = await request(ws, { ...target, type: 'linkAgents', child: null, parent: id,
    expectedRevision: graph.readScope(pilotCompany, target.goal).revision }, 'agentGraph');
  assert.equal(linked.pending, true, JSON.stringify(linked));
}

function s72BindTeam({ authority, goal }) {
  const id = `codex:${randomUUID()}`, transition = `adopt-${randomUUID()}`;
  authority.recordFirst(id, 'plain');
  authority.beginTransition(id, 'adopt', transition, pilotCompany);
  authority.resolveTransition(id, transition, 'commit', { bindingGeneration: 1,
    node: { role: 'work', nodeKey: 's72-team-worker', team: goal, workspace: dir, parent: 'super' } });
  assert.ok(authority.companyBindings(pilotCompany).some(binding => binding.team === goal));
}

function s72Journal(authority) {
  const db = new (require('node:sqlite').DatabaseSync)(authority.file, { readOnly: true });
  try { return db.prepare('SELECT count(*) AS n FROM hub_dispatch_journal').get().n; }
  finally { db.close(); }
}

async function s72FirstInput(t, launch, changeAtFrame) {
  const { ws, target, authority, graph, goal, id, mode } = launch;
  await linkDelegatedWorker(launch);
  const starts = turnStarts(), asked = admits.length, mark = ws.seen.length;
  let child, atFrame = false;
  assert.equal(s72Journal(authority), 0);
  atCodexFrame = method => {
    if (method !== 'turn/start') return;
    assert.equal(atFrame, false, 'one first input at the native frame');
    atFrame = true;
    child = runtimes.at(-1);
    // The provider's thread ID has already arrived and the reservation bound it to this scope.
    assert.equal(graph.readScope(pilotCompany, goal).data.workers.worker.sessionId, child.state.sessionId);
    assert.deepEqual(graph.sessionMembership(child.state.sessionId).companies, [pilotCompany]);
    assert.equal(authority.companyMode(pilotCompany).mode, mode);
    changeAtFrame?.(child.state.sessionId);
  };
  const refusal = () => ws.seen.slice(mark).find(f => f.type === 'error' || f.type === 'providerNotice' && f.error);
  try {
    send(ws, { type: 'send', agentToken: target.agentToken, mode: 'plan', text: 'Count the receiving stock' });
    await until(() => turnStarts() > starts || refusal(), 'worker input or refusal');
  } finally {
    atCodexFrame = undefined;
  }
  const written = turnStarts() - starts, answer = refusal();
  assert.equal(atFrame, true, 'the new worker reached the final write check');
  if (written) {
    await until(() => child.activeTurnId, 'worker native turn id');
    if (graph.readScope(pilotCompany, goal)) graph.unlink(id, child.state.sessionId, 'delegates');
    else child.dispose();
    if (graph.readScope(pilotCompany, goal)) await complete(child);
  }
  return { written, refusal: answer?.code ?? (answer?.text ?? answer?.message)?.match(/hub_[a-z_]+/)?.[0],
    journal: s72Journal(authority), admits: admits.length - asked };
}

test('SP-S7.2 a fresh ordinary Codex worker writes once in hub', async t => {
  const launch = await delegatedWorker(t, 's72-write-hub', 'hub');
  assert.deepEqual(await s72FirstInput(t, launch), { written: 1, refusal: undefined, journal: 0, admits: 0 });
});

test('SP-S7.2 a fresh ordinary Codex worker is refused at the frame in frozen mode', async t => {
  const launch = await delegatedWorker(t, 's72-write-frozen', 'frozen');
  assert.deepEqual(await s72FirstInput(t, launch), { written: 0, refusal: 'hub_company_frozen', journal: 0, admits: 0 });
});

test('SP-S7.2 a binding added after routing and worker registration blocks the native turn', async t => {
  const launch = await delegatedWorker(t, 's72-late-binding', 'hub');
  assert.deepEqual(await s72FirstInput(t, launch, () => s72BindTeam(launch)),
    { written: 0, refusal: 'hub_company_frozen', journal: 0, admits: 0 });
});

test('SP-S7.2 a pilot goal still refuses a fresh Codex worker reservation', async t => {
  const launch = await delegatedWorker(t, 's72-pilot', 'hub');
  s72BindTeam(launch);
  const starts = turnStarts(), asked = admits.length;
  const reserved = await request(launch.ws, { ...launch.target, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
  assert.deepEqual([reserved.error?.code, turnStarts() - starts, s72Journal(launch.authority), admits.length - asked],
    ['hub_s3b_only', 0, 0, 0]);
});

test('SP-S7.2 a graph read error at the frame refuses a fresh ordinary Codex worker', async t => {
  const launch = await delegatedWorker(t, 's72-unreadable', 'hub');
  const membership = launch.graph.sessionMembership.bind(launch.graph);
  let reads = 0;
  const outcome = await s72FirstInput(t, launch, child => {
    t.mock.method(launch.graph, 'sessionMembership', key => {
      if (key === child) { reads++; throw Error('Fixture membership unavailable'); }
      return membership(key);
    });
  });
  assert.ok(reads > 0, 'the frame tried the unreadable graph');
  assert.deepEqual(outcome, { written: 0, refusal: 'hub_identity_unavailable', journal: 0, admits: 0 });
});

test('SP-S7.2 archive-only membership at the frame is not ordinary', async t => {
  const launch = await delegatedWorker(t, 's72-archived', 'hub');
  const { graph, goal } = launch;
  assert.deepEqual(await s72FirstInput(t, launch, child => {
    graph.archiveScope(pilotCompany, goal, () => null);
    t.after(() => graph.unarchiveScope(pilotCompany, goal));
    const membership = graph.sessionMembership(child);
    assert.equal(membership.archived, true);
    assert.ok(membership.goals.length > 0 && membership.goals.every(goal => goal.archived));
  }), { written: 0, refusal: 'hub_company_frozen', journal: 0, admits: 0 });
});

const s74FirstText = 'Check the receiving stock';
const s74SecondText = 'Compare it with yesterday';
const s74UserFrame = text => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const s74Emit = (fake, event) => fake.proc.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

async function s74Claude(t, label, mode = 'hub') {
  const launch = await delegatedWorker(t, label, mode, 'claude');
  await linkDelegatedWorker(launch);
  const { authority, graph, id, target: { agentToken }, ws } = launch;
  const fake = fakeClaudeSpawn(t), asked = hubCalls;
  send(ws, { type: 'send', agentToken, mode: 'edit', text: s74FirstText });
  await until(() => fake.writes.length > 0, 'first Claude stdin frame');
  assert.deepEqual(fake.writes.map(JSON.parse), [s74UserFrame(s74FirstText)]);
  s74Emit(fake, { type: 'system', subtype: 'init', session_id: randomUUID() });
  const registered = await reply(ws, f => f.type === 'agentRegistration', 'first Claude worker registration');
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const sessionId = registered.sessionId;
  const state = listAgentStates().find(entry => entry.sessionId === sessionId && entry.currentProc === fake.proc);
  assert.ok(state, 'the registered conversation owns the fake native process');
  const delegated = () => graph.snapshot().edges.some(edge => edge.from === id && edge.to === sessionId && edge.kind === 'delegates');
  const noHub = () => assert.deepEqual([s72Journal(authority), hubCalls - asked], [0, 0], 'no journal rows or Hub calls');
  assert.equal(delegated(), true, 'first send established the delegation edge');
  assert.equal(authority.companyMode(pilotCompany).mode, mode);
  noHub();
  t.after(() => {
    graph.unlink(id, sessionId, 'delegates');
    if (!state.cliDone) fake.finish();
  });
  return { ...launch, agentToken, fake, state, sessionId, delegated, noHub };
}

async function s74SecondInput({ ws, fake, agentToken, noHub }, owner = false) {
  const start = fake.writes.length, mark = ws.seen.length;
  const refusal = () => ws.seen.slice(mark).find(f => f.type === 'error' || f.type === 'providerNotice' && f.error);
  send(ws, { type: 'send', ...(owner ? {} : { agentToken }), mode: 'edit', text: s74SecondText });
  await until(() => fake.writes.length > start || refusal(), 'second Claude stdin frame or refusal');
  const error = refusal();
  const message = error?.text ?? error?.message;
  noHub();
  return { frames: fake.writes.slice(start).map(JSON.parse),
    refusal: error?.code ?? message?.match(/hub_[a-z_]+/)?.[0] ?? message };
}

test('SP-S7.4 two delegated Claude sends and a tool answer stay local in hub mode', async t => {
  const launch = await s74Claude(t, 's74-ordinary-hub');
  const { ws, fake, state, agentToken, authority, sessionId, delegated, noHub } = launch;
  const toolId = 's74-aisle', requestId = 's74-aisle-choice';
  const input = { questions: [{ question: 'Which aisle?', header: 'Aisle', options: [{ label: 'North' }, { label: 'South' }] }] };
  s74Emit(fake, { type: 'control_request', request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: toolId, input } });
  await reply(ws, f => f.type === 'interaction' && f.request?.id === toolId, 'Claude question');
  send(ws, { type: 'toolAnswer', agentToken, id: toolId, answers: { 'Which aisle?': 'North' } });
  await reply(ws, f => f.type === 'interaction_resolved' && f.id === toolId, 'Claude tool answer');
  assert.deepEqual(fake.writes.slice(1).map(JSON.parse), [{
    type: 'control_response', response: { subtype: 'success', request_id: requestId,
      response: { behavior: 'allow', updatedInput: { ...input, answers: { 'Which aisle?': 'North' } } } },
  }]);
  noHub();
  fake.finish();
  await until(() => state.cliDone, 'first Claude result');
  assert.deepEqual(await s74SecondInput(launch), { frames: [s74UserFrame(s74SecondText)], refusal: undefined });
  assert.equal(delegated(), true, 'delegation remains live across both inputs');
  const record = authority.identity(sessionId);
  assert.deepEqual([record?.state, record?.company], ['plain', pilotCompany]);
});

test('SP-S7.4 an existing clean unknown is upgraded for an active Claude input', async t => {
  const launch = await s74Claude(t, 's74-upgrade-unknown');
  const { authority, sessionId, delegated } = launch;
  const original = authority.identity(sessionId);
  const unknown = authority.reclassify(sessionId, original.version, 'unknown', pilotCompany);
  assert.deepEqual(await s74SecondInput(launch), { frames: [s74UserFrame(s74SecondText)], refusal: undefined });
  const plain = authority.identity(sessionId);
  assert.deepEqual([plain?.state, plain?.company, plain?.version, delegated()],
    ['plain', pilotCompany, unknown.version + 1, true]);
});

test('SP-S7.4 a delegated second Claude input stays refused while frozen', async t => {
  const launch = await s74Claude(t, 's74-frozen', 'frozen');
  assert.deepEqual(await s74SecondInput(launch), { frames: [], refusal: 'hub_company_frozen' });
  assert.equal(launch.delegated(), true);
});

test('SP-S7.4 a clean unknown with an unchanged delegation cannot upgrade while frozen', async t => {
  const launch = await s74Claude(t, 's74-frozen-clean-unknown', 'frozen');
  const { authority, sessionId, delegated } = launch;
  const original = authority.identity(sessionId);
  const unknown = authority.reclassify(sessionId, original.version, 'unknown', pilotCompany);
  assert.deepEqual(await s74SecondInput(launch), { frames: [], refusal: 'Managed identity uncertain' });
  assert.deepEqual(authority.identity(sessionId), unknown);
  assert.equal(delegated(), true);
});

test('SP-S7.4 a team binding added between Claude sends refuses the second input', async t => {
  const launch = await s74Claude(t, 's74-binding-before-route');
  launch.fake.finish();
  await until(() => launch.state.cliDone, 'first Claude result');
  s72BindTeam(launch);
  assert.deepEqual(await s74SecondInput(launch), { frames: [], refusal: 'Managed identity uncertain' });
  assert.equal(launch.delegated(), true);
});

test('SP-S7.4 a team binding added at the Claude stdin frame refuses the second input', async t => {
  const launch = await s74Claude(t, 's74-binding-at-frame');
  const { state, delegated } = launch, sendLog = state.sendLog;
  let frame = false;
  t.mock.method(state, 'sendLog', (level, message) => {
    if (message.startsWith('Mid-turn inject:')) {
      assert.equal(frame, false, 'one input reached native dispatch');
      frame = true;
      s72BindTeam(launch);
    }
    sendLog(level, message);
  });
  assert.deepEqual(await s74SecondInput(launch), { frames: [], refusal: 'hub_identity_changed' });
  assert.deepEqual([frame, delegated()], [true, true]);
});

for (const [name, column, value] of [
  ['launch ID', 'launch_id', 'launch:s74-previous-launch'],
  ['hidden flag', 'hidden', 1],
  ['retained prior state', 'prior_state', 'unknown'],
  ['prior binding generation', 'binding_generation', 1],
]) test(`SP-S7.4 a stored unknown with a ${name} stays fenced`, async t => {
  const launch = await s74Claude(t, `s74-fence-${column.replaceAll('_', '-')}`);
  const { authority, sessionId, delegated } = launch;
  const db = new (require('node:sqlite').DatabaseSync)(authority.file);
  try { db.prepare(`UPDATE hub_identity SET state='unknown', company=?, ${column}=? WHERE key=?`).run(pilotCompany, value, sessionId); }
  finally { db.close(); }
  const before = authority.identity(sessionId);
  assert.equal(before?.state, 'unknown');
  assert.deepEqual(await s74SecondInput(launch), { frames: [], refusal: 'Managed identity uncertain' });
  assert.deepEqual(authority.identity(sessionId), before);
  assert.equal(delegated(), true);
});

test('SP-S7.4 owner input to a genuinely unknown Claude session stays refused while frozen', async t => {
  const launch = await s74Claude(t, 's74-frozen-unknown');
  const { authority, graph, goal, sessionId } = launch;
  graph.archiveScope(pilotCompany, goal, () => null);
  t.after(() => graph.unarchiveScope(pilotCompany, goal));
  assert.equal(graph.sessionMembership(sessionId).archived, true);
  const record = authority.identity(sessionId);
  const unknown = authority.reclassify(sessionId, record.version, 'unknown', pilotCompany);
  authority.setCompanyMode(pilotCompany, 'frozen', 2);
  assert.deepEqual(await s74SecondInput(launch, true), { frames: [], refusal: 'Managed identity uncertain' });
  assert.deepEqual(authority.identity(sessionId), unknown);
});

// A failed pilot-scope read inside the launch predicate refuses as unavailable with nothing written.
for (const method of ['companyMode', 'companyBindings']) test(`SP-S7.1a a failed ${method} read inside a task reservation refuses as unavailable`, async t => {
  const { authority, runtime, graph } = await ordinarySuperOnServer(t, `launch-read-${method}`);
  const goal = `launch-read-${method}-task`;
  graph.updateScope(pilotCompany, goal, scopeData, 0);
  const seen = [];
  for (let call = 1; call <= 4; call++) {
    let calls = 0;
    const original = authority[method].bind(authority);
    const mock = t.mock.method(authority, method, (...args) => { if (++calls === call) throw Error('fixture store read failure'); return original(...args); });
    const before = JSON.stringify([graph.snapshot(), registrationRows(graph.file)]);
    const taskWs = await panel(`launch-read-${method}-${call}`);
    const answer = await request(taskWs, { company: pilotCompany, goal, key: 'task', agentToken: runtime.state.agentToken, scopeToken: runtime.state.agentScopeToken,
      worker: launchWorker('claude'), type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
    mock.mock.restore();
    seen.push([call <= calls ? answer.ok ? 'ok' : answer.error?.code : 'not read', before === JSON.stringify([graph.snapshot(), registrationRows(graph.file)])]);
    if (answer.ok) taskWs.close();
  }
  assert.deepEqual(seen.filter(([code]) => code !== 'not read').map(([code, same]) => [code, same]),
    seen.filter(([code]) => code !== 'not read').map(() => ['hub_identity_unavailable', true]));
  assert.notEqual(seen[0][0], 'not read');
});

// A scope revision moved on, or a caller whose scope credential lapsed, after the link refuses the first input.
const launchChanges = {
  'the scope revision moved on': ({ graph }, goal) => {
    const scope = graph.readScope(pilotCompany, goal);
    assert.ok(graph.updateScope(pilotCompany, goal, scope.data, scope.revision).revision > scope.revision);
  },
  "the caller's scope credential was replaced": ({ runtime }) => {
    const id = runtime.state.sessionId, token = runtime.state.agentScopeToken;
    runtime.state.sessionId = undefined;
    runtime.state.sessionId = id;
    assert.notEqual(runtime.state.agentScopeToken, token);
  },
};
for (const [change, apply] of Object.entries(launchChanges)) test(`SP-S7.1a ${change} after the link refuses the first input with no native write`, async t => {
  const label = `launch-change-${change.replace(/\W+/g, '-')}`, owner = await ordinarySuperOnServer(t, label), goal = `${label}-task`;
  owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
  const taskWs = await linkedTask(label, { ...owner, company: pilotCompany }, goal, 'claude'), fake = fakeClaudeSpawn(t);
  apply(owner, goal);
  const before = JSON.stringify([owner.graph.snapshot(), registrationRows(owner.graph.file)]), mark = taskWs.seen.length;
  send(taskWs, { type: 'send', agentToken: owner.runtime.state.agentToken, mode: 'edit', text: 'Plan the receiving task' });
  await until(() => fake.writes.length > 0 || taskWs.seen.slice(mark).some(f => f.type === 'providerNotice'), 'input answer');
  await settle();
  const writes = fake.writes.length;
  if (writes) fake.finish();
  assert.deepEqual([writes, launchNotices(taskWs, mark).map(line => line.split(':')[0]), JSON.stringify([owner.graph.snapshot(), registrationRows(owner.graph.file)]) === before],
    [0, ['agent_forbidden'], true]);
});

// ---- Launch retries after a task launch ended without a bind (S7.1a correction 5): lifted from the two reviews. ----
const rlfs = require('node:fs');
const rlconfig = overrides => {
  const config = require(path.join(out, 'backend/config')), kept = config.readConfig(true);
  assert.equal(config.writeConfig({ ...kept, ...overrides }), true);
  return () => config.writeConfig(kept);
};
// Client events that depend on timers or on other sessions, not on the launch itself.
const rlnoise = new Set(['log', 'agentGraphSnapshot', 'agentGraphChanged', 'activeSessions', 'sessionList', 'clientCount', 'usage', 'accountUsage',
  'providerUsage', 'bgTasks', 'clientsChanged', 'agentIdentityChanged', 'graphSnapshot', 'liveUsage']);
const rltext = value => String(value).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>').replace(/\b1[67]\d{11}\b/g, '<ts>');
const rlevent = f => {
  if (f.type === 'agentRegistration') return `agentRegistration:${f.ok ? 'ok' : f.error?.code}`;
  if (f.type === 'providerNotice') return `providerNotice:${f.code ?? ''}:${f.error ? 'error' : ''}:${rltext(f.message)}`;
  if (f.type === 'message') return `message:${f.message?.role}:${rltext(f.message?.content)}`;
  if (f.type === 'error') return `error:${rltext(f.text)}`;
  if (f.type === 'done') return `done${f.interrupted ? ':interrupted' : ''}`;
  if (f.type === 'user_inject') return `user_inject:${rltext(f.text)}`;
  if (f.type === 'retry_status') return `retry_status:${f.errorRetry ? 'error' : f.autoRetry !== undefined ? 'watchdog' : 'clear'}:${f.attempt}:${f.autoRetry ?? ''}`;
  return f.type;
};
const rlevents = (ws, mark) => ws.seen.slice(mark).filter(f => !rlnoise.has(f.type)).map(rlevent);
// One scripted CLI process per spawn. A kill ends the process that is running, as the OS call does, and its close follows.
function rlfleet(t) {
  const procs = [], writes = [], kills = [], switches = { broken: undefined };
  const keepSpawn = cp.spawn, keepExec = cp.execFileSync;
  cp.spawn = (_binary, args) => {
    if (switches.broken) throw Error(switches.broken);
    const proc = new EventEmitter();
    proc.pid = 998001; proc.killed = false; proc.kill = () => true; proc.ended = false; proc.args = args;
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdin = Object.assign(new EventEmitter(), { writable: true, end() {}, write: data => {
      const text = String(data);
      let shown = text;
      try { const frame = JSON.parse(text); shown = frame.type === 'user' ? `user:${frame.message.content.map(b => b.text).join('|')}` : `${frame.type}:${frame.request?.subtype ?? ''}`; } catch { /* raw */ }
      writes.push(`${args.includes('--resume') ? 'resumed' : 'new'}#${procs.indexOf(proc)}:${shown}`);
      return true;
    } });
    procs.push(proc);
    return proc;
  };
  cp.execFileSync = (binary, args, options) => {
    if (binary === 'where') return process.execPath + '\r\n';
    if (binary !== 'taskkill') return keepExec(binary, args, options);
    if (Number(args[args.indexOf('/PID') + 1]) !== 998001) throw Error('test double refuses to terminate a process it did not create');
    const live = procs.filter(p => !p.ended).at(-1);
    kills.push(live ? procs.indexOf(live) : 'none');
    if (live) { live.ended = true; setImmediate(() => live.emit('close', 1)); }
    return '';
  };
  t.after(() => { cp.spawn = keepSpawn; cp.execFileSync = keepExec; });
  const last = () => procs.filter(p => !p.ended).at(-1);
  const say = line => last()?.stdout.emit('data', Buffer.from(JSON.stringify(line) + '\n'));
  return { procs, writes, kills, switches, last,
    init: () => { const id = randomUUID(); say({ type: 'system', subtype: 'init', session_id: id }); return id; },
    finish: () => say({ type: 'result', subtype: 'success', is_error: false, result: '' }),
    die: (code, stderr) => { const p = last(); if (stderr) p.stderr.emit('data', Buffer.from(stderr)); p.ended = true; p.emit('close', code); } };
}
// The provider side of one launch, the same for both providers: frames since a mark, a start failure, a turn end.
const launchOwnerThreads = new Set();
function rlwire(t, provider, ownerRuntime) {
  if (ownerRuntime?.threadId) launchOwnerThreads.add(ownerRuntime.threadId);
  const fleet = provider === 'claude' ? rlfleet(t) : undefined;
  const mark = () => fleet ? fleet.writes.length : calls.length;
  const since = from => fleet ? fleet.writes.slice(from) : calls.slice(from).filter(c => !launchOwnerThreads.has(c.input?.threadId)).map(c => c.method === 'turn/start' || c.method === 'turn/steer'
    ? `${c.method}:${(c.input.input ?? []).map(b => b.text ?? '').join('|')}` : c.method);
  return { fleet, mark, since };
}
const rlcalm = async (probe, ms = 250) => {
  let last = -1, still = 0;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const now = probe();
    still = now === last ? still + 25 : 0; last = now;
    if (still >= ms) return;
    await settle(25);
  }
};
const rlbound = (owner, goal) => owner.graph.readScope(owner.company ?? pilotCompany, goal).data.workers.task?.sessionId;
const rlunlink = (owner, id) => { if (id && owner.graph.snapshot().edges.some(e => e.from === owner.id && e.to === id && e.kind === 'delegates')) owner.graph.unlink(owner.id, id, 'delegates'); };
const rlstate = ws => listAgentStates().find(s => s.workspaceDir === dir && rlclient.get(ws) === s);
const rlclient = new WeakMap();
// A real Claude child writes a transcript; a tab that opens the child by ID resolves its workspace from it.
function rltranscript(uuid) {
  const folder = path.join(process.env.HOME, '.claude', 'projects', path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-'));
  rlfs.mkdirSync(folder, { recursive: true });
  rlfs.writeFileSync(path.join(folder, `${uuid}.jsonl`), JSON.stringify({ type: 'user', uuid: randomUUID(), sessionId: uuid, cwd: dir,
    timestamp: new Date().toISOString(), message: { role: 'user', content: 'Plan the receiving task' } }) + '\n');
}

// Every row records what reached the provider, then asserts the rule: nothing in frozen or legacy, once in hub mode.
{
  let n = 0;
  const begin = async (t, provider) => {
    const label = `rl-super-${++n}-${randomUUID().slice(0, 8)}`, owner = { ...(await ordinarySuperOnServer(t, label)), company: pilotCompany }, goal = `${label}-task`;
    owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
    const wire = rlwire(t, provider, owner.runtime), taskWs = await linkedTask(label, owner, goal, provider), token = owner.runtime.state.agentToken;
    let revision = 1;
    const l = { label, owner, goal, wire, taskWs, token };
    l.mode = mode => owner.authority.setCompanyMode(pilotCompany, mode, ++revision);
    l.send = (message, useToken, ws = taskWs) => send(ws, { mode: 'edit', ...message, ...(useToken ? { agentToken: token } : {}) });
    l.first = useToken => l.send({ type: 'send', text: 'Plan the receiving task' }, useToken);
    l.calm = ms => rlcalm(() => wire.mark() + taskWs.seen.length, ms);
    l.bound = () => rlbound(owner, goal) ?? 'none';
    // The state object of the launched child: the one entry in this workspace whose last message is this row's prompt.
    l.state = () => listAgentStates().filter(s => s.workspaceDir === dir && s.lastMessage?.text?.includes('Plan the receiving task')).at(-1);
    l.flags = () => { const s = l.state(); return s && { hasId: !!s.sessionId, proc: !!s.currentProc, cliDone: s.cliDone, watchdogActive: s.watchdog?.state.active, watchdogRetrying: s.watchdog?.state.retrying, retryPending: !!s.errorRetry?.pending }; };
    l.step = async (message, useToken, ws = taskWs) => {
      const from = wire.mark(), at = ws.seen.length;
      l.send(message, useToken, ws);
      await l.calm();
      return { frames: wire.since(from), events: rlevents(ws, at) };
    };
    // An input that starts the child, then its session ID and the bind.
    l.lands = async run => {
      const from = wire.mark(), at = taskWs.seen.length;
      await run();
      await l.calm();
      if (wire.fleet && wire.mark() > from) { rltranscript(wire.fleet.init()); await l.calm(); }
      return { frames: wire.since(from), events: rlevents(taskWs, at), bound: l.bound() !== 'none' };
    };
    l.quiet = () => { for (const s of listAgentStates()) if (s.workspaceDir === dir) { s.errorRetry?.cancel(false); if (s.watchdog) { s.watchdog.state.active = false; if (s.watchdog.state.retryTimer) clearTimeout(s.watchdog.state.retryTimer); } } };
    t.after(() => { l.quiet(); if (l.bound() !== 'none') rlunlink(owner, l.bound()); });
    return l;
  };
  const breakStart = l => { if (l.wire.fleet) l.wire.fleet.switches.broken = 'spawn UNKNOWN'; else { const failed = Promise.reject(Error('fixture start failure')); failed.catch(() => {}); startGate = { promise: failed }; } };
  const repair = l => { if (l.wire.fleet) l.wire.fleet.switches.broken = undefined; };
  const starts = frames => frames.filter(f => /^(thread\/start|new#|resumed#)/.test(f)).length;
  const launchPrompt = 'Plan the receiving task';
  const retryRefused = f => f.type === 'providerNotice' && f.message === 'Input is no longer eligible for this session';
  const retryConfig = delay => rlconfig({ watchdogEnabled: true,
    errorRetryPatterns: 'fixture start failure|spawn UNKNOWN|fixture capacity', errorRetryMaxRetries: 3, errorRetryDelay: delay });
  const leaveLaunch = async l => {
    breakStart(l);
    l.first(true);
    await reply(l.taskWs, f => f.type === 'retry_status' && f.errorRetry, 'scheduled launch retry');
    repair(l);
    const tab = await open({}, UI_ORIGIN);
    const closed = new Promise(resolve => l.taskWs.once('close', resolve));
    l.taskWs.close();
    await closed;
    return tab;
  };
  const runLeftover = async l => {
    const from = l.wire.mark();
    await until(() => l.wire.since(from).some(frame => frame.includes(launchPrompt)), 'hub retry of unbound launch');
    if (l.wire.fleet) rltranscript(l.wire.fleet.init());
    await until(() => !!l.state()?.sessionId, 'unbound native ID');
    l.leftover = l.state();
    assert.equal(l.bound(), 'none');
  };
  const failLeftover = l => {
    if (l.wire.fleet) {
      l.wire.fleet.die(1, 'fixture capacity');
    } else {
      const runtime = runtimes.findLast(r => r.state === l.leftover && r.busy);
      assert.ok(runtime?.busy);
      runtime.receive('turn/completed', { threadId: runtime.threadId, turn: {
        id: runtime.activeTurnId, status: 'failed', error: { message: 'fixture capacity' },
      } });
    }
  };
  for (const provider of ['claude', 'codex']) for (const mode of ['frozen', 'legacy']) {
    test(`SP-S7.1a launch GAP steer ${provider} ${mode}: a refused steer leaves launch retry guarded`, async t => {
      t.after(retryConfig(2));
      const l = await begin(t, provider), tab = await leaveLaunch(l);
      l.mode(mode);
      const from = l.wire.mark();
      l.send({ type: 'steer', text: 'One more fact' }, false, tab);
      await reply(tab, retryRefused, 'refused steer');
      await until(() => tab.seen.filter(retryRefused).length === 2 || l.wire.since(from).length > 0,
        'second refusal or provider write');
      assert.deepEqual(l.wire.since(from), []);
      assert.equal(tab.seen.filter(retryRefused).length, 2);
      assert.equal(l.bound(), 'none');
    });
    test(`SP-S7.1a launch GAP inject ${provider} ${mode}: typed input cannot release the old prompt`, async t => {
      t.after(retryConfig(1));
      const l = await begin(t, provider), tab = await leaveLaunch(l);
      await runLeftover(l);
      l.mode(mode);
      const from = l.wire.mark();
      const question = 'Where is the receiving dock?';
      l.send({ type: 'send', text: question }, false, tab);
      await until(() => l.wire.since(from).some(f => f.includes(question)), 'typed provider frame');
      const afterInput = l.wire.mark(), retainedPrompt = l.leftover.lastMessage?.text === launchPrompt;
      failLeftover(l);
      await until(() => tab.seen.some(retryRefused) || l.wire.since(afterInput).length > 0, 'retry outcome');
      assert.equal(l.wire.since(afterInput).filter(f => f.includes(launchPrompt)).length, 0);
      if (retainedPrompt) assert.ok(tab.seen.some(retryRefused));
      else assert.equal(l.wire.since(afterInput).filter(f => f.includes(question)).length, 1);
    });
  }
  for (const provider of ['claude', 'codex']) for (const mode of ['frozen', 'legacy', 'hub']) {
    test(`SP-S7.1a launch GAP again ${provider} ${mode}: later retry after the unbound native ID`, async t => {
      t.after(retryConfig(1));
      const l = await begin(t, provider), tab = await leaveLaunch(l);
      await runLeftover(l);
      if (mode !== 'hub') l.mode(mode);
      const from = l.wire.mark();
      failLeftover(l);
      if (mode === 'hub') await until(() => l.wire.since(from).some(f => f.includes(launchPrompt)), 'hub retry');
      else {
        await until(() => tab.seen.some(retryRefused) || l.wire.since(from).length > 0, 'retry after the native ID');
        assert.ok(tab.seen.some(retryRefused));
      }
      assert.equal(l.wire.since(from).filter(f => f.includes(launchPrompt)).length, mode === 'hub' ? 1 : 0);
      assert.equal(l.bound(), 'none');
    });
  }
  test('SP-S7.1a launch GAP answer: a question follow-up still arrives in the leftover', async t => {
    t.after(retryConfig(1));
    const l = await begin(t, 'claude');
    await leaveLaunch(l);
    await runLeftover(l);
    l.wire.fleet.finish();
    await until(() => l.state()?.cliDone, 'completed leftover turn');
    l.mode('frozen');
    const from = l.wire.mark();
    l.state().emitSyntheticSend(JSON.stringify({ type: 'send', mode: 'edit', text: 'The answer is the north dock',
      _silent: true, _askResume: true }));
    await until(() => l.wire.since(from).some(f => f.includes('The answer is the north dock')), 'answer frame');
    assert.equal(l.wire.since(from).filter(f => f.includes('The answer is the north dock')).length, 1);
  });
  test('SP-S7.1a launch GAP unused: closing an unused reservation leaves no retry prompt', async t => {
    const l = await begin(t, 'claude');
    const released = await request(l.taskWs, { type: 'releaseAgentTurn' }, 'agentGraph');
    assert.equal(released.ok, true);
    assert.equal(l.wire.mark(), 0);
    assert.equal(l.bound(), 'none');
  });

  // A. The bind refused after the mode change, then every way the child could be written again.
  for (const mode of ['frozen', 'legacy']) {
    test(`SP-S7.1a launch BIND codex | ${mode} while the native ID is on its way: no turn/start, and later inputs`, async t => {
      const l = await begin(t, 'codex'), row = {};
      atCodexFrame = method => { if (method === 'thread/start') { atCodexFrame = undefined; queueMicrotask(() => l.mode(mode)); } };
      t.after(() => { atCodexFrame = undefined; });
      row.first = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
      row.bound = l.bound(); row.flags = l.flags();
      // The refused bind stops the Codex child, as it stops a Claude child.
      row.stopped = runtimes.find(r => r.state === l.state())?.closed;
      row.tokenAgain = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
      row.retryToken = await l.step({ type: 'retry' }, true);
      row.retryPanel = await l.step({ type: 'retry' }, false);
      assert.deepEqual([row.first.frames, row.bound, row.stopped], [['thread/start'], 'none', true], JSON.stringify(row));
    });
    test(`SP-S7.1a launch BIND claude | ${mode} before the native ID: the watchdog after the refused bind`, async t => {
      t.after(rlconfig({ watchdogEnabled: true, watchdogTimeout: 1, watchdogAutoRetries: 2, watchdogRetryDelay: 1, watchdogDelayFactor: 1 }));
      const l = await begin(t, 'claude'), row = {};
      row.first = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
      l.mode(mode);
      const from = l.wire.mark(), at = l.taskWs.seen.length;
      rltranscript(l.wire.fleet.init());
      await l.calm();
      row.refused = { events: rlevents(l.taskWs, at), kills: [...l.wire.fleet.kills], flags: l.flags(), frames: l.wire.since(from) };
      try { await until(() => l.wire.mark() > from, 'watchdog write', 14000); } catch { /* the row records that nothing came */ }
      await l.calm();
      row.watchdog = { frames: l.wire.since(from), events: rlevents(l.taskWs, at), kills: [...l.wire.fleet.kills], procs: l.wire.fleet.procs.length };
      row.bound = l.bound();
      assert.deepEqual([row.refused.frames, row.watchdog.frames, row.bound], [[], [], 'none'], JSON.stringify(row));
    });
  }
  test('SP-S7.1a launch BIND claude | frozen before the native ID, the launching socket closes on the refusal as the controller does', async t => {
    t.after(rlconfig({ watchdogEnabled: true, watchdogTimeout: 1, watchdogAutoRetries: 2, watchdogRetryDelay: 1, watchdogDelayFactor: 1 }));
    const l = await begin(t, 'claude'), row = {};
    l.taskWs.on('message', raw => { const f = JSON.parse(raw.toString()); if (f.type === 'agentRegistration' && !f.ok) l.taskWs.close(); });
    row.first = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
    l.mode('frozen');
    const from = l.wire.mark();
    rltranscript(l.wire.fleet.init());
    await settle(14000);
    row.after = { frames: l.wire.since(from), kills: [...l.wire.fleet.kills], flags: l.flags() };
    assert.deepEqual([row.after.frames, l.bound()], [[], 'none'], JSON.stringify(row));
  });
  test('SP-S7.1a launch BIND claude | frozen before the native ID, a second tab stays on the child when the launching socket closes', async t => {
    t.after(rlconfig({ watchdogEnabled: true, watchdogTimeout: 1, watchdogAutoRetries: 2, watchdogRetryDelay: 1, watchdogDelayFactor: 1 }));
    const l = await begin(t, 'claude'), row = {};
    row.first = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
    // No panel and no session: the tab joins the most recently active entry, which is the child.
    const tab = await open({}, UI_ORIGIN);
    await settle(50);
    l.taskWs.on('message', raw => { const f = JSON.parse(raw.toString()); if (f.type === 'agentRegistration' && !f.ok) l.taskWs.close(); });
    l.mode('frozen');
    const from = l.wire.mark(), at = tab.seen.length;
    rltranscript(l.wire.fleet.init());
    try { await until(() => l.wire.mark() > from, 'watchdog write', 14000); } catch { /* recorded below */ }
    row.after = { frames: l.wire.since(from), kills: [...l.wire.fleet.kills], tab: rlevents(tab, at) };
    tab.close();
    assert.deepEqual([row.after.frames, l.bound()], [[], 'none'], JSON.stringify(row));
  });

  // B. An automatic error retry whose reservation closed with the launching socket.
  for (const provider of ['claude', 'codex']) for (const mode of ['frozen', 'legacy', 'hub']) {
    test(`SP-S7.1a launch ORPHAN ${provider} | the launching socket closes during the countdown, then ${mode}`, async t => {
      t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'fixture start failure|spawn UNKNOWN', errorRetryMaxRetries: 1, errorRetryDelay: 2 }));
      const l = await begin(t, provider), row = {};
      breakStart(l);
      row.failed = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
      repair(l);
      const from = l.wire.mark();
      l.taskWs.close();
      await settle(100);
      if (mode !== 'hub') l.mode(mode);
      row.flags = l.flags();
      await settle(3000);
      row.after = { frames: l.wire.since(from), flags: l.flags() };
      if (l.wire.fleet && l.wire.mark() > from) { rltranscript(l.wire.fleet.init()); await settle(200); }
      row.bound = l.bound();
      if (mode === 'hub') {
        assert.equal(row.after.frames.filter(f => f.includes(launchPrompt)).length, 1, JSON.stringify(row));
        assert.equal(row.bound, 'none');
      } else assert.deepEqual([row.after.frames, row.bound], [[], 'none'], JSON.stringify(row));
    });
  }

  // D. A first input refused or failed before the native ID, each retry while not in hub mode, then the thaw.
  for (const provider of ['claude', 'codex']) for (const mode of ['frozen', 'legacy']) for (const useToken of [true, false]) {
    const by = useToken ? 'agent token' : 'local panel';
    test(`SP-S7.1a launch THAW ${provider} | ${mode}: Retry refused, then Retry after the thaw (${by})`, async t => {
      const l = await begin(t, provider), row = {};
      breakStart(l);
      row.failed = await l.step({ type: 'send', text: 'Plan the receiving task' }, useToken);
      repair(l);
      l.mode(mode);
      row.refused = await l.step({ type: 'retry' }, useToken);
      row.flags = l.flags();
      l.mode('hub');
      row.thawed = await l.lands(async () => l.send({ type: 'retry' }, useToken));
      assert.deepEqual([row.refused.frames, starts(row.thawed.frames), row.thawed.bound], [[], 1, true], JSON.stringify(row));
    });
    test(`SP-S7.1a launch THAW ${provider} | ${mode} during the automatic error retry, then Retry after the thaw (${by})`, async t => {
      t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'fixture start failure|spawn UNKNOWN', errorRetryMaxRetries: 1, errorRetryDelay: 1 }));
      const l = await begin(t, provider), row = {};
      breakStart(l);
      row.failed = await l.step({ type: 'send', text: 'Plan the receiving task' }, useToken);
      repair(l);
      l.mode(mode);
      const from = l.wire.mark(), at = l.taskWs.seen.length;
      await until(() => l.wire.since(from).length > 0 || l.taskWs.seen.slice(at).some(retryRefused), 'automatic retry', 6000);
      await l.calm();
      row.refused = { frames: l.wire.since(from), events: rlevents(l.taskWs, at), flags: l.flags() };
      assert.ok(l.taskWs.seen.slice(at).some(retryRefused), JSON.stringify(row.refused));
      l.mode('hub');
      row.thawed = await l.lands(async () => l.send({ type: 'retry' }, useToken));
      assert.deepEqual([row.refused.frames, starts(row.thawed.frames), row.thawed.bound], [[], 1, true], JSON.stringify(row));
    });
  }
  // Hub mode throughout: the retries an ordinary super is allowed to have still work.
  for (const provider of ['claude', 'codex']) for (const useToken of [true, false]) test(`SP-S7.1a launch HUB ${provider} | Retry in hub mode starts the child once and binds it (${useToken ? 'agent token' : 'local panel'})`, async t => {
    const l = await begin(t, provider), row = {};
    breakStart(l);
    row.failed = await l.step({ type: 'send', text: 'Plan the receiving task' }, useToken);
    repair(l);
    row.again = await l.lands(async () => l.send({ type: 'retry' }, useToken));
    assert.deepEqual([starts(row.again.frames), row.again.bound], [1, true], JSON.stringify(row));
  });
  for (const provider of ['claude', 'codex']) test(`SP-S7.1a launch HUB ${provider} | the automatic error retry in hub mode starts the child once and binds it`, async t => {
    t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'fixture start failure|spawn UNKNOWN', errorRetryMaxRetries: 1, errorRetryDelay: 1 }));
    const l = await begin(t, provider), row = {};
    breakStart(l);
    row.failed = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
    repair(l);
    const from = l.wire.mark();
    row.again = await l.lands(async () => { await until(() => l.wire.since(from).length > 0, 'automatic retry', 6000); });
    assert.deepEqual([l.wire.since(from).filter(f => /^(thread\/start|new#|resumed#)/.test(f)).length, row.again.bound], [1, true], JSON.stringify(row));
  });

  // F. The super itself becomes a pilot session after the first input failed; the mode stays hub.
  const adoptSuper = l => {
    const operation = `adopt-${randomUUID()}`;
    if (!l.owner.authority.identity(l.owner.id)) l.owner.authority.recordFirst(l.owner.id, 'plain');
    l.owner.authority.beginTransition(l.owner.id, 'adopt', operation, pilotCompany);
    l.owner.authority.resolveTransition(l.owner.id, operation, 'commit', { bindingGeneration: 1, node: { role: 'work', nodeKey: `${l.label}-adopted`, team: `${l.label}-other-team`, workspace: dir, parent: 'super' } });
  };
  for (const entry of ['automatic', 'retry']) test(`SP-S7.1a launch PILOT claude | the super becomes a pilot session after the first input failed: ${entry} writes nothing`, async t => {
    if (entry === 'automatic') t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'spawn UNKNOWN', errorRetryMaxRetries: 1, errorRetryDelay: 1 }));
    const l = await begin(t, 'claude'), row = {};
    breakStart(l);
    row.failed = await l.step({ type: 'send', text: 'Plan the receiving task' }, true);
    repair(l);
    adoptSuper(l);
    const from = l.wire.mark(), at = l.taskWs.seen.length;
    if (entry === 'retry') l.send({ type: 'retry' }, false);
    await settle(entry === 'retry' ? 400 : 1800);
    row.after = { frames: l.wire.since(from), events: rlevents(l.taskWs, at) };
    assert.deepEqual(row.after.frames, [], JSON.stringify(row));
  });
}

// The company super rows run on both builds (is this older than the slice?); the ordinary super rows on the tree only.
{
  let n = 0;
    const begin = async (t, provider, who) => {
    const label = `rl-ended-${++n}-${randomUUID().slice(0, 8)}`;
    const owner = who === 'ordinary' ? { ...(await ordinarySuperOnServer(t, label)), company: pilotCompany } : await companySuperOnServer(t, label, `rl-company-${randomUUID().slice(0, 8)}`);
    const goal = `${label}-task`;
    owner.graph.updateScope(owner.company, goal, scopeData, 0);
    const wire = rlwire(t, provider, owner.runtime), panelId = `${label}-panel`;
    const taskWs = await linkedTask(label, owner, goal, provider), token = owner.runtime.state.agentToken;
    let revision = 1;
    const l = { label, owner, goal, wire, taskWs, token, panelId, mode: mode => owner.authority.setCompanyMode(pilotCompany, mode, ++revision),
      calm: ms => rlcalm(() => wire.mark() + taskWs.seen.length, ms), bound: () => rlbound(owner, goal) ?? 'none' };
    l.state = () => listAgentStates().filter(s => s.workspaceDir === dir && s.lastMessage?.text?.includes('Plan the receiving task')).at(-1);
    l.moveScope = () => { const scope = owner.graph.readScope(owner.company, goal); owner.graph.updateScope(owner.company, goal, scope.data, scope.revision); };
    l.quiet = () => { for (const s of listAgentStates()) if (s.workspaceDir === dir) { s.errorRetry?.cancel(false); if (s.watchdog) { s.watchdog.state.active = false; if (s.watchdog.state.retryTimer) clearTimeout(s.watchdog.state.retryTimer); } } };
    t.after(() => { l.quiet(); if (l.bound() !== 'none') rlunlink(owner, l.bound()); });
    return l;
  };
  const watch = { watchdogEnabled: true, watchdogTimeout: 1, watchdogAutoRetries: 2, watchdogRetryDelay: 1, watchdogDelayFactor: 1 };
  const prompt = { type: 'send', mode: 'edit', text: 'Plan the receiving task' };

  for (const provider of ['claude', 'codex']) {
    test(`SP-S7.1a launch COMPANY ${provider}: retry after close retains company-super behavior when the scope advances`, async t => {
      t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'fixture start failure|spawn UNKNOWN',
        errorRetryMaxRetries: 1, errorRetryDelay: 2 }));
      const l = await begin(t, provider, 'company');
      if (l.wire.fleet) l.wire.fleet.switches.broken = 'spawn UNKNOWN';
      else {
        const failed = Promise.reject(Error('fixture start failure'));
        failed.catch(() => {});
        startGate = { promise: failed };
      }
      send(l.taskWs, { ...prompt, agentToken: l.token });
      await reply(l.taskWs, f => f.type === 'retry_status' && f.errorRetry, 'scheduled company retry');
      if (l.wire.fleet) l.wire.fleet.switches.broken = undefined;
      const tab = await open({}, UI_ORIGIN), from = l.wire.mark();
      l.taskWs.close();
      l.moveScope();
      await until(() => l.wire.since(from).some(f => f.includes(prompt.text)) ||
        tab.seen.some(f => f.type === 'providerNotice' && f.message === 'Input is no longer eligible for this session'), 'company retry outcome');
      assert.equal(l.wire.since(from).filter(f => f.includes(prompt.text)).length, 1);
      assert.equal(l.bound(), 'none');
    });
  }
  test('SP-S7.1a launch COMPANY refused bind: the company super cannot resend the rejected prompt', async t => {
    const l = await begin(t, 'claude', 'company');
    send(l.taskWs, { ...prompt, agentToken: l.token });
    await until(() => l.wire.mark() === 1, 'first write');
    l.moveScope();
    rltranscript(l.wire.fleet.init());
    const registration = await reply(l.taskWs, f => f.type === 'agentRegistration', 'bind result');
    assert.equal(registration.ok, false);
    const from = l.wire.mark();
    send(l.taskWs, { type: 'retry' });
    await until(() => l.wire.since(from).length || l.taskWs.seen.some(f => f.type === 'providerNotice' &&
      f.message === 'Input is no longer eligible for this session'), 'retry after bind refusal');
    assert.deepEqual(l.wire.since(from), []);
    assert.equal(l.bound(), 'none');
  });

  {
    // The socket closes while the first process runs; the process fails later, and the countdown starts after the close.
    for (const mode of ['frozen', 'legacy']) test(`SP-S7.1a launch ENDED ordinary | claude | the socket closes, ${mode}, then the first process fails with a retryable error`, async t => {
      t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'fixture capacity', errorRetryMaxRetries: 1, errorRetryDelay: 1 }));
      const l = await begin(t, 'claude', 'ordinary'), row = {};
      send(l.taskWs, { ...prompt, agentToken: l.token });
      await until(() => l.wire.mark() === 1, 'first write');
      l.taskWs.close();
      await settle(100);
      l.mode(mode);
      const from = l.wire.mark();
      l.wire.fleet.die(1, 'fixture capacity');
      await settle(2200);
      row.frames = l.wire.since(from); row.bound = l.bound();
      assert.deepEqual([row.frames, row.bound], [[], 'none'], JSON.stringify(row));
    });
    // A person's own inputs into what is left: after a refused bind, and from the launching panel after a reload.
    test('SP-S7.1a launch ENDED ordinary | claude | frozen, refused bind, then a person clicks Retry in the launching panel', async t => {
      const l = await begin(t, 'claude', 'ordinary'), row = {};
      send(l.taskWs, { ...prompt, agentToken: l.token });
      await until(() => l.wire.mark() === 1, 'first write');
      l.mode('frozen');
      rltranscript(l.wire.fleet.init());
      await l.calm();
      const from = l.wire.mark(), at = l.taskWs.seen.length;
      send(l.taskWs, { type: 'retry' });
      await l.calm();
      row.retry = { frames: l.wire.since(from), events: rlevents(l.taskWs, at) };
      assert.deepEqual(row.retry.frames, [], JSON.stringify(row));
    });
    test('SP-S7.1a launch ENDED ordinary | claude | the launching panel reloads after a failed first input, frozen, then a person clicks Retry', async t => {
      const l = await begin(t, 'claude', 'ordinary'), row = {};
      l.wire.fleet.switches.broken = 'spawn UNKNOWN';
      send(l.taskWs, { ...prompt, agentToken: l.token });
      await l.calm();
      l.wire.fleet.switches.broken = undefined;
      const id = new URL(l.taskWs.url).searchParams.get('panel');
      l.taskWs.close();
      await settle(100);
      l.mode('frozen');
      const again = await open({ panel: id }, UI_ORIGIN), from = l.wire.mark();
      send(again, { type: 'webviewReady' });
      await settle(150);
      const at = again.seen.length;
      send(again, { type: 'retry' });
      await settle(500);
      row.retry = { frames: l.wire.since(from), events: rlevents(again, at) };
      assert.deepEqual(row.retry.frames, [], JSON.stringify(row));
    });
    // The agent token and the freeze: the same leftovers cannot be used by the super itself.
    test('SP-S7.1a launch ENDED ordinary | claude | frozen, refused bind, then the super sends and retries with its token', async t => {
      const l = await begin(t, 'claude', 'ordinary'), row = {};
      send(l.taskWs, { ...prompt, agentToken: l.token });
      await until(() => l.wire.mark() === 1, 'first write');
      l.mode('frozen');
      rltranscript(l.wire.fleet.init());
      await l.calm();
      const from = l.wire.mark(), at = l.taskWs.seen.length;
      send(l.taskWs, { ...prompt, agentToken: l.token });
      await settle(200);
      send(l.taskWs, { type: 'retry', agentToken: l.token });
      await settle(200);
      send(l.taskWs, { type: 'steer', mode: 'edit', text: 'One more', agentToken: l.token });
      await l.calm();
      row.token = { frames: l.wire.since(from), events: rlevents(l.taskWs, at) };
      assert.deepEqual(row.token.frames, [], JSON.stringify(row));
    });
  }
}

{
  let n = 0;
  for (const mode of ['frozen', 'legacy']) for (const entry of ['first input from the panel', 'automatic retry that started in hub mode']) {
    test(`SP-S7.1a launch LATE codex | ${mode} | ${entry}, the socket closed, the app server still starting`, async t => {
      const automatic = entry.startsWith('automatic');
      if (automatic) t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'fixture start failure', errorRetryMaxRetries: 1, errorRetryDelay: 1 }));
      const label = `rl-late-${++n}-${randomUUID().slice(0, 8)}`, owner = { ...(await ordinarySuperOnServer(t, label)), company: pilotCompany }, goal = `${label}-task`;
      owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
      const taskWs = await linkedTask(label, owner, goal, 'codex'), from = calls.length;
      t.after(() => { for (const s of listAgentStates()) if (s.workspaceDir === dir) s.errorRetry?.cancel(false); });
      let gate;
      if (automatic) {
        const failed = Promise.reject(Error('fixture start failure')); failed.catch(() => {}); startGate = { promise: failed };
        send(taskWs, { type: 'send', mode: 'edit', text: 'Plan the receiving task' });
        await until(() => startGate === undefined, 'failed start');
        await settle(50);
        gate = startGate = deferred();
        taskWs.close();
      } else {
        gate = startGate = deferred();
        send(taskWs, { type: 'send', mode: 'edit', text: 'Plan the receiving task' });
      }
      await until(() => startGate === undefined, 'app-server start', 5000);
      if (!automatic) taskWs.close();
      await settle(100);
      owner.authority.setCompanyMode(pilotCompany, mode, 2);
      gate.resolve();
      await rlcalm(() => calls.length, 400);
      const row = { frames: calls.slice(from).map(c => c.method), bound: rlbound(owner, goal) ?? 'none' };
      assert.deepEqual(row, { frames: [], bound: 'none' });
    });
  }
  // The same with a reservation that was never linked: a local message, a retryable failure, the socket closes, the freeze.
  for (const mode of ['frozen', 'legacy']) test(`SP-S7.1a launch LATE claude | ${mode} | a reservation that was never linked, the socket closed during the error countdown`, async t => {
    t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'spawn UNKNOWN', errorRetryMaxRetries: 1, errorRetryDelay: 1 }));
    const label = `rl-never-${++n}-${randomUUID().slice(0, 8)}`, owner = await ordinarySuperOnServer(t, label), goal = `${label}-task`;
    owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
    t.after(() => { for (const s of listAgentStates()) if (s.workspaceDir === dir) s.errorRetry?.cancel(false); });
    const wire = rlwire(t, 'claude'), taskWs = await panel(label), credentials = { agentToken: owner.runtime.state.agentToken, scopeToken: owner.runtime.state.agentScopeToken };
    assert.equal((await request(taskWs, { company: pilotCompany, goal, key: 'task', worker: launchWorker('claude'), ...credentials, type: 'reserveAgentTurn', fresh: true }, 'agentGraph')).ok, true);
    await request(taskWs, { type: 'configureSession', ...credentials, providerId: 'claude', ...launchModels.claude }, 'sessionConfigured');
    wire.fleet.switches.broken = 'spawn UNKNOWN';
    const at = taskWs.seen.length;
    send(taskWs, { type: 'send', mode: 'edit', text: 'Plan the receiving task' });
    await until(() => taskWs.seen.slice(at).some(f => f.type === 'retry_status'), 'retry scheduled');
    wire.fleet.switches.broken = undefined;
    taskWs.close();
    await settle(100);
    owner.authority.setCompanyMode(pilotCompany, mode, 2);
    await settle(1800);
    const row = { frames: wire.since(0), bound: rlbound({ ...owner, company: pilotCompany }, goal) ?? 'none' };
    assert.deepEqual(row, { frames: [], bound: 'none' });
  });
}

{
  let n = 0;
  // The leftover session is a plain one for a person: a new message is delivered while frozen, and so is its own Retry.
  test('SP-S7.1a launch PLAIN claude | frozen, refused bind, then a person types something new and retries it', async t => {
    const label = `rl-plain-${++n}-${randomUUID().slice(0, 8)}`, owner = { ...(await ordinarySuperOnServer(t, label)), company: pilotCompany }, goal = `${label}-task`, row = {};
    owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
    const wire = rlwire(t, 'claude'), taskWs = await linkedTask(label, owner, goal, 'claude');
    const step = async message => { const from = wire.mark(), at = taskWs.seen.length; send(taskWs, { mode: 'edit', ...message }); await rlcalm(() => wire.mark() + taskWs.seen.length); return { frames: wire.since(from), events: rlevents(taskWs, at) }; };
    row.first = await step({ type: 'send', text: 'Plan the receiving task', agentToken: owner.runtime.state.agentToken });
    owner.authority.setCompanyMode(pilotCompany, 'frozen', 2);
    rltranscript(wire.fleet.init());
    await rlcalm(() => taskWs.seen.length);
    row.typed = await step({ type: 'send', text: 'What was this about?' });
    row.again = await step({ type: 'retry' });
    wire.fleet.finish();
    assert.deepEqual([row.typed.frames.length, row.again.frames.length], [1, 1], JSON.stringify(row));
  });
}

{
  let n = 0;
  for (const mode of ['frozen', 'legacy']) test(`SP-S7.1a launch BINDPANEL codex | ${mode} while the native ID is on its way, first input from the panel`, async t => {
    const label = `rl-bindpanel-${++n}-${randomUUID().slice(0, 8)}`, owner = { ...(await ordinarySuperOnServer(t, label)), company: pilotCompany }, goal = `${label}-task`;
    owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
    const taskWs = await linkedTask(label, owner, goal, 'codex'), from = calls.length, at = taskWs.seen.length;
    atCodexFrame = method => { if (method === 'thread/start') { atCodexFrame = undefined; queueMicrotask(() => owner.authority.setCompanyMode(pilotCompany, mode, 2)); } };
    t.after(() => { atCodexFrame = undefined; });
    send(taskWs, { type: 'send', mode: 'edit', text: 'Plan the receiving task' });
    await rlcalm(() => calls.length + taskWs.seen.length, 400);
    const row = { frames: calls.slice(from).map(c => c.method), events: rlevents(taskWs, at), bound: rlbound(owner, goal) ?? 'none' };
    assert.deepEqual([row.frames, row.bound], [['thread/start'], 'none'], JSON.stringify(row));
  });
}

// They assert only that the launch works; the recorded frames and events are compared between the two builds.
{
  const owners = {
    'other company, pilot hub': (t, l, c) => companySuperOnServer(t, l, c),
    'pilot company, legacy': (t, l) => companySuperOnServer(t, l, pilotCompany, 'legacy'),
  };
  let n = 0;
  const start = async (t, who, make, provider) => {
    const label = `rl-diff-${++n}-${randomUUID().slice(0, 8)}`, owner = await make(t, label, `rl-company-${randomUUID().slice(0, 8)}`), goal = `${label}-task`;
    owner.graph.updateScope(owner.company, goal, scopeData, 0);
    const wire = rlwire(t, provider, owner.runtime), taskWs = await linkedTask(label, owner, goal, provider);
    const token = owner.runtime.state.agentToken;
    // One input through one entry: frames on the wire, events on the socket that sent it and on the launching socket.
    const step = async (ws, message, useToken) => {
      const from = wire.mark(), own = ws.seen.length, launch = taskWs.seen.length;
      send(ws, { mode: 'edit', ...message, ...(useToken ? { agentToken: token } : {}) });
      await rlcalm(() => wire.mark() + ws.seen.length + taskWs.seen.length);
      return { frames: wire.since(from), events: rlevents(ws, own), ...(ws === taskWs ? {} : { launching: rlevents(taskWs, launch) }) };
    };
    return { label, owner, goal, wire, taskWs, token, step };
  };
  const finish = async (l, bound) => {
    if (l.wire.fleet) l.wire.fleet.finish();
    else { const own = runtimes.find(r => r.state.sessionId === bound); if (own?.busy) own.receive('turn/completed', { threadId: own.threadId, turn: { id: own.activeTurnId, status: 'completed' } }); }
    await rlcalm(() => l.taskWs.seen.length);
  };
  for (const [who, make] of Object.entries(owners)) for (const provider of ['codex', 'claude']) for (const first of ['token', 'panel']) {
    test(`SP-S7.1a launch DIFF launch | ${who} | ${provider} | first input from the ${first}`, async t => {
      const l = await start(t, who, make, provider), row = {};
      row.first = await l.step(l.taskWs, { type: 'send', text: 'Plan the receiving task' }, first === 'token');
      if (provider === 'claude') {
        // Claude has the prompt before it reports a session ID: inputs in that window.
        row.beforeId = { token: await l.step(l.taskWs, { type: 'send', text: 'Early fact one' }, true), panel: await l.step(l.taskWs, { type: 'send', text: 'Early fact two' }, false),
          steer: await l.step(l.taskWs, { type: 'steer', text: 'Early fact three' }, false), steerToken: await l.step(l.taskWs, { type: 'steer', text: 'Early fact four' }, true) };
        const mark = l.taskWs.seen.length;
        rltranscript(l.wire.fleet.init());
        await rlcalm(() => l.taskWs.seen.length);
        row.init = rlevents(l.taskWs, mark);
      }
      const bound = rlbound(l.owner, l.goal);
      row.bound = !!bound;
      assert.ok(bound, JSON.stringify(row));
      const ownerTab = await open({ panel: `${l.label}-owner`, session: bound }, UI_ORIGIN);
      send(ownerTab, { type: 'webviewReady' });
      await rlcalm(() => ownerTab.seen.length);
      row.midTurn = { token: await l.step(l.taskWs, { type: 'send', text: 'Fact one' }, true), panel: await l.step(l.taskWs, { type: 'send', text: 'Fact two' }, false),
        ownerTab: await l.step(ownerTab, { type: 'send', text: 'Fact three' }, false), steerToken: await l.step(l.taskWs, { type: 'steer', text: 'Fact four' }, true),
        steerPanel: await l.step(l.taskWs, { type: 'steer', text: 'Fact five' }, false), steerOwner: await l.step(ownerTab, { type: 'steer', text: 'Fact six' }, false) };
      const end = l.taskWs.seen.length;
      await finish(l, bound);
      row.end = rlevents(l.taskWs, end);
      row.nextTurn = await l.step(l.taskWs, { type: 'send', text: 'Second turn' }, true);
      await finish(l, bound);
      row.retryAfter = await l.step(ownerTab, { type: 'retry' }, false);
      await finish(l, bound);
      rlunlink(l.owner, bound);
      const sent = row.first.frames.length > 0 && Object.values(row.midTurn).every(s => s.frames.length === 1);
      assert.ok(sent, JSON.stringify(row));
      const messages = ['Fact one', 'Fact two', 'Fact three', 'Fact four', 'Fact five', 'Fact six'];
      assert.ok(Object.values(row.midTurn).every((step, index) => step.frames[0].endsWith(':' + messages[index])), JSON.stringify(row));
    });
  }
  // A first input that fails before the child has a session ID, then each way to try again. It must start once and bind.
  const fail = { codex: l => { const failed = Promise.reject(Error('fixture start failure')); failed.catch(() => {}); startGate = { promise: failed }; },
    claude: l => { l.wire.fleet.switches.broken = 'spawn UNKNOWN'; } };
  for (const [who, make] of Object.entries(owners)) for (const provider of ['codex', 'claude']) for (const again of ['retry panel', 'retry token', 'send panel', 'send token']) {
    test(`SP-S7.1a launch DIFF again | ${who} | ${provider} | ${again}`, async t => {
      const l = await start(t, who, make, provider), row = {};
      fail[provider](l);
      row.failed = await l.step(l.taskWs, { type: 'send', text: 'Plan the receiving task' }, true);
      if (l.wire.fleet) l.wire.fleet.switches.broken = undefined;
      const [type, by] = again.split(' ');
      row.again = await l.step(l.taskWs, type === 'retry' ? { type } : { type, text: 'Plan the receiving task' }, by === 'token');
      if (l.wire.fleet) { const mark = l.taskWs.seen.length; l.wire.fleet.init(); await rlcalm(() => l.taskWs.seen.length); row.init = rlevents(l.taskWs, mark); }
      const bound = rlbound(l.owner, l.goal);
      row.bound = !!bound;
      const end = l.taskWs.seen.length;
      if (bound) await finish(l, bound);
      row.end = rlevents(l.taskWs, end);
      rlunlink(l.owner, bound);
      assert.deepEqual([row.bound, row.again.frames.filter(f => /^(turn\/start|new#|resumed#)/.test(f)).length], [true, 1], JSON.stringify(row));
    });
  }
  // The automatic error retry of the same failure.
  for (const [who, make] of Object.entries(owners)) for (const provider of ['codex', 'claude']) {
    test(`SP-S7.1a launch DIFF automatic | ${who} | ${provider}`, async t => {
      t.after(rlconfig({ watchdogEnabled: true, errorRetryPatterns: 'fixture start failure|spawn UNKNOWN', errorRetryMaxRetries: 2, errorRetryDelay: 1 }));
      const l = await start(t, who, make, provider), row = {};
      fail[provider](l);
      row.failed = await l.step(l.taskWs, { type: 'send', text: 'Plan the receiving task' }, true);
      if (l.wire.fleet) l.wire.fleet.switches.broken = undefined;
      const from = l.wire.mark(), mark = l.taskWs.seen.length;
      await until(() => l.wire.mark() > from, 'automatic retry', 5000);
      await rlcalm(() => l.wire.mark() + l.taskWs.seen.length);
      row.again = { frames: l.wire.since(from), events: rlevents(l.taskWs, mark) };
      if (l.wire.fleet) { const at = l.taskWs.seen.length; l.wire.fleet.init(); await rlcalm(() => l.taskWs.seen.length); row.init = rlevents(l.taskWs, at); }
      const bound = rlbound(l.owner, l.goal);
      row.bound = !!bound;
      const end = l.taskWs.seen.length;
      if (bound) await finish(l, bound);
      row.end = rlevents(l.taskWs, end);
      rlunlink(l.owner, bound);
      assert.deepEqual([row.bound, row.again.frames.filter(f => /^(turn\/start|new#|resumed#)/.test(f)).length], [true, 1], JSON.stringify(row));
    });
  }
}

// Recorded on both builds and compared: a launch input whose sender left before the frame.
{
  const owners = {
    'other company, pilot hub': (t, l, c) => companySuperOnServer(t, l, c),
    'pilot company, legacy': (t, l) => companySuperOnServer(t, l, pilotCompany, 'legacy'),
  };
  let n = 0;
  for (const [who, make] of Object.entries(owners)) for (const first of ['token']) for (const event of ['the socket closes', 'a new conversation in the launching panel', 'nothing']) {
    test(`SP-S7.1a launch INNER codex | ${who} | first input from the ${first} waits for the app server | ${event}`, async t => {
      const label = `rl-inner-${++n}-${randomUUID().slice(0, 8)}`, owner = await make(t, label, `rl-company-${randomUUID().slice(0, 8)}`), goal = `${label}-task`, row = {};
      owner.graph.updateScope(owner.company, goal, scopeData, 0);
      const taskWs = await linkedTask(label, owner, goal, 'codex'), gate = startGate = deferred(), from = calls.length, at = taskWs.seen.length;
      send(taskWs, { type: 'send', mode: 'edit', text: 'Plan the receiving task', ...(first === 'token' ? { agentToken: owner.runtime.state.agentToken } : {}) });
      await until(() => startGate === undefined, 'app-server start');
      if (event === 'the socket closes') taskWs.close();
      if (event.startsWith('a new conversation')) send(taskWs, { type: 'newSession' });
      await settle(150);
      gate.resolve();
      await rlcalm(() => calls.length + taskWs.seen.length, 300);
      row.frames = calls.slice(from).map(c => c.method);
      row.events = rlevents(taskWs, at);
      row.bound = !!rlbound(owner, goal);
      for (const r of runtimes.filter(r => r.busy && r.state.lastMessage?.text === 'Plan the receiving task')) r.receive('turn/completed', { threadId: r.threadId, turn: { id: r.activeTurnId, status: 'completed' } });
      await settle(50);
      rlunlink(owner, rlbound(owner, goal));
      const written = event === 'nothing' ? ['thread/start', 'turn/start'] : [];
      assert.deepEqual([row.frames, row.bound], [written, event === 'nothing'], JSON.stringify(row));
    });
  }
}

// An ordinary-only task launch accepted in hub mode. Its first input fails before a native session ID, so Argus schedules
// an automatic retry. The launch's reservation then closes, the company leaves hub mode, and the retry timer fires. The
// launch check in sendSession looks the reservation up when the retry starts; the expected number of native writes is zero.
{
  const rlConfig = () => require(path.join(out, 'backend/config'));
  const rlSettings = (t, patch) => {
    const config = rlConfig(), kept = config.readConfig(true);
    assert.equal(config.writeConfig({ ...kept, ...patch }), true);
    t.after(() => { config.writeConfig(kept); for (const state of listAgentStates()) state.errorRetry?.cancel(false); });
  };
  const rlSaid = (ws, mark) => ws.seen.slice(mark).filter(f => ['providerNotice', 'error', 'retry_status', 'agentRegistration', 'done'].includes(f.type))
    .map(f => f.type === 'agentRegistration' ? `registration:${f.ok ? 'ok' : f.error?.code}` : f.type === 'retry_status' ? 'retry_status' : `${f.type}:${f.code ?? f.message ?? f.text ?? ''}`);
  const denied = ws => ws.seen.some(f => f.type === 'providerNotice' && f.message === 'Input is no longer eligible for this session');
  async function rlLaunch(t, label, provider) {
    const owner = await ordinarySuperOnServer(t, label), goal = `${label}-task`;
    owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
    const taskWs = await linkedTask(label, { ...owner, company: pilotCompany }, goal, provider);
    const fake = provider === 'claude' ? fakeClaudeSpawn(t) : undefined;
    const wire = () => fake ? fake.writes.length : calls.length;
    const since = mark => fake ? fake.writes.slice(mark).map(() => 'stdin') : calls.slice(mark).map(call => call.method);
    const input = () => send(taskWs, { type: 'send', agentToken: owner.runtime.state.agentToken, mode: 'edit', text: 'Plan the receiving task' });
    const bound = () => owner.graph.readScope(pilotCompany, goal).data.workers.task?.sessionId ?? 'none';
    return { ...owner, goal, taskWs, fake, wire, since, input, bound };
  }
  const rlClose = {
    'the launching connection closes': async l => { l.taskWs.close(); await settle(200); },
    'the launching panel starts another conversation': async l => { send(l.taskWs, { type: 'newSession' }); await settle(200); },
    'the launching connection releases its reservation': async l => { const answer = await request(l.taskWs, { type: 'releaseAgentTurn' }, 'agentGraph'); assert.equal(answer.ok, true); await settle(100); },
  };
  // What an unbound child does next: its session ID arrives, and the task still has no orchestrator.
  const rlAfter = async (l, seen) => {
    if (!l.fake || !seen.written.length) return;
    l.fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
    await settle(150);
  };
  for (const provider of ['claude', 'codex']) for (const [how, close] of Object.entries(rlClose)) for (const mode of ['frozen', 'legacy']) {
    test(`SP-S7.1a launch ORPHAN ${provider} ${mode}: the automatic error retry writes nothing after ${how}`, async t => {
      rlSettings(t, { watchdogEnabled: true, errorRetryPatterns: 'fixture capacity', errorRetryMaxRetries: 1, errorRetryDelay: 2 });
      const l = await rlLaunch(t, `rl-orphan-${provider}-${mode}-${Object.keys(rlClose).indexOf(how)}`, provider);
      const mark = l.taskWs.seen.length;
      if (provider === 'codex') { const failed = Promise.reject(Error('fixture capacity')); failed.catch(() => {}); startGate = { promise: failed }; l.input(); }
      else { l.input(); await until(() => l.fake.writes.length === 1, 'first write'); l.fake.proc.stderr.emit('data', Buffer.from('fixture capacity')); l.fake.proc.emit('close', 1); }
      await reply(l.taskWs, f => f.type === 'retry_status' && f.errorRetry, 'scheduled retry');
      const frames = l.wire(), seen = { said: rlSaid(l.taskWs, mark) };
      const tab = await open({}, UI_ORIGIN);
      await close(l);
      l.authority.setCompanyMode(pilotCompany, mode, 2);
      seen.beforeRetry = l.since(frames);
      await until(() => denied(tab) || l.since(frames).length > 0, 'orphan retry outcome');
      seen.written = l.since(frames);
      await rlAfter(l, seen);
      seen.bound = l.bound();
      assert.deepEqual([seen.beforeRetry, seen.written, denied(tab), seen.bound], [[], [], true, 'none']);
    });
  }
  // The watchdog's own retry: no CLI event before the timeout, the process is killed and the input is sent again.
  for (const [how, close] of Object.entries(rlClose)) test(`SP-S7.1a launch ORPHAN claude frozen: the watchdog retry writes nothing after ${how}`, async t => {
    rlSettings(t, { watchdogEnabled: true, watchdogTimeout: 1, watchdogAutoRetries: 1, watchdogRetryDelay: 1, watchdogDelayFactor: 1 });
    const l = await rlLaunch(t, `rl-orphan-watchdog-${Object.keys(rlClose).indexOf(how)}`, 'claude');
    const mark = l.taskWs.seen.length;
    l.input();
    await until(() => l.fake.writes.length === 1, 'first write');
    await until(() => l.taskWs.seen.slice(mark).some(f => f.type === 'retry_status' && f.autoRetry), 'watchdog retry scheduled', 9000);
    l.fake.proc.emit('close', null);
    const frames = l.wire(), seen = {};
    await close(l);
    l.authority.setCompanyMode(pilotCompany, 'frozen', 2);
    seen.beforeRetry = l.since(frames);
    await settle(1700);
    seen.written = l.since(frames);
    await rlAfter(l, seen);
    seen.bound = l.bound();
    assert.deepEqual([seen.beforeRetry, seen.written], [[], []]);
  });
  // The company leaves hub mode after the prompt was written: the bind refuses and kills the child. Nothing may send the
  // prompt a second time, whether the launching connection stays or not.
  for (const mode of ['frozen', 'legacy']) test(`SP-S7.1a launch REBOUND claude ${mode}: no automatic retry sends the prompt again after a refused bind`, async t => {
    rlSettings(t, { watchdogEnabled: true, watchdogTimeout: 1, watchdogAutoRetries: 1, watchdogRetryDelay: 1, watchdogDelayFactor: 1 });
    const l = await rlLaunch(t, `rl-rebound-${mode}`, 'claude');
    const mark = l.taskWs.seen.length;
    l.input();
    await until(() => l.fake.writes.length === 1, 'first write');
    l.authority.setCompanyMode(pilotCompany, mode, 2);
    l.fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
    const registration = await reply(l.taskWs, f => f.type === 'agentRegistration', 'refused bind');
    l.fake.proc.emit('close', null);
    const frames = l.wire(), seen = { registration: registration.ok ? 'ok' : registration.error?.code, kills: l.fake.kills.length };
    await settle(8500);
    seen.written = l.since(frames);
    seen.said = rlSaid(l.taskWs, mark);
    seen.bound = l.bound();
    assert.deepEqual([seen.registration === 'ok', seen.written, seen.bound], [false, [], 'none']);
  });
  // Controls. Open reservation: refused. Hub mode: the retry still goes out after the reservation closed, as on 05b1fdc.
  test('SP-S7.1a launch ORPHAN control: with the reservation open the frozen retry writes nothing and is reported', async t => {
    rlSettings(t, { watchdogEnabled: true, errorRetryPatterns: 'fixture capacity', errorRetryMaxRetries: 1, errorRetryDelay: 1 });
    const l = await rlLaunch(t, 'rl-orphan-control-open', 'claude'), mark = l.taskWs.seen.length;
    l.input(); await until(() => l.fake.writes.length === 1, 'first write'); l.fake.proc.stderr.emit('data', Buffer.from('fixture capacity')); l.fake.proc.emit('close', 1);
    await reply(l.taskWs, f => f.type === 'retry_status' && f.errorRetry, 'scheduled retry');
    const frames = l.wire();
    l.authority.setCompanyMode(pilotCompany, 'frozen', 2);
    await until(() => denied(l.taskWs) || l.since(frames).length > 0, 'retry outcome');
    const seen = { written: l.since(frames), said: rlSaid(l.taskWs, mark) };
    assert.deepEqual([seen.written, denied(l.taskWs)], [[], true]);
  });
  test('SP-S7.1a launch ORPHAN control: in hub mode the retry goes out after the launching connection closed', async t => {
    rlSettings(t, { watchdogEnabled: true, errorRetryPatterns: 'fixture capacity', errorRetryMaxRetries: 1, errorRetryDelay: 1 });
    const l = await rlLaunch(t, 'rl-orphan-control-hub', 'claude');
    l.input(); await until(() => l.fake.writes.length === 1, 'first write'); l.fake.proc.stderr.emit('data', Buffer.from('fixture capacity')); l.fake.proc.emit('close', 1);
    await reply(l.taskWs, f => f.type === 'retry_status' && f.errorRetry, 'scheduled retry');
    const frames = l.wire();
    l.taskWs.close();
    await settle(1900);
    const seen = { written: l.since(frames) };
    await rlAfter(l, seen);
    seen.bound = l.bound();
    assert.deepEqual([seen.written, seen.bound], [['stdin'], 'none']);
  });
}

// How long the window stays open: the launching connection closes during the first countdown and the provider keeps failing
// with a retryable error. The company is frozen only after two orphan attempts; the third attempt must write nothing.
{
  test('SP-S7.1a launch ORPHANREPEAT claude: later automatic retries of a closed launch still write after a freeze', async t => {
    const config = require(path.join(out, 'backend/config')), kept = config.readConfig(true);
    assert.equal(config.writeConfig({ ...kept, watchdogEnabled: true, errorRetryPatterns: 'fixture capacity', errorRetryMaxRetries: 3, errorRetryDelay: 1 }), true);
    t.after(() => { config.writeConfig(kept); for (const state of listAgentStates()) state.errorRetry?.cancel(false); });
    const label = 'rl-orphan-repeat', owner = await ordinarySuperOnServer(t, label), goal = `${label}-task`;
    owner.graph.updateScope(pilotCompany, goal, scopeData, 0);
    const taskWs = await linkedTask(label, { ...owner, company: pilotCompany }, goal, 'claude'), fake = fakeClaudeSpawn(t);
    const failNow = () => { fake.proc.stderr.emit('data', Buffer.from('fixture capacity')); fake.proc.emit('close', 1); };
    send(taskWs, { type: 'send', agentToken: owner.runtime.state.agentToken, mode: 'edit', text: 'Plan the receiving task' });
    await until(() => fake.writes.length === 1, 'first write'); failNow();
    await reply(taskWs, f => f.type === 'retry_status' && f.errorRetry, 'scheduled retry');
    taskWs.close();
    await until(() => fake.writes.length === 2, 'first orphan retry', 5000); failNow();
    await until(() => fake.writes.length === 3, 'second orphan retry', 5000); failNow();
    await settle(100);
    owner.authority.setCompanyMode(pilotCompany, 'frozen', 2);
    const frames = fake.writes.length;
    await settle(1800);
    const seen = { beforeFreeze: frames, afterFreeze: fake.writes.length - frames };
    assert.equal(seen.afterFreeze, 0);
  });
}

// A task launch by a super in the company slot, through every entry that can write before the child has a session ID, and a
// worker launch with inputs during its first turn. The rows use only helpers that the 05b1fdc suite also has, so the same
// file runs on both builds; the printed lines are compared between them.
{
  const rlwQuiet = t => {
    const config = require(path.join(out, 'backend/config')), kept = config.readConfig(true);
    return patch => { assert.equal(config.writeConfig({ ...kept, ...patch }), true); t.after(() => { config.writeConfig(kept); for (const state of listAgentStates()) state.errorRetry?.cancel(false); }); };
  };
  async function rlwSuper(t, label, company, mode, register = true) {
    const parent = await panel(`${label}-parent`), runtime = await firstTurn(parent, 'Prepare receiving');
    await complete(runtime);
    const authority = isolatedPilot(t);
    if (mode) authority.setCompanyMode(pilotCompany, mode, 2);
    const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store, id = runtime.state.sessionId;
    graph.putNodes([{ id, company, goal: `${label}-coordination`, role: 'orchestrator', providerId: 'codex', workspace: dir, title: 'Coordination', createdAt: 1, updatedAt: 1 }]);
    if (register) {
      const registered = await request(parent, { type: 'registerAgentSuper', company, agentToken: runtime.state.agentScopeToken }, 'agentGraph');
      assert.equal(registered.ok, true, JSON.stringify(registered));
      t.after(() => { const db = new (require('node:sqlite').DatabaseSync)(graph.file); try { db.prepare('DELETE FROM graph_super_registration WHERE sessionId=?').run(id); } finally { db.close(); } });
    }
    return { authority, runtime, graph, id, company };
  }
  async function rlwLinked(label, { runtime, graph, id, company }, goal, provider, role = 'orchestrator', key = 'task') {
    const fields = { company, goal }, taskWs = await panel(label);
    const worker = { role, providerId: provider, model: provider === 'codex' ? 'scub-model' : '', effort: '', workspace: dir, title: 'Task', profile: 'normal', sessionId: null };
    const credentials = { agentToken: runtime.state.agentToken, ...(role === 'orchestrator' ? { scopeToken: runtime.state.agentScopeToken } : {}) };
    const reserved = await request(taskWs, { ...fields, key, worker, ...credentials, type: 'reserveAgentTurn', fresh: true }, 'agentGraph');
    assert.equal(reserved.ok, true, JSON.stringify(reserved));
    const configured = await request(taskWs, { type: 'configureSession', ...credentials, providerId: provider, model: worker.model, effort: '' }, 'sessionConfigured');
    assert.equal(configured.type, 'sessionConfigured', JSON.stringify(configured));
    const linked = await request(taskWs, { ...fields, key, worker, ...credentials, type: 'linkAgents', child: null, parent: id,
      expectedRevision: graph.readScope(company, goal).revision }, 'agentGraph');
    assert.equal(linked.pending, true, JSON.stringify(linked));
    return taskWs;
  }
  const rlwTypes = (ws, mark) => ws.seen.slice(mark).map(f => f.type === 'agentRegistration' ? `registration:${f.ok ? 'ok' : f.error?.code}`
    : f.type === 'providerNotice' ? `notice:${f.code ?? f.message}` : f.type === 'error' ? `error:${f.text}` : f.type).filter(type => !['log', 'agentGraph', 'activeSessions', 'agentGraphChanged', 'token_update'].includes(type));
  const rlwInit = fake => fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
  const rlwEnd = async (owner, goal, key, fake) => {
    const child = owner.graph.readScope(owner.company, goal).data.workers[key]?.sessionId;
    if (child && owner.graph.snapshot().edges.some(e => e.from === owner.id && e.to === child && e.kind === 'delegates')) owner.graph.unlink(owner.id, child, 'delegates');
    if (fake) fake.finish();
    else { const own = runtimes.find(r => r.state.sessionId === child); if (own?.busy) await complete(own); }
    await settle(80);
    return child ?? 'none';
  };
  for (const provider of ['claude', 'codex']) {
    // The commit effect of the original admission: the first turn is known as started, so the child may finalize its own scope.
    test(`SP-S7.1a launch WRAP ${provider}: a task child archives its own scope during its first turn`, async t => {
      const label = `rl-wrap-archive-${provider}`, owner = await rlwSuper(t, label, `co-${label}`), goal = `${label}-task`, { company, graph } = owner;
      graph.updateScope(company, goal, scopeData, 0);
      const taskWs = await rlwLinked(label, owner, goal, provider), fake = provider === 'claude' ? fakeClaudeSpawn(t) : undefined, mark = taskWs.seen.length;
      send(taskWs, { type: 'send', mode: 'edit', text: 'Plan the receiving task', agentToken: owner.runtime.state.agentToken });
      if (fake) { await until(() => fake.writes.length === 1, 'first write'); rlwInit(fake); }
      await until(() => taskWs.seen.slice(mark).some(f => f.type === 'agentRegistration'), 'registration');
      await settle(300);
      const child = graph.readScope(company, goal).data.workers.task?.sessionId, state = listAgentStates().find(s => s.sessionId === child);
      assert.ok(state?.agentScopeToken, 'child credential');
      const observer = await open({}, UI_ORIGIN);
      const archived = await request(observer, { type: 'archiveAgentScope', company, goal, agentToken: state.agentScopeToken }, 'agentGraph');
      const seen = { frames: rlwTypes(taskWs, mark), archive: archived.ok ? 'ok' : archived.error?.code };
      if (archived.ok) assert.equal((await request(observer, { type: 'unarchiveAgentScope', company, goal, agentToken: state.agentScopeToken }, 'agentGraph')).ok, true);
      await rlwEnd(owner, goal, 'task', fake);
      assert.equal(seen.archive, 'ok');
    });
    // The original admission's own check: a steer needs a running turn, so after a failed first input it writes nothing.
    for (const token of [true, false]) test(`SP-S7.1a launch WRAP ${provider}: a steer after a failed first input writes nothing (${token ? 'agent token' : 'local panel'})`, async t => {
      const label = `rl-wrap-steer-${provider}-${token ? 'token' : 'panel'}`, set = rlwQuiet(t);
      set({ errorRetryPatterns: '' });
      const owner = await rlwSuper(t, label, `co-${label}`), goal = `${label}-task`, credentials = { agentToken: owner.runtime.state.agentToken };
      owner.graph.updateScope(owner.company, goal, scopeData, 0);
      const taskWs = await rlwLinked(label, owner, goal, provider), fake = provider === 'claude' ? fakeClaudeSpawn(t) : undefined, mark = taskWs.seen.length;
      const first = { type: 'send', mode: 'edit', text: 'Plan the receiving task', ...credentials };
      if (fake) { send(taskWs, first); await until(() => fake.writes.length === 1, 'first write'); fake.proc.stderr.emit('data', Buffer.from('fixture failure')); fake.proc.emit('close', 1); }
      else { const failed = Promise.reject(Error('fixture failure')); failed.catch(() => {}); startGate = { promise: failed }; send(taskWs, first); }
      await until(() => taskWs.seen.slice(mark).some(f => f.type === 'error'), 'first failure');
      await settle(100);
      const frames = fake ? fake.writes.length : calls.length, again = taskWs.seen.length;
      send(taskWs, { type: 'steer', mode: 'edit', text: 'Also count the returns', ...(token ? credentials : {}) });
      await settle(500);
      const seen = { written: fake ? fake.writes.slice(frames).map(() => 'stdin') : calls.slice(frames).map(c => c.method), frames: rlwTypes(taskWs, again) };
      if (fake && seen.written.length) { rlwInit(fake); await settle(100); }
      await rlwEnd(owner, goal, 'task', fake);
      assert.deepEqual(seen.written, []);
    });
  }
}


test('SP-S6 an unrelated scope cannot name a pilot orchestrator or worker', async t => {
  isolatedPilot(t);
  const ws = await panel('pilot-scope-identities');
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
  const sends = admits.length;
  const references = [
    { orchestratorConfiguration: { sessionId: pilotSuper } },
    { coordinatorConfiguration: { sessionId: pilotSuper } },
    { workers: { receiving: { sessionId: pilotWorker, workspace: dir, role: 'work', providerId: 'codex',
      title: 'Receiving', model: '', effort: '', profile: 'normal' } } },
  ];
  for (const [index, data] of references.entries()) {
    const goal = 'unrelated-reference-' + index;
    const response = await request(ws, { type: 'updateAgentScope', company: pilotCompany,
      goal, expectedRevision: 0, data: { ...scopeData, ...data } }, 'agentGraph');
    assert.deepEqual(response.error, { code: 'hub_s3b_only', message: 'This pilot command requires S3b' });
    assert.equal(graph.readScope(pilotCompany, goal), undefined);
  }
  assert.equal(admits.length, sends);
});

const unavailableMembership = new Set();
for (const type of ['archiveAgentScope', 'unarchiveAgentScope', 'updateAgentScope']) {
  test(`SP-S6 correction: ${type} checks stored membership`, async t => {
    isolatedPilot(t);
    const ws = await panel('stored-pilot-membership');
    const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
    const goal = 'stored-' + type;
    const fields = { company: pilotCompany, goal };
    if (!graph.snapshot().nodes.some(node => node.id === pilotWorker)) graph.putNodes([{
      id: pilotWorker, ...fields, role: 'work', providerId: 'codex', workspace: dir, title: 'Inventory', createdAt: 1, updatedAt: 1,
    }]);
    const data = { ...scopeData, workers: { receiving: { sessionId: pilotWorker, workspace: dir,
      role: 'work', providerId: 'codex', title: 'Inventory', model: '', effort: '', profile: 'normal' } } };
    graph.updateScope(pilotCompany, goal, data, 0);
    const before = graph.readScope(pilotCompany, goal);
    if (type === 'unarchiveAgentScope') graph.archiveScope(pilotCompany, goal, () => null);
    const response = await request(ws, { ...fields, type, expectedRevision: before.revision, data: null }, 'agentGraph');
    assert.equal(response.error?.code, 'hub_s3b_only', JSON.stringify(response));
    assert.deepEqual(graph.readScope(pilotCompany, goal), type === 'unarchiveAgentScope' ? undefined : before);
    assert.equal(graph.listArchivedScopes(pilotCompany).some(scope => scope.goal === goal), type === 'unarchiveAgentScope');
  });
}

for (const supplied of [true, false]) test(`SP-S6 correction: relationship checks ${supplied ? 'supplied' : 'stored'} endpoint goals`, async t => {
  isolatedPilot(t);
  const ws = await panel('pilot-endpoint-goal');
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
  const parent = 'codex:' + randomUUID(), child = 'codex:' + randomUUID();
  const node = (id, role, goal) => ({ id, role, goal, company: pilotCompany, workspace: dir,
    providerId: 'codex', title: 'Inventory', createdAt: 1, updatedAt: 1 });
  const nodes = [node(parent, 'orchestrator', 'ordinary'), node(child, 'work', pilotGoal)];
  if (!supplied) graph.putNodes(nodes);
  const response = await request(ws, { type: 'linkAgents', company: pilotCompany, goal: 'ordinary',
    parent, child, kind: 'delegates', ...(supplied && { nodes }) }, 'agentGraph');
  assert.equal(response.error?.code, 'hub_s3b_only', JSON.stringify(response));
  assert.equal(graph.snapshot().edges.some(edge => edge.from === parent && edge.to === child), false);
});

for (const [target, late, activatePilot] of [
  ['parent', false], ['parent', true],
  ['sibling', false], ['sibling', true, true], ['parent goal', false], ['parent goal', true],
]) test(`SP-S6 delayed link checks the ${target} ${late ? 'at binding' : 'before input'}`, async t => {
  const parentWs = await panel('pending-ordinary-parent');
  const parent = await firstTurn(parentWs, 'Prepare receiving');
  await complete(parent);
  const authority = isolatedPilot(t);
  const workerWs = await panel('pending-ordinary-worker');
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService().store;
  const fields = { company: pilotCompany, goal: 'pending-receiving-' + randomUUID() };
  const parentGoal = 'receiving-parent-' + randomUUID();
  const id = parent.state.sessionId, sibling = 'codex:' + randomUUID();
  if (target === 'parent goal') graph.putNodes([{ id, company: pilotCompany, goal: parentGoal, role: 'orchestrator',
    workspace: dir, providerId: 'codex', title: 'Receiving', createdAt: 1, updatedAt: 1 }]);
  if (activatePilot) authority.setCompanyMode(pilotCompany, 'legacy', 2);
  const worker = { role: target === 'sibling' ? 'review' : 'work', providerId: 'claude', model: '', effort: '', workspace: dir,
    title: 'Receiving', profile: 'normal', sessionId: null };
  const data = target === 'sibling' ? { ...scopeData, workers: { receiving: { ...worker, providerId: 'codex',
    role: 'work', model: 'inventory-model', effort: 'low', sessionId: sibling } } } : scopeData;
  if (target === 'sibling') graph.putNodes([{ id: sibling, ...fields, role: 'work', workspace: dir,
    providerId: 'codex', title: 'Receiving', createdAt: 1, updatedAt: 1 }]);
  const scope = graph.updateScope(fields.company, fields.goal, data, 0);
  const claim = { ...fields, key: 'worker', worker };
  assert.equal((await request(workerWs, { ...claim, type: 'reserveAgentTurn', fresh: true }, 'agentGraph')).ok, true);
  await request(workerWs, { type: 'configureSession', providerId: 'claude', model: '', effort: '' }, 'sessionConfigured');
  const link = { ...claim, type: 'linkAgents', child: null, parent: id, parentProviderId: 'codex', expectedRevision: scope.revision };
  const linked = await request(workerWs, link, 'agentGraph');
  assert.equal(linked.pending, true, JSON.stringify(linked));
  const adopt = () => {
    const adopted = target === 'parent' ? id : sibling;
    authority.recordFirst(adopted, 'plain');
    authority.beginTransition(adopted, 'adopt', 'pending-adoption', pilotCompany);
    authority.resolveTransition(adopted, 'pending-adoption', 'commit', { bindingGeneration: 1,
      ...(target === 'parent goal' && { node: { role: 'work', nodeKey: 'receiving', team: parentGoal, workspace: dir, parent: 'super' } }) });
    if (activatePilot) authority.setCompanyMode(pilotCompany, 'hub', 3);
  };
  const fake = fakeClaudeSpawn(t);
  if (!late) adopt();
  if (!late && target === 'parent goal') {
    assert.equal((await request(workerWs, link, 'agentGraph')).error?.code, 'hub_s3b_only');
  }
  send(workerWs, { type: 'send', text: 'Count receiving stock' });
  await until(() => fake.writes.length || workerWs.seen.some(f => f.type === 'providerNotice'), 'worker input disposition');
  if (late) {
    assert.equal(fake.writes.length, 1);
    adopt();
    fake.proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }) + '\n'));
    assert.equal((await reply(workerWs, f => f.type === 'agentRegistration', 'registration refused')).ok, false);
  }
  assert.equal(fake.writes.length, late ? 1 : 0);
  assert.equal(graph.readScope(fields.company, fields.goal).data.workers.worker.sessionId, null);
  assert.equal(graph.snapshot().edges.some(edge => edge.from === id), false);
});

function enableUnbound(sessionId) {
  correctionMembership.add(sessionId);
  const identity = store.identity(sessionId) ?? store.recordFirst(sessionId, 'plain');
  store.setCompanyMode('correction-stock', 'hub', 1);
  store.reclassify(sessionId, identity.version, 'unknown', 'correction-stock');
}

async function retryGuardClaude(t, initialMode = 'edit') {
  const fake = fakeClaudeSpawn(t);
  const id = browsedClaudeTranscript();
  const ws = await panel('stock-claude');
  send(ws, { type: 'resumeSession', id });
  await reply(ws, frame => frame.type === 'sessionLoaded', 'Claude session loaded');
  send(ws, { type: 'send', text: 'Completed stock audit', mode: initialMode });
  await until(() => fake.writes.length === 1, 'first Claude input');
  const state = listAgentStates().find(entry => entry.sessionId === id && entry.currentProc === fake.proc);
  assert.ok(state);
  fake.finish();
  await until(() => state.cliDone, 'first Claude result');
  enableUnbound(id);
  state.errorRetry?.cancel(true);
  return { fake, id, ws, state };
}

function retryGuardDelivery(t, parent, withChild = false, child = undefined) {
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { createSessionState } = require(path.join(out, 'backend/sessionState'));
  const graph = new AgentGraph(path.join(dir, `correction-2-${randomUUID()}.sqlite`));
  const node = (id, providerId, role) => ({
    id, providerId, role, company: 'correction-stock', goal: 'stock', workspace: dir,
    title: 'Stock audit', createdAt: 1, updatedAt: 1,
  });
  const target = node(parent.sessionId, parent.selection.providerId, 'coordinator');
  graph.putNodes([target]);
  if (!child) {
    child = createSessionState(dir);
    child.sessionId = `codex:${randomUUID()}`;
    child.selection.providerId = 'codex';
  }
  if (withChild) graph.link(target.id, child.sessionId, 'delegates', [target, node(child.sessionId, child.selection.providerId, 'work')]);
  else graph.registerSuper(target.company, target.id, target.providerId, dir);
  let clock = 1000;
  const { runtime } = require(path.join(out, 'backend/providers/registry'));
  const delivery = new agentDelivery.AgentDelivery(graph, {
    now: () => clock, states: () => [parent, child], acquire: () => ({ state: parent, release: () => true }),
    send: (state, input, admission) => runtime(state).send(input, admission),
  }, { coalesce: 0 }, !withChild);
  t.after(() => delivery.dispose());
  return {
    delivery, graph, child,
    async flush() { clock += 60_000; await delivery.flush(); },
    inbox() {
      assert.ok(delivery.acceptSuper({ company: target.company, batchId: 'stock', items: [{ id: 'one' }] },
        () => 'Stock inbox notice').receipt);
    },
  };
}

function refuseNextClaudeSpawn() {
  const spawn = cp.spawn;
  cp.spawn = () => {
    cp.spawn = spawn;
    throw Error('Fixture spawn refused');
  };
}


test('A12 Retry guard: Codex retries failed B and the next report uses B mode', async t => {
  const ws = await panel('retry-codex');
  const first = await firstTurn(ws, 'Stock audit A');
  await complete(first);
  const state = first.state;
  enableUnbound(state.sessionId);
  first.validate = async () => { throw Error('Fixture validation failure'); };
  const mark = calls.length;
  send(ws, { type: 'send', mode: 'edit', text: 'Stock audit B' });
  await reply(ws, m => m.type === 'error' && m.text.includes('Fixture validation failure'), 'failed B');
  send(ws, { type: 'retry' });
  await until(() => calls.slice(mark).some(call => call.method === 'turn/start'), 'Retry B');
  await complete(runtimeOf(state));
  const fixture = retryGuardDelivery(t, state, true);
  fixture.delivery.observe(fixture.child, { type: 'done' });
  await fixture.flush();
  const frames = calls.slice(mark).filter(call => call.method === 'turn/start').map(call => call.input);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].input[0].text, 'Stock audit B');
  assert.match(frames[1].input[0].text, /turn ended/);
  assert.deepEqual(frames.map(frame => [frame.sandboxPolicy.type, frame.approvalPolicy]),
    [['workspaceWrite', 'on-request'], ['workspaceWrite', 'on-request']]);
  await complete(runtimeOf(state));
});

test('A12 Retry guard: Claude retries failed Plan B and the next inbox notice uses Plan', async t => {
  const { fake, ws, state } = await retryGuardClaude(t, 'full-access');
  refuseNextClaudeSpawn();
  send(ws, { type: 'send', mode: 'plan', text: 'Stock audit B' });
  await reply(ws, m => m.type === 'error' && m.text.includes('Fixture spawn refused'), 'failed B');
  send(ws, { type: 'retry' });
  await until(() => fake.writes.length === 2, 'Retry B');
  assert.match(fake.writes[1], /Stock audit B/);
  fake.finish();
  await until(() => state.cliDone, 'B completed');
  const fixture = retryGuardDelivery(t, state);
  fixture.inbox();
  await fixture.flush();
  assert.equal(fake.writes.length, 3);
  assert.match(fake.writes[2], /Stock inbox notice/);
  assert.deepEqual([fake.permissionMode(1), fake.permissionMode(2)], ['plan', 'plan']);
  fake.finish();
});

async function antigravityPanel(t) {
  const registry = require(path.join(out, 'backend/providers/registry'));
  const { AntigravitySession } = require(path.join(out, 'backend/providers/antigravity'));
  const provider = registry.provider('antigravity');
  const previous = { createSession: provider.createSession, validate: provider.validate };
  t.after(() => Object.assign(provider, previous));
  provider.validate = async () => {};
  const id = randomUUID();
  let fail = false, state;
  const frames = [];
  provider.createSession = entry => {
    state = entry;
    const session = new AntigravitySession(entry);
    session.ensureRpc = async full => {
      if (fail) throw Error('Fixture transport preparation failure');
      let mode;
      const rpc = {
        async request(method, args, options) {
          if (method === 'session/set_mode') mode = args.modeId;
          if (method === 'session/prompt') {
            options.beforeWrite();
            frames.push({ text: args.prompt[0].text, full, mode });
            options.afterWrite();
          }
          return { stopReason: 'end_turn' };
        },
        dispose() {},
      };
      session.rpc = rpc;
      session.nativeSettings = { models: { currentModelId: 'stock-model' },
        configOptions: [{ id: 'thought_level', currentValue: 'low' }] };
      if (!entry.sessionId) {
        session.nativeSessionId = id;
        entry.sessionId = `antigravity:${id}`;
        session.emit({ type: 'sessionId', id: entry.sessionId });
      }
      return rpc;
    };
    return session;
  };
  const ws = await panel('stock-antigravity');
  send(ws, { type: 'configureSession', providerId: 'antigravity' });
  await reply(ws, m => m.type === 'sessionConfigured', 'Antigravity configured');
  send(ws, { type: 'send', mode: 'edit', text: 'Stock audit A' });
  await reply(ws, m => m.type === 'done', 'completed A');
  enableUnbound(state.sessionId);
  return { ws, state, frames, failPreparation: value => { fail = value; } };
}

test('A12 Retry guard: Antigravity sends no Retry and the next report uses default mode', async t => {
  const { ws, state, frames, failPreparation } = await antigravityPanel(t);
  failPreparation(true);
  send(ws, { type: 'send', mode: 'full-access', text: 'Stock audit B' });
  await reply(ws, m => m.type === 'providerNotice' && m.message.includes('Fixture transport preparation failure'), 'failed B');
  failPreparation(false);
  send(ws, { type: 'retry' });
  await settle();
  assert.deepEqual(frames, [{ text: 'Stock audit A', full: false, mode: 'accept-edits' }]);
  const fixture = retryGuardDelivery(t, state, true);
  fixture.delivery.observe(fixture.child, { type: 'done' });
  await fixture.flush();
  assert.equal(frames.length, 2);
  assert.match(frames[1].text, /turn ended/);
  assert.deepEqual([frames[1].full, frames[1].mode], [false, 'default']);
});
async function antigravityFullWritten(t) {
  const panel = await antigravityPanel(t);
  const { ws, frames } = panel;
  const mark = ws.seen.length;
  send(ws, { type: 'send', mode: 'full-access', text: 'Stock audit B' });
  await until(() => ws.seen.slice(mark).some(m => m.type === 'done'), 'completed Full B');
  assert.deepEqual(frames, [{ text: 'Stock audit A', full: false, mode: 'accept-edits' },
    { text: 'Stock audit B', full: true, mode: 'default' }]);
  return panel;
}
test('A12 Retry guard: after a written Full input, an Antigravity child report keeps default mode', async t => {
  const { state, frames } = await antigravityFullWritten(t);
  const fixture = retryGuardDelivery(t, state, true);
  fixture.delivery.observe(fixture.child, { type: 'done' });
  await fixture.flush();
  assert.equal(frames.length, 3);
  assert.match(frames[2].text, /turn ended/);
  assert.deepEqual([frames[2].full, frames[2].mode], [false, 'default']);
});
test('A12 Retry guard: after a written Full input, an Antigravity inbox notice keeps default mode', async t => {
  const { state, frames } = await antigravityFullWritten(t);
  const fixture = retryGuardDelivery(t, state);
  fixture.inbox();
  await fixture.flush();
  assert.equal(frames.length, 3);
  assert.match(frames[2].text, /Stock inbox notice/);
  assert.deepEqual([frames[2].full, frames[2].mode], [false, 'default']);
});
function approvalRetryFixture(t, state, onRead = () => {}) {
  const fixture = retryGuardDelivery(t, state, true);
  const { graph, child, delivery } = fixture;
  const module = require(path.join(out, 'backend/managedApproval'));
  const resolve = module.managedApprovalWakeups;
  const flag = process.env.ARGUS_MANAGED_APPROVALS;
  graph.sealedVersion = true;
  process.env.ARGUS_MANAGED_APPROVALS = '1';
  child.interaction = { id: randomUUID(), kind: 'approval', operation: { kind: 'command' } };
  const node = graph.snapshot().nodes.find(candidate => candidate.id === state.sessionId);
  module.managedApprovalWakeups = (...args) => { onRead(...args); return [{ node, identity: 'stock-assignment', company: node.company,
    goal: 'g', key: 'worker', sessionId: child.sessionId }]; };
  t.after(() => {
    atCodexFrame = undefined;
    module.managedApprovalWakeups = resolve;
    if (flag === undefined) delete process.env.ARGUS_MANAGED_APPROVALS;
    else process.env.ARGUS_MANAGED_APPROVALS = flag;
  });
  return { fixture, child, delivery };
}

for (const timing of ['at native frame', 'after approval resolves', 'with concurrent owner input']) {
  test('A12 Retry guard: freeze ' + timing + ' preserves approval cleanup', async t => {
    const combined = timing !== 'at native frame';
    const ws = await panel('approval-retry-cleanup');
    const first = await firstTurn(ws, 'Completed stock audit');
    await complete(first);
    const state = first.state;
    enableUnbound(state.sessionId);
    const { fixture, child, delivery } = approvalRetryFixture(t, state);
    const before = turnStarts();
    let vetoed = false;
    if (!combined) {
      atCodexFrame = method => {
        if (method !== 'turn/start') return;
        vetoed = true;
        store.setCompanyMode('correction-stock', 'frozen', 2);
      };
    }
    delivery.observe(child, { type: 'interaction' });
    if (combined) {
      first.threadId = undefined;
      const hold = resumeGate = deferred();
      const flushing = fixture.flush();
      try {
        await until(() => !resumeGate, 'thread resume held');
        if (timing === 'with concurrent owner input') {
          const revision = first.inputRevision;
          send(ws, { type: 'send', text: 'Concurrent stock audit', mode: 'edit' });
          await until(() => first.inputRevision > revision, 'owner send accepted during held resume');
        } else {
          const approvalId = child.interaction.id;
          child.interaction = null;
          delivery.observe(child, { type: 'interaction_resolved', id: approvalId });
        }
        vetoed = true;
        store.setCompanyMode('correction-stock', 'frozen', 2);
      } finally { hold.resolve(); }
      await flushing;
    } else await fixture.flush();
    atCodexFrame = undefined;
    assert.equal(vetoed, true);
    const candidate = state.lastMessage;
    store.setCompanyMode('correction-stock', 'hub', 3);
    send(ws, { type: 'retry' });
    await settle();
    assert.deepEqual([candidate, turnStarts() - before], [null, 0]);
  });
}

for (const change of ['none', 'freeze', 'freeze and thaw', 'durable lost state', 'identity deletion', 'ambiguous membership']) {
  test(`Core correction: Antigravity manual admission sees ${change} before the prompt`, async t => {
    const { ws, state, frames } = await antigravityPanel(t);
    const id = state.sessionId, company = 'correction-stock';
    const { agentGraphService } = require(path.join(out, 'backend/agentGraphRequests'));
    const { DatabaseSync } = require('node:sqlite');
    const graph = agentGraphService().store;
    graph.putNodes([{ id, company, providerId: 'antigravity', role: 'coordinator', goal: 'stock',
      workspace: dir, title: 'Stock audit', createdAt: 1, updatedAt: 1 }]);
    const evidence = interlock.evidenceOf;
    const { graphEvidence } = require(path.join(out, 'backend/hubInterlock'));
    interlock.evidenceOf = target => target === id ? graphEvidence(id) : evidence(target);
    graph.setUserStopped(id, true);
    let cleared = false;
    const off = graph.onChange(() => {
      if (cleared || graph.snapshot().nodes.find(node => node.id === id).userStopped) return;
      cleared = true;
      if (change === 'freeze' || change === 'freeze and thaw') {
        store.setCompanyMode(company, 'frozen', 2);
        if (change === 'freeze and thaw') store.setCompanyMode(company, 'hub', 3);
      } else if (change === 'durable lost state' || change === 'identity deletion') {
        const db = new DatabaseSync(store.file);
        try {
          if (change === 'identity deletion') db.prepare('DELETE FROM hub_identity WHERE key=?').run(id);
          else db.exec('UPDATE hub_meta SET lost_state=1');
        } finally { db.close(); }
      } else if (change === 'ambiguous membership') {
        graph.updateScope('other-stock', 'stock', { version: 1, goal: { title: 'Stock audit',
          status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
        orchestratorConfiguration: { sessionId: id }, workers: {}, reviewCycles: [] }, 0);
      }
    });
    t.after(() => {
      off();
      interlock.evidenceOf = evidence;
      if (change === 'durable lost state') {
        const db = new DatabaseSync(store.file);
        try { db.exec('UPDATE hub_meta SET lost_state=0'); } finally { db.close(); }
      }
    });
    const mark = ws.seen.length, before = admits.length;
    send(ws, { type: 'send', mode: 'edit', text: 'Verify stock' });
    await until(() => ws.seen.slice(mark).some(event => event.type === 'providerNotice' || event.type === 'done'), 'manual input settled');
    assert.equal(cleared, true);
    assert.deepEqual(frames.slice(1).map(frame => frame.text), change === 'none' ? ['Verify stock'] : []);
    assert.equal(admits.length, before);
  });
}

// SP-A6 slice A6-2 (flips the Core correction pin "a vetoed Codex report has baseline dispatch counts", where the report
// became an error card and a Retry candidate and the runtime was disposed). A Codex report on the unbound route vetoed at
// the native frame is validated, vetoed and only then admitted, publishes nothing, and is rethrown to the scheduler
// without an error card: A6-1's retention applies as for Claude. Under a freeze it is kept, Retry resends nothing, and the
// scheduler delivers it once after the thaw (at `turn/start` and at a mid-turn `turn/steer`). With a drop code (the
// record names another company at the frame) the frame veto requeues it and the next entry refusal, unmarked, drops it
// with one log line. A runtime Stop landing inside the veto changes neither outcome.
for (const variant of ['without Retry', 'with Retry', 'mid-turn steer', 'runtime stop during the veto', 'record of another company',
  'record of another company, runtime stop during the veto']) {
  test(`SP-A6 a Codex report vetoed at the frame is ${variant.startsWith('record') ? 'dropped with a log line' : 'kept and delivered once'}: ${variant}`, async t => {
    const steer = variant === 'mid-turn steer', drop = variant.startsWith('record'), stopping = variant.endsWith('runtime stop during the veto');
    const ws = await panel('report-retry');
    const initial = await firstTurn(ws, 'Stock audit A');
    if (!steer) await complete(initial);
    const state = initial.state;
    enableUnbound(state.sessionId);
    const fixture = retryGuardDelivery(t, state, true);
    const codes = [], deliver = fixture.delivery.deps.send;
    // Correction 1: sent as sendSession sends it (errorRetry.beginTurn() first), so a terminal event would reach the socket.
    fixture.delivery.deps.send = async (...args) => {
      args[0].errorRetry?.beginTurn();
      try { return await deliver(...args); } catch (error) { codes.push(error.code); throw error; }
    };
    const warnings = [], warn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    t.after(() => { console.warn = warn; });
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    const mark = calls.length, eventMark = ws.seen.length, method = steer ? 'turn/steer' : 'turn/start';
    const writes = () => calls.slice(mark).filter(frame => frame.method === method);
    const published = () => ws.seen.slice(eventMark).filter(frame => (frame.type === 'user_inject' ? frame.text
      : frame.type === 'message' && frame.message?.role === 'user' && frame.message.content)?.match?.(/turn ended/)).length;
    let framed = false, stopped;
    const authority = store.unboundAuthority;
    t.after(() => { atCodexFrame = undefined; store.unboundAuthority = authority; });
    atCodexFrame = name => {
      if (name !== method || framed) return;
      framed = true;
      if (drop) store.reclassify(state.sessionId, store.identity(state.sessionId).version, 'unknown', 'other-stock');
      else store.setCompanyMode('correction-stock', 'frozen', 2);
    };
    // The frame's veto is the only authority read after the frame hook.
    store.unboundAuthority = function (...args) {
      if (framed && stopping && !stopped) stopped = runtimeOf(state).stop();
      return authority.apply(this, args);
    };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    await fixture.flush();
    atCodexFrame = undefined;
    store.unboundAuthority = authority;
    if (stopping) { assert.ok(stopped, 'the Stop landed inside the veto'); await stopped; }
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    assert.deepEqual([codes, fixture.delivery.stats().reports, writes().length, published()],
      [[drop ? 'hub_identity_changed' : 'hub_company_frozen'], 1, 0, 0], 'the vetoed report is queued, unwritten and unpublished');
    assert.deepEqual(ws.seen.slice(eventMark).filter(frame => frame.type === 'error' || frame.type === 'done'), [], 'an error card or done for a vetoed report');
    assert.deepEqual([runtimeOf(state) === initial, !!initial.closed], [true, false], 'the runtime survives the veto');
    assert.doesNotMatch(String(state.lastMessage?.text), /turn ended/, 'the queued report is not also the Retry candidate');
    assert.equal(fixture.graph.snapshot().edges[0].reverse, null, 'no reverse record for an unwritten report');
    if (drop) {
      await fixture.flush();
      console.warn = warn;
      const edge = fixture.graph.snapshot().edges[0].id, drops = warnings.filter(line => line.includes('Dropped a report'));
      assert.deepEqual([codes.slice(-1), fixture.delivery.stats().reports, writes().length], [['hub_identity_unknown'], 0, 0], 'the next attempt');
      assert.ok(drops.length === 1 && drops[0].includes(edge) && drops[0].includes('hub_identity_unknown'), drops.join('\n'));
      await fixture.flush();
      assert.deepEqual([codes.length, fixture.delivery.stats().reports, writes().length, published()], [2, 0, 0, 0], 'attempted or written later');
      return;
    }
    store.setCompanyMode('correction-stock', 'hub', 3);
    if (variant === 'with Retry') {
      send(ws, { type: 'retry' });
      await settle();
      assert.equal(calls.slice(mark).filter(frame => frame.method === 'turn/start').length, 0, 'Retry resent the queued report');
    }
    await fixture.flush();
    await until(() => writes().length === 1, 'the kept report delivered after the thaw');
    const delivered = calls.slice(mark).findIndex(frame => frame.method === method);
    assert.deepEqual(calls.slice(mark, mark + delivered).filter(frame => frame.method === 'thread/resume'), [], 'the thread was reopened');
    if (runtimeOf(state)?.busy) await complete(runtimeOf(state));
    await fixture.flush();
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    console.warn = warn;
    const text = writes().map(frame => frame.input.input[0].text);
    assert.deepEqual([text.length, fixture.delivery.stats().reports, published(), codes.length], [1, 0, 1, 1], JSON.stringify(text));
    assert.match(text[0], /turn ended/);
    assert.equal(fixture.graph.snapshot().edges[0].reverse?.summary, 'Child turn report');
    assert.deepEqual(warnings.filter(line => line.includes('Dropped a report')), [], 'a drop was logged');
  });
}

// SP-A6 A6-2 correction 1 (Codex review): a Stop that lands just before the frame veto ends the start with
// StoppedBeforeTurnWrite after the report was consumed locally. A runtime Stop alone hands the report back to the queue
// (one owner: the queue, never also the Retry slot), and after the thaw it is written exactly once. An owner Stop stops
// delivery first, as session.ts does, so the report is cleared and nothing is written later.
for (const stop of ['runtime', 'owner']) {
  test(`SP-A6 a Codex report stopped just before the frame veto ${stop === 'owner' ? 'is cleared by an owner Stop, unwritten' : 'is restored and written once'}: ${stop} Stop`, async t => {
    const ws = await panel('report-retry');
    const initial = await firstTurn(ws, 'Stock audit A');
    await complete(initial);
    const state = initial.state;
    enableUnbound(state.sessionId);
    const fixture = retryGuardDelivery(t, state, true);
    const codes = [], deliver = fixture.delivery.deps.send;
    fixture.delivery.deps.send = async (...args) => {
      args[0].errorRetry?.beginTurn();
      try { return await deliver(...args); } catch (error) { codes.push(error.constructor.name); throw error; }
    };
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    const mark = calls.length, eventMark = ws.seen.length;
    const writes = () => calls.slice(mark).filter(frame => frame.method === 'turn/start');
    const owners = () => [fixture.delivery.stats().reports, /turn ended/.test(String(state.lastMessage?.text))];
    // Correction 2 (m1): copies of the report shown in the chat, read after a socket round trip.
    const shown = async () => {
      await request(ws, { type: 'getSessionControl' }, 'sessionControl');
      return ws.seen.slice(eventMark).filter(frame => (frame.type === 'user_inject' ? frame.text
        : frame.type === 'message' && frame.message?.role === 'user' && frame.message.content)?.match?.(/turn ended/)).length;
    };
    let framed = false, stopped;
    t.after(() => { atCodexFrame = undefined; });
    // The fake transport runs this hook right before the frame callback, whose first check sees the Stop.
    atCodexFrame = name => {
      if (name !== 'turn/start' || framed) return;
      framed = true;
      store.setCompanyMode('correction-stock', 'frozen', 2);
      if (stop === 'owner') fixture.delivery.stop(state);
      stopped = runtimeOf(state).stop();
    };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    await fixture.flush();
    atCodexFrame = undefined;
    assert.ok(stopped, 'the Stop landed before the frame');
    await stopped;
    assert.deepEqual([owners(), writes().length], [stop === 'owner' ? [0, true] : [1, false], 0], 'report owners after the Stop');
    if (stop === 'runtime') assert.deepEqual(codes, ['StoppedBeforeTurnWrite'], 'the cancellation reached the scheduler');
    const copies = [await shown()];
    if (stop === 'owner') {
      // Correction 3 (second review M1): the turn ended before the scheduler showed the kept input, so the handover is the
      // message alone. The last lifecycle frame stays `done` and neither the panel nor the graph is left running.
      const { projectAgentState } = require(path.join(out, 'backend/agentGraphLive'));
      const life = ws.seen.slice(eventMark).filter(frame => frame.type === 'thinking_start' || frame.type === 'done').map(frame => frame.type);
      const live = projectAgentState(state);
      assert.deepEqual([life.at(-1), live.status === 'running', live.turn ? live.turn.endedAt !== null : true], ['done', false, true],
        'the last of thinking_start and done, a running graph state, an ended turn');
    }
    store.setCompanyMode('correction-stock', 'hub', 3);
    await fixture.flush();
    if (stop === 'runtime') {
      await until(() => writes().length === 1, 'the restored report written after the thaw');
      assert.equal(fixture.delivery.stats().reports, 0, 'still queued once written');
      await complete(runtimeOf(state));
    }
    await fixture.flush();
    await fixture.flush();
    await settle();
    assert.deepEqual([writes().length, fixture.delivery.stats().reports], [stop === 'owner' ? 0 : 1, 0], 'eventual writes');
    if (stop === 'runtime') assert.match(writes()[0].input.input[0].text, /turn ended/);
    if (stop === 'owner') {
      // The report is the Retry slot's alone: the owner's Retry writes it once and shows it once.
      send(ws, { type: 'retry' });
      await until(() => writes().length === 1, 'the owner Retry wrote the report');
      await complete(runtimeOf(state));
    }
    copies.push(await shown());
    // A cancellation the scheduler takes back shows nothing at the frame; a restored report is shown once, when written.
    // A report the owner Stop left to Retry is shown once, by the owner's Retry (the unseen mark, correction 4).
    assert.deepEqual(copies, [0, 1], 'copies shown after the Stop and after the delivery');
    // Correction 4: nothing is shown after the turn's done, so no statistics request stays open and no running total counts on.
    if (stop === 'owner') {
      const stats = require(path.join(out, 'backend/sessionStats'));
      assert.equal(stats.pendingRequestId(state), undefined, 'a statistics request stays open after the Stop');
    }
  });
}

// SP-A6 A6-2 correction 3 (Codex review 3, important; probes C5 and C7): Codex consumes a report before it awaits
// validation, so a cancellation there comes before any input is staged. When the scheduler cannot take the report back
// (full queue, changed push settings) or the provider is lost, the Retry slot is its only owner. On 05b1fdc and on
// correction 2 the owner's Retry, written silently, then showed it zero times. It must be shown once, when Retry writes it.
for (const cause of ['full queue', 'push change', 'provider loss']) {
  test(`SP-A6 a Codex report left to Retry before its frame is shown once, when Retry writes it: ${cause}`, async t => {
    const ws = await panel('report-retry');
    const initial = await firstTurn(ws, 'Stock audit A');
    await complete(initial);
    const state = initial.state;
    enableUnbound(state.sessionId);
    const fixture = retryGuardDelivery(t, state, true);
    const deliver = fixture.delivery.deps.send, limit = fixture.delivery.limits.reports;
    fixture.delivery.deps.send = async (...args) => { args[0].errorRetry?.beginTurn(); return deliver(...args); };
    const gate = validateGate = deferred();
    t.after(() => { validateGate = undefined; gate.resolve(); fixture.delivery.limits.reports = limit; });
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    const mark = calls.length, eventMark = ws.seen.length;
    const writes = () => calls.slice(mark).filter(frame => frame.method === 'turn/start');
    const shown = async () => {
      await request(ws, { type: 'getSessionControl' }, 'sessionControl');
      return ws.seen.slice(eventMark).filter(frame => (frame.type === 'user_inject' ? frame.text
        : frame.type === 'message' && frame.message?.role === 'user' && frame.message.content)?.match?.(/turn ended/)).length;
    };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    const flushing = fixture.flush();
    await until(() => runtimeOf(state)?.busy && validateGate === undefined, 'the report start holds in validation');
    let stopped;
    if (cause === 'full queue') fixture.delivery.limits.reports = 0;
    if (cause === 'push change') {
      const edge = fixture.graph.snapshot().edges[0];
      fixture.graph.configurePush(edge.from, edge.to, edge.kind, { ...edge.push, errors: !edge.push.errors }, fixture.graph.snapshot().storeRevision);
    }
    if (cause === 'provider loss') runtimeOf(state).fail(Error('Fixture app-server exited'));
    else stopped = runtimeOf(state).stop();
    gate.resolve();
    await flushing;
    await stopped;
    fixture.delivery.limits.reports = limit;
    for (let i = 0; i < 2; i++) { await fixture.flush(); await settle(60); }
    assert.deepEqual([fixture.delivery.stats().reports, /turn ended/.test(String(state.lastMessage?.text)), writes().length], [0, true, 0],
      'Retry is the only owner and nothing was written by itself');
    const copies = [await shown()];
    for (const press of [1, 2]) {
      send(ws, { type: 'retry' });
      await until(() => writes().length === press, 'the manual Retry wrote the report');
      copies.push(await shown());
      if (runtimeOf(state)?.busy) await complete(runtimeOf(state));
    }
    await fixture.flush();
    await settle(60);
    assert.deepEqual([copies, writes().length, fixture.delivery.stats().reports], [[0, 1, 1], 2, 0],
      'copies shown before and after the Retry, writes, queued reports');
  });
}

// SP-A6 A6-2 correction 2 (I1 of both reviews): an owner Stop whose durable stop mark cannot be written (another
// connection holds the graph write lock) is still an owner Stop. session.ts logs the failed delivery cleanup and stops
// the runtime anyway, so delivery settles this parent's reports in memory before that write: neither the report being
// prepared (L2) nor a second child's queued report (Q1) may start the stopped conversation by itself.
for (const queued of [false, true]) {
  test(`SP-A6 an owner Stop with the graph write locked starts no report: ${queued ? 'Q1, a second child report queued' : 'L2, the report being prepared'}`, async t => {
    const { DatabaseSync } = require('node:sqlite');
    const { createSessionState } = require(path.join(out, 'backend/sessionState'));
    const ws = await panel('report-retry');
    const initial = await firstTurn(ws, 'Stock audit A');
    await complete(initial);
    const state = initial.state, parent = state.sessionId;
    enableUnbound(parent);
    const fixture = retryGuardDelivery(t, state, true);
    const deliver = fixture.delivery.deps.send;
    fixture.delivery.deps.send = async (...args) => { args[0].errorRetry?.beginTurn(); return deliver(...args); };
    // The socket Stop reaches this scheduler, as the installed one would be reached.
    const stopDelivery = agentDelivery.stopAgentDelivery;
    const pendingStopId = agentDelivery.pendingOwnerStopId;
    const resumeDelivery = agentDelivery.resumeAgentDelivery;
    agentDelivery.stopAgentDelivery = s => fixture.delivery.stop(s);
    agentDelivery.pendingOwnerStopId = s => fixture.delivery.pendingStopId(s);
    agentDelivery.resumeAgentDelivery = (s, attempt) => fixture.delivery.resume(s, attempt);
    const logs = [], sendLog = state.sendLog;
    state.sendLog = (level, message) => { logs.push(message); sendLog(level, message); };
    const gate = validateGate = deferred();
    let lock;
    t.after(() => {
      agentDelivery.stopAgentDelivery = stopDelivery; state.sendLog = sendLog; validateGate = undefined; gate.resolve();
      agentDelivery.pendingOwnerStopId = pendingStopId;
      agentDelivery.resumeAgentDelivery = resumeDelivery;
      if (lock) lock.close();
    });
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    const mark = calls.length;
    const starts = () => calls.slice(mark).filter(frame => frame.method === 'turn/start');
    fixture.delivery.observe(fixture.child, { type: 'done' });
    const flushing = fixture.flush();
    await until(() => runtimeOf(state)?.busy && validateGate === undefined, 'the report start holds in validation');
    if (queued) {
      const other = createSessionState(dir);
      other.sessionId = `codex:${randomUUID()}`;
      other.selection.providerId = 'codex';
      const node = (id, role) => ({ id, providerId: 'codex', role, company: 'correction-stock', goal: 'stock', workspace: dir,
        title: 'Stock audit', createdAt: 1, updatedAt: 1 });
      fixture.graph.link(parent, other.sessionId, 'delegates', [node(parent, 'coordinator'), node(other.sessionId, 'work')]);
      fixture.delivery.observe(other, { type: 'done' });
      assert.equal(fixture.delivery.stats().reports, 1, 'the second report is queued behind the first');
    }
    lock = new DatabaseSync(fixture.graph.file);
    lock.exec('BEGIN IMMEDIATE');
    const stopId = randomUUID();
    send(ws, { type: 'stop', requestId: stopId });
    await until(() => runtimeOf(state).stopping, 'the runtime Stop started', 20000);
    lock.exec('ROLLBACK');
    lock.close();
    lock = undefined;
    // The runtime Stop settles once the held start sees it.
    gate.resolve();
    const accepted = await reply(ws, frame => frame.requestId === stopId, 'the Stop reply');
    const userStopped = !!fixture.graph.snapshot().nodes.find(node => node.id === parent)?.userStopped;
    assert.deepEqual([accepted.type, logs.filter(line => /Stop: agent delivery cleanup failed/.test(line)).length, userStopped],
      ['sessionStopAccepted', 1, false], 'precondition: the stop mark was not written and the cleanup failure was logged');
    await flushing;
    for (let i = 0; i < 2; i++) { await fixture.flush(); await settle(60); }
    const stoppedAt = Date.now();
    while (Date.now() - stoppedAt < 8000 && !starts().length) { await fixture.flush(); await settle(100); }
    assert.deepEqual([starts().length, fixture.delivery.stats().reports], [0, 0], 'the stopped conversation started a report turn');

    const notice = await reply(ws, frame => !!frame.resumeDelivery, 'the owner resume action');
    assert.equal(notice.resumeDelivery.expectedSessionId, parent);
    const resume = { type: 'resumeAgentDelivery', ...notice.resumeDelivery };
    const wrongSession = await request(ws, { ...resume, expectedSessionId: 'codex:another-session' }, 'providerNotice');
    assert.equal(wrongSession.code, 'agent_forbidden');
    const staleAttempt = await request(ws, { ...resume, stopAttemptId: randomUUID() }, 'providerNotice');
    assert.equal(staleAttempt.error, true);
    assert.equal(fixture.delivery.pendingStopId(state), notice.resumeDelivery.stopAttemptId);
    const resumed = await request(ws, resume, 'providerNotice');
    assert.equal(resumed.error, false);
    assert.equal(fixture.delivery.pendingStopId(state), undefined);
  });
}

// SP-A6 A6-2: only a veto hides the staged input. A provider failure at the start frame shows the report's input once and
// fails the turn with an error card and a Retry candidate, as before the slice.
test('SP-A6 a Codex report failing at the frame for another reason shows its input once and keeps its error card', async t => {
  const ws = await panel('report-retry');
  const initial = await firstTurn(ws, 'Stock audit A');
  await complete(initial);
  const state = initial.state;
  enableUnbound(state.sessionId);
  const fixture = retryGuardDelivery(t, state, true);
  const eventMark = ws.seen.length;
  let failed = false;
  t.after(() => { atCodexFrame = undefined; });
  atCodexFrame = name => {
    if (name !== 'turn/start' || failed) return;
    failed = true;
    throw Error('Fixture provider failure');
  };
  fixture.delivery.observe(fixture.child, { type: 'done' });
  await fixture.flush();
  atCodexFrame = undefined;
  await request(ws, { type: 'getSessionControl' }, 'sessionControl');
  const seen = ws.seen.slice(eventMark);
  const published = seen.filter(frame => frame.type === 'message' && frame.message?.role === 'user' && /turn ended/.test(frame.message.content));
  assert.deepEqual([failed, published.length, seen.filter(frame => frame.type === 'error' && /Fixture provider failure/.test(frame.text)).length,
    fixture.delivery.stats().reports], [true, 1, 1, 0]);
  assert.match(state.lastMessage?.text, /turn ended/, 'the failed report is the Retry candidate');
});

// The other side of that rule: a fenced inbox notice stays unpublished when its start fails at the frame, as before.
test('SP-A6 a Codex inbox notice failing at the frame stays unpublished', async t => {
  const ws = await panel('report-retry');
  const initial = await firstTurn(ws, 'Stock audit A');
  await complete(initial);
  const state = initial.state;
  enableUnbound(state.sessionId);
  const fixture = retryGuardDelivery(t, state);
  const eventMark = ws.seen.length;
  let failed = false;
  t.after(() => { atCodexFrame = undefined; });
  atCodexFrame = name => {
    if (name !== 'turn/start' || failed) return;
    failed = true;
    throw Error('Fixture provider failure');
  };
  fixture.inbox();
  await fixture.flush();
  atCodexFrame = undefined;
  await request(ws, { type: 'getSessionControl' }, 'sessionControl');
  const published = ws.seen.slice(eventMark).filter(frame => frame.type === 'message' && /Stock inbox notice/.test(frame.message?.content ?? ''));
  assert.deepEqual([failed, published.length], [true, 0]);
});

test('Core correction: an unavailable approval graph preserves the existing Codex Retry candidate', async t => {
  const ws = await panel('approval-retry-unavailable');
  const initial = await firstTurn(ws, 'Stock audit A');
  await complete(initial);
  const state = initial.state;
  enableUnbound(state.sessionId);
  initial.validate = async () => { throw Error('Fixture validation failure B'); };
  send(ws, { type: 'send', mode: 'edit', text: 'Stock audit B' });
  await reply(ws, m => m.type === 'error' && m.text.includes('Fixture validation failure B'), 'failed B');
  assert.equal(state.lastMessage?.text, 'Stock audit B');
  let armed = false, failed = false;
  const { fixture, delivery, child } = approvalRetryFixture(t, state, () => {
    if (!armed || failed) return;
    failed = true;
    unavailableMembership.add(state.sessionId);
    throw Error('Fixture approval graph unavailable');
  });
  const mark = calls.length;
  atCodexFrame = method => { if (method === 'turn/start') armed = true; };
  delivery.observe(child, { type: 'interaction' });
  try { await fixture.flush(); }
  finally { unavailableMembership.delete(state.sessionId); atCodexFrame = undefined; }
  const starts = () => calls.slice(mark).filter(frame => frame.method === 'turn/start');
  assert.deepEqual([failed, starts().length], [true, 0]);
  const candidate = state.lastMessage?.text;
  send(ws, { type: 'retry' });
  await settle();
  const text = starts().map(frame => frame.input.input[0].text);
  if (runtimeOf(state)?.busy) await complete(runtimeOf(state));
  assert.deepEqual([candidate, text], ['Stock audit B', ['Stock audit B']]);
});

// SP-A6: a Claude veto at stdin is not a Retry path any more; its report goes back to the queue (tests below).
for (const failure of ['Codex closed input', 'Codex unavailable final graph', 'Claude sync spawn failure']) {
  for (const retry of [false, true]) {
    test(`Core replay: ${failure} has a single execution path ${retry ? 'with Retry' : 'without Retry'}`, async t => {
      const baseline = !!process.env.ARGUS_TEST_OUT && process.env.A12_CORE_REPLAY_BASELINE === '1';
      const codex = failure.startsWith('Codex');
      const ws = codex ? await panel('core-report-replay') : undefined;
      const initial = codex ? await firstTurn(ws, 'Stock audit A') : undefined;
      if (initial) await complete(initial);
      const claude = codex ? undefined : await retryGuardClaude(t);
      const state = initial?.state ?? claude.state;
      if (initial) enableUnbound(state.sessionId);
      const fixture = retryGuardDelivery(t, state, true);
      const wireMark = codex ? calls.length : claude.fake.writes.length;
      const eventMark = (ws ?? claude.ws).seen.length;
      const texts = () => codex
        ? calls.slice(wireMark).filter(frame => frame.method === 'turn/start').map(frame => frame.input.input[0].text)
        : claude.fake.writes.slice(wireMark).map(raw => JSON.parse(raw)).filter(frame => frame.type === 'user')
          .map(frame => frame.message.content.find(block => block.type === 'text').text);
      const finish = async () => {
        if (codex && runtimeOf(state)?.busy) await complete(runtimeOf(state));
        if (!codex && !state.cliDone) {
          claude.fake.finish();
          await until(() => state.cliDone, 'Claude report finished');
        }
      };
      let reached = false, nativeWritesOnClosedInput = 0, finalRead = false;
      let restore = () => {};
      if (failure === 'Codex closed input') {
        const { AppServerRpc } = require(path.join(out, 'backend/providers/rpc'));
        const { Writable } = require('node:stream');
        const input = new Writable({ write(_frame, _encoding, cb) { nativeWritesOnClosedInput++; cb(); } });
        input.end();
        assert.equal(input.writable, false);
        const closedRpc = new AppServerRpc(process.execPath);
        closedRpc.proc = { stdin: input };
        const transport = initial.rpc, request = transport.request;
        transport.request = (method, ...args) => {
          if (method !== 'turn/start') return request.call(transport, method, ...args);
          reached = true;
          return closedRpc.request(method, ...args);
        };
        restore = () => { transport.request = request; closedRpc.dispose(); };
      } else if (failure === 'Codex unavailable final graph') {
        const snapshot = fixture.graph.snapshot;
        atCodexFrame = method => { if (method === 'turn/start') reached = true; };
        fixture.graph.snapshot = () => {
          if (!reached || texts().length) return snapshot.call(fixture.graph);
          finalRead = true;
          throw Error('Fixture final report graph unavailable');
        };
        restore = () => { atCodexFrame = undefined; fixture.graph.snapshot = snapshot; };
      } else {
        claude.fake.proc.stdin.writable = false;
        const spawn = cp.spawn;
        cp.spawn = () => {
          reached = true;
          throw Error('Fixture synchronous report spawn failure');
        };
        restore = () => { cp.spawn = spawn; claude.fake.proc.stdin.writable = true; };
      }

      fixture.delivery.observe(fixture.child, { type: 'done' });
      try { await fixture.flush(); } finally { restore(); }
      const pending = fixture.delivery.stats().reports;
      const candidate = state.lastMessage?.text;
      // The base lacks these two late guards. Its initial frame is a positive control for the seam.
      const baselineInitial = baseline && failure === 'Codex unavailable final graph' ? 1 : 0;
      assert.equal(reached, true);
      assert.equal(nativeWritesOnClosedInput, 0);
      if (failure === 'Codex unavailable final graph') assert.equal(finalRead, !baseline);
      assert.match(candidate, /turn ended/);
      assert.deepEqual(texts(), Array(baselineInitial).fill(candidate), 'initial native writes');
      await finish();
      if (retry) {
        send(ws ?? claude.ws, { type: 'retry' });
        await until(() => texts().length === baselineInitial + 1, 'manual Retry wrote the report');
        await finish();
      }
      await fixture.flush();
      await finish();
      assert.deepEqual([pending, texts().slice(baselineInitial)], [0, retry ? [candidate] : []]);
      if (codex) {
        let announced;
        await until(() => {
          const start = ws.seen.findIndex((frame, index) =>
            index >= eventMark && frame.type === 'message' && frame.message?.content === candidate);
          if (start < 0) return false;
          announced = ws.seen.slice(start + 1).find(frame => frame.type === 'thinking_start');
          return !!announced;
        }, 'report thinking_start');
        assert.equal(announced.notificationOrigin, 'graph');
      } else if (retry) {
        const published = () => claude.ws.seen.slice(eventMark).filter(frame =>
          frame.type === 'message' && frame.message?.role === 'user' && frame.message.content === candidate).length;
        await request(claude.ws, { type: 'getSessionControl' }, 'sessionControl');
        assert.equal(published(), 1, 'the first successful submission publishes the report');
        send(claude.ws, { type: 'retry' });
        await until(() => texts().length === baselineInitial + 2, 'already-published Retry wrote the report');
        await finish();
        await request(claude.ws, { type: 'getSessionControl' }, 'sessionControl');
        assert.equal(published(), 1, 'a repeat submission stays silent');
      }
    });
  }
}

// SP-A6 A6-2 correction 2 (Codex review I2): the final graph read fails once, at the last validation, and works again
// at once. That is the validator's AdmissionCancelled, not a runtime Stop, so A6-1's outcome holds on both providers:
// nothing is written, the report is not queued again, Retry is its sole owner and later flushes write nothing.
for (const provider of ['Codex', 'Claude']) {
  test(`Core replay: a final graph read failing once keeps Retry the sole owner: ${provider}`, async t => {
    const codex = provider === 'Codex';
    const ws = codex ? await panel('core-report-replay') : undefined;
    const initial = codex ? await firstTurn(ws, 'Stock audit A') : undefined;
    if (initial) await complete(initial);
    const claude = codex ? undefined : await retryGuardClaude(t);
    const state = initial?.state ?? claude.state;
    if (initial) enableUnbound(state.sessionId);
    const fixture = retryGuardDelivery(t, state, true);
    const wireMark = codex ? calls.length : claude.fake.writes.length;
    const texts = () => codex
      ? calls.slice(wireMark).filter(frame => frame.method === 'turn/start').map(frame => frame.input.input[0].text)
      : claude.fake.writes.slice(wireMark).map(raw => JSON.parse(raw)).filter(frame => frame.type === 'user')
        .map(frame => frame.message.content.find(block => block.type === 'text').text);
    const finish = async () => {
      if (codex && runtimeOf(state)?.busy) await complete(runtimeOf(state));
      if (!codex && !state.cliDone) {
        claude.fake.finish();
        await until(() => state.cliDone, 'Claude report finished');
      }
    };
    const snapshot = fixture.graph.snapshot, sendLog = state.sendLog;
    let armed = false, failed = 0;
    fixture.graph.snapshot = function (...args) {
      if (armed) { armed = false; failed++; throw Error('Fixture final graph read failed once'); }
      return snapshot.apply(this, args);
    };
    // Armed right before the last validation: the Codex start frame, or the Claude stdin write.
    if (codex) atCodexFrame = method => { if (method === 'turn/start' && !failed) armed = true; };
    else state.sendLog = (level, message) => { sendLog(level, message); if (message.startsWith('stdin:') && !failed) armed = true; };
    t.after(() => { atCodexFrame = undefined; state.sendLog = sendLog; fixture.graph.snapshot = snapshot; });
    // Correction 3 (second review M2): copies the owner sees, read after a socket round trip.
    const socket = ws ?? claude.ws;
    await request(socket, { type: 'getSessionControl' }, 'sessionControl');
    const eventMark = socket.seen.length;
    const shown = async () => {
      await request(socket, { type: 'getSessionControl' }, 'sessionControl');
      return socket.seen.slice(eventMark).filter(frame => (frame.type === 'user_inject' ? frame.text
        : frame.type === 'message' && frame.message?.role === 'user' && frame.message.content)?.match?.(/turn ended/)).length;
    };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    await fixture.flush();
    const candidate = state.lastMessage?.text;
    assert.deepEqual([failed, texts().length, fixture.delivery.stats().reports], [1, 0, 0], 'one failed read, no write, nothing queued');
    assert.match(String(candidate), /turn ended/, 'the Retry candidate holds the report');
    for (let i = 0; i < 2; i++) { await finish(); await fixture.flush(); await settle(60); }
    assert.deepEqual(texts(), [], 'a scheduler flush wrote the report without Retry');
    const copies = [await shown()];
    if (codex) {
      const lifecycle = socket.seen.slice(eventMark).filter(frame => frame.type === 'thinking_start' || frame.type === 'done');
      assert.deepEqual(lifecycle.map(frame => frame.type), ['thinking_start', 'done'],
        'the frame refusal must end the announced turn before the owner retries');
      assert.equal(lifecycle[1].interrupted, true);
      assert.equal(lifecycle[1].unwritten, true, 'the terminal frame cannot report a completed provider turn');
      assert.equal(runtimeOf(state), initial, 'the refused frame keeps the same runtime for Retry');
    }
    send(socket, { type: 'retry' });
    await until(() => texts().length === 1, 'manual Retry wrote the report');
    copies.push(await shown());
    await finish();
    await fixture.flush();
    await finish();
    assert.deepEqual([texts(), fixture.delivery.stats().reports], [[candidate], 0], 'Retry wrote it once');
    // Codex showed the input when the frame failed (as on 05b1fdc) and its Retry adds none; Claude shows it at the Retry write.
    assert.deepEqual(copies, codex ? [1, 1] : [0, 1], 'copies shown before and after the owner Retry');
  });
}

test('SP-A6h the refused Codex report ends before a successor starts', async t => {
  const ws = await panel('report-terminal-order');
  const initial = await firstTurn(ws, 'Count the shelf stock');
  await complete(initial);
  const state = initial.state;
  enableUnbound(state.sessionId);
  const fixture = retryGuardDelivery(t, state, true);
  await request(ws, { type: 'getSessionControl' }, 'sessionControl');
  const eventMark = ws.seen.length;
  const wireMark = calls.length;
  const starts = () => calls.slice(wireMark).filter(frame => frame.method === 'turn/start');
  const lifecycle = () => ws.seen.slice(eventMark).filter(frame => frame.type === 'thinking_start' || frame.type === 'done');

  const releaseFrame = deferred();
  const successor = 'Recount the shelf stock';
  const sendInput = initial.send;
  const snapshot = fixture.graph.snapshot;
  let entered = false, failRead = false, failedReads = 0, successorEntered = false;
  atCodexFrame = method => {
    if (method !== 'turn/start' || entered) return;
    entered = true;
    return releaseFrame.promise.then(() => { failRead = true; });
  };
  fixture.graph.snapshot = function (...args) {
    if (failRead) {
      failRead = false;
      failedReads++;
      throw Error('Fixture final graph read failed once');
    }
    return snapshot.apply(this, args);
  };
  initial.send = function (input, ...args) {
    const pending = sendInput.call(this, input, ...args);
    if (input.text === successor) successorEntered = true;
    return pending;
  };
  t.after(() => {
    atCodexFrame = undefined;
    fixture.graph.snapshot = snapshot;
    initial.send = sendInput;
    releaseFrame.resolve();
  });

  fixture.delivery.observe(fixture.child, { type: 'done' });
  const flushing = fixture.flush();
  await until(() => entered, 'the report reached its held final frame');
  send(ws, { type: 'send', mode: 'plan', text: successor });
  await until(() => successorEntered, 'the successor queued on the held runtime');
  assert.equal(starts().length, 0, 'neither input writes while the final frame is held');

  releaseFrame.resolve();
  await flushing;
  // A send already waiting on the refused start inherits its cancellation on the base and candidate.
  await until(() => ws.seen.slice(eventMark).some(frame => frame.type === 'providerNotice' && frame.error),
    'the queued successor receives the inherited refusal');
  assert.deepEqual([failedReads, starts().length], [1, 0]);
  assert.deepEqual(lifecycle().map(frame => frame.type), ['thinking_start', 'done'],
    'the refused report must end before any successor start');
  assert.equal(lifecycle()[1].unwritten, true);

  send(ws, { type: 'send', mode: 'plan', text: successor });
  await until(() => starts().length === 1 && initial.activeTurnId, 'the successor writes after the refused terminal');
  await request(ws, { type: 'getSessionControl' }, 'sessionControl');
  assert.equal(starts()[0].input.input[0].text, successor);
  assert.deepEqual(lifecycle().map(frame => frame.type), ['thinking_start', 'done', 'thinking_start']);
  await complete(initial);
});

// SP-A6 slice A6-1. A Claude report consumed locally and then vetoed at stdin goes back to the queue and its Retry
// candidate is retired: after the thaw it is delivered exactly once, by the scheduler, and Retry resends nothing. An
// owner Stop or a push change before the veto still settles it (the candidate keeps it, as before).
// Correction 1: the controls act inside the interlock veto, after `validate` passed. A change made before it is
// refused by `validate` as AdmissionCancelled and never reaches requeueVetoed. The provider's own target check is not an
// interlock veto and keeps the base behavior (Fable M1); the mid-turn inject path requeues too (Fable M3).
// Correction 2: the other two interlock veto codes (the authority read returns nothing, or fails) requeue too (Fable N3),
// and a full queue at the veto declines the requeue (Fable N4).
function claudeReportFixture(t, claude) {
  const { state, fake, ws } = claude;
  const fixture = retryGuardDelivery(t, state, true);
  const wireMark = fake.writes.length, eventMark = ws.seen.length;
  const texts = () => fake.writes.slice(wireMark).map(raw => JSON.parse(raw)).filter(frame => frame.type === 'user')
    .map(frame => frame.message.content.find(block => block.type === 'text').text);
  const published = () => ws.seen.slice(eventMark).filter(frame => frame.type === 'user_inject' ? /turn ended/.test(frame.text)
    : frame.type === 'message' && frame.message?.role === 'user' && /turn ended/.test(frame.message.content)).length;
  return { fixture, texts, published };
}
for (const variant of ['without Retry', 'with Retry', 'child error before the veto', 'owner Stop before the veto', 'push change before the veto',
  'target change at the frame', 'mid-turn inject', 'identity changed at the frame', 'identity unavailable at the frame',
  'full queue at the veto']) {
  test(`SP-A6 a Claude report vetoed at stdin is kept and delivered once: ${variant}`, async t => {
    const claude = await retryGuardClaude(t);
    const { state, fake, ws } = claude;
    const midTurn = variant === 'mid-turn inject', targetChange = variant.startsWith('target change');
    if (midTurn) {
      send(ws, { type: 'send', text: 'Recount the shelf' });
      await until(() => fake.writes.length === 2 && !state.cliDone, 'the parent turn is running');
    }
    const { fixture, texts, published } = claudeReportFixture(t, claude);
    const identity = variant.startsWith('identity');
    const settled = variant.startsWith('owner Stop') || variant.startsWith('push change') || targetChange || variant.startsWith('full queue');
    const successor = variant.startsWith('child error');
    let vetoed = false, intercepted = false;
    const log = state.sendLog, authority = store.unboundAuthority, proc = state.currentProc;
    store.unboundAuthority = function (...args) {
      if (vetoed && !intercepted) {
        intercepted = true;
        // A newer fact during the send replaces the consumed report (SP-A5); the veto then requeues nothing twice.
        if (successor) fixture.delivery.observe(fixture.child, { type: 'error' });
        if (variant.startsWith('owner Stop')) fixture.delivery.stop(state);
        if (variant.startsWith('push change')) {
          const edge = fixture.graph.snapshot().edges[0];
          fixture.graph.configurePush(edge.from, edge.to, edge.kind, { ...edge.push, errors: !edge.push.errors },
            fixture.graph.snapshot().storeRevision);
        }
        if (variant.startsWith('full queue')) fixture.delivery.limits.reports = 0;
        if (variant.startsWith('identity changed')) return undefined;
        if (variant.startsWith('identity unavailable')) throw Error('Fixture authority unreadable');
      }
      return authority.apply(this, args);
    };
    state.sendLog = (level, message) => {
      log(level, message);
      if (vetoed || !message.startsWith(midTurn ? 'Mid-turn inject:' : 'stdin:')) return;
      vetoed = true;
      if (targetChange) state.currentProc = undefined;
      if (!identity) store.setCompanyMode('correction-stock', 'frozen', 2);
    };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    try { await fixture.flush(); } finally { state.sendLog = log; store.unboundAuthority = authority; state.currentProc ??= proc; }
    assert.deepEqual([vetoed, intercepted], [true, !targetChange], 'refused inside the interlock veto, after validate');
    assert.deepEqual([fixture.delivery.stats().reports, texts().length], [settled ? 0 : 1, 0], 'the vetoed report is queued, unwritten');
    if (settled) assert.match(state.lastMessage?.text, /turn ended/, 'a settled report keeps its Retry candidate');
    else assert.doesNotMatch(String(state.lastMessage?.text), /turn ended/, 'the queued report is not also the Retry candidate');
    assert.equal(fixture.graph.snapshot().edges[0].reverse, null, 'no reverse record for an unwritten report');
    store.setCompanyMode('correction-stock', 'hub', 3);
    if (variant === 'with Retry') {
      send(ws, { type: 'retry' });
      await settle();
      assert.equal(texts().length, 0, 'Retry resent the queued report');
    }
    await fixture.flush();
    if (!settled) await until(() => texts().length === 1, 'the kept report delivered after the thaw');
    if (!state.cliDone) {
      fake.finish();
      await until(() => state.cliDone, 'Claude report finished');
    }
    await fixture.flush();
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    assert.deepEqual([texts().length, fixture.delivery.stats().reports, published()], settled ? [0, 0, 0] : [1, 0, 1], 'delivered once');
    if (!settled) {
      assert.match(texts()[0], /turn ended/);
      if (successor) assert.match(texts()[0], /error/);
      assert.equal(fixture.graph.snapshot().edges[0].reverse?.summary, successor ? 'Child error report' : 'Child turn report');
    }
  });
}

test('SP-A6-3 a plain Codex report vetoed at entry keeps its queue and the previous Retry input', async t => {
  const ws = await panel('plain-report-entry');
  const runtime = await firstTurn(ws, 'Check receiving records');
  await complete(runtime);
  const { state } = runtime;
  await request(ws, { type: 'getSessionControl' }, 'sessionControl');
  assert.equal(store.identity(state.sessionId)?.state, 'plain');
  const previousInput = state.lastMessage;
  assert.equal(previousInput?.text, 'Check receiving records');
  const fixture = retryGuardDelivery(t, state, true);
  const callMark = calls.length, eventMark = ws.seen.length;
  const starts = () => calls.slice(callMark).filter(call => call.method === 'turn/start');

  const transition = 'plain-report-entry-adoption';
  const route = interlock.route.bind(interlock);
  let adopted = false;
  t.mock.method(interlock, 'route', (target, input, options) => {
    const routed = route(target, input, options);
    if (target === state && options.admission?.consumeLocalReport && !adopted) {
      assert.equal(routed.local, true);
      assert.equal(routed.unbound, undefined);
      store.beginTransition(state.sessionId, 'adopt', transition, 'correction-stock');
      adopted = true;
    }
    return routed;
  });

  fixture.delivery.observe(fixture.child, { type: 'done' });
  try {
    await fixture.flush();
    assert.equal(adopted, true, 'the identity changed after routing');
    assert.equal(fixture.delivery.stats().reports, 1, 'the unwritten report stays queued');
    assert.strictEqual(state.lastMessage, previousInput);
    assert.strictEqual(runtimeOf(state), runtime);
    assert.equal(runtime.closed, false);
    assert.deepEqual(calls.slice(callMark), [], 'provider preparation did not start');
    assert.equal(fixture.graph.snapshot().edges[0].reverse, null);
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    assert.deepEqual(ws.seen.slice(eventMark).filter(frame =>
      ['message', 'thinking_start', 'user_inject', 'error', 'done', 'providerNotice'].includes(frame.type)), []);
  } finally {
    if (adopted) store.resolveTransition(state.sessionId, transition, 'abort');
  }

  await fixture.flush();
  assert.equal(starts().length, 1);
  assert.match(starts()[0].input.input[0].text, /turn ended/);
  assert.equal(fixture.graph.snapshot().edges[0].reverse?.summary, 'Child turn report');
  await complete(runtime);
  await fixture.flush();
  assert.deepEqual([starts().length, fixture.delivery.stats().reports], [1, 0], 'the report is delivered once');
});

// SP-A6 slice A6-1, Q5, as decided in correction 4 (supervisor decision 2026-12-27, Fable round 4 option 1): the pilot
// orchestrator of a frozen company is refused at entry with `hub_identity_unknown` because the unbound exception declines
// during the freeze. The interlock marks that refusal (the exception's proof holds; correction 5 drops the mode check), so
// it keeps the report.
// It is retried at the interval and delivered once after the thaw. `Claude freeze at stdin` restores the base variant of
// the Core replay group as a test of the new behavior: the veto at the frame requeues the report and retires its Retry
// candidate, the re-attempt while still frozen is refused with `hub_identity_unknown` and keeps it, Retry after the
// thaw writes nothing, and the scheduler delivers it exactly once. No drop is logged.
for (const variant of ['Codex', 'Claude', 'Claude freeze at stdin']) {
  test(`SP-A6 an unbound ${variant} report refused at entry while its company is frozen is kept and delivered once`, async t => {
    const provider = variant.startsWith('Codex') ? 'Codex' : 'Claude', frameVeto = variant.endsWith('at stdin');
    let state, texts, finish, ws;
    if (provider === 'Codex') {
      ws = await panel('entry-refusal');
      const initial = await firstTurn(ws, 'Stock audit A');
      await complete(initial);
      state = initial.state;
      enableUnbound(state.sessionId);
      const mark = calls.length;
      texts = () => calls.slice(mark).filter(frame => frame.method === 'turn/start').map(frame => frame.input.input[0].text);
      finish = async () => { if (runtimeOf(state)?.busy) await complete(runtimeOf(state)); };
    } else {
      const claude = await retryGuardClaude(t);
      state = claude.state;
      ws = claude.ws;
      const mark = claude.fake.writes.length;
      texts = () => claude.fake.writes.slice(mark).map(raw => JSON.parse(raw)).filter(frame => frame.type === 'user')
        .map(frame => frame.message.content.find(block => block.type === 'text').text);
      finish = async () => {
        if (state.cliDone) return;
        claude.fake.finish();
        await until(() => state.cliDone, 'Claude report finished');
      };
    }
    const fixture = retryGuardDelivery(t, state, true);
    const codes = [], deliver = fixture.delivery.deps.send;
    fixture.delivery.deps.send = async (...args) => {
      try { return await deliver(...args); } catch (error) { codes.push(error.code); throw error; }
    };
    const warnings = [], warn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    t.after(() => { console.warn = warn; });
    if (frameVeto) {
      const log = state.sendLog;
      t.after(() => { state.sendLog = log; });
      state.sendLog = (level, message) => {
        log(level, message);
        if (message.startsWith('stdin:') && !codes.length) store.setCompanyMode('correction-stock', 'frozen', 2);
      };
    } else store.setCompanyMode('correction-stock', 'frozen', 2);
    fixture.delivery.observe(fixture.child, { type: 'done' });
    if (frameVeto) {
      await fixture.flush();
      assert.deepEqual([codes, fixture.delivery.stats().reports, texts().length], [['hub_company_frozen'], 1, 0], 'requeued after the frame veto');
      assert.doesNotMatch(String(state.lastMessage?.text), /turn ended/, 'the requeued report is not also the Retry candidate');
    }
    for (const attempt of [1, 2]) {
      await fixture.flush();
      assert.deepEqual([codes.slice(-1), fixture.delivery.stats().reports, texts().length], [['hub_identity_unknown'], 1, 0],
        `kept at the frozen re-attempt ${attempt}`);
    }
    assert.equal(codes.length, frameVeto ? 3 : 2, 'attempts while frozen');
    store.setCompanyMode('correction-stock', 'hub', 3);
    if (frameVeto) {
      send(ws, { type: 'retry' });
      await settle();
      assert.equal(texts().length, 0, 'Retry resent the kept report');
    }
    await fixture.flush();
    await until(() => texts().length === 1, 'the kept report delivered after the thaw');
    await finish();
    await fixture.flush();
    console.warn = warn;
    assert.deepEqual([texts().length, fixture.delivery.stats().reports], [1, 0], 'delivered once');
    assert.match(texts()[0], /turn ended/);
    assert.deepEqual(warnings.filter(line => line.includes('Dropped a report')), [], 'a drop was logged');
  });
}

// SP-A6 correction 5 (supervisor decision 2026-12-27, Codex round 5 and Fable O1): the interlock marks the unknown
// refusal whenever the unbound exception's proof holds, whatever company mode it reads, since a candidate always leads
// to a fresh route at the next attempt. `thaw between the reads`: the route reads the company frozen and takes the
// managed path, another writer thaws it, and the admission's reread finds the candidate in `hub` mode. That attempt
// writes nothing and keeps the report; the next route takes the unbound exception and writes it once. SP-A6d (backlog
// 2026-12-28): a rollback to `legacy` leaves the orchestrator's unknown record in place, and the legacy frame check now
// accepts a visible unknown record with no launch while the company reads `legacy` at the frame. `freeze ending in
// legacy`: the next route takes the legacy local path and writes the kept report once. `rollback between the reads`
// (A6-1 Fable round 6 M1): the rollback lands right after the route's authority read, so `classify` answers `legacy`
// at the admission's reread; that refusal (`hub_identity_changed`) is marked by the interlock, so the report stays
// queued, nothing is written, and the next route writes it once. Correction 1 (supervisor decision 2026-12-28): the mark
// is set only when the legacy frame check would let the report through, so the same holds for a member in two scopes of
// the company (`two scopes`), while a record naming another company (`another company on record`) would be refused at
// every legacy route: that attempt is unmarked, and the report is dropped with a log line and nothing written.
// Correction 2 (supervisor decision 2026-12-28): `classify` answers `legacy` for an unknown record only when the same
// predicate holds, so with the company already `legacy` before the route (`legacy before the route, another company on
// record`) the entry refuses with an unmarked `hub_identity_unknown` and the report is dropped the same way.
const endingOutcome = { 'thaw between the reads': 'is delivered once after a', 'freeze ending in legacy': 'is delivered once after a',
  'rollback between the reads': 'is kept and delivered once after a', 'rollback between the reads, two scopes': 'is kept and delivered once after a',
  'rollback between the reads, another company on record': 'is dropped with a log line, unwritten, after a',
  'legacy before the route, another company on record': 'is dropped with a log line, unwritten, with' };
for (const ending of Object.keys(endingOutcome)) {
  test(`SP-A6 an unbound Claude report kept after a freeze at stdin ${endingOutcome[ending]} ${ending}`, async t => {
    const claude = await retryGuardClaude(t), { state, ws } = claude;
    const mark = claude.fake.writes.length;
    const texts = () => claude.fake.writes.slice(mark).map(raw => JSON.parse(raw)).filter(frame => frame.type === 'user')
      .map(frame => frame.message.content.find(block => block.type === 'text').text);
    const fixture = retryGuardDelivery(t, state, true);
    const codes = [], deliver = fixture.delivery.deps.send;
    fixture.delivery.deps.send = async (...args) => {
      try { return await deliver(...args); } catch (error) { codes.push(error.code); throw error; }
    };
    const warnings = [], warn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    t.after(() => { console.warn = warn; });
    const log = state.sendLog, read = store.unboundAuthority;
    t.after(() => { state.sendLog = log; store.unboundAuthority = read; });
    state.sendLog = (level, message) => {
      log(level, message);
      if (message.startsWith('stdin:') && !codes.length) store.setCompanyMode('correction-stock', 'frozen', 2);
    };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    await fixture.flush();
    assert.deepEqual([codes, fixture.delivery.stats().reports, texts().length], [['hub_company_frozen'], 1, 0], 'requeued after the frame veto');
    await fixture.flush();
    assert.deepEqual([codes.slice(-1), fixture.delivery.stats().reports, texts().length], [['hub_identity_unknown'], 1, 0], 'kept while frozen');
    if (ending === 'thaw between the reads') {
      // The first authority read of the next attempt is the route's; the thaw lands right after it.
      let reads = 0;
      store.unboundAuthority = (...args) => {
        const result = read.apply(store, args);
        if (++reads === 1) store.setCompanyMode('correction-stock', 'hub', 3);
        return result;
      };
      await fixture.flush();
      store.unboundAuthority = read;
      assert.ok(reads >= 2, `the admission did not reread the authority (${reads} reads)`);
      assert.deepEqual([codes.slice(-1), codes.length, fixture.delivery.stats().reports, texts().length], [['hub_identity_unknown'], 3, 1, 0],
        'the attempt that crossed the thaw wrote or dropped the report');
      // Thawed now, so a surviving Retry candidate would be writable: there is none.
      send(ws, { type: 'retry' });
      await settle();
      assert.equal(texts().length, 0, 'Retry resent the kept report');
    } else if (ending.startsWith('legacy before the route')) {
      // No store hook: the rollback is complete before the next flush, the ordinary order.
      store.reclassify(state.sessionId, store.identity(state.sessionId).version, 'unknown', 'other-stock');
      store.setCompanyMode('correction-stock', 'legacy', 3);
      await fixture.flush();
      console.warn = warn;
      const edge = fixture.delivery.store.snapshot().edges[0].id, drops = warnings.filter(line => line.includes('Dropped a report'));
      assert.deepEqual([codes.slice(-1), codes.length, fixture.delivery.stats().reports, texts().length],
        [['hub_identity_unknown'], 3, 0, 0], 'the attempt on the standing legacy route');
      assert.ok(drops.length === 1 && drops[0].includes(edge) && drops[0].includes('hub_identity_unknown'), drops.join('\n'));
      await fixture.flush();
      assert.deepEqual([codes.length, fixture.delivery.stats().reports, texts().length], [3, 0, 0], 'the dropped report was attempted or written later');
      return;
    } else if (ending.startsWith('rollback between the reads')) {
      const standing = ending.endsWith('another company on record');
      if (ending.endsWith('two scopes')) {
        twoScopeMembership.add(state.sessionId);
        t.after(() => twoScopeMembership.delete(state.sessionId));
      }
      if (standing) store.reclassify(state.sessionId, store.identity(state.sessionId).version, 'unknown', 'other-stock');
      // The rollback lands right after the route's read, before the admission rereads. The unbound check reads the
      // authority only for a single-scope member whose record names its company; the other two variants are hooked at
      // the route's first company mode read (`classify`), which the admission's `classify` repeats.
      const hook = ending === 'rollback between the reads' ? 'unboundAuthority' : 'companyMode', original = store[hook];
      let reads = 0;
      store[hook] = (...args) => {
        const result = original.apply(store, args);
        if (++reads === 1) store.setCompanyMode('correction-stock', 'legacy', 3);
        return result;
      };
      t.after(() => { delete store[hook]; });
      await fixture.flush();
      delete store[hook];
      assert.ok(hook === 'companyMode' ? reads >= 2 : reads === 1, `${reads} authority reads`);
      assert.deepEqual([codes.slice(-1), codes.length, fixture.delivery.stats().reports, texts().length],
        // Correction 2: the admission's reread no longer answers `legacy` for a record the legacy rule refuses, so the
        // standing record is refused at the entry, unmarked.
        [[standing ? 'hub_identity_unknown' : 'hub_identity_changed'], 3, standing ? 0 : 1, 0], 'the attempt that crossed the rollback');
      if (standing) {
        console.warn = warn;
        const edge = fixture.delivery.store.snapshot().edges[0].id, drops = warnings.filter(line => line.includes('Dropped a report'));
        assert.ok(drops.length === 1 && drops[0].includes(edge) && drops[0].includes('hub_identity_unknown'), drops.join('\n'));
        await fixture.flush();
        assert.deepEqual([codes.length, fixture.delivery.stats().reports, texts().length], [3, 0, 0], 'the dropped report was attempted or written later');
        return;
      }
    } else store.setCompanyMode('correction-stock', 'legacy', 3);
    await fixture.flush();
    await until(() => texts().length === 1, 'the kept report delivered by the next route');
    if (!state.cliDone) {
      claude.fake.finish();
      await until(() => state.cliDone, 'Claude report finished');
    }
    await fixture.flush();
    console.warn = warn;
    assert.deepEqual([texts().length, fixture.delivery.stats().reports], [1, 0], 'delivered once');
    assert.match(texts()[0], /turn ended/);
    assert.deepEqual(warnings.filter(line => line.includes('Dropped a report')), [], 'a drop was logged');
  });
}

// SP-A6d correction 2 (Codex round 2): the report arrives after the rollback, so its first attempt meets the standing
// legacy route. The parent's record names another company, which the legacy rule refuses: the entry refuses before the
// Claude input is consumed, the report is dropped with one log line, and no later flush attempts it.
test('SP-A6d an unbound Claude report that arrives after a rollback to legacy, its parent record naming another company, is dropped with a log line, unwritten', async t => {
  const claude = await retryGuardClaude(t), { state } = claude;
  const mark = claude.fake.writes.length;
  const fixture = retryGuardDelivery(t, state, true);
  const codes = [], deliver = fixture.delivery.deps.send;
  fixture.delivery.deps.send = async (...args) => {
    try { return await deliver(...args); } catch (error) { codes.push(error.code); throw error; }
  };
  const warnings = [], warn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  t.after(() => { console.warn = warn; });
  store.reclassify(state.sessionId, store.identity(state.sessionId).version, 'unknown', 'other-stock');
  store.setCompanyMode('correction-stock', 'legacy', 2);
  fixture.delivery.observe(fixture.child, { type: 'done' });
  await fixture.flush();
  console.warn = warn;
  const edge = fixture.delivery.store.snapshot().edges[0].id, drops = warnings.filter(line => line.includes('Dropped a report'));
  assert.deepEqual([codes, fixture.delivery.stats().reports, claude.fake.writes.length - mark], [['hub_identity_unknown'], 0, 0], 'the first attempt');
  assert.ok(drops.length === 1 && drops[0].includes(edge) && drops[0].includes('hub_identity_unknown'), drops.join('\n'));
  await fixture.flush();
  assert.deepEqual([codes.length, fixture.delivery.stats().reports, claude.fake.writes.length - mark], [1, 0, 0], 'the dropped report was attempted or written later');
});

// SP-A6 correction 5 (supervisor decision 2026-12-27, Codex round 5 minor): only the interlock can mark an unknown
// refusal as the freeze. An exported `HubStartRefused` thrown through the scheduler's send with a caller-supplied flag
// (a constructor argument or an assigned property) is an ordinary unknown refusal and drops the report with a log
// line, while the company is frozen. The same code from the real interlock in the same state keeps the report.
for (const origin of ['constructor argument', 'assigned property', 'interlock']) {
  test(`SP-A6 an unknown refusal marked as the freeze by ${origin === 'interlock' ? 'the interlock keeps' : `a caller's ${origin} drops`} the report`, async t => {
    const { HubStartRefused } = require(path.join(out, 'backend/hubInterlock'));
    const ws = await panel(`freeze-mark-${origin.split(' ')[0]}`);
    const initial = await firstTurn(ws, 'Stock audit A');
    await complete(initial);
    const state = initial.state;
    enableUnbound(state.sessionId);
    const mark = calls.length;
    const texts = () => calls.slice(mark).filter(frame => frame.method === 'turn/start').map(frame => frame.input.input[0].text);
    const fixture = retryGuardDelivery(t, state, true);
    const codes = [], deliver = fixture.delivery.deps.send;
    fixture.delivery.deps.send = async (...args) => {
      if (origin === 'constructor argument') {
        codes.push('hub_identity_unknown');
        throw new HubStartRefused('hub_identity_unknown', 'Managed identity uncertain', undefined, false, true);
      }
      if (origin === 'assigned property') {
        codes.push('hub_identity_unknown');
        throw Object.assign(new HubStartRefused('hub_identity_unknown', 'Managed identity uncertain'), { byFreeze: true, freeze: true });
      }
      try { return await deliver(...args); } catch (error) { codes.push(error.code); throw error; }
    };
    const warnings = [], warn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    t.after(() => { console.warn = warn; });
    store.setCompanyMode('correction-stock', 'frozen', 2);
    fixture.delivery.observe(fixture.child, { type: 'done' });
    await fixture.flush();
    console.warn = warn;
    const kept = origin === 'interlock', edge = fixture.delivery.store.snapshot().edges[0].id;
    assert.deepEqual([codes, fixture.delivery.stats().reports, texts().length], [['hub_identity_unknown'], kept ? 1 : 0, 0],
      kept ? 'the interlock freeze dropped the report' : 'a caller-supplied freeze flag kept the report');
    const drops = warnings.filter(line => line.includes('Dropped a report'));
    if (kept) assert.deepEqual(drops, [], 'a drop was logged');
    else assert.ok(drops.length === 1 && drops[0].includes(edge) && drops[0].includes('hub_identity_unknown'), drops.join('\n'));
    store.setCompanyMode('correction-stock', 'hub', 3);
    await fixture.flush();
    if (kept) await until(() => texts().length === 1, 'the kept report delivered after the thaw');
    if (runtimeOf(state)?.busy) await complete(runtimeOf(state));
    await fixture.flush();
    assert.deepEqual([texts().length, fixture.delivery.stats().reports], [kept ? 1 : 0, 0], 'delivered at most once');
  });
}

for (const duringPreparation of ['child completion', 'unchanged question', 'failed validation']) {
  test(`SP-A5 consumed question report handles ${duringPreparation}`, async t => {
    const parentWs = await panel('inventory-parent');
    const parent = await firstTurn(parentWs, 'Prepare the inventory audit');
    await complete(parent);
    const childWs = await panel('inventory-child');
    const child = await firstTurn(childWs, 'Count receiving stock');
    enableUnbound(parent.state.sessionId);
    const fixture = retryGuardDelivery(t, parent.state, true, child.state);
    const broadcast = child.state.broadcast;
    child.state.broadcast = frame => { broadcast(frame); fixture.delivery.observe(child.state, JSON.parse(frame)); };
    t.after(() => { child.state.broadcast = broadcast; });

    const questionId = 'receiving-section';
    child.receive('item/completed', { threadId: child.threadId, turnId: child.activeTurnId,
      item: { type: 'agentMessage', id: questionId, text: 'Which section?', delivery: 'async',
        questions: [{ title: 'Section', options: ['Stock', 'Orders'] }] } });
    assert.equal(child.state.interaction?.id, questionId);
    const entered = deferred(), resume = deferred();
    const validate = parent.validate;
    parent.validate = async () => {
      entered.resolve();
      await resume.promise;
      if (duringPreparation === 'failed validation') throw Error('Fixture validation refused');
    };
    const mark = calls.length, wireMark = parentWs.seen.length;
    const starts = () => calls.slice(mark).filter(frame => frame.method === 'turn/start' && frame.input.threadId === parent.threadId);
    const pending = fixture.flush();
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('Report did not enter validation'))]);
      assert.equal(fixture.delivery.stats().reports, 0);
      assert.equal(starts().length, 0);
      if (duringPreparation === 'child completion') await complete(child);
    } finally {
      resume.resolve();
      await pending;
      parent.validate = validate;
    }
    if (runtimeOf(parent.state)?.busy) await complete(runtimeOf(parent.state));
    if (duringPreparation === 'failed validation') {
      await fixture.flush();
      assert.equal(starts().length, 0);
      await complete(child);
    }
    await fixture.flush();
    if (runtimeOf(parent.state)?.busy) await complete(runtimeOf(parent.state));
    await request(parentWs, { type: 'getSessionControl' }, 'sessionControl');
    const published = parentWs.seen.slice(wireMark).filter(frame => frame.type === 'message' && frame.message?.role === 'user');
    assert.deepEqual([starts().length, published.length], [1, 1]);
    const text = starts()[0].input.input[0].text;
    assert.equal(text.includes('question pending'), duringPreparation !== 'failed validation');
    assert.equal(text.includes('turn ended'), duringPreparation !== 'unchanged question');
    assert.equal(child.state.interaction?.id, questionId);
    const reverse = fixture.graph.snapshot().edges[0].reverse;
    assert.deepEqual([reverse.awaitingReply, reverse.questionId],
      duringPreparation === 'failed validation' ? [false, undefined] : [true, questionId]);
    assert.equal(fixture.delivery.stats().reports, 0);
    if (duringPreparation === 'unchanged question') await complete(child);
  });
}

for (const provider of ['codex', 'claude']) {
  for (const scenario of ['Retry', 'error', 'tool failure', 'question first', 'tool first',
    ...(provider === 'claude' ? ['publication'] : [])]) {
    test(`SP-A5 correction: ${provider} replacement preserves ${scenario}`, async t => {
      const child = await firstTurn(await panel('receiving-child'), 'Count receiving stock');
      const claude = provider === 'claude' ? await retryGuardClaude(t) : undefined;
      const ws = claude?.ws ?? await panel('receiving-parent');
      const parent = claude ? undefined : await firstTurn(ws, 'Prepare an inventory audit');
      if (parent) {
        await complete(parent);
        enableUnbound(parent.state.sessionId);
      }
      await reply(ws, frame => frame.type === 'message' && frame.message?.role === 'user' &&
        frame.message?.content === (claude ? 'Completed stock audit' : 'Prepare an inventory audit'), 'initial parent input published');
      const state = claude?.state ?? parent.state;
      const fixture = retryGuardDelivery(t, state, true, child.state);
      const { graph, delivery } = fixture;
      const from = state.sessionId, to = child.state.sessionId;
      const parallel = scenario.endsWith(' first');
      const milestone = parallel || scenario === 'tool failure';
      let questionEdge = 'delegates';
      if (parallel) {
        graph.link(from, to, 'reviews');
        const questionFirst = scenario === 'question first';
        questionEdge = delivery.graph.edges[questionFirst ? 0 : 1].kind;
        for (const { kind } of delivery.graph.edges) {
          const questions = kind === questionEdge;
          graph.configurePush(from, to, kind, { questions, errors: false, turnEnd: !questions,
            milestones: questions ? [] : ['tool-failure'] }, graph.snapshot().storeRevision);
        }
        assert.deepEqual(delivery.graph.edges.map(edge => [edge.push.questions, edge.push.turnEnd]),
          [[questionFirst, !questionFirst], [!questionFirst, questionFirst]]);
      } else if (milestone) {
        graph.configurePush(from, to, 'delegates', { questions: true, errors: true, turnEnd: true,
          milestones: ['tool-failure'] }, graph.snapshot().storeRevision);
      }
      const broadcast = child.state.broadcast;
      child.state.broadcast = frame => { broadcast(frame); delivery.observe(child.state, JSON.parse(frame)); };
      t.after(() => { child.state.broadcast = broadcast; });
      const receive = (method, fields) => child.receive(method, { threadId: child.threadId, turnId: child.activeTurnId, ...fields });
      if (milestone) receive('item/completed', { item: { type: 'commandExecution', id: 'receiving-check', status: 'failed' } });
      if (scenario === 'error') child.state.broadcast(JSON.stringify({ type: 'error', text: 'Receiving check failed' }));
      else receive('item/completed', { item: { type: 'agentMessage', id: 'receiving-section', text: 'Which section?',
        delivery: 'async', questions: [{ title: 'Section', options: ['Stock', 'Orders'] }] } });

      const wireMark = claude ? claude.fake.writes.length : calls.length, eventMark = ws.seen.length;
      const inputs = () => claude
        ? claude.fake.writes.slice(wireMark).map(frame => JSON.parse(frame)).filter(frame => frame.type === 'user')
          .map(frame => frame.message.content.find(block => block.type === 'text').text)
        : calls.slice(wireMark).filter(frame => frame.method === 'turn/start' && frame.input.threadId === parent.threadId)
          .map(frame => frame.input.input[0].text);
      const finish = async () => {
        if (parent && runtimeOf(state)?.busy) await complete(runtimeOf(state));
        if (claude && !state.cliDone) {
          claude.fake.finish();
          await until(() => state.cliDone, 'Claude report completed');
        }
      };
      let invalidated = false;
      const replace = () => {
        if (invalidated) return;
        invalidated = true;
        assert.equal(delivery.stats().reports, 0);
        assert.equal(inputs().length, 0);
        receive('turn/completed', { turn: { id: child.activeTurnId, status: 'completed' } });
      };
      const { sendLog } = state, validate = parent?.validate;
      if (parent) parent.validate = async () => { replace(); };
      else state.sendLog = (level, message) => { sendLog(level, message); if (message.startsWith('stdin:')) replace(); };
      try { await fixture.flush(); } finally {
        state.sendLog = sendLog;
        if (parent) parent.validate = validate;
      }
      assert.equal(invalidated, true);
      assert.deepEqual(inputs(), []);
      if (scenario === 'Retry') {
        send(ws, { type: 'retry' });
        await request(ws, { type: 'getSessionControl' }, 'sessionControl');
        await settle();
        await finish();
      }
      await fixture.flush();
      await finish();
      await request(ws, { type: 'getSessionControl' }, 'sessionControl');
      const submissions = inputs();
      assert.equal(submissions.length, 1, JSON.stringify(submissions));
      const facts = submissions[0].split('. Details:')[0];
      assert.equal(facts.includes('question pending'), scenario !== 'error');
      assert.equal(facts.includes('error'), scenario === 'error');
      assert.equal(facts.includes('tool failure'), milestone);
      assert.match(facts, /turn ended/);
      const published = ws.seen.slice(eventMark).filter(frame => frame.type === 'message' && frame.message?.role === 'user');
      assert.deepEqual(published.map(frame => frame.message.content), submissions);
      if (scenario !== 'error') {
        assert.equal(child.state.interaction?.id, 'receiving-section');
        const reverse = graph.snapshot().edges.find(edge => edge.kind === questionEdge).reverse;
        assert.deepEqual([reverse?.awaitingReply, reverse?.questionId], [true, 'receiving-section']);
      }
      assert.equal(delivery.stats().reports, 0);
    });
  }
}

for (const timing of ['ordinary owner input', 'owner input at freeze', 'cancelled subscription']) {
  test(`Core correction: Claude ${timing} starts no upstream report`, async t => {
    const refusal = timing !== 'ordinary owner input';
    const parent = await firstTurn(await panel('upstream-claude-refusal'), 'Stock audit');
    await complete(parent);
    const { fake, ws, state } = await retryGuardClaude(t);
    const fixture = retryGuardDelivery(t, parent.state, true, state);
    const downstream = timing === 'cancelled subscription' ? retryGuardDelivery(t, state, true) : undefined;
    const { onAgentGraphChange } = require(path.join(out, 'backend/agentGraphLive'));
    const off = onAgentGraphChange((entry, event) => {
      if (entry === state && event) fixture.delivery.observe(state, event);
    });
    t.after(off);
    let atStdin = false;
    const log = state.sendLog;
    state.sendLog = (level, text) => {
      log(level, text);
      if (!text.startsWith('stdin:')) return;
      atStdin = true;
      if (timing === 'owner input at freeze') store.setCompanyMode('correction-stock', 'frozen', 2);
      if (downstream) downstream.graph.configurePush(state.sessionId, downstream.child.sessionId, 'delegates',
        { questions: false, errors: false, turnEnd: false, milestones: [] }, downstream.graph.snapshot().storeRevision);
    };
    const mark = ws.seen.length, upstream = turnStarts(), before = fake.writes.length;
    if (downstream) {
      downstream.delivery.observe(downstream.child, { type: 'done' });
      await downstream.flush();
    } else send(ws, { type: 'send', mode: 'edit', text: 'Verify stock' });
    await until(() => atStdin && (refusal ? ws.seen.slice(mark).some(event => event.type === 'done') : fake.writes.length > before),
      'Claude refusal or native submission');
    if (timing === 'owner input at freeze') store.setCompanyMode('correction-stock', 'hub', 3);
    await fixture.flush();
    const reverse = fixture.graph.snapshot().edges[0].reverse;
    if (parent.busy) await complete(parent);
    assert.deepEqual([fake.writes.length - before, turnStarts() - upstream, reverse?.summary], [Number(!refusal), 0, undefined]);
    if (refusal) assert.equal(state.cliDone, true);
    else fake.finish();
  });
}

test('a Stop from a client browsing another session does not fence the held start of the entry it is leaving', async t => {
  const claude = fakeClaudeSpawn(t);
  const browsedId = browsedClaudeTranscript();
  const { owner, sessionId, state } = await managedOwner('browsing-exclusion');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, 'managed turn active');
  const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
  const viewer = await open({ panel: panelId }, UI_ORIGIN);
  send(viewer, { type: 'resumeSession', id: browsedId });
  await reply(viewer, m => m.type === 'sessionLoaded', () => 'browsed session loaded ' + JSON.stringify(viewer.seen.slice(-2)));
  await complete(runtimeOf(state));
  const startsBefore = turnStarts(), admitsBefore = admits.length, generation = store.cancellation(sessionId);
  holdHub();
  send(owner, { type: 'send', text: 'managed start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const validation = validateGate = deferred();
  send(viewer, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  send(viewer, { type: 'send', text: 'a send into the browsed session', mode: 'edit' });
  send(viewer, { type: 'stop' });
  await settle(30);
  releaseHub();
  await settle(30);
  // The authorized start waits for the configuration queued on the same runtime; once that resolves, it goes out.
  validation.resolve();
  const journal = () => JSON.stringify(store.journal(admits[admitsBefore].operationKey));
  await until(() => turnStarts() === startsBefore + 1, () => 'the owner\'s held start went out ' + journal());
  await until(() => claude.writes.some(line => line.includes('a send into the browsed session')), 'the browsed send reached its own CLI');
  assert.equal(store.cancellation(sessionId), generation, 'the Stop did not fence the entry the viewer left');
  await settle();
  await complete(runtimeOf(state));
});

test('a Stop rejected by its target checks advances nothing and interrupts nothing', async () => {
  const { owner, sessionId, state } = await managedOwner('rejected-stop');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, () => 'managed turn active ' + JSON.stringify(owner.seen.filter(m => /notice|error/i.test(m.type))));
  const generation = store.cancellation(sessionId), interruptsBefore = interrupts();
  const denied = await request(owner, { type: 'stop', expectedSessionId: sessionId, expectedWorkspace: path.join(dir, 'elsewhere') }, 'sessionStopAccepted');
  assert.equal(denied.code, 'agent_forbidden');
  assert.equal(store.cancellation(sessionId), generation);
  assert.equal(interrupts(), interruptsBefore);
  assert.ok(runtimeOf(state).busy);
  const allowed = await request(owner, { type: 'stop', expectedSessionId: sessionId, expectedWorkspace: dir }, 'sessionStopAccepted');
  assert.equal(allowed.type, 'sessionStopAccepted');
  assert.equal(store.cancellation(sessionId), generation + 1);
  await until(() => interrupts() === interruptsBefore + 1, 'owner interrupt');
  await until(() => !runtimeOf(state).busy, 'interrupted');
});

// --- Finding 2: the Stop rule on every handler that ends work -------------------------------

test('a tokenless script cannot end managed work through Stop, /clear or the force-error kill; the owner can', async () => {
  const { owner, sessionId, state } = await managedOwner('stop-rule');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, () => 'managed turn active ' + JSON.stringify(owner.seen.filter(m => /notice|error/i.test(m.type))));
  const live = runtimeOf(state), interruptsBefore = interrupts();
  const panelId = [...new URL(owner.url).searchParams].find(([name]) => name === 'panel')[1];
  const script = await open({ panel: panelId });
  for (const message of [{ type: 'stop' }, { type: 'send', text: '/clear' }, { type: 'forceError' }]) {
    const answer = await request(script, message, 'sessionStopAccepted');
    assert.deepEqual([answer.type, answer.code], ['providerNotice', 'hub_stop_forbidden'], JSON.stringify(message));
  }
  assert.equal(interrupts(), interruptsBefore);
  assert.equal(runtimeOf(state), live, '/clear replaced the runtime');
  assert.ok(live.busy && !live.closed, 'the managed turn did not survive');
  assert.equal(state.sessionId, sessionId);
  assert.ok(!owner.seen.some(m => m.type === 'clear' || m.type === 'error'));
  send(owner, { type: 'send', text: '/clear' });
  await reply(owner, m => m.type === 'clear', 'owner /clear');
  assert.equal(state.sessionId, undefined);
});

test('an owner Stop still interrupts when agent delivery bookkeeping throws', async t => {
  const { owner, state } = await managedOwner('stop-delivery-fails');
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, () => 'managed turn active ' + JSON.stringify(owner.seen.filter(m => /notice|error/i.test(m.type))));
  const original = agentDelivery.stopAgentDelivery;
  agentDelivery.stopAgentDelivery = () => { throw Error('graph database is locked'); };
  t.after(() => { agentDelivery.stopAgentDelivery = original; });
  const interruptsBefore = interrupts();
  const accepted = await request(owner, { type: 'stop' }, 'sessionStopAccepted');
  assert.equal(accepted.type, 'sessionStopAccepted');
  await until(() => interrupts() === interruptsBefore + 1, 'owner interrupt');
});

// With a host worker authority configured (HTTPS with a client authentication leaf), a socket without that
// certificate is a denied host: it may not end managed work through any of the three handlers. An enrolled host may.
test('a denied host cannot end managed work through Stop, /clear or force-error; the enrolled host can', async t => {
  const { makeCerts, withEnv } = require('./remote-test-helpers.cjs');
  const serverDir = path.join(dir, 'host-certs'), clientDir = path.join(dir, 'host-client-certs');
  const workspace = path.join(dir, 'host-workspace');
  for (const folder of [serverDir, clientDir, workspace]) fs.mkdirSync(folder, { recursive: true });
  const certs = makeCerts(serverDir), client = makeCerts(clientDir, { client: true });
  if (!certs || !client) return t.skip('openssl is not available');
  const reserve = require('node:net').createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => reserve.once('listening', resolve));
  const tlsPort = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const restore = withEnv({ ARGUS_HOST_WORKER_CERT_FILE: client.certFile });
  let host;
  try { host = await startServer({ port: 0, tls: { cert: certs.cert, key: certs.key, port: tlsPort } }); } finally { restore(); }
  t.after(() => host.close());
  const panelId = `host-${randomUUID()}`;
  const openTls = async identity => {
    const url = new URL(`wss://127.0.0.1:${tlsPort}/agent`);
    url.searchParams.set('nonce', host.nonce); url.searchParams.set('dir', workspace); url.searchParams.set('panel', panelId);
    for (let attempt = 0; ; attempt++) {
      const ws = new WebSocket(url, { ca: certs.ca, cert: identity?.cert, key: identity?.key, headers: { Origin: UI_ORIGIN } });
      ws.seen = []; ws.on('message', raw => ws.seen.push(JSON.parse(raw.toString())));
      const opened = await new Promise(resolve => { ws.once('open', () => resolve(true)); ws.once('error', () => resolve(false)); });
      if (opened) { sockets.push(ws); return ws; }
      assert.ok(attempt < 50, 'the HTTPS listener did not start');
      await settle(50);
    }
  };
  const owner = await openTls(client);
  const ownerRuntime = await firstTurn(owner, 'host owner first plain turn');
  await complete(ownerRuntime);
  const { sessionId } = ownerRuntime.state, state = ownerRuntime.state;
  makeManaged(sessionId, state.selection);
  const denied = await openTls();
  // Arriving while the owner's start is held at the Hub, the denied Stop fences nothing: the start goes out.
  const generation = store.cancellation(sessionId), admitsBefore = admits.length;
  holdHub();
  send(owner, { type: 'send', text: 'managed live turn', mode: 'plan' });
  await until(() => admits.length === admitsBefore + 1, 'admission asked');
  const early = await request(denied, { type: 'stop' }, 'sessionStopAccepted');
  assert.equal(early.code, 'agent_forbidden');
  releaseHub();
  await until(() => runtimeOf(state)?.busy && runtimeOf(state).activeTurnId, 'managed turn active');
  const live = runtimeOf(state), interruptsBefore = interrupts();
  for (const message of [{ type: 'stop' }, { type: 'send', text: '/clear' }, { type: 'forceError' }]) {
    const answer = await request(denied, message, 'sessionStopAccepted');
    assert.deepEqual([answer.type, answer.code], ['providerNotice', 'agent_forbidden'], JSON.stringify(message));
  }
  assert.deepEqual([store.cancellation(sessionId), interrupts(), runtimeOf(state), state.sessionId],
    [generation, interruptsBefore, live, sessionId]);
  assert.ok(live.busy && !owner.seen.some(m => m.type === 'clear' || m.type === 'error'));
  // R4-7 positive controls: the session as an expanded worker, controlled by the enrolled host over TLS.
  const graph = require(path.join(out, 'backend/agentGraphRequests')).agentGraphService();
  const original = graph.isExpandedWorker;
  graph.isExpandedWorker = id => id === sessionId || original.call(graph, id);
  t.after(() => { graph.isExpandedWorker = original; });
  // Force-error is allowed: it advances the cancellation and broadcasts the error, but it interrupts nothing; the
  // Codex turn keeps running. An error event is not evidence of a native termination.
  const beforeForce = owner.seen.length;
  send(owner, { type: 'forceError' });
  await until(() => owner.seen.slice(beforeForce).some(m => m.type === 'error'), 'the enrolled force-error');
  assert.deepEqual([store.cancellation(sessionId), interrupts(), runtimeOf(state), live.busy], [generation + 1, interruptsBefore, live, true]);
  // Stop is the one that interrupts the native turn.
  const accepted = await request(owner, { type: 'stop' }, 'sessionStopAccepted');
  assert.equal(accepted.type, 'sessionStopAccepted');
  assert.equal(store.cancellation(sessionId), generation + 2);
  await until(() => !runtimeOf(state).busy, 'interrupted');
  assert.equal(interrupts(), interruptsBefore + 1);
  // The enrolled host's Stop fences on arrival a start the Hub is still admitting, behind a queued configuration.
  const startsBefore = turnStarts(), admitsHeld = admits.length;
  holdHub();
  send(owner, { type: 'send', text: 'expanded worker start, held at the Hub', mode: 'plan' });
  await until(() => admits.length === admitsHeld + 1, 'expanded worker admission asked');
  const validation = validateGate = deferred();
  send(owner, { type: 'configureSession', providerId: 'codex', model: 'scub-model' });
  await settle(30);
  send(owner, { type: 'stop' });
  await settle(30);
  releaseHub();
  await settle(30);
  validation.resolve();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'the expanded worker\'s held start was written past the enrolled Stop');
  assert.equal(store.journal(admits[admitsHeld].operationKey).state, 'abandoned');
  send(owner, { type: 'send', text: '/clear' });
  await reply(owner, m => m.type === 'clear', 'enrolled /clear');
});

// --- Finding 9: hidden sessions -----------------------------------------------------------

test('a session the Hub has not committed is absent from every listing, attach and replay path until it commits', async t => {
  const owner = await panel('hidden-owner');
  const ownerRuntime = await firstTurn(owner, 'owner turn');
  await complete(ownerRuntime);
  // A fresh launch: pending before its first send, which is its one write (rows 5, 7, 9).
  const statesBefore = new Set(listAgentStates());
  const worker = await panel('hidden-worker');
  await configure(worker);
  const workerState = listAgentStates().find(state => !statesBefore.has(state));
  const launchKey = interlock.beginLaunch(workerState, 'acme');
  const workerRuntime = await firstTurn(worker, 'launched worker turn', true);
  const hidden = workerRuntime.state.sessionId;
  const ownerId = ownerRuntime.state.sessionId;
  const bare = hidden.slice('codex:'.length);
  const listed = async (ws, type, replyType) => (await request(ws, { type }, replyType));
  const ids = answer => (answer.sessions ?? []).map(s => s.id);
  const found = async query => (await request(owner, { type: 'findSession', id: query }, 'sessionFound')).session;
  const strictClose = async (session = hidden) => {
    const ws = new WebSocket(socketUrl({ purpose: 'dashboard-target', session, provider: 'codex' }), { headers: { Origin: UI_ORIGIN } });
    sockets.push(ws);
    return new Promise(resolve => { ws.once('close', code => resolve(code)); ws.once('open', () => setTimeout(() => resolve('open'), 300)); });
  };

  // Controls: the owner's committed-free plain session is listed, found and addressable.
  assert.ok(ids(await listed(owner, 'listAllSessions', 'allSessionList')).includes(ownerId));
  assert.ok(ids(await listed(owner, 'listSessions', 'sessionList')).includes(ownerId));
  assert.equal((await found(ownerId))?.id, ownerId);
  assert.equal(await strictClose(ownerId), 'open');
  assert.equal(store.identity(hidden).launchId, launchKey);

  const all = await listed(worker, 'listAllSessions', 'allSessionList');
  assert.ok(!ids(all).includes(hidden)); assert.equal(all.currentId, null);
  const local = await listed(worker, 'listSessions', 'sessionList');
  assert.ok(!ids(local).includes(hidden)); assert.equal(local.currentId, null);
  assert.equal(await found(hidden), null);
  assert.equal(await found(bare), null);
  assert.ok(workerRuntime.busy, 'the launched turn is live');
  assert.ok(!(await listed(owner, 'getActiveSessions', 'activeSessions')).sessions.some(s => s.id === hidden));
  // The pushed set, raised by another session's turn, leaves it out too.
  owner.seen.length = 0;
  send(owner, { type: 'send', text: 'owner second turn', mode: 'plan' });
  const pushed = await reply(owner, m => m.type === 'activeSessions' && m.sessions.some(s => s.id === ownerId), 'activeSessions push');
  assert.ok(!pushed.sessions.some(s => s.id === hidden));
  await complete(ownerRuntime);

  const watch = await request(owner, { type: 'watchSession', sessionId: hidden }, 'sessionEvents');
  assert.deepEqual([watch.ok, watch.error.code], [false, 'session_hidden']);
  const refreshed = await request(worker, { type: 'refreshSession', id: hidden }, 'sessionRefreshRejected');
  assert.equal(refreshed.type, 'sessionRefreshRejected');
  assert.equal(refreshed.currentId, null, 'the rejection named the hidden current session');
  assert.equal(await strictClose(), 4404);

  // A panel rejoin, a deep link and a client that names no session neither attach to it nor
  // load it for replay. The rejoin goes first: joining makes the hidden entry the most recently
  // active one, which is the entry a client naming no session would otherwise join. The
  // fixture has no stored transcript, so the replay attempt itself is what is observed.
  const loads = [];
  const loadHistory = sessionHistory.loadSessionHistory;
  sessionHistory.loadSessionHistory = async id => { loads.push(id); return { messages: [] }; };
  t.after(() => { sessionHistory.loadSessionHistory = loadHistory; });
  // The connection list leaves a hidden session unnamed, so attachment to the hidden entry
  // shows as its live turn: every other entry here is idle.
  const ownRow = async ws => (await request(ws, { type: 'listClients' }, 'clientList')).clients.find(row => row.current);
  const attachedToHidden = async ws => { const row = await ownRow(ws); return row.running || row.sessionId === hidden; };
  const workerPanel = new URL(worker.url).searchParams.get('panel');
  const rejoined = await open({ panel: workerPanel }, UI_ORIGIN);
  send(rejoined, { type: 'webviewReady' });
  await settle(300);
  const linkedClose = await closeCodeOf({ session: hidden }, UI_ORIGIN);
  // The hidden turn is the latest activity, so its entry is the one a client naming no session would join.
  workerRuntime.state.broadcast(JSON.stringify({ type: 'log', text: 'hidden worker activity' }));
  const unnamed = await open({}, UI_ORIGIN);
  send(unnamed, { type: 'webviewReady' });
  await settle(300);
  assert.deepEqual(loads.filter(id => id === hidden), [], 'a hidden session was loaded for replay');
  assert.equal(await attachedToHidden(rejoined), false, 'the launching panel rejoined its hidden entry');
  assert.equal(linkedClose, 4404, 'a link to a hidden session was not refused before channel selection');
  assert.equal(await attachedToHidden(unnamed), false, 'a client naming no session joined the hidden entry');
  assert.ok(!(await request(owner, { type: 'listClients' }, 'clientList')).clients.some(row => row.sessionId === hidden || row.viewingSessionId === hidden),
    'the connection list named a hidden session');
  assert.ok(!JSON.stringify(rejoined.seen).includes(bare) && !JSON.stringify(unnamed.seen).includes(bare), 'a hidden session was named to a client');
  // Control: a deep link to the visible session attaches and loads it.
  const control = await open({ session: ownerId }, UI_ORIGIN);
  send(control, { type: 'webviewReady' });
  await until(() => loads.includes(ownerId), 'control deep link load');
  assert.equal((await ownRow(control)).sessionId, ownerId);

  // Selecting it is refused and blocks input until a selection succeeds.
  const startsBefore = turnStarts(), admitsBefore = admits.length;
  const resumed = await request(owner, { type: 'resumeSession', id: hidden }, 'sessionLoaded');
  assert.equal(resumed.code, 'hub_session_hidden');
  const blocked = await request(owner, { type: 'send', text: 'after refused resume', mode: 'plan' }, 'never');
  assert.equal(blocked.message, 'Select a conversation before continuing.');
  await settle();
  assert.deepEqual([turnStarts(), admits.length], [startsBefore, admitsBefore]);

  // Visibility that cannot be established fails closed.
  const hiddenKeys = store.hiddenKeys;
  store.hiddenKeys = () => { throw Error('database is locked'); };
  try {
    const locked = await listed(owner, 'listAllSessions', 'allSessionList');
    assert.deepEqual(ids(locked), []); assert.ok(locked.error);
    assert.deepEqual(ids(await listed(owner, 'listSessions', 'sessionList')), []);
  } finally { store.hiddenKeys = hiddenKeys; }

  // Committed by the Hub, it is an ordinary managed session again.
  store.resolveTransition(hidden, launchKey.slice('launch:'.length), 'commit', { bindingGeneration: 1, selection: { ...workerRuntime.state.selection }, mode: 'plan' });
  assert.ok(ids(await listed(owner, 'listAllSessions', 'allSessionList')).includes(hidden));
  assert.equal((await found(bare))?.id, hidden);
  // Once committed, selecting it succeeds and input is no longer blocked.
  const selected = await request(owner, { type: 'resumeSession', id: hidden }, 'sessionLoaded');
  assert.deepEqual([selected.type, selected.code], ['sessionLoaded', undefined], 'selection after commit failed');
});

// Finding 9, the paths without a live session ID or without a live entry.
test('a launch that has no session ID yet is not joined by its panel\'s rejoin; the rejoined send is not the launch\'s write', async () => {
  const name = `pre-id-${randomUUID()}`;
  const statesBefore = new Set(listAgentStates());
  const worker = await open({ panel: name }, UI_ORIGIN);
  await configure(worker);
  const workerState = listAgentStates().find(state => !statesBefore.has(state));
  const launchKey = interlock.beginLaunch(workerState, 'acme');
  const rejoined = await open({ panel: name }, UI_ORIGIN);
  await configure(rejoined);
  const startsBefore = turnStarts();
  send(rejoined, { type: 'send', text: 'rejoined panel send', mode: 'plan' });
  await until(() => turnStarts() === startsBefore + 1, 'the rejoined panel turn');
  assert.ok(!admits.some(request => request.launchId === launchKey), 'the rejoined panel spent the launch\'s first write');
  assert.equal(workerState.sessionId, undefined, 'the launch entry took the rejoined send');
  // Control: the launching socket itself still makes the launch's one write.
  await firstTurn(worker, 'launch first send', true);
  assert.ok(admits.some(request => request.launchId === launchKey));
});

test('a link to a hidden session that has no live entry is refused before channel selection', async () => {
  store.beginTransition('launch:cold-link', 'launch', 'cold-link-t', 'acme');
  store.bindLaunchSession('launch:cold-link', 'codex:cold-hidden-link');
  assert.equal(await closeCodeOf({ session: 'codex:cold-hidden-link' }, UI_ORIGIN), 4404);
});

test('cold restore: a panel whose hidden launch was evicted reconnects to a fresh entry, not to the hidden session', async t => {
  const grace = process.env.ARGUS_ENTRY_GRACE_MS;
  process.env.ARGUS_ENTRY_GRACE_MS = '20';
  t.after(() => { if (grace === undefined) delete process.env.ARGUS_ENTRY_GRACE_MS; else process.env.ARGUS_ENTRY_GRACE_MS = grace; });
  const name = `cold-${randomUUID()}`;
  const statesBefore = new Set(listAgentStates());
  const worker = await open({ panel: name }, UI_ORIGIN);
  await configure(worker);
  const workerState = listAgentStates().find(state => !statesBefore.has(state));
  interlock.beginLaunch(workerState, 'acme');
  const runtime = await firstTurn(worker, 'cold launch turn', true);
  const hidden = runtime.state.sessionId;
  await complete(runtime);
  worker.close();
  await until(() => !listAgentStates().includes(workerState), 'eviction of the launch entry');
  const back = await open({ panel: name }, UI_ORIGIN);
  send(back, { type: 'webviewReady' });
  await settle(200);
  assert.ok(!listAgentStates().some(state => state.sessionId === hidden), 'the reconnected panel was seeded with the hidden session');
  assert.ok(!JSON.stringify(back.seen).includes(hidden.slice('codex:'.length)), 'the hidden session was named to the panel');
});

// --- Round 4 -----------------------------------------------------------------------------

// R4-1: a frame veto on a plain conversation's continuation must not strand it. Adoption begins while the
// continuation waits for the provider, the veto writes nothing, adoption is aborted, and the next two manual
// messages each start a turn.
test('a plain continuation vetoed at the frame does not strand the conversation: the next two manual sends start', async () => {
  const owner = await panel('plain-veto');
  const runtime = await firstTurn(owner, 'plain turn before a configuration');
  const sessionId = runtime.state.sessionId;
  assert.equal(store.identity(sessionId)?.state, 'plain');
  const queued = await request(owner, { type: 'queueSessionConfiguration', operationId: `op-${randomUUID()}`, expectedTurnId: runtime.activeTurnId,
    model: 'scub-model-next', effort: 'low', continuation: 'continue after the switch' }, 'sessionConfigurationQueued');
  assert.equal(queued.type, 'sessionConfigurationQueued', JSON.stringify(queued));
  const startsBefore = turnStarts();
  const gate = startGate = deferred();
  runtime.receive('turn/completed', { threadId: runtime.threadId, turn: { id: runtime.activeTurnId, status: 'completed' } });
  await until(() => startGate === undefined, 'the continuation waiting on the provider start');
  store.beginTransition(sessionId, 'adopt', `T-veto-${sessionId}`, 'acme');
  gate.resolve();
  await settle();
  assert.equal(turnStarts(), startsBefore, 'the vetoed continuation was written');
  store.resolveTransition(sessionId, `T-veto-${sessionId}`, 'abort');
  assert.equal(store.identity(sessionId).state, 'plain');
  for (const text of ['first manual message after the veto', 'second manual message after the veto']) {
    const before = turnStarts();
    send(owner, { type: 'send', text, mode: 'plan' });
    await until(() => turnStarts() === before + 1, () => `turn/start for "${text}" ` + JSON.stringify(owner.seen.filter(m => /notice|error|done/i.test(m.type)).slice(-3)));
    await complete(runtimeOf(listAgentStates().find(state => state.sessionId === sessionId)));
  }
  const statuses = owner.seen.filter(m => m.type === 'sessionConfiguration' && m.configuration.operationId === queued.configuration.operationId)
    .map(m => m.configuration.status);
  assert.notEqual(statuses.at(-1), 'applied', 'the vetoed continuation still reads as applied');
});

// SP-A6 A6-2 correction 4: Retry across the ownership transfer of a consumed report. Rows P (a Retry pressed while the
// report is being started), D (the realistic order behind it), C and C2 (a Claude report vetoed or failed in a running turn
// and in a new turn, then the owner Retry twice) and M (an ordinary message must stay shown once). Helpers are the
// review probes as written.
const f2Is = text => /Details: watch --session/.test(String(text));
const f2Count = (frames, type) => frames.filter(frame => frame.type === type).length;
const f2Shown = frames => frames.filter(frame => frame.type === 'message' && frame.message?.role === 'user' && f2Is(frame.message.content)
  || frame.type === 'user_inject' && f2Is(frame.text)).length;
const f2Log = (name, value) => console.log(`SP-A6 correction 4 ${name} ${JSON.stringify(value)}`);
async function f2Codex(t) {
  const ws = await panel('fable2');
  const initial = await firstTurn(ws, 'Stock audit A');
  await complete(initial);
  const state = initial.state;
  enableUnbound(state.sessionId);
  const fixture = retryGuardDelivery(t, state, true);
  const codes = [], deliver = fixture.delivery.deps.send;
  fixture.delivery.deps.send = async (...args) => {
    args[0].errorRetry?.beginTurn();
    try { return await deliver(...args); } catch (error) { codes.push(error.code ?? error.constructor.name); throw error; }
  };
  await request(ws, { type: 'getSessionControl' }, 'sessionControl');
  const mark = calls.length, eventMark = ws.seen.length;
  const writes = () => calls.slice(mark).filter(frame => frame.method === 'turn/start').map(frame => frame.input.input[0].text);
  const snap = async () => {
    await request(ws, { type: 'getSessionControl' }, 'sessionControl');
    const seen = ws.seen.slice(eventMark);
    return { queued: fixture.delivery.stats().reports, retrySlot: f2Is(state.lastMessage?.text), written: writes().length, shown: f2Shown(seen),
      thinking: f2Count(seen, 'thinking_start'), done: f2Count(seen, 'done'), errors: f2Count(seen, 'error') };
  };
  const drain = async () => { for (let i = 0; i < 2; i++) { await fixture.flush(); await settle(60); if (runtimeOf(state)?.busy) await complete(runtimeOf(state)); } };
  t.after(() => { atCodexFrame = undefined; validateGate = undefined; });
  return { ws, initial, state, fixture, codes, writes, snap, drain };
}
// The report start held in a real await (model validation), where another message can arrive.
async function f2Hold(p, event = { type: 'done' }) {
  const gate = validateGate = deferred();
  p.fixture.delivery.observe(p.fixture.child, event);
  const flushing = p.fixture.flush();
  await until(() => runtimeOf(p.state)?.busy && validateGate === undefined, 'the report start holds in validation');
  return { release: async () => { gate.resolve(); await flushing; } };
}

const f3Out = (name, value) => console.log(`SP-A6 correction 4 ${name} ${JSON.stringify(value)}`);
const f3Life = frames => frames.filter(f => ['message', 'user_inject', 'thinking_start', 'done', 'error'].includes(f.type))
  .map(f => f.type === 'message' ? `message:${f.message?.role}` : f.type);
const f4Out = (name, value) => console.log(`SP-A6 correction 4 ${name} ${JSON.stringify(value)}`);
const f4Report = frame => (frame.method === 'turn/start' || frame.method === 'turn/steer') && f2Is(frame.input.input?.[0]?.text);
const f4Notes = frames => frames.filter(f => f.type === 'providerNotice' || f.type === 'error').map(f => `${f.type}: ${String(f.message ?? f.text).slice(0, 70)}`);
async function f4Press(ws) {
  const at = ws.seen.length;
  send(ws, { type: 'retry' });
  await until(() => ws.seen.slice(at).some(frame => frame.type === 'retry_clean'), 'the Retry reached the server');
  await settle(20);
}

// P. Not tested by the author: the owner presses Retry while the report's own start is in progress (held in validation).
for (const variant of ['the start succeeds', 'a veto at the frame', 'a graph read failing at the frame', 'a provider failure',
  'an owner Stop after it', 'an owner Stop before it', 'a runtime Stop after it', 'a runtime Stop before it', 'a runtime Stop before it with a full queue']) {
  test(`SP-A6 correction 4 P Codex: Retry pressed while the report is being started, ${variant}`, async t => {
    const p = await f2Codex(t), mark = calls.length, from = p.ws.seen.length, limit = p.fixture.delivery.limits.reports;
    const sent = () => calls.slice(mark).filter(f4Report).map(frame => frame.method);
    const look = async () => { const s = await p.snap(); return { sent: sent(), shown: s.shown, queued: s.queued, retrySlot: s.retrySlot }; };
    const held = await f2Hold(p), slotAtPress = f2Is(p.state.lastMessage?.text), snapshot = p.fixture.graph.snapshot;
    let stopped, armed = false;
    const stop = () => {
      if (variant.startsWith('an owner Stop')) p.fixture.delivery.stop(p.state);
      if (variant.endsWith('full queue')) p.fixture.delivery.limits.reports = 0;
      stopped = runtimeOf(p.state).stop();
    };
    if (variant.includes('Stop before')) { stop(); await settle(10); }
    await f4Press(p.ws);
    if (variant.includes('Stop after')) stop();
    if (variant === 'a provider failure') runtimeOf(p.state).fail(Error('Fixture app-server exited'));
    p.fixture.graph.snapshot = function (...args) { if (armed) { armed = false; throw Error('read failed once'); } return snapshot.apply(this, args); };
    let framed = false;
    atCodexFrame = name => {
      if (name !== 'turn/start' || framed) return;
      framed = true;
      if (variant === 'a veto at the frame') store.setCompanyMode('correction-stock', 'frozen', 2);
      if (variant.startsWith('a graph read')) armed = true;
    };
    t.after(() => { p.fixture.graph.snapshot = snapshot; });
    await held.release(); await stopped; await settle(80);
    atCodexFrame = undefined; p.fixture.delivery.limits.reports = limit;
    const settled = await look(), notes = f4Notes(p.ws.seen.slice(from));
    if (variant === 'a veto at the frame') store.setCompanyMode('correction-stock', 'hub', 3);
    if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
    await p.drain();
    const drained = await look();
    let retried;
    assert.equal(!drained.sent.length, ['a graph read failing at the frame', 'a provider failure', 'an owner Stop after it'].includes(variant), 'who needs a second press');
    if (!drained.sent.length) {
      // Correction 5 (m4): the already-issued Retry took the original start's failure and wrote nothing; it was refused, not lost.
      assert.ok(p.ws.seen.slice(from).some(f => f.type === 'providerNotice' && f.error), 'the Retry was refused with its own notice');
      await f4Press(p.ws);
      await until(() => sent().length === 1, 'a later Retry wrote the report');
      if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
      await p.drain();
      retried = await look();
    }
    f4Out(`P ${variant}`, { build: process.env.FABLE4_BUILD, slotAtPress, codes: p.codes, settled, notes, drained, ...(retried && { retried }), life: f3Life(p.ws.seen.slice(from)) });
    const end = retried ?? drained;
    assert.deepEqual([end.sent.length, end.shown, end.queued], [1, 1, 0], 'writes, visible copies and queued reports at the end');
  });
}


// C. Claude, a veto the scheduler cannot take back, in a new turn and in a running turn, then the owner's Retry twice.
for (const place of ['a new turn', 'a running turn']) for (const cause of ['full queue', 'push change', 'owner Stop']) {
  test(`SP-A6 correction 4 C Claude: a report vetoed in ${place} with ${cause}, then the owner's Retry twice`, async t => {
    const claude = await retryGuardClaude(t), { state, fake, ws } = claude, running = place === 'a running turn';
    if (running) {
      send(ws, { type: 'send', text: 'Recount the shelf' });
      await until(() => fake.writes.length === 2 && !state.cliDone, 'the parent turn is running');
    }
    const { fixture, texts, published } = claudeReportFixture(t, claude), limit = fixture.delivery.limits.reports;
    const log = state.sendLog, authority = store.unboundAuthority;
    let vetoed = false, intercepted = false;
    store.unboundAuthority = function (...args) {
      if (vetoed && !intercepted) {
        intercepted = true;
        if (cause === 'owner Stop') fixture.delivery.stop(state);
        if (cause === 'full queue') fixture.delivery.limits.reports = 0;
        if (cause === 'push change') {
          const edge = fixture.graph.snapshot().edges[0];
          fixture.graph.configurePush(edge.from, edge.to, edge.kind, { ...edge.push, errors: !edge.push.errors }, fixture.graph.snapshot().storeRevision);
        }
      }
      return authority.apply(this, args);
    };
    state.sendLog = (level, message) => {
      log(level, message);
      if (vetoed || !message.startsWith(running ? 'Mid-turn inject:' : 'stdin:')) return;
      vetoed = true; store.setCompanyMode('correction-stock', 'frozen', 2);
    };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    try { await fixture.flush(); } finally { state.sendLog = log; store.unboundAuthority = authority; fixture.delivery.limits.reports = limit; }
    store.setCompanyMode('correction-stock', 'hub', 3);
    const steps = [], step = async name => {
      await request(ws, { type: 'getSessionControl' }, 'sessionControl');
      steps.push([name, texts().filter(f2Is).length, published(), fixture.delivery.stats().reports, f2Is(state.lastMessage?.text)]);
    };
    const finish = async () => { if (!state.cliDone) { fake.finish(); await until(() => state.cliDone, 'Claude done'); } };
    await step('vetoed');
    await finish();
    for (let i = 0; i < 2; i++) { await fixture.flush(); await settle(40); await finish(); }
    await step('scheduler flushes');
    for (let i = 1; i <= 2; i++) {
      const before = texts().filter(f2Is).length;
      await f4Press(ws);
      await until(() => texts().filter(f2Is).length === before + 1, "the owner's Retry wrote the report");
      await finish(); await settle(40);
      await step(`owner's Retry ${i}`);
    }
    f4Out(`C ${place}, ${cause}`, { build: process.env.FABLE4_BUILD, vetoed, intercepted, 'steps [name, written, shown, queued, slot]': steps });
    assert.deepEqual([vetoed, intercepted, steps[1][3], steps[1][4]], [true, true, 0, true], 'precondition: Retry is the only owner');
    assert.deepEqual(steps.slice(2).map(s => [s[1], s[2]]), [[1, 1], [2, 1]], 'writes and visible copies after each Retry');
  });
}


// M. What must not change: an ordinary message that failed before its write was shown when it was sent.
test("SP-A6 correction 4 M Codex: an ordinary message that failed before its write, then the owner's Retry twice", async t => {
  const p = await f2Codex(t), mark = calls.length, from = p.ws.seen.length;
  const copies = async () => { await p.snap(); return p.ws.seen.slice(from).filter(f => f.type === 'message' && f.message?.role === 'user' && f.message.content === 'Owner recount').length; };
  const sent = () => calls.slice(mark).filter(c => c.method === 'turn/start' && c.input.input[0].text === 'Owner recount').length;
  let refused = false;
  atCodexFrame = name => { if (name === 'turn/start' && !refused) { refused = true; throw Error('Fixture transport failure'); } };
  send(p.ws, { type: 'send', text: 'Owner recount', mode: 'edit' });
  await until(() => p.ws.seen.slice(from).some(f => f.type === 'error'), 'the ordinary message failed');
  const steps = [[sent(), await copies()]];
  for (let i = 1; i <= 2; i++) {
    await f4Press(p.ws);
    await until(() => sent() === i, 'the Retry wrote it');
    if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
    steps.push([sent(), await copies()]);
  }
  f4Out('M', { build: process.env.FABLE4_BUILD, steps });
  assert.deepEqual(steps, [[0, 1], [1, 1], [2, 1]], 'writes and visible copies of the ordinary message');
});


// D. The realistic order behind the P rows: the owner's own message failed and left an error card with its Retry button, a child
// report starts by itself, and the owner presses that button while the report is still being prepared.
test("SP-A6 correction 4 D Codex: the owner's failed message, a report being started, then Retry on the old card", async t => {
  const p = await f2Codex(t), mark = calls.length, from = p.ws.seen.length;
  let refused = false;
  atCodexFrame = name => { if (name === 'turn/start' && !refused) { refused = true; throw Error('Fixture transport failure'); } };
  send(p.ws, { type: 'send', text: 'Owner recount', mode: 'edit' });
  await until(() => p.ws.seen.slice(from).some(f => f.type === 'error'), 'the ordinary message failed');
  atCodexFrame = undefined;
  const slotAfterFailure = String(p.state.lastMessage?.text), held = await f2Hold(p);
  const shownWhilePreparing = f3Life(p.ws.seen.slice(from));
  await f4Press(p.ws);
  await held.release(); await settle(80);
  if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
  await p.drain();
  const sent = calls.slice(mark).filter(c => c.method === 'turn/start' || c.method === 'turn/steer').map(c => `${c.method}: ${f2Is(c.input.input[0].text) ? 'report' : c.input.input[0].text}`);
  f4Out('D', { build: process.env.FABLE4_BUILD, slotAfterFailure, shownWhilePreparing, sent, shown: (await p.snap()).shown });
  assert.equal(sent.filter(text => text.endsWith('report')).length, 1, 'the report is written once');
  assert.equal((await p.snap()).shown, 1, 'the report is shown once');
});


// C2. The cancellation the scheduler never takes back by design: one final graph read fails, here in a running Claude turn.
for (const place of ['a new turn', 'a running turn']) {
  test(`SP-A6 correction 4 C2 Claude: one graph read failing in ${place}, then the owner's Retry twice`, async t => {
    const claude = await retryGuardClaude(t), { state, fake, ws } = claude, running = place === 'a running turn';
    if (running) {
      send(ws, { type: 'send', text: 'Recount the shelf' });
      await until(() => fake.writes.length === 2 && !state.cliDone, 'the parent turn is running');
    }
    const { fixture, texts, published } = claudeReportFixture(t, claude), log = state.sendLog, snapshot = fixture.graph.snapshot;
    let armed = false, failed = 0;
    fixture.graph.snapshot = function (...args) { if (armed) { armed = false; failed++; throw Error('read failed once'); } return snapshot.apply(this, args); };
    state.sendLog = (level, message) => { log(level, message); if (!failed && message.startsWith(running ? 'Mid-turn inject:' : 'stdin:')) armed = true; };
    t.after(() => { state.sendLog = log; fixture.graph.snapshot = snapshot; });
    const count = () => texts().filter(f2Is).length, steps = [];
    const step = async name => { await request(ws, { type: 'getSessionControl' }, 'sessionControl'); steps.push([name, count(), published(), fixture.delivery.stats().reports, f2Is(state.lastMessage?.text)]); };
    const finish = async () => { if (!state.cliDone) { fake.finish(); await until(() => state.cliDone, 'Claude done'); } };
    fixture.delivery.observe(fixture.child, { type: 'done' });
    await fixture.flush();
    await finish();
    for (let i = 0; i < 2; i++) { await fixture.flush(); await settle(40); await finish(); }
    await step('scheduler flushes');
    for (let i = 1; i <= 2; i++) {
      const before = count();
      await f4Press(ws);
      await until(() => count() === before + 1, "the owner's Retry wrote the report");
      await finish(); await settle(40);
      await step(`owner's Retry ${i}`);
    }
    f4Out(`C2 ${place}`, { build: process.env.FABLE4_BUILD, failed, 'steps [name, written, shown, queued, slot]': steps });
    assert.deepEqual([failed, steps.map(s => [s[1], s[2]])], [1, [[0, 0], [1, 1], [2, 1]]], 'writes and visible copies');
  });
}


// Correction 4 (Codex review I2): a Retry of an unseen report that fails before its write shows nothing; the one that writes
// shows the report. The first Retry is held in validation and then loses the provider.
test('SP-A6 a failed Retry of an unseen Codex report shows nothing until a Retry writes it', async t => {
  const p = await f2Codex(t), held = await f2Hold(p), limit = p.fixture.delivery.limits.reports;
  p.fixture.delivery.limits.reports = 0;
  const stopping = runtimeOf(p.state).stop();
  await held.release(); await stopping;
  p.fixture.delivery.limits.reports = limit;
  const mark = calls.length, from = p.ws.seen.length;
  const writes = () => calls.slice(mark).filter(f4Report).length;
  const copies = async () => { await p.snap(); return f2Shown(p.ws.seen.slice(from)); };
  assert.deepEqual([p.fixture.delivery.stats().reports, f2Is(p.state.lastMessage?.text), writes(), await copies()], [0, true, 0, 0], 'Retry is the only owner');
  const retryGate = validateGate = deferred();
  t.after(() => { validateGate = undefined; retryGate.resolve(); });
  send(p.ws, { type: 'retry' });
  await until(() => runtimeOf(p.state)?.busy && validateGate === undefined, 'the Retry is held at validation');
  const steps = [[writes(), await copies()]];
  assert.ok(p.ws.seen.slice(from).some(frame => frame.type === 'thinking_start'), 'the click starts the turn on the panel while the Retry is held');
  runtimeOf(p.state).fail(Error('Fixture Retry exited before its write'));
  retryGate.resolve();
  await until(() => p.ws.seen.slice(from).some(frame => frame.type === 'providerNotice' && frame.error), 'the failed Retry settled');
  steps.push([writes(), await copies()]);
  send(p.ws, { type: 'retry' });
  await until(() => writes() === 1, 'the second Retry wrote the report');
  steps.push([writes(), await copies()]);
  if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
  assert.deepEqual(steps, [[0, 0], [0, 0], [1, 1]], 'writes and shown copies while held, after the failure, after the write');
});

// SP-A6 A6-2 correction 5: the Retry rows of the second review (N1, N2, N7, N9) and the helpers they use.
const f5Out = () => {};
const f5Open = state => {
  const stats = require(path.join(out, 'backend/sessionStats'));
  return { request: !!stats.pendingRequestId(state), running: Object.values(stats.readSessionTotals([state.sessionId], [state])).map(total => total.running)[0] ?? false };
};
async function f5Left(p) {
  const held = await f2Hold(p), limit = p.fixture.delivery.limits.reports;
  p.fixture.delivery.limits.reports = 0;
  const stopping = runtimeOf(p.state).stop();
  await held.release(); await stopping;
  p.fixture.delivery.limits.reports = limit;
  const s = await p.snap();
  assert.deepEqual([s.queued, s.retrySlot, s.written, s.shown], [0, true, 0, 0], 'precondition: only the Retry slot owns the report and nobody has seen it');
}
const f5Track = p => {
  const mark = calls.length, from = p.ws.seen.length, steps = [], open = [];
  const sent = () => calls.slice(mark).filter(f4Report).length;
  return { from, steps, open, sent, methods: () => calls.slice(mark).filter(f4Report).map(call => call.method),
    frames: () => p.ws.seen.slice(from),
    async step(name) { const s = await p.snap(); steps.push([name, sent(), f2Shown(p.ws.seen.slice(from)), s.queued, s.retrySlot]); if (!runtimeOf(p.state)?.busy) open.push(f5Open(p.state).request); },
    async retry() { const before = sent(); await f4Press(p.ws); await until(() => sent() === before + 1, "the owner's Retry wrote the report"); if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state)); } };
};
const f5Counts = steps => steps.map(step => [step[1], step[2]]);

// N1. Decision 1: a Retry that fails before its write shows nothing and stays able to show it later. The suite's row fails it in
// validation only; here also at the frame, where the input is already staged.
for (const cause of ['provider loss in validation', 'owner Stop in validation', 'the app-server does not start', 'transport failure at the frame',
  'veto at the frame', 'the provider refuses turn/start after the write']) {
  test(`SP-A6 correction 5 N1 Codex: the first Retry of an unseen report fails (${cause}), then two more`, async t => {
    const p = await f2Codex(t); await f5Left(p);
    const track = f5Track(p), written = cause.endsWith('after the write') ? 1 : 0, runtime = runtimeOf(p.state);
    await track.step('left to Retry');
    if (cause.endsWith('in validation')) {
      const gate = validateGate = deferred();
      t.after(() => { validateGate = undefined; gate.resolve(); });
      await f4Press(p.ws);
      await until(() => runtimeOf(p.state)?.busy && validateGate === undefined, 'the Retry is held in validation');
      await track.step('held');
      if (cause.startsWith('provider loss')) runtimeOf(p.state).fail(Error('Fixture app-server exited'));
      else { send(p.ws, { type: 'stop', requestId: randomUUID() }); await settle(30); }
      gate.resolve();
    } else {
      let once = false;
      const rpc = runtime.rpc;
      if (cause.startsWith('the app-server')) runtime.rpc = { ...rpc, start: async () => { runtime.rpc = rpc; throw Error('Fixture app-server did not start'); } };
      if (cause.startsWith('the provider refuses')) runtime.rpc = { ...rpc, request: async (method, input, before, after, on) => {
        if (method !== 'turn/start' || once) return rpc.request(method, input, before, after, on);
        once = true; before?.(); calls.push({ method, input }); after?.(); throw Error('Fixture turn/start refused');
      } };
      if (cause.endsWith('at the frame')) atCodexFrame = name => {
        if (name !== 'turn/start' || once) return;
        once = true;
        if (cause.startsWith('veto')) store.setCompanyMode('correction-stock', 'frozen', 2); else throw Error('Fixture transport failure');
      };
      await f4Press(p.ws);
    }
    await until(() => !runtimeOf(p.state)?.busy && track.frames().some(f => f.type === 'done'), 'the failed Retry settled');
    await settle(40); atCodexFrame = undefined;
    if (cause.startsWith('veto')) store.setCompanyMode('correction-stock', 'hub', 3);
    await track.step('failed Retry');
    const failedLife = f3Life(track.frames()).filter(type => type === 'thinking_start' || type === 'done');
    assert.ok(failedLife.includes('thinking_start') && failedLife.at(-1) === 'done', 'the click started the turn on the panel and the refusal ended it');
    for (const press of [2, 3]) { await track.retry(); await track.step(`Retry ${press}`); }
    f5Out(`N1 ${cause}`, { steps: track.steps, open: track.open, notes: f4Notes(track.frames()), life: f3Life(track.frames()) });
    const expected = cause.endsWith('in validation') ? [[0, 0], [0, 0], [0, 0], [1, 1], [2, 1]] : [[0, 0], [written, written], [written + 1, 1], [written + 2, 1]];
    assert.deepEqual(f5Counts(track.steps), expected, 'writes and shown copies after each step');
    assert.ok(track.steps.every(step => step[3] === 0 && step[4]) && track.open.every(open => !open), 'one owner throughout, no statistics request left open');
  });
}

// N2. What the panel shows between the click on Retry and the write. The usual way to get here: the app-server was lost while the
// report was prepared, which leaves an error card; its Retry has to launch a new app-server first (held here).
test('SP-A6 correction 5 N2 Codex: the error card of a lost app-server, its Retry while the new app-server launches', async t => {
  const p = await f2Codex(t), held = await f2Hold(p), from = p.ws.seen.length;
  runtimeOf(p.state).fail(Error('Fixture app-server exited'));
  await held.release(); await settle(40);
  const card = f3Life(p.ws.seen.slice(from)), click = p.ws.seen.length, gate = startGate = deferred();
  t.after(() => { startGate = undefined; gate.resolve(); });
  await f4Press(p.ws);
  await until(() => startGate === undefined && runtimeOf(p.state)?.busy, 'the Retry waits for the new app-server');
  await settle(60); await request(p.ws, { type: 'getSessionControl' }, 'sessionControl');
  const waiting = p.ws.seen.length, whileWaiting = f3Life(p.ws.seen.slice(click, waiting)), other = [...new Set(p.ws.seen.slice(click, waiting).map(f => f.type))];
  gate.resolve();
  await until(() => calls.at(-1)?.method === 'turn/start' && f4Report(calls.at(-1)), 'the Retry wrote the report');
  await settle(40);
  if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
  f5Out('N2', { card, whileWaiting, other, afterWrite: f3Life(p.ws.seen.slice(waiting)) });
  assert.ok(whileWaiting.includes('thinking_start'), 'the panel is told at the click that the Retry is running');
});

// N7. A Retry that names its target carries an admission. No Argus client sends one today; the protocol accepts it.
for (const first of ['writes', 'fails at the frame']) {
  test(`SP-A6 correction 5 N7 Codex: a Retry that names its target, the first ${first}`, async t => {
    const p = await f2Codex(t); await f5Left(p);
    const track = f5Track(p), press = () => send(p.ws, { type: 'retry', expectedSessionId: p.state.sessionId, expectedWorkspace: p.state.workspaceDir });
    let once = first === 'writes';
    atCodexFrame = name => { if (name === 'turn/start' && !once) { once = true; throw Error('Fixture transport failure'); } };
    for (const i of [1, 2, 3]) {
      press(); await settle(150);
      if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
      await track.step(`Retry ${i}`);
    }
    atCodexFrame = undefined;
    assert.equal(f2Count(track.frames(), 'thinking_start'), 3, 'each press starts the turn on the panel');
    assert.deepEqual(f5Counts(track.steps), first === 'writes' ? [[1, 1], [2, 1], [3, 1]] : [[0, 0], [1, 1], [2, 1]], 'writes and shown copies');
  });
}

test('SP-A6 correction 5 N9 Claude: a report written into a running turn and shown there, then the owner Retry twice', async t => {
  const claude = await retryGuardClaude(t), { state, fake, ws } = claude;
  send(ws, { type: 'send', text: 'Recount the shelf' });
  await until(() => fake.writes.length === 2 && !state.cliDone, 'the parent turn is running');
  const { fixture, texts, published } = claudeReportFixture(t, claude), steps = [];
  const step = async name => { await request(ws, { type: 'getSessionControl' }, 'sessionControl'); steps.push([name, texts().filter(f2Is).length, published(), fixture.delivery.stats().reports, f2Is(state.lastMessage?.text)]); };
  const finish = async () => { if (!state.cliDone) { fake.finish(); await until(() => state.cliDone, 'Claude done'); } await settle(40); };
  fixture.delivery.observe(fixture.child, { type: 'done' }); await fixture.flush();
  await step('delivered'); await finish();
  for (const press of [1, 2]) { await f4Press(ws); await finish(); await step(`Retry ${press}`); }
  f5Out('N9', { steps });
  assert.deepEqual(f5Counts(steps), [[1, 1], [2, 1], [3, 1]], 'writes and shown copies');
});

// Codex review 5, I1: the original start's native write is accepted and published, its reply is held, and a Retry is pressed
// in that interval. The Retry must not write the same report again (it waits for the start and then drops itself).
for (const original of ['an automatic start', 'the first of two manual Retries']) {
  test(`SP-A6 correction 5 I1 Codex: Retry pressed after the write and before the reply, ${original}`, async t => {
    const p = await f2Codex(t);
    if (original !== 'an automatic start') await f5Left(p);
    const mark = calls.length, from = p.ws.seen.length, rpc = runtimeOf(p.state).rpc, request0 = rpc.request, reply = deferred();
    let paused = false;
    rpc.request = async function (method, input, ...args) {
      const result = await request0.call(this, method, input, ...args);
      if (!paused && f4Report({ method, input })) { paused = true; await reply.promise; }
      return result;
    };
    t.after(() => { rpc.request = request0; reply.resolve(); });
    const look = async () => { await p.snap(); return [calls.slice(mark).filter(f4Report).map(f => f.method), f2Shown(p.ws.seen.slice(from))]; };
    let releasing;
    if (original === 'an automatic start') { const held = await f2Hold(p); releasing = held.release(); }
    else { await f4Press(p.ws); }
    await until(() => paused, 'the report frame is written while its reply is held');
    assert.deepEqual(await look(), [['turn/start'], 1], 'precondition: written and shown once');
    await f4Press(p.ws);
    reply.resolve();
    if (releasing) await releasing;
    await settle(200);
    const actual = await look();
    if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
    assert.deepEqual(actual, [['turn/start'], 1], 'one write and one copy while the original start owned the report');
    assert.ok(p.ws.seen.slice(from).some(f => f.type === 'providerNotice' && f.error), 'the Retry was refused with its own notice');
  });
}

// Correction 6: the pending start, not the slot, owns the written report.
test('SP-A6 correction 6 a pending relay start does not make the saved report Retry obsolete', async t => {
  const p = await f2Codex(t), held = await f2Hold(p);
  await held.release();
  assert.ok(f2Is(p.state.lastMessage?.text));
  const saved = p.state.lastMessage;
  await complete(runtimeOf(p.state));
  store.setCompanyMode('correction-stock', 'legacy', 2);
  const runtime = runtimeOf(p.state), rpc = runtime.rpc, reply = deferred();
  const original = rpc.request, launchMode = rpc.launchMode;
  rpc.launchMode = require(path.join(out, 'backend/providerVpn')).vpnMode('codex');
  let paused = false, admitted = 0;
  rpc.request = async function(method, input, ...args) {
    const result = await original.call(this, method, input, ...args);
    if (method === 'turn/start' && input.input?.[0]?.text === 'Fixture independent relay') {
      paused = true; await reply.promise;
    }
    return result;
  };
  t.after(() => { rpc.request = original; rpc.launchMode = launchMode; reply.resolve(); });
  const mark = calls.length;
  const relaying = runtime.send({text:'Fixture independent relay', mode:'plan'}, {
    valid: () => true, admitted: () => { admitted++; }, inboxOnly: true, nextTurnOnly: true,
    relaySessionId: p.state.sessionId, operationKey: 'relay:review-fixture',
    detached: { accepted: () => {}, terminal: () => {} },
  });
  await until(() => paused, 'distinct relay is awaiting its native reply');
  assert.equal(admitted, 1);
  assert.equal(p.state.lastMessage, saved);
  const from = p.ws.seen.length;
  await f4Press(p.ws);
  reply.resolve();
  await relaying; await settle(100); await p.snap();
  const actual = { replay: calls.slice(mark).filter(f4Report).map(f => f.method), notes: f4Notes(p.ws.seen.slice(from)) };
  if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state));
  assert.deepEqual(actual, {replay:['turn/steer'],notes:[]}, 'the distinct relay did not own the previous report');
});
// Holds the provider's reply to the next report start: its frame is written and published, the start itself is still pending.
function f6Reply(t, p) {
  const runtime = runtimeOf(p.state), rpc = runtime.rpc, gate = deferred(), hold = { written: false, error: undefined, release: () => gate.resolve() };
  runtime.rpc = { ...rpc, request: async (method, input, ...rest) => {
    const result = await rpc.request(method, input, ...rest);
    if (hold.written || !f4Report({ method, input })) return result;
    hold.written = true; await gate.promise;
    if (hold.error) throw hold.error;
    return result;
  } };
  t.after(() => gate.resolve());
  return hold;
}
const f6Fact = p => { p.fixture.delivery.observe(p.fixture.child, { type: 'thinking_start' }); p.fixture.delivery.observe(p.fixture.child, { type: 'done' }); };
const f6Card = async p => { p.state.broadcast(JSON.stringify({ type: 'error', text: 'Older failure' })); await settle(20); };
const f6Starts = ['an automatic start', "the first of two owner's Retries"];
const f6Begin = (p, original) => { if (original === 'an automatic start') { f6Fact(p); return p.fixture.flush(); } send(p.ws, { type: 'retry' }); };
const f6End = async p => { if (runtimeOf(p.state)?.busy) await complete(runtimeOf(p.state)); };

// R2. The child reports the same fact twice: two reports, one text. The Retry belongs to the second one.
for (const moment of ['before its write, the start succeeds', 'before its write, after a Stop that leaves it to Retry', 'after its write, before the reply']) {
  test(`SP-A6 correction 6 R2: a second report with the same text, Retry pressed ${moment}`, async t => {
    const p = await f2Codex(t), track = f5Track(p), limit = p.fixture.delivery.limits.reports;
    f6Fact(p); await p.fixture.flush(); await settle(40); await f6End(p); await track.step('the first one delivered');
    const first = p.state.lastMessage;
    if (moment.startsWith('after')) {
      const hold = f6Reply(t, p); f6Fact(p); const flushing = p.fixture.flush();
      await until(() => hold.written, 'the second report is written'); await settle(20);
      var same = p.state.lastMessage.text === first.text && p.state.lastMessage !== first;
      await f4Press(p.ws); hold.release(); await flushing;
    } else {
      p.fixture.delivery.observe(p.fixture.child, { type: 'thinking_start' });
      const held = await f2Hold(p);
      var same = p.state.lastMessage.text === first.text && p.state.lastMessage !== first;
      let stopping;
      if (moment.includes('Stop')) { p.fixture.delivery.limits.reports = 0; stopping = runtimeOf(p.state).stop(); await settle(10); }
      await f4Press(p.ws); await held.release(); await stopping; p.fixture.delivery.limits.reports = limit;
    }
    await settle(150); await f6End(p); await track.step('the second one settled');
    await track.retry(); await track.step('one more Retry');
    f5Out(`R2 ${moment}`, { same, steps: track.steps, methods: track.methods(), notes: f4Notes(track.frames()), open: track.open });
    assert.equal(same, true, 'precondition: same text, another message');
    assert.deepEqual(f5Counts(track.steps), [[1, 1], [2, 2], [3, 2]], 'writes and shown copies');
  });
}

// R12. R11 with a real older card: an owner's message fails before its write, then a report starts. (A bare error broadcast after a finished
// turn, as in f6Card, is swallowed by errorRetry.ts:123, so R1 and R11 say nothing about the card.) Also saves what each window shows.
test('SP-A6 correction 6 R12: an older card, a report, Stop in the panel, then Retry on the card in a second window', async t => {
  const p = await f2Codex(t); let refused = false;
  atCodexFrame = name => { if (name === 'turn/start' && !refused) { refused = true; throw Error('Fixture transport failure'); } };
  send(p.ws, { type: 'send', text: 'Owner recount', mode: 'edit' });
  await until(() => p.ws.seen.some(f => f.type === 'error' && /Fixture transport failure/.test(f.text)), 'the message failed with a card'); await settle(60); atCodexFrame = undefined;
  const other = await open({ client: 'browser', session: p.state.sessionId }, UI_ORIGIN); send(other, { type: 'webviewReady' }); await settle(150);
  const shared = runtimeOf(p.state).rpc, request0 = shared.request, gate = deferred(); let written = false;
  shared.request = async function (method, input, ...rest) {
    const result = await request0.call(this, method, input, ...rest);
    if (!written && f4Report({ method, input })) { written = true; await gate.promise; }
    // The fixture ends an interrupted turn on the first runtime of the thread, which the failed message has closed: end it on the current one.
    if (method === 'turn/interrupt') { const runtime = runtimeOf(p.state), id = runtime.activeTurnId; setImmediate(() => runtime.receive('turn/completed', { threadId: input.threadId, turn: { id, status: 'interrupted' } })); }
    return result;
  };
  t.after(() => { shared.request = request0; gate.resolve(); });
  const track = f5Track(p); f6Fact(p); const started = p.fixture.flush();
  await until(() => written, 'the report frame is written'); await settle(40);
  const at = other.seen.length;
  send(p.ws, { type: 'stop', requestId: randomUUID() }); await settle(30);
  send(other, { type: 'retry' }); await until(() => other.seen.slice(at).some(f => f.type === 'retry_clean'), 'the second window reached the server'); await settle(20);
  gate.resolve(); await started; await settle(250); const running = !!runtimeOf(p.state)?.busy; await f6End(p); await track.step('settled');

  await track.retry(); await track.step('Retry on the card once more');
  f5Out('R12', { running, steps: track.steps, life: f3Life(track.frames()), notes: f4Notes(track.frames()), loaded: other.seen.filter(f => f.type === 'sessionLoaded').map(f => f.messages.map(m => m.role)) });
  other.terminate();
  assert.deepEqual(f5Counts(track.steps), [[2, 1], [3, 1]], 'writes and shown copies');
});

test('SP-A6 correction 7 R14: an approval notice clears the slot ahead of a waiting Retry', async t => {
  const p = await f2Codex(t);
  await f5Left(p);
  const track = f5Track(p), hold = f6Reply(t, p);
  await f4Press(p.ws);
  await until(() => hold.written, 'the first Retry write is accepted with its reply held');
  await track.step('first Retry written');

  const mark = calls.length;
  const pending = runtimeOf(p.state).startPending;
  const saved = p.state.lastMessage;
  assert.ok(pending && saved, 'the written report still owns the pending start and Retry slot');
  const notice = p.fixture.delivery.deps.send(p.state, { type: 'send', text: 'Fixture approval notice', mode: 'edit' },
    { automatic: true, approvalNotice: true, operationKey: 'approval:r14', valid: () => true, admitted() {} });
  const noticeResult = notice.then(() => null, error => error);
  await f4Press(p.ws);
  assert.equal(runtimeOf(p.state).startPending, pending, 'both inputs wait on the first Retry');
  assert.equal(p.state.lastMessage, saved);
  hold.release();
  assert.equal(await noticeResult, null, 'the approval notice steered successfully');

  const refusals = () => track.frames().filter(frame =>
    frame.type === 'providerNotice' && frame.error && frame.message === 'Automatic input is no longer current');
  await until(() => refusals().length > 0 || track.sent() > 1, 'the waiting Retry was decided');
  await f6End(p);
  await track.step('notice and second Retry settled');
  assert.deepEqual(f5Counts(track.steps), [[1, 1], [1, 1]], 'writes and shown copies');
  assert.deepEqual(calls.slice(mark).filter(call => call.method.startsWith('turn/')).map(call => call.method), ['turn/steer']);
  assert.equal(p.state.lastMessage, null, 'the approval notice cleared the slot');
  assert.equal(refusals().length, 1, 'the obsolete Retry got its own refusal notice');
});
