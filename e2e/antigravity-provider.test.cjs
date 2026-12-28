const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-antigravity-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_AGY_BIN = process.execPath;

const { canonicalSessionId, nativeAntigravitySessionId, isAntigravitySessionId } = require('../out/shared/sessionId');
const { resolveAntigravityBinary } = require('../out/backend/providers/executable');
const { AcpRpc } = require('../out/backend/providers/acp');
const { AntigravitySession, parseAgyModelsOutput, parseAgyUsageJson, mapAntigravityMode } = require('../out/backend/providers/antigravity');
const { provider, providerForSession } = require('../out/backend/providers/registry');
const { createSessionState } = require('../out/backend/sessionState');
const { AdmissionCancelled } = require('../out/backend/providers/types');

const fixture = path.join(__dirname, 'fixtures', 'antigravity-acp-server.cjs');
const live = [];
const transports = new Set();
const originalAcpStart = AcpRpc.prototype.start;
AcpRpc.prototype.start = function () {
  transports.add(this);
  return originalAcpStart.call(this);
};
after(async () => {
  for (const r of live) r.dispose();
  const pids = [...transports].map(rpc => rpc.pid).filter(Boolean);
  await until(() => pids.every(pid => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  }));
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

function makeSession() {
  const state = createSessionState(dir);
  state.selection = { providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false };
  const events = [];
  state.broadcast = text => events.push(JSON.parse(text));
  const session = new AntigravitySession(state);
  // Inject fixture script path via env override for AcpRpc? Better: test AcpRpc directly and test AntigravitySession via mock wrapper or ARGUS_AGY_BIN?
  live.push(session);
  return { state, events, session };
}

test('sessionId prefix and binary resolver', () => {
  assert.equal(canonicalSessionId('antigravity:1234'), 'antigravity:1234');
  assert.equal(isAntigravitySessionId('antigravity:1234'), true);
  assert.equal(isAntigravitySessionId('claude:1234'), false);
  assert.equal(nativeAntigravitySessionId('antigravity:abc'), 'abc');
  assert.equal(resolveAntigravityBinary({ ARGUS_AGY_BIN: 'C:\\custom\\agy.exe' }, 'win32'), 'C:\\custom\\agy.exe');
});

test('parseAgyModelsOutput and parseAgyUsageJson', () => {
  const parsed = parseAgyModelsOutput('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n');
  assert.equal(parsed.models.length, 2);
  assert.equal(parsed.runtimeDefaultModel, 'gemini-4-neon-high');
  assert.equal(parsed.models[0].isDefault, true);

  const usage = parseAgyUsageJson(JSON.stringify({
    command: {
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.75, reset_time: '2026-12-20T23:00:00Z' }],
        }],
      },
    },
  }));
  assert.equal(usage.account.loggedIn, true);
  assert.equal(usage.rateLimits.length, 1);
  assert.equal(usage.rateLimits[0].utilization, 0.25);
  assert.equal(usage.rateLimits[0].label, 'Gemini Models · Five Hour Limit Remaining');
});

test('mapAntigravityMode and registry wiring', () => {
  assert.equal(mapAntigravityMode('plan'), 'plan');
  assert.equal(mapAntigravityMode('edit'), 'accept-edits');
  assert.equal(mapAntigravityMode('full-access'), 'default');
  assert.equal(provider('antigravity').descriptor.id, 'antigravity');
  assert.equal(providerForSession('antigravity:abc').descriptor.id, 'antigravity');
});

test('AcpRpc handles initialize, session/new, prompt updates, load, and cancel', async () => {
  const rpc = new AcpRpc(process.execPath, [fixture], dir);
  const updates = [];
  rpc.onMessage = (method, params) => {
    if (method === 'session/update') updates.push(params.update);
  };
  await rpc.start();
  const created = await rpc.request('session/new', { cwd: dir, mcpServers: [] });
  assert.equal(created.sessionId, '11111111-1111-4111-8111-000000000001');

  const promptRes = await rpc.request('session/prompt', {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'hi' }],
  });
  assert.equal(promptRes.stopReason, 'end_turn');
  assert.ok(updates.some(u => u.sessionUpdate === 'agent_thought_chunk'));
  assert.ok(updates.some(u => u.sessionUpdate === 'agent_message_chunk'));
  assert.ok(updates.some(u => u.sessionUpdate === 'tool_call_update' && u.status === 'completed'));

  rpc.dispose();
});

test('ACP initialization does not advertise unverified elicitation forms', async () => {
  const rpc = new AcpRpc(process.execPath, [fixture], dir);
  const request = rpc.request.bind(rpc);
  let capabilities;
  rpc.request = (method, params, options) => {
    if (method === 'initialize') capabilities = params.clientCapabilities;
    return request(method, params, options);
  };
  try {
    await rpc.start();
    assert.equal(Object.hasOwn(capabilities, 'elicitation'), false);
  } finally {
    rpc.dispose();
  }
});

test('unverified and malformed elicitation requests are rejected without an interaction', () => {
  const { session, events } = makeSession();
  const rejected = [];
  session.rpc = { isClosed: false, reject: id => rejected.push(id), dispose() {} };
  session.handleServerMessage('elicitation/create', {}, 'missing');
  session.handleServerMessage('session/elicit', { requestedSchema: { type: 'array' } }, 'unsupported');
  session.handleServerMessage('elicitation/create', { requestedSchema: { type: 'object', properties: { choice: { enum: ['A', 'B'] } } } }, 'unverified');
  assert.deepEqual(rejected, ['missing', 'unsupported', 'unverified']);
  assert.equal(events.some(event => event.type === 'interaction'), false);
});

test('live Antigravity integration requires explicit opt-in', () => {
  const source = fs.readFileSync(path.join(__dirname, 'antigravity-integration.spec.ts'), 'utf8');
  assert.match(source, /test\.skip\(process\.env\.ARGUS_AGY_LIVE_TEST\s*!==\s*['"]1['"]/);
});

test('integration fixture removal failures are not swallowed', () => {
  for (const file of ['antigravity-e2e.spec.ts', 'media-preview-integration.spec.ts', 'session-name-live-integration.spec.ts', 'slash-commands-integration.spec.ts']) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    assert.doesNotMatch(source, /try\s*\{\s*fs\.rmSync\([^\n]+\);\s*\}\s*catch\s*\{\s*\}/, file);
  }
});

test('fixture cleanup reports deletion failure alongside the original test failure', async () => {
  const { removeFixtures } = require('./fixtures/remove-fixtures.cjs');
  const originalRm = fs.promises.rm;
  const originalFailure = Error('assertion failed');
  const cleanupFailure = Error('fixture still locked');
  fs.promises.rm = async () => { throw cleanupFailure; };
  try {
    await assert.rejects(() => removeFixtures(['fixture'], [originalFailure]), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [originalFailure, cleanupFailure]);
      return true;
    });
  } finally {
    fs.promises.rm = originalRm;
  }
});

test('unverified Plan mode refuses before starting a worker or writing a prompt', async () => {
  const original = AcpRpc.prototype.start;
  let starts = 0;
  AcpRpc.prototype.start = function () {
    starts++;
    this.args = [fixture];
    return original.call(this);
  };
  try {
    const { session } = makeSession();
    await assert.rejects(() => session.send({ text: 'Prepare a plan', mode: 'plan' }), /Plan.*unavailable/i);
    assert.equal(starts, 0);
  } finally {
    AcpRpc.prototype.start = original;
  }
});

test('an obsolete plan response cannot start a continuation', () => {
  const { session } = makeSession();
  let starts = 0;
  const originalStart = AcpRpc.prototype.start;
  AcpRpc.prototype.start = async () => { starts++; throw Error('unexpected startup'); };
  try {
    assert.throws(() => session.respond('plan', { decision: 'accept' }), /expired/);
    assert.equal(starts, 0);
  } finally {
    AcpRpc.prototype.start = originalStart;
  }
});

for (const local of [true, false]) {
  test(`interlock ${local ? 'local veto' : 'managed route'} refuses before provider startup`, async () => {
    const interlock = require('../out/backend/hubInterlock');
    const originalEnabled = interlock.hubInterlockEnabled;
    const originalRoute = interlock.routeHubSend;
    const originalStart = AcpRpc.prototype.start;
    let starts = 0;
    let admissions = 0;
    interlock.hubInterlockEnabled = () => true;
    interlock.routeHubSend = () => local
      ? { local: true, veto: () => { throw Error('hub_company_frozen'); } }
      : { local: false, admit: async () => { admissions++; throw Error('unexpected admission'); } };
    AcpRpc.prototype.start = async () => { starts++; throw Error('unexpected start'); };
    try {
      const { session } = makeSession();
      await assert.rejects(() => session.send({ text: 'Inventory', mode: 'edit' }),
        local ? /hub_company_frozen/ : /managed.*unsupported/i);
      assert.equal(starts, 0);
      assert.equal(admissions, 0);
    } finally {
      interlock.hubInterlockEnabled = originalEnabled;
      interlock.routeHubSend = originalRoute;
      AcpRpc.prototype.start = originalStart;
    }
  });
}

for (const managed of [false, true]) {
  test(`real interlock refuses ${managed ? 'managed' : 'frozen plain'} Antigravity without a journal row`, async () => {
    const { HubInterlock, installHubInterlockForTest } = require('../out/backend/hubInterlock');
    const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
    const file = path.join(dir, `interlock-${managed}.sqlite`);
    const store = new HubInterlockStore(file);
    const id = 'antigravity:11111111-1111-4111-8111-000000000001';
    store.recordFirst(id, 'plain');
    if (managed) {
      store.beginTransition(id, 'adopt', 'adopt-provider', 'inventory');
      store.resolveTransition(id, 'adopt-provider', 'commit', {
        bindingGeneration: 1, selection: { providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false }, mode: 'edit',
      });
    }
    store.setCompanyMode('inventory', managed ? 'hub' : 'frozen', 1);
    let admissions = 0;
    const interlock = new HubInterlock({ store, pilotCompany: 'inventory', evidenceOf: () => ({ kind: 'company', company: 'inventory' }),
      hub: { admit: async () => { admissions++; throw Error('unexpected admission'); } } });
    installHubInterlockForTest(interlock);
    const start = AcpRpc.prototype.start;
    let starts = 0;
    AcpRpc.prototype.start = async () => { starts++; throw Error('unexpected startup'); };
    try {
      const { session, state } = makeSession();
      state.sessionId = id;
      await assert.rejects(() => session.send({ text: 'Inventory', mode: 'edit' }),
        managed ? /managed.*unsupported/i : /hub_company_frozen|frozen/i);
      assert.equal(starts, 0);
      assert.equal(admissions, 0);
      assert.equal(store.usedUnits(), 0);
      assert.equal(store.unsettled('inventory').length, 0);
      const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
      try { assert.equal(db.prepare('SELECT count(*) AS count FROM hub_dispatch_journal').get().count, 0); }
      finally { db.close(); }
    } finally {
      AcpRpc.prototype.start = start;
      installHubInterlockForTest(undefined);
    }
  });
}

test('managed Antigravity selection is refused before it changes the session', async () => {
  const { HubInterlock, installHubInterlockForTest } = require('../out/backend/hubInterlock');
  const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
  const { handleProviderRequest } = require('../out/backend/providers/requests');
  const store = new HubInterlockStore(path.join(dir, 'managed-selection.sqlite'));
  const id = 'antigravity:11111111-1111-4111-8111-000000000001';
  const selection = { providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false };
  store.recordFirst(id, 'plain');
  store.beginTransition(id, 'adopt', 'adopt-selection', 'inventory');
  store.resolveTransition(id, 'adopt-selection', 'commit', { bindingGeneration: 1, selection, mode: 'edit' });
  installHubInterlockForTest(new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }) }));
  const state = createSessionState(dir);
  state.sessionId = id;
  state.selection = { ...selection };
  state.broadcast = () => {};
  const replies = [];
  const ws = { readyState: 1, send: raw => replies.push(JSON.parse(raw)) };
  const channel = { getClientState: () => state, getViewingSessionId: () => undefined, detachToBrowsedSession: () => undefined };
  try {
    for (const type of ['configureSession', 'switchModel']) {
      replies.length = 0;
      await handleProviderRequest(ws, channel, { type, providerId: 'antigravity', model: 'gemini-4-neon-low' }, () => {});
      assert.equal(state.selection.model, selection.model);
      assert.ok(replies.some(reply => reply.type === 'providerNotice' && reply.error));
    }
    assert.equal(store.usedUnits(), 0);
    assert.equal(store.unsettled('inventory').length, 0);
  } finally {
    installHubInterlockForTest(undefined);
  }
});

test('selection rechecks authority after asynchronous validation', async () => {
  const { HubInterlock, installHubInterlockForTest } = require('../out/backend/hubInterlock');
  const { HubInterlockStore } = require('../out/backend/hubInterlockStore');
  const { handleProviderRequest } = require('../out/backend/providers/requests');
  const store = new HubInterlockStore(path.join(dir, 'selection-race.sqlite'));
  const id = 'antigravity:22222222-2222-4222-8222-222222222222';
  const selection = { providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false };
  store.recordFirst(id, 'plain');
  installHubInterlockForTest(new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }) }));
  const state = createSessionState(dir);
  state.sessionId = id;
  state.selection = { ...selection };
  const replies = [];
  const ws = { readyState: 1, send: raw => replies.push(JSON.parse(raw)) };
  const channel = { getClientState: () => state, getViewingSessionId: () => undefined };
  const agy = provider('antigravity');
  const validate = agy.validate;
  let release;
  let began;
  const pending = new Promise(resolve => { began = resolve; });
  agy.validate = async () => { began(); await new Promise(resolve => { release = resolve; }); };
  try {
    const request = handleProviderRequest(ws, channel, { type: 'configureSession', providerId: 'antigravity', model: 'gemini-4-neon-low' }, () => {});
    await pending;
    store.beginTransition(id, 'adopt', 'adopt-during-validation', 'inventory');
    store.resolveTransition(id, 'adopt-during-validation', 'commit', { bindingGeneration: 1, selection, mode: 'edit' });
    release();
    await request;
    assert.equal(state.selection.model, selection.model);
    assert.ok(replies.some(reply => reply.type === 'providerNotice' && reply.error));
    assert.equal(store.usedUnits(), 0);
  } finally {
    agy.validate = validate;
    installHubInterlockForTest(undefined);
  }
});

for (const blocked of ['session/set_mode', 'session/set_model', 'session/set_config_option']) test(`Stop during ${blocked} prevents the native prompt frame`, async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let releaseMode;
  let modeRequested;
  const modeReady = new Promise(resolve => { modeRequested = resolve; });
  let prompts = 0;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === blocked) {
      modeRequested();
      await new Promise(resolve => { releaseMode = resolve; });
    }
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'thought_level', currentValue: params.value }, { id: 'model', currentValue: 'gemini-4-neon' },
    ] };
    if (method === 'session/prompt') { prompts++; options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    const { session } = makeSession();
    const sending = session.send({ text: 'Inventory', mode: 'edit' });
    await modeReady;
    await session.stop();
    releaseMode();
    await assert.rejects(sending, AdmissionCancelled);
    assert.equal(prompts, 0);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('failed handshake is retired before a retry starts a new transport', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let starts = 0;
  let prompts = 0;
  AcpRpc.prototype.start = async () => {
    if (++starts === 1) throw Error('handshake failed');
    return {};
  };
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'thought_level', currentValue: params.value }, { id: 'model', currentValue: 'gemini-4-neon' },
    ] };
    if (method === 'session/prompt') { prompts++; options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    const { session } = makeSession();
    await assert.rejects(() => session.send({ text: 'First', mode: 'edit' }), /handshake failed/);
    await session.send({ text: 'Second', mode: 'edit' });
    assert.equal(starts, 2);
    assert.equal(prompts, 1);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('concurrent transport callers wait for the same completed handshake', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let release;
  let starts = 0;
  AcpRpc.prototype.start = async () => {
    starts++;
    await new Promise(resolve => { release = resolve; });
    return {};
  };
  AcpRpc.prototype.request = async method => method === 'session/new'
    ? { sessionId: '11111111-1111-4111-8111-000000000001' } : {};
  try {
    const { session } = makeSession();
    const first = session.ensureRpc(false);
    let secondReady = false;
    const second = session.ensureRpc(false).then(rpc => { secondReady = true; return rpc; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(secondReady, false);
    release();
    assert.equal(await first, await second);
    assert.equal(starts, 1);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('overlapping sends cannot pass the pending handshake', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let release;
  let starts = 0;
  let prompts = 0;
  AcpRpc.prototype.start = async () => {
    starts++;
    await new Promise(resolve => { release = resolve; });
    return {};
  };
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'thought_level', currentValue: params.value }, { id: 'model', currentValue: 'gemini-4-neon' },
    ] };
    if (method === 'session/prompt') { prompts++; options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    const { session } = makeSession();
    const first = session.send({ text: 'First', mode: 'edit' });
    await assert.rejects(() => session.send({ text: 'Second', mode: 'edit' }), /already preparing/i);
    assert.equal(prompts, 0);
    release();
    await first;
    assert.equal(starts, 1);
    assert.equal(prompts, 1);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('failed cancel clears a pending approval and retires the worker once', async () => {
  const { session, events } = makeSession();
  let disposed = 0;
  session.rpc = {
    isClosed: false,
    notify() { throw Error('pipe closed'); },
    respond() {},
    dispose() { disposed++; },
  };
  session.nativeSessionId = '11111111-1111-4111-8111-000000000001';
  session.turnActive = true;
  session.pendingInteractions.set('approval', { kind: 'approval', rpcId: 'request' });
  await session.stop();
  assert.equal(disposed, 1);
  assert.equal(events.filter(event => event.type === 'done' && event.interrupted).length, 1);
  assert.equal(events.filter(event => event.type === 'interaction_resolved' && event.id === 'approval').length, 1);
});

test('an unanswered cancel retires the worker and emits one interrupted outcome', async () => {
  const { session, events } = makeSession();
  let disposed = 0;
  session.rpc = { isClosed: false, notify() {}, respond() {}, dispose() { disposed++; } };
  session.nativeSessionId = '11111111-1111-4111-8111-000000000001';
  session.turnActive = true;
  await session.stop();
  assert.equal(disposed, 1);
  assert.equal(events.filter(event => event.type === 'done' && event.interrupted).length, 1);
  await session.stop();
  assert.equal(events.filter(event => event.type === 'done' && event.interrupted).length, 1);
});

test('transport failure while stopping emits one interrupted outcome', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async method => method === 'session/new'
    ? { sessionId: '11111111-1111-4111-8111-000000000001' } : {};
  try {
    const { session, events } = makeSession();
    const rpc = await session.ensureRpc(false);
    session.turnActive = true;
    session.stopRequested = true;
    rpc.onFailure(Error('pipe failed'));
    assert.equal(events.filter(event => event.type === 'done' && event.interrupted).length, 1);
    assert.equal(events.filter(event => event.type === 'error').length, 0);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('rejected model selection prevents the prompt frame', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let prompts = 0;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_model') throw Error('model rejected');
    if (method === 'session/prompt') { prompts++; options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    const { session } = makeSession();
    await assert.rejects(() => session.send({ text: 'Inventory', mode: 'edit' }), /model rejected/);
    assert.equal(prompts, 0);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('rejected native mode prevents the prompt frame', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let prompts = 0;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_mode') throw Error('mode rejected');
    if (method === 'session/prompt') { prompts++; options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    const { session } = makeSession();
    await assert.rejects(() => session.send({ text: 'Inventory', mode: 'edit' }), /mode rejected/);
    assert.equal(prompts, 0);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('selected efforts are confirmed before the prompt frame', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  const values = [];
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_config_option') {
      values.push(params.value);
      return { configOptions: [{ id: 'thought_level', currentValue: params.value }, { id: 'model', currentValue: 'gemini-4-neon' }] };
    }
    if (method === 'session/prompt') { options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    for (const effort of ['low', 'high']) {
      const { session, state } = makeSession();
      state.selection.effort = effort;
      await session.send({ text: 'Inventory', mode: 'edit' });
    }
    assert.deepEqual(values, ['low', 'high']);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

for (const rejected of [true, false]) {
  test(`unconfirmed effort refuses before the prompt (rejected=${rejected})`, async () => {
    const originalStart = AcpRpc.prototype.start;
    const originalRequest = AcpRpc.prototype.request;
    let prompts = 0;
    AcpRpc.prototype.start = async () => ({});
    AcpRpc.prototype.request = async function (method, params, options) {
      if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
      if (method === 'session/set_config_option') {
        if (rejected) throw Error('effort rejected');
        return { configOptions: [{ id: 'thought_level', currentValue: 'low' }] };
      }
      if (method === 'session/prompt') { prompts++; options?.beforeWrite?.(); options?.afterWrite?.(); }
      return {};
    };
    try {
      const { session } = makeSession();
      await assert.rejects(() => session.send({ text: 'Inventory', mode: 'edit' }), /effort/i);
      assert.equal(prompts, 0);
    } finally {
      AcpRpc.prototype.start = originalStart;
      AcpRpc.prototype.request = originalRequest;
    }
  });
}

test('a mismatched effective model refuses before the prompt', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let prompts = 0;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'thought_level', currentValue: params.value }, { id: 'model', currentValue: 'unexpected-model' },
    ] };
    if (method === 'session/prompt') { prompts++; options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    const { session } = makeSession();
    await assert.rejects(() => session.send({ text: 'Inventory', mode: 'edit' }), /model.*confirm/i);
    assert.equal(prompts, 0);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('cleanup refuses option-shaped and unowned conversation IDs without spawning', async () => {
  const cp = require('node:child_process');
  const originalExec = cp.execFile;
  const filename = require.resolve('../out/backend/providers/antigravity');
  const previous = require.cache[filename];
  const spawns = [];
  cp.execFile = (binary, args, options, callback) => {
    spawns.push({ binary, args, options });
    callback(null, '', '');
  };
  delete require.cache[filename];
  try {
    const { antigravityProvider } = require(filename);
    for (const id of ['antigravity:-bad', 'antigravity:11111111-1111-4111-8111-111111111111']) {
      await assert.rejects(() => antigravityProvider.remove(id, dir), /invalid|not owned/i);
    }
    assert.equal(spawns.length, 0);
    const id = 'antigravity:22222222-2222-4222-8222-222222222222';
    require('../out/backend/providers/store').saveSession({
      id, cwd: dir, selection: { providerId: 'antigravity', model: 'test', effort: 'high', thinking: false },
      title: 'Inventory', updatedAt: 1, antigravityVerified: true,
    });
    const foreign = path.join(dir, 'foreign');
    await assert.rejects(() => antigravityProvider.rename(id, foreign, 'Foreign'), /owned/i);
    await assert.rejects(() => antigravityProvider.load(id, foreign), /owned/i);
    await assert.rejects(() => antigravityProvider.remove(id, foreign), /owned/i);
    assert.equal(spawns.length, 0);
    await antigravityProvider.remove(id, dir);
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].args, ['conversations', 'clean', '-y', '22222222-2222-4222-8222-222222222222']);
    assert.equal(spawns[0].options.shell, false);
  } finally {
    cp.execFile = originalExec;
    delete require.cache[filename];
    if (previous) require.cache[filename] = previous;
  }
});

test('an invalid native conversation ID is not retained for a retry', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  const methods = [];
  let created = 0;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, options) {
    methods.push(method);
    if (method === 'session/new') return { sessionId: ++created === 1 ? '-invalid' : '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'thought_level', currentValue: params.value }, { id: 'model', currentValue: 'gemini-4-neon' },
    ] };
    if (method === 'session/prompt') { options?.beforeWrite?.(); options?.afterWrite?.(); }
    return {};
  };
  try {
    const { session } = makeSession();
    await assert.rejects(() => session.send({ text: 'First', mode: 'edit' }), /invalid.*conversation/i);
    assert.equal(methods.includes('session/prompt'), false);
    await session.send({ text: 'Second', mode: 'edit' });
    assert.equal(created, 2);
    assert.equal(methods.includes('session/load'), false);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('a disposed ACP transport ignores buffered server notifications', () => {
  const rpc = new AcpRpc(process.execPath, [fixture], dir);
  const messages = [];
  rpc.onMessage = (...args) => messages.push(args);
  rpc.dispose();
  rpc.receive({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } });
  assert.equal(messages.length, 0);
});

test('Windows disposal retires the recorded fixture process tree', { skip: process.platform !== 'win32' }, async t => {
  const marker = path.join(dir, 'fixture-child-pid');
  process.env.ARGUS_AGY_TEST_CHILD_FILE = marker;
  const rpc = new AcpRpc(process.execPath, [fixture], dir);
  let childPid;
  let parentPid;
  const alive = pid => {
    try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  t.after(() => {
    delete process.env.ARGUS_AGY_TEST_CHILD_FILE;
    for (const pid of [parentPid, childPid]) {
      if (pid && alive(pid)) {
        try { require('node:child_process').execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' }); }
        catch (error) { if (alive(pid)) throw error; }
      }
    }
  });
  await rpc.start();
  parentPid = rpc.pid;
  await until(() => fs.existsSync(marker));
  childPid = Number(fs.readFileSync(marker, 'utf8'));
  assert.ok(parentPid && childPid && parentPid !== childPid);
  assert.equal(alive(childPid), true);
  rpc.dispose(true);
  await until(() => !alive(parentPid) && !alive(childPid));
});

test('a replaced transport cannot publish late session updates', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async method => method === 'session/new'
    ? { sessionId: '11111111-1111-4111-8111-000000000001' } : {};
  try {
    const { session, events } = makeSession();
    const rpc = await session.ensureRpc(false);
    const replacement = await session.ensureRpc(true);
    assert.notEqual(replacement, rpc);
    session.turnActive = true;
    rpc.onMessage('session/update', { sessionId: '11111111-1111-4111-8111-000000000001',
      update: { sessionUpdate: 'agent_message_chunk', content: { text: 'stale' } } });
    assert.equal(events.filter(event => event.type === 'text_chunk').length, 0);
    rpc.dispose();
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('permission requests without the current session cannot create approval cards', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async method => method === 'session/new'
    ? { sessionId: '11111111-1111-4111-8111-000000000001' } : {};
  try {
    const { session, events } = makeSession();
    const rpc = await session.ensureRpc(false);
    session.turnActive = true;
    const rejected = [];
    rpc.reject = id => rejected.push(id);
    rpc.onMessage('session/request_permission', { toolCall: { title: 'Unexpected' }, options: [] }, 'request');
    rpc.onMessage('session/request_permission', { sessionId: 'foreign' }, 'foreign-request');
    assert.equal(events.some(event => event.type === 'interaction' && event.request), false);
    assert.deepEqual(rejected, ['request', 'foreign-request']);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

test('completed turns retire their transport before the next turn', async () => {
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  let transport;
  AcpRpc.prototype.start = async function () { transport = this; return {}; };
  AcpRpc.prototype.request = async function (method, params, options) {
    if (method === 'session/new') return { sessionId: '11111111-1111-4111-8111-000000000001' };
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'thought_level', currentValue: params.value }, { id: 'model', currentValue: 'gemini-4-neon' },
    ] };
    if (method === 'session/prompt') { options?.beforeWrite?.(); options?.afterWrite?.(); return { stopReason: 'end_turn' }; }
    return {};
  };
  try {
    const { session, events } = makeSession();
    await session.send({ text: 'Inventory', mode: 'edit' });
    await until(() => events.some(event => event.type === 'done'));
    assert.equal(transport.isClosed, true);
  } finally {
    AcpRpc.prototype.start = originalStart;
    AcpRpc.prototype.request = originalRequest;
  }
});

async function until(predicate) {
  const end = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > end) assert.fail('condition timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

test('approval IDs do not survive a native request ID being reused', async t => {
  const { handleProviderRequest } = require('../out/backend/providers/requests');
  const start = AcpRpc.prototype.start;
  const respond = AcpRpc.prototype.respond;
  const replies = [];
  AcpRpc.prototype.start = function () { this.args = [fixture]; return start.call(this); };
  AcpRpc.prototype.respond = function (id, value) {
    replies.push({ pid: this.pid, id, value });
    return respond.call(this, id, value);
  };
  t.after(() => { AcpRpc.prototype.start = start; AcpRpc.prototype.respond = respond; });
  const { session, state, events } = makeSession();
  state.runtime = session;
  const messages = [];
  let admissions = 0;
  const ws = { readyState: 1, send: raw => messages.push(JSON.parse(raw)) };
  const channel = { getClientState: () => state, getViewingSessionId: () => undefined };
  const answer = (id, decision) => handleProviderRequest(ws, channel, { type: 'providerResponse', id, response: { decision } },
    () => {}, () => {}, () => { admissions++; });
  const cards = () => events.filter(event => event.type === 'interaction' && event.request).map(event => event.request);
  await session.send({ text: 'ask-permission', mode: 'edit' });
  await until(() => cards().length === 1);
  await answer(cards()[0].id, 'decline');
  await until(() => events.some(event => event.type === 'done'));
  await session.send({ text: 'ask-permission', mode: 'edit' });
  await until(() => cards().length === 2);
  await answer(cards()[0].id, 'accept');
  assert.equal(replies.length, 1, 'stale answer must write zero native replies');
  assert.equal(admissions, 1, 'stale answer must contribute zero admissions');
  assert.ok(messages.some(msg => msg.type === 'providerNotice' && /expired/.test(msg.message)));
  await answer(cards()[1].id, 'decline');
  assert.equal(replies.length, 2);
  assert.equal(admissions, 2);
  assert.equal(replies[0].id, replies[1].id);
  assert.notEqual(replies[0].pid, replies[1].pid);
  await until(() => events.filter(event => event.type === 'done').length === 2);
});

const ALWAYS_FIRST = [
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'never', name: 'Never allow', kind: 'reject_always' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];
async function answerPermission(t, options, response) {
  const origStart = AcpRpc.prototype.start;
  const respond = AcpRpc.prototype.respond;
  const replies = [];
  AcpRpc.prototype.start = function () { this.args = [fixture]; return origStart.call(this); };
  AcpRpc.prototype.respond = function (id, value) { replies.push(value); return respond.call(this, id, value); };
  process.env.ARGUS_AGY_TEST_OPTIONS = JSON.stringify(options);
  t.after(() => { AcpRpc.prototype.start = origStart; AcpRpc.prototype.respond = respond; delete process.env.ARGUS_AGY_TEST_OPTIONS; });
  const { session, events } = makeSession();
  await session.send({ text: 'ask-permission', mode: 'edit' });
  await until(() => events.some(e => e.type === 'interaction' && e.request?.kind === 'approval'));
  const card = events.find(e => e.type === 'interaction' && e.request?.kind === 'approval').request;
  let thrown;
  try { session.respond(card.id, response); } catch (error) { thrown = error; }
  return { replies, thrown, session, events };
}

for (const [label, response, expected] of [
  ['accept', { decision: 'accept' }, 'allow'],
  ['approved flag', { approved: true }, 'allow'],
  ['decline', { decision: 'decline' }, 'deny'],
]) test(`a plain ${label} answer picks the one-time option even when an always option is listed first`, async t => {
  const { replies, thrown } = await answerPermission(t, ALWAYS_FIRST, response);
  assert.equal(thrown, undefined);
  assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: expected } }]);
});

test('an explicit answer naming an always option selects it', async t => {
  const { replies } = await answerPermission(t, ALWAYS_FIRST, { option: 'always' });
  assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'always' } }]);
});

test('a plain accept with no one-time option is refused instead of escalating', async t => {
  const { replies, thrown, session } = await answerPermission(t, [ALWAYS_FIRST[0], ALWAYS_FIRST[2]], { decision: 'accept' });
  assert.match(String(thrown?.message), /one-time/i);
  assert.deepEqual(replies, []);
  assert.equal(session.pendingInteractions.size, 1, 'the card stays open so the owner can still answer');
});

test('a plain decline with only standing options cancels that one request, never a standing choice', async t => {
  const { replies, thrown, session, events } = await answerPermission(t, [ALWAYS_FIRST[0], ALWAYS_FIRST[2]], { decision: 'decline' });
  assert.equal(thrown, undefined);
  assert.deepEqual(replies, [{ outcome: { outcome: 'cancelled' } }]);
  assert.equal(session.pendingInteractions.size, 0);
  assert.ok(events.some(e => e.type === 'interaction_resolved'));
});

// An exact option id is matched first and alone; kinds and plain aliases are a separate, second lookup.
const COLLIDING = [
  { optionId: 'standing', name: 'Always', kind: 'allow_always' },
  { optionId: 'allow_always', name: 'Once', kind: 'allow_once' },
];
for (const [order, options] of [['standing first', COLLIDING], ['one-time first', [...COLLIDING].reverse()]]) {
  test(`an exact id naming the one-time option wins over another option's kind (${order})`, async t => {
    const { replies } = await answerPermission(t, options, { option: 'allow_always' });
    assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'allow_always' } }]);
  });
}

// Supervisor decision 2026-12-27: the aliases resolve only to one-time options, never to a standing one, even when an
// offered option's id is literally the alias. Each case answers once, so each test patches the transport once.
const ALIAS_IDS = [
  { optionId: 'accept', name: 'Always', kind: 'allow_always' }, { optionId: 'allow', name: 'Once', kind: 'allow_once' },
  { optionId: 'reject', name: 'Never', kind: 'reject_always' }, { optionId: 'deny', name: 'No', kind: 'reject_once' },
];
for (const [field, word, expected] of [['option', 'accept', 'allow'], ['option', 'reject', 'deny'], ['decision', 'accept', 'allow']]) {
  test(`{${field}: '${word}'} picks the one-time option although a standing option's id is '${word}'`, async t => {
    const { replies, thrown } = await answerPermission(t, ALIAS_IDS, { [field]: word });
    assert.equal(thrown, undefined);
    assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: expected } }]);
  });
}

test(`{option: 'accept'} with only a standing option named 'accept' is refused, never escalated`, async t => {
  const { replies, thrown, session } = await answerPermission(t, [ALIAS_IDS[0], ALIAS_IDS[2]], { option: 'accept' });
  assert.ok(thrown, 'the answer must be refused');
  assert.deepEqual(replies, []);
  assert.equal(session.pendingInteractions.size, 1);
});

test('a plain accept is refused when the one-time option shares its native id with a standing option', async t => {
  const options = [{ optionId: 'x', name: 'Always', kind: 'allow_always' }, { optionId: 'x', name: 'Once', kind: 'allow_once' }];
  const { replies, thrown, session } = await answerPermission(t, options, { decision: 'accept' });
  assert.ok(thrown, 'the answer must be refused');
  assert.deepEqual(replies, []);
  assert.equal(session.pendingInteractions.size, 1);
});

for (const field of ['decision', 'answer']) {
  test(`a named option in the legacy ${field} field still selects it`, async t => {
    const { replies, thrown } = await answerPermission(t, ALWAYS_FIRST, { [field]: 'always' });
    assert.equal(thrown, undefined);
    assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'always' } }]);
  });
}

test('a plain decline with two one-time reject options cancels that one request', async t => {
  const options = [{ optionId: 'r1', name: 'R1', kind: 'reject_once' }, { optionId: 'r2', name: 'R2', kind: 'reject_once' }, ALWAYS_FIRST[0]];
  const { replies, thrown, session } = await answerPermission(t, options, { decision: 'decline' });
  assert.equal(thrown, undefined);
  assert.deepEqual(replies, [{ outcome: { outcome: 'cancelled' } }]);
  assert.equal(session.pendingInteractions.size, 0);
});

for (const [label, options, selector] of [
  ['an unknown selector', ALWAYS_FIRST, 'nonsense'],
  ['an ambiguous kind', [{ optionId: 'a', name: 'A', kind: 'allow_always' }, { optionId: 'b', name: 'B', kind: 'allow_always' }, ALWAYS_FIRST[3]], 'allow_always'],
]) test(`${label} is refused, sends nothing and leaves the card pending`, async t => {
  const { replies, thrown, session } = await answerPermission(t, options, { option: selector });
  assert.ok(thrown, 'the answer must be refused');
  assert.deepEqual(replies, []);
  assert.equal(session.pendingInteractions.size, 1);
});

test('a turn records the session bookkeeping that Retry, automatic retry and statistics rely on', async t => {
  const origStart = AcpRpc.prototype.start;
  AcpRpc.prototype.start = function () { this.args = [fixture]; return origStart.call(this); };
  t.after(() => { AcpRpc.prototype.start = origStart; });
  const { state, events, session } = makeSession();
  const images = [{ data: 'AAAA', mediaType: 'image/png' }];
  await session.send({ text: 'hello', mode: 'edit', images });
  await until(() => events.some(e => e.type === 'done'));
  assert.deepEqual(state.lastMessage, { text: 'hello', images, mode: 'edit' });
  assert.equal(state.lastInputMode, undefined, 'automatic deliveries take no mode from an Antigravity input');
  const users = events.filter(e => e.type === 'message' && e.message.role === 'user');
  assert.equal(users.length, 1);
  assert.equal(users[0].message.content, 'hello');
  assert.ok(events.findIndex(e => e.type === 'message') < events.findIndex(e => e.type === 'done'));

  // Retry re-sends lastMessage silently: the prompt goes out again and no second user message appears.
  const last = state.lastMessage;
  await session.send({ text: last.text, images: last.images, mode: last.mode, _silent: true });
  await until(() => events.filter(e => e.type === 'done').length === 2);
  assert.equal(events.filter(e => e.type === 'message' && e.message.role === 'user').length, 1);
  assert.equal(events.filter(e => e.type === 'text_chunk' && e.text.startsWith('Hello from')).length, 2);
});

test('inbox-only and approval notice sends leave no retry message; a crashed turn ends with error then done', async t => {
  const origStart = AcpRpc.prototype.start;
  AcpRpc.prototype.start = function () { this.args = [fixture]; return origStart.call(this); };
  t.after(() => { AcpRpc.prototype.start = origStart; });
  const { state, events, session } = makeSession();
  await session.send({ text: 'note', mode: 'edit' }, { inboxOnly: true, valid: () => true, admitted: () => {} });
  await until(() => events.some(e => e.type === 'done'));
  assert.equal(state.lastMessage, null);
  await session.send({ text: 'die', mode: 'edit' });
  await until(() => events.some(e => e.type === 'error'));
  await until(() => events.filter(e => e.type === 'done').length === 2);
  assert.ok(events.lastIndexOf(events.find(e => e.type === 'error')) < events.map(e => e.type).lastIndexOf('done'));
  assert.equal(state.lastMessage.text, 'die');
});

for (const [label, admission] of [['inbox-only', { inboxOnly: true }], ['approval notice', { approvalNotice: true }]]) {
  test(`an accepted ${label} send clears a previous retry message and a vetoed one keeps it and records no input mode`, async t => {
    const origStart = AcpRpc.prototype.start;
    AcpRpc.prototype.start = function () { this.args = [fixture]; return origStart.call(this); };
    t.after(() => { AcpRpc.prototype.start = origStart; });
    const { state, events, session } = makeSession();
    await session.send({ text: 'first', mode: 'edit' });
    await until(() => events.some(e => e.type === 'done'));
    const kept = state.lastMessage;
    assert.deepEqual([kept.text, state.lastInputMode], ['first', undefined]);
    const users = () => events.filter(e => e.type === 'message' && e.message.role === 'user').length;
    const before = users();
    await assert.rejects(session.send({ text: 'note', mode: 'full-access' }, { ...admission, valid: () => false, admitted: () => {} }), AdmissionCancelled);
    assert.equal(state.lastMessage, kept, 'a vetoed send keeps the old message');
    assert.equal(state.lastInputMode, undefined);
    assert.equal(users(), before);
    await session.send({ text: 'note', mode: 'edit' }, { ...admission, valid: () => true, admitted: () => {} });
    await until(() => events.filter(e => e.type === 'done').length === 2);
    assert.equal(state.lastMessage, null, 'an accepted send clears it');
  });
}

for (const rejects of [false, true]) test(`Stop during initialization retires the worker without new/load or publication (rejects=${rejects})`, async t => {
  let release;
  const start = AcpRpc.prototype.start;
  const request = AcpRpc.prototype.request;
  const calls = [];
  let rpc;
  AcpRpc.prototype.start = function () {
    rpc = this;
    return new Promise((resolve, reject) => {
      release = () => rejects ? reject(Error('Antigravity ACP connection closed')) : resolve({});
    });
  };
  AcpRpc.prototype.request = async method => {
    calls.push(method);
    return { sessionId: 'a1111111-1111-4111-8111-000000000001' };
  };
  t.after(() => { AcpRpc.prototype.start = start; AcpRpc.prototype.request = request; });
  const { session, events } = makeSession();
  const sending = session.send({ text: 'Inventory', mode: 'edit' });
  const rejected = assert.rejects(sending, AdmissionCancelled);
  const stopping = session.stop();
  release();
  await stopping;
  await rejected;
  assert.deepEqual(calls, []);
  assert.equal(rpc.isClosed, true);
  assert.equal(events.some(event => event.type === 'sessionId'), false);
});

test('Stop during session creation cannot publish or start the cancelled session', async t => {
  const start = AcpRpc.prototype.start;
  const request = AcpRpc.prototype.request;
  const calls = [];
  let release;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, hooks) {
    calls.push(method);
    if (method === 'session/new') {
      if (!release) await new Promise(resolve => { release = resolve; });
      return { sessionId: 'a1111111-1111-4111-8111-000000000003' };
    }
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'model', currentValue: 'gemini-4-neon' }, { id: 'thought_level', currentValue: 'high' },
    ] };
    if (method === 'session/prompt') { hooks.beforeWrite(); hooks.afterWrite(); }
    return {};
  };
  t.after(() => { AcpRpc.prototype.start = start; AcpRpc.prototype.request = request; });
  const { session, events } = makeSession();
  const rejected = assert.rejects(session.send({ text: 'Cancelled', mode: 'edit' }), AdmissionCancelled);
  await until(() => Boolean(release));
  assert.equal(session.active, true);
  const abandoned = session.rpc;
  await session.stop();
  assert.equal(abandoned.isClosed, true);
  release();
  await rejected;
  assert.deepEqual(calls, ['session/new']);
  assert.equal(events.some(event => event.type === 'sessionId'), false);
  await session.send({ text: 'Successor', mode: 'edit' });
  assert.equal(calls.filter(method => method === 'session/prompt').length, 1);
});

test('a cancellation error settles once and an old timeout cannot retire the successor', async t => {
  const start = AcpRpc.prototype.start;
  const request = AcpRpc.prototype.request;
  const notify = AcpRpc.prototype.notify;
  const setTimer = global.setTimeout;
  let oldTimeout;
  let prompt;
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.notify = () => {};
  AcpRpc.prototype.request = async function (method, params, hooks) {
    if (method === 'session/new') return { sessionId: 'a1111111-1111-4111-8111-000000000004' };
    if (method === 'session/set_config_option') return { configOptions: [
      { id: 'model', currentValue: 'gemini-4-neon' }, { id: 'thought_level', currentValue: 'high' },
    ] };
    if (method === 'session/prompt') return new Promise((resolve, reject) => {
      prompt = { resolve, reject };
      hooks.beforeWrite();
      hooks.afterWrite();
    });
    return {};
  };
  global.setTimeout = (callback, ms, ...args) => {
    if (ms === 2000) oldTimeout = callback;
    return setTimer(callback, ms, ...args);
  };
  t.after(() => {
    global.setTimeout = setTimer;
    AcpRpc.prototype.start = start;
    AcpRpc.prototype.request = request;
    AcpRpc.prototype.notify = notify;
  });
  const { session, events } = makeSession();
  await session.send({ text: 'First', mode: 'edit' });
  const first = session.rpc;
  const stop = session.stop();
  first.onMessage('session/update', { sessionId: session.nativeSessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { text: 'late' } } });
  prompt.reject(Error('cancelled by worker'));
  await until(() => !session.active);
  await session.send({ text: 'Successor', mode: 'edit' });
  const successor = session.rpc;
  await stop;
  assert.equal(typeof oldTimeout, 'function');
  oldTimeout();
  assert.equal(successor.isClosed, false);
  assert.equal(events.some(event => event.type === 'text_chunk' || event.type === 'error'), false);
  assert.equal(events.filter(event => event.type === 'done' && event.interrupted).length, 1);
  prompt.resolve({ stopReason: 'end_turn' });
  await until(() => !session.active);
});

test('rename cannot claim an unknown or foreign native conversation', async () => {
  const agy = provider('antigravity');
  const id = 'antigravity:a1111111-1111-4111-8111-000000000002';
  const store = require('../out/backend/providers/store');
  await assert.rejects(() => agy.rename(id, dir, 'Unknown'), /owned/i);
  store.saveSession({ id, cwd: dir, selection: makeSession().state.selection, title: 'Original', updatedAt: 1, antigravityVerified: true });
  const foreign = path.join(dir, 'foreign');
  await assert.rejects(() => agy.rename(id, foreign, 'Foreign'), /owned/i);
  await assert.rejects(() => agy.remove(id, foreign), /owned/i);
  assert.equal(store.sessionRecord(id, dir).title, 'Original');
});

function mockAntigravityInventory(t) {
  const cp = require('node:child_process');
  const filename = require.resolve('../out/backend/providers/antigravity');
  const cached = require.cache[filename];
  const execFile = cp.execFile;
  const start = AcpRpc.prototype.start;
  const request = AcpRpc.prototype.request;
  const commands = [];
  let inventory = async () => ({ sessions: [] });
  cp.execFile = (_binary, args, _options, callback) => {
    commands.push(args);
    callback(null, '', '');
  };
  delete require.cache[filename];
  t.after(() => {
    cp.execFile = execFile;
    AcpRpc.prototype.start = start;
    AcpRpc.prototype.request = request;
    require.cache[filename] = cached;
  });
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async method => {
    assert.equal(method, 'session/list');
    return inventory();
  };
  return { agy: require(filename).antigravityProvider, commands, setInventory: value => { inventory = value; } };
}

test('inventory held across removal cannot return or restore the deleted record', async t => {
  const { agy, commands, setInventory } = mockAntigravityInventory(t);
  const store = require('../out/backend/providers/store');
  const native = 'a1111111-1111-4111-8111-000000000010';
  const id = `antigravity:${native}`;
  store.saveSession({ id, cwd: dir, title: 'Removed review', selection: store.defaultSelection('antigravity'),
    updatedAt: 1, antigravityVerified: true });
  let reply;
  setInventory(() => new Promise(resolve => { reply = resolve; }));
  const listing = agy.list(dir);
  await until(() => reply);
  await agy.remove(id, dir);
  assert.deepEqual(commands, [['conversations', 'clean', '-y', native]]);
  assert.equal(store.sessionRecord(id), undefined);
  reply({ sessions: [{ sessionId: native, cwd: dir, title: 'Stale review' }] });
  const stale = await listing;
  setInventory(async () => ({ sessions: [] }));
  const next = await agy.list(dir);
  assert.deepEqual({
    record: store.sessionRecord(id),
    titles: await agy.listTitles(dir, [id]),
    stale: stale.some(row => row.id === id),
    next: next.some(row => row.id === id),
  }, { record: undefined, titles: [], stale: false, next: false });
  await assert.rejects(() => agy.remove(id, dir), /owned/i);
  assert.equal(commands.length, 1);
});

test('inventory preserves a prior-format selection and title when the store reopens', async t => {
  const { agy, setInventory } = mockAntigravityInventory(t);
  const filename = require.resolve('../out/backend/providers/store');
  const store = require(filename);
  const cached = require.cache[filename];
  const native = 'a1111111-1111-4111-8111-000000000011';
  const id = `antigravity:${native}`;
  const original = { id, cwd: dir, title: 'Saved review', updatedAt: 1,
    selection: { providerId: 'antigravity', model: 'inventory-high', effort: 'high', thinking: true } };
  store.saveSession(original);
  const metadata = path.join(dir, 'argus-provider-sessions.json');
  const before = fs.readFileSync(metadata);
  setInventory(async () => ({ sessions: [{ sessionId: native, cwd: dir, title: 'Native title' }] }));
  assert.equal((await agy.list(dir)).some(row => row.id === id), false);
  delete require.cache[filename];
  try { assert.deepEqual(require(filename).sessionRecord(id), original); }
  finally { require.cache[filename] = cached; }
  assert.deepEqual(fs.readFileSync(metadata), before);
});

test('inventory offers only verified records from the requested workspace', async t => {
  const { agy, commands, setInventory } = mockAntigravityInventory(t);
  const store = require('../out/backend/providers/store');
  const originalCwd = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(originalCwd));
  const nativeEntries = ['', '.', path.join(dir, 'foreign'), dir].map((cwd, i) => ({
    sessionId: `a1111111-1111-4111-8111-00000000002${i}`, cwd, title: `Review ${i}`,
  }));
  const ids = nativeEntries.map(entry => `antigravity:${entry.sessionId}`);
  const verified = 'antigravity:a1111111-1111-4111-8111-000000000025';
  store.saveSession({ id: verified, cwd: dir, title: 'Resumable review',
    selection: store.defaultSelection('antigravity'), updatedAt: 1, antigravityVerified: true });
  setInventory(async () => ({ sessions: nativeEntries }));
  const result = await agy.list(dir);
  assert.deepEqual({
    persisted: ids.map(id => store.sessionRecord(id)?.antigravityVerified),
    listed: result.filter(row => ids.includes(row.id) || row.id === verified).map(row => row.id),
  }, { persisted: [undefined, undefined, undefined, undefined], listed: [verified] });
  await assert.rejects(() => agy.remove(ids[3], dir), /owned/i);
  assert.equal(commands.length, 0);
});

test('fresh CLI default can submit after native settings are confirmed', async t => {
  const start = AcpRpc.prototype.start;
  const request = AcpRpc.prototype.request;
  let prompts = 0;
  let setters = 0;
  AcpRpc.prototype.start = function () { this.args = [fixture]; return start.call(this); };
  AcpRpc.prototype.request = function (method, ...args) {
    if (method === 'session/set_model' || method === 'session/set_config_option') {
      setters++;
      return Promise.reject(Error('A setter acknowledgement does not exist for this mock CLI'));
    }
    if (method === 'session/prompt') prompts++;
    return request.call(this, method, ...args);
  };
  t.after(() => { AcpRpc.prototype.start = start; AcpRpc.prototype.request = request; });
  const { session, state, events } = makeSession();
  state.selection = require('../out/backend/providers/store').defaultSelection('antigravity');
  await session.send({ text: 'Inventory', mode: 'edit' });
  await until(() => events.some(event => event.type === 'done'));
  await session.send({ text: 'Resume with Default (CLI)', mode: 'edit' });
  await until(() => events.filter(event => event.type === 'done').length === 2);
  assert.equal(setters, 0);
  assert.equal(prompts, 2);
});

test('a cancelled load cannot overwrite the successor native defaults', async t => {
  const { defaultSelection, saveSession } = require('../out/backend/providers/store');
  const id = 'antigravity:a1111111-1111-4111-8111-000000000008';
  const model = 'gemini-pro-orchestrator-neon';
  const selection = { ...defaultSelection('antigravity'), model };
  saveSession({ id, cwd: dir, selection, title: 'Restored', updatedAt: 1, antigravityVerified: true });
  const state = createSessionState(dir);
  state.sessionId = id;
  state.selection = selection;
  state.broadcast = () => {};
  const session = new AntigravitySession(state);
  live.push(session);
  const originalStart = AcpRpc.prototype.start;
  const originalRequest = AcpRpc.prototype.request;
  t.after(() => { AcpRpc.prototype.start = originalStart; AcpRpc.prototype.request = originalRequest; });
  let releaseLoad, releaseMode;
  let loads = 0;
  const prompts = [];
  const inferredEfforts = [];
  const settings = effort => ({ models: { currentModelId: model }, configOptions: [{ id: 'thought_level', currentValue: effort }] });
  AcpRpc.prototype.start = async () => ({});
  AcpRpc.prototype.request = async function (method, params, hooks) {
    if (method === 'session/load') {
      if (++loads === 1) return new Promise(resolve => { releaseLoad = () => resolve(settings('low')); });
      return settings('high');
    }
    if (method === 'session/set_mode') await new Promise(resolve => { releaseMode = resolve; });
    if (method === 'session/set_config_option') {
      inferredEfforts.push(params.value);
      return { configOptions: [{ id: 'model', currentValue: model }, { id: 'thought_level', currentValue: params.value }] };
    }
    if (method === 'session/prompt') {
      hooks.beforeWrite();
      prompts.push(params.prompt[0].text);
      hooks.afterWrite();
      return { stopReason: 'end_turn' };
    }
    return {};
  };
  const cancelled = assert.rejects(session.send({ text: 'Cancelled', mode: 'edit' }), AdmissionCancelled);
  await until(() => releaseLoad);
  const retired = session.rpc;
  await session.stop();
  assert.equal(retired.isClosed, true);
  const next = session.send({ text: 'Restored default', mode: 'edit' });
  await until(() => releaseMode);
  releaseLoad();
  await cancelled;
  releaseMode();
  await next;
  assert.deepEqual(prompts, ['Restored default']);
  assert.deepEqual(inferredEfforts, ['high']);
});

test('fixture cleanup preserves a lone original error', async () => {
  const { removeFixtures } = require('./fixtures/remove-fixtures.cjs');
  const failure = Error('original assertion');
  await assert.rejects(() => removeFixtures([], [failure]), error => error === failure);
});

test('native cleanup waits for retirement and skips an indeterminate recorded PID', async () => {
  const { retireAndClean, verifyProviderExit } = require('./fixtures/antigravity-retirement.cjs');
  let disposed = 0;
  let cleaned = 0;
  const runtime = { pid: 42, dispose() { disposed++; } };
  const pids = new Set();
  const clean = async () => { cleaned++; };
  await assert.rejects(() => retireAndClean([runtime], pids, clean, owned =>
    verifyProviderExit(owned, () => { throw Object.assign(Error('unknown PID state'), { code: 'EPERM' }); })), /unknown PID/);
  assert.equal(cleaned, 0);
  await assert.rejects(() => retireAndClean([], pids, clean, owned =>
    verifyProviderExit(owned, () => {}, 0)), /did not exit/);
  assert.equal(cleaned, 0);
  await retireAndClean([], pids, clean, owned => verifyProviderExit(owned, pid => {
    assert.equal(pid, 42);
    throw Object.assign(Error('exited'), { code: 'ESRCH' });
  }));
  assert.equal(disposed, 1);
  assert.equal(cleaned, 1);
});

test('AntigravitySession full turn, approval, elicitation, admission, and cancel', async () => {
  // Spawn wrapper by pointing AcpRpc args via monkey-patched prototype only for this test
  const origStart = AcpRpc.prototype.start;
  AcpRpc.prototype.start = function () {
    this.args = [fixture];
    return origStart.call(this);
  };
  try {
    const { state, events, session } = makeSession();
    let admitted = false;
    await session.send({ text: 'hello', mode: 'edit' }, {
      valid: () => true,
      admitted: () => { admitted = true; },
    });
    await until(() => events.some(e => e.type === 'done'));
    assert.equal(admitted, true);
    assert.equal(state.sessionId, 'antigravity:11111111-1111-4111-8111-000000000001');
    assert.ok(events.some(e => e.type === 'thinking_start'));
    assert.ok(events.some(e => e.type === 'text_chunk' && e.text === 'Hello from Antigravity (accept-edits)'));
    assert.ok(events.some(e => e.type === 'tool_end' && e.call.result === 'ok'));
    assert.ok(events.some(e => e.type === 'contextUsage' && e.percent === 1));
    assert.ok(events.some(e => e.type === 'done' && !e.interrupted));

    // Admission cancellation
    await assert.rejects(
      () => session.send({ text: 'stale' }, { valid: () => false, admitted: () => {} }),
      AdmissionCancelled,
    );

    // Approval flow (using real string server id & allow/deny options)
    const doneCountBeforePerm = events.filter(e => e.type === 'done').length;
    await session.send({ text: 'ask-permission', mode: 'edit' });
    await until(() => events.some(e => e.type === 'interaction' && e.request?.kind === 'approval'));
    const permEvt = events.find(e => e.type === 'interaction' && e.request?.kind === 'approval');
    assert.ok(permEvt);
    session.respond(permEvt.request.id, { decision: 'allow' });
    await until(() => events.filter(e => e.type === 'done').length > doneCountBeforePerm);

    // Plan is unavailable until native pre-execution enforcement is verified.
    await assert.rejects(() => session.send({ text: 'make-plan', mode: 'plan' }), /Plan.*unavailable/i);

    // Unverified elicitation requests are rejected instead of presenting invented forms.
    const reject = AcpRpc.prototype.reject;
    const rejected = [];
    AcpRpc.prototype.reject = function (id, ...args) {
      rejected.push(id);
      return reject.call(this, id, ...args);
    };
    await session.send({ text: 'ask-question', mode: 'edit' });
    await until(() => rejected.includes('jetski-acp-front:3'));
    AcpRpc.prototype.reject = reject;
    assert.equal(events.some(e => e.type === 'interaction' && e.request?.kind === 'question'), false);

    // Stop / cancel flow
    await session.send({ text: 'hang', mode: 'edit' });
    await new Promise(r => setTimeout(r, 80));
    await session.stop();
    await until(() => events.some(e => e.type === 'done' && e.interrupted === true));

    // remove() fail-closed validation on empty/invalid IDs
    const agy = provider('antigravity');
    for (const badId of ['', 'antigravity:', 'antigravity:../bad', 'claude:123', '1234']) {
      await assert.rejects(() => agy.remove(badId, dir), /Invalid Antigravity conversation id/);
    }
  } finally {
    AcpRpc.prototype.start = origStart;
  }
});

// A selector must agree with every plain decision word and with the approved flag of the same answer; a "no" in one
// field and a named allow in another (or the reverse) is refused and the card stays pending.
for (const response of [
  { decision: 'decline', option: 'always' },
  { approved: false, option: 'allow_always' },
  { decision: 'accept', option: 'never' },
  { approved: true, option: 'reject_always' },
  { option: 'accept', decision: 'decline' },
]) test(`a contradictory answer ${JSON.stringify(response)} is refused, sends nothing and leaves the card pending`, async t => {
  const { replies, thrown, session } = await answerPermission(t, ALWAYS_FIRST, response);
  assert.match(String(thrown?.message), /contradict|not recognised/);
  assert.deepEqual(replies, []);
  assert.equal(session.pendingInteractions.size, 1);
});

test('a selector that agrees with the approved flag still selects the named option', async t => {
  const { replies, thrown } = await answerPermission(t, ALWAYS_FIRST, { approved: false, option: 'never' });
  assert.equal(thrown, undefined);
  assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'never' } }]);
});

for (const response of [
  { option: 'accept', decision: 'never' },
  { option: 'always', decision: 'never' },
  { decision: 'accept', answer: 'never' },
]) test(`an answer naming a second, different option ${JSON.stringify(response)} is refused and leaves the card pending`, async t => {
  const { replies, thrown, session } = await answerPermission(t, ALWAYS_FIRST, response);
  assert.ok(thrown, 'the answer must be refused');
  assert.deepEqual(replies, []);
  assert.equal(session.pendingInteractions.size, 1);
});

// Decision (2026-12-27, Opus round 6 m2): an explicitly named standing option is explicit consent, so an allow alias
// beside it agrees and selects it; a plain answer alone never grants a standing permission (pinned above).
test('an allow alias beside an explicitly named standing allow selects that standing option', async t => {
  const { replies, thrown } = await answerPermission(t, ALWAYS_FIRST, { option: 'accept', decision: 'always' });
  assert.equal(thrown, undefined);
  assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'always' } }]);
});

test('the same option named in two fields still selects it', async t => {
  const { replies, thrown } = await answerPermission(t, ALWAYS_FIRST, { option: 'never', decision: 'reject_always' });
  assert.equal(thrown, undefined);
  assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'never' } }]);
});
