// Hub client skeleton for the `argus-service` role, against a fake daemon that speaks the Hub's wire contract with
// EPHEMERAL keys only. No real credentials file, daemon or Argus process is touched. A conformance test compares the
// wire formulas with the Hub's own source when that tree is present (read-only).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-argus-client-'));
const wire = require(path.join(out, 'backend/hubWire'));
const { HubServiceClient, HubOutcomeUnknown, HubRefusal, readDiscovery, serviceHub } = require(path.join(out, 'backend/hubService'));
const { HubInterlock, HubUnavailable } = require(path.join(out, 'backend/hubInterlock'));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubAdapter } = require(path.join(out, 'backend/hubAdapter'));
const peers = require(path.join(out, 'backend/hubPeerKeys'));

const servers = [];
after(() => { for (const s of servers) s.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
async function until(predicate, ms = 3000) {
  const end = Date.now() + ms;
  while (!predicate()) { if (Date.now() > end) assert.fail('condition timed out'); await new Promise(r => setTimeout(r, 5)); }
}

/**
 * A daemon for one data folder. `behavior` can wrongly sign the server MAC, answer for another instance or sequence,
 * or swallow a method. Every line received is recorded, so a test can state exactly what left the client.
 */
function fakeDaemon({ key = randomBytes(32), instance = randomUUID(), serverKey, handlers = {}, behavior = {} } = {}) {
  const data = fs.mkdtempSync(path.join(dir, 'data-'));
  const received = [];
  const state = { key, instance, serverKey, behavior, handlers, received, data, authenticated: 0, requests: [], sockets: new Set() };
  const server = net.createServer(socket => {
    state.sockets.add(socket); socket.on('close', () => state.sockets.delete(socket)); socket.on('error', () => {});
    let stage = 'hello', context, keys, expected = 1, events = 0;
    wire.lineReader(socket, line => {
      received.push(JSON.parse(line));
      const message = JSON.parse(line);
      if (stage === 'hello') {
        context = { role: message.role, endpoint: message.endpoint, scope: message.scope, surface: message.surface, instance: state.instance,
          protocol: message.protocol, cn: message.cn, sn: wire.nonce() };
        stage = 'proof';
        wire.sendLine(socket, { t: 'server', instance: state.instance, sn: context.sn,
          protocol: state.behavior.stringProtocol ? String(context.protocol) : context.protocol, mac: wire.serverMac(state.serverKey ?? state.key, context) });
      } else if (stage === 'proof') {
        if (!wire.same(message.mac, wire.clientMac(state.key, context))) { socket.destroy(); return; }
        keys = wire.sessionKeys(state.key, context); stage = 'open'; state.authenticated++;
        wire.sendLine(socket, { t: 'ready', mac: wire.readyMac(state.behavior.readyKey ?? state.key, context) });
        state.context = context;
        state.pushEvent = (name, body, seqOverride) => wire.sendLine(socket, wire.sealEvent(keys, state.instance, seqOverride ?? ++events, name, body));
      } else {
        assert.ok(wire.verifyRequest(keys, message), 'the request MAC covers instance, sequence, id, method and the payload digest');
        assert.equal(message.seq, expected++, 'sequence numbers are consecutive');
        state.requests.push(message);
        if (state.behavior.replyNull) { wire.sendLine(socket, null); return; }
        if (state.behavior.swallow === message.method) return;
        const handler = state.handlers[message.method];
        const result = handler ? handler(message.args) : { ok: false, body: { code: 'unknown_method', message: 'Unknown method' } };
        const instanceOut = state.behavior.replyInstance ?? state.instance;
        const sealKeys = state.behavior.replyKey ? wire.sessionKeys(state.behavior.replyKey, context) : keys;
        const seqOut = state.behavior.replySeq ?? message.seq;
        const reply = wire.sealReply(sealKeys, instanceOut, seqOut, message.id, message.method,
          state.behavior.invalidOk ? 'yes' : result.ok, state.behavior.omitBody ? undefined : result.body);
        const replyDelay = message.method === 'admit' ? state.behavior.admitReplyDelay : state.behavior.replyDelay?.[message.method];
        if (replyDelay) {
          setTimeout(() => wire.sendLine(socket, reply), replyDelay);
        } else {
          wire.sendLine(socket, reply);
        }
      }
    }, () => {});
  });
  servers.push({ close: () => { for (const s of state.sockets) s.destroy(); server.close(); } });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    state.port = server.address().port;
    state.publish = () => fs.writeFileSync(path.join(data, 'daemon.json'), JSON.stringify({ port: state.port, instance: state.instance, protocols: [1], pid: process.pid, startedAt: new Date().toISOString() }));
    state.publish();
    state.close = () => { for (const s of state.sockets) s.destroy(); server.close(); };
    resolve(state);
  }));
}
const clientFor = (daemon, extra = {}) => new HubServiceClient({ data: daemon.data, keys: async () => Buffer.from(daemon.key), callTimeoutMs: 400, connectTimeoutMs: 800, ...extra });

const company = 'inventory';
function admissionFixture(t, route, client) {
  const workspace = fs.mkdtempSync(path.join(dir, 'admission-'));
  const store = new HubInterlockStore(path.join(workspace, 'journal.sqlite'));
  const supervisor = 'codex:inventory-supervisor';
  const worker = 'codex:inventory-worker';
  const selection = { providerId: 'codex', model: 'inventory-model', effort: 'low', thinking: false };
  const api = serviceHub(client, { company });
  t.after(() => client.close());
  store.setCompanyMode(company, 'hub', 1);
  const manage = (sessionId, node) => {
    store.recordFirst(sessionId, 'plain');
    const transition = randomUUID();
    store.beginTransition(sessionId, 'adopt', transition, company);
    store.resolveTransition(sessionId, transition, 'commit', {
      bindingGeneration: 1, selection, mode: 'edit', node: { ...node, workspace },
    });
  };
  manage(supervisor, { nodeKey: 'supervisor', role: 'super' });
  let writes = 0;
  const interlock = new HubInterlock({ store, hub: api, pilotCompany: company });
  if (route === 'owner UI') {
    const state = { sessionId: supervisor, selection };
    const input = { text: 'Review inventory', mode: 'edit' };
    interlock.tagPrincipal(input, 'owner-ui');
    return {
      store,
      writes: () => writes,
      async send() {
        try {
          const gate = await interlock.admit(state, input, { active: false });
          gate.commit('start', undefined, { selection });
          gate.beforeNativeWrite?.();
          writes++;
          gate.admitted('inventory-turn');
          gate.close();
          return 'admitted';
        } catch (error) {
          if (typeof error.code !== 'string') throw error;
          return error.code;
        }
      },
    };
  }
  manage(worker, { role: 'work', team: 'stock', nodeKey: 'worker', parent: 'supervisor' });
  const adapter = new HubAdapter({
    company, store, hub: api, owner: { pid: process.pid, instance: 'admission-test' },
    resolveCaller: () => supervisor,
    pilotSupervisor: () => supervisor,
    dispatch: async () => { writes++; return { nativeTurn: 'inventory-turn' }; },
  });
  return {
    store,
    writes: () => writes,
    async send(operationId = 'inventory') {
      const receipt = await adapter.sendDetached({
        requestId: 'send', agentToken: 'fixture-caller', company, goal: 'stock', key: 'worker',
        operationId, sessionId: worker, text: 'Review inventory', expectedStoreId: adapter.authorityId(),
        expectedRevision: 1, expectedMode: 'edit', observedGrants: [],
      });
      return receipt.outcome ?? receipt.status;
    },
  };
}

const admissionHandlers = {
  admit: args => ({
    ok: true,
    body: { result: 'authorized', operationKey: args.operationKey, bindingGeneration: args.bindingGeneration, windowMs: 2500 },
  }),
  report: () => ({ ok: true, body: {} }),
};
const admissions = daemon => daemon.requests.filter(request => request.method === 'admit');

for (const route of ['owner UI', 'detached']) {
  test(`${route}: a cold key read does not consume the admission timeout or window`, async t => {
    const daemon = await fakeDaemon({ handlers: admissionHandlers });
    const client = clientFor(daemon, {
      keys: async () => { await delay(3000); return Buffer.from(daemon.key); },
      connectTimeoutMs: 5000, callTimeoutMs: 5000,
    });
    const fixture = admissionFixture(t, route, client);
    assert.equal(await fixture.send(), 'admitted');
    assert.equal(admissions(daemon).length, 1);
    assert.equal(fixture.writes(), 1);
  });

  test(`${route}: a readiness timeout refuses and released keys cannot send a late admission`, async t => {
    const daemon = await fakeDaemon({ handlers: admissionHandlers });
    let releaseKeys;
    const client = clientFor(daemon, {
      keys: () => new Promise(resolve => { releaseKeys = () => resolve(Buffer.from(daemon.key)); }),
      connectTimeoutMs: 400,
    });
    const fixture = admissionFixture(t, route, client);
    const result = fixture.send();
    await until(() => !!releaseKeys);
    try {
      const outcome = await result;
      releaseKeys();
      await until(() => daemon.sockets.size === 0 || admissions(daemon).length !== 0);
      assert.deepEqual(admissions(daemon), []);
      assert.equal(fixture.writes(), 0);
      assert.equal(outcome, 'hub_unavailable');
      assert.equal(fixture.store.usedUnits(), 0);
    } finally { releaseKeys(); }
  });

  test(`${route}: a connected admission whose reply arrives after 1.5 seconds stays unknown`, async t => {
    const daemon = await fakeDaemon({ handlers: admissionHandlers, behavior: { admitReplyDelay: 1800 } });
    const client = clientFor(daemon, { callTimeoutMs: 5000 });
    const fixture = admissionFixture(t, route, client);
    const result = await fixture.send();
    assert.equal(result, route === 'owner UI' ? 'hub_admission_unknown' : 'dispatch-unknown');
    await delay(400);
    assert.equal(admissions(daemon).length, 1);
    assert.equal(fixture.store.journal(admissions(daemon)[0].args.operationKey).state, 'unknown');
    assert.equal(fixture.writes(), 0);
  });
}

// SP-A2/A3 follow-up: a pending operation makes the detached send look it up during reconcile, before admission.
// The connect (key read and handshake) runs under the client's connect deadline; only the lookup itself is timed.
const lookups = daemon => daemon.requests.filter(request => request.method === 'lookup');
async function pendingLookupFixture(t, { keyDelay, holdKeys, ...clientOptions } = {}, behavior = {}) {
  let first = true, hold = false, releaseKeys;
  const daemon = await fakeDaemon({ behavior, handlers: { ...admissionHandlers,
    // The first admission reply names another key, so that send stays `unknown` and the next one must look it up.
    admit: args => ({ ok: true, body: { result: 'authorized', operationKey: first ? (first = false, 'other') : args.operationKey,
      bindingGeneration: args.bindingGeneration, windowMs: 2500 } }),
    lookup: args => ({ ok: true, body: { operationKey: args.operationKey, state: 'unknown-key' } }),
  } });
  let delayKeys = 0;
  const client = clientFor(daemon, { ...clientOptions, keys: async () => {
    if (hold) await new Promise(resolve => { releaseKeys = resolve; });
    if (delayKeys) await delay(delayKeys);
    return Buffer.from(daemon.key);
  } });
  // Record every decoded reply of a prepared call, including one that settles after the adapter stopped waiting.
  const decoded = [], ready = client.ready.bind(client);
  client.ready = async () => {
    const call = await ready();
    return async (method, ...rest) => { const reply = await call(method, ...rest); decoded.push(method); return reply; };
  };
  const fixture = admissionFixture(t, 'detached', client);
  assert.equal(await fixture.send(), 'dispatch-unknown');
  const [pending] = fixture.store.unsettled(company);
  assert.equal(pending.state, 'unknown');
  client.close();
  delayKeys = keyDelay ?? 0;
  hold = !!holdKeys;
  return { daemon, fixture, pending, decoded, release: () => releaseKeys?.(), held: () => !!releaseKeys,
    next: (operationId = 'next') => fixture.send(operationId).catch(error => { if (typeof error.code !== 'string') throw error; return error.code; }) };
}

test('SP-A3 reconcile: a cold key read does not consume the lookup timeout', async t => {
  const { daemon, fixture, pending, next } = await pendingLookupFixture(t, { keyDelay: 2500, connectTimeoutMs: 5000, callTimeoutMs: 5000 });
  assert.equal(await next(), 'admitted');
  assert.equal(lookups(daemon).length, 1);
  assert.equal(admissions(daemon).length, 2);
  assert.equal(fixture.store.journal(pending.opKey).state, 'acknowledged');
  assert.equal(fixture.writes(), 1);
});

test('SP-A3 reconcile: a connect past its deadline fails closed and released keys send no late lookup', async t => {
  const { daemon, fixture, pending, release, held, next } = await pendingLookupFixture(t, { holdKeys: true, connectTimeoutMs: 400 });
  const result = next();
  await until(() => held());
  try {
    assert.equal(await result, 'hub_unavailable');
    release();
    await delay(200);
    assert.deepEqual([lookups(daemon).length, admissions(daemon).length, fixture.writes()], [0, 1, 0]);
    assert.equal(fixture.store.journal(pending.opKey).state, 'unknown');
  } finally { release(); }
});

test('SP-A3 reconcile: a connected lookup whose reply arrives after the timeout fails closed', async t => {
  const behavior = { replyDelay: { lookup: 1800 } };
  const { daemon, fixture, pending, decoded, next } = await pendingLookupFixture(t, { callTimeoutMs: 5000 }, behavior);
  assert.equal(await next(), 'hub_unavailable');
  // The late reply reaches the client and is decoded; it must not settle the row or restart the admission.
  await until(() => decoded.includes('lookup'), 3000);
  await delay(50);
  assert.deepEqual([lookups(daemon).length, admissions(daemon).length, fixture.writes()], [1, 1, 0]);
  assert.equal(fixture.store.journal(pending.opKey).state, 'unknown');
  // Once replies are prompt, the same retry ID admits once and writes once across two sends.
  behavior.replyDelay = {};
  assert.equal(await next('retry'), 'admitted');
  await next('retry');
  assert.deepEqual([lookups(daemon).length, admissions(daemon).length, fixture.writes()], [2, 2, 1]);
  assert.equal(fixture.store.journal(pending.opKey).state, 'acknowledged');
});

test('prepared admission refuses replacement discovery and the next call authenticates the replacement', async t => {
  const old = await fakeDaemon({ handlers: admissionHandlers });
  const replacement = await fakeDaemon({ key: old.key, handlers: admissionHandlers });
  const client = clientFor(old);
  t.after(() => client.close());
  const api = serviceHub(client, { company });
  const request = {
    operationKey: 'inventory', identityKey: 'codex:inventory-supervisor', bindingGeneration: 1,
    expectedMode: 'edit', digest: 'inventory', kind: 'start', principal: 'owner-ui',
  };
  const send = await api.prepareAdmission(request);
  assert.equal(old.authenticated, 1);
  fs.copyFileSync(path.join(replacement.data, 'daemon.json'), path.join(old.data, 'daemon.json'));
  await assert.rejects(send, HubUnavailable);
  assert.equal(admissions(old).length, 0);
  assert.equal(admissions(replacement).length, 0);

  const freshSend = await api.prepareAdmission(request);
  assert.equal((await freshSend()).result, 'authorized');
  assert.equal(admissions(replacement).length, 1);
});

test('a handshake rejects a quoted protocol before authenticating or sending a request', async () => {
  const daemon = await fakeDaemon({ behavior: { stringProtocol: true }, handlers: { status: () => ({ ok: true, body: {} }) } });
  const client = clientFor(daemon);
  try {
    await assert.rejects(client.call('status', {}), HubUnavailable);
    assert.equal(daemon.authenticated, 0);
    assert.deepEqual(daemon.requests, []);
  } finally { client.close(); }
});

test('malformed admit and lookup bodies never supply authority or settle receipts', async () => {
  const client = serviceHub({ call: async method => method === 'admit'
    ? { result: 'authorized', operationKey: 'operation', bindingGeneration: 1, windowMs: '1000' }
    : { operationKey: 'operation', state: 'terminal', version: 2 } }, { company: 'scub111g' });
  await assert.rejects(client.admit({ operationKey: 'operation', identityKey: 'codex:one', bindingGeneration: 1,
    expectedMode: 'edit', digest: 'digest', kind: 'start', principal: 'agent', callerKey: 'codex:super' }), HubOutcomeUnknown);
  await assert.rejects(client.lookup('operation'), HubOutcomeUnknown);
});

test('invalid discovery ports refuse before key lookup and are definitely unavailable', async () => {
  const data = fs.mkdtempSync(path.join(dir, 'bad-port-'));
  let keys = 0;
  const client = new HubServiceClient({ data, keys: async () => { keys++; return randomBytes(32); } });
  try {
    for (const port of [-1, 0, 65536]) {
      fs.writeFileSync(path.join(data, 'daemon.json'), JSON.stringify({ port, instance: 'fixture', protocols: [1] }));
      await assert.rejects(client.call('status', {}), HubUnavailable);
    }
    assert.equal(keys, 0);
  } finally { client.close(); }
});

test('discovery rejects missing instance and invalid protocol values', () => {
  const data = fs.mkdtempSync(path.join(dir, 'bad-discovery-'));
  for (const value of [
    { port: 1234, instance: '', protocols: [1] },
    { port: 1234, instance: 'fixture', protocols: ['1'] },
    { port: 1234, instance: 'fixture', protocols: [0] },
  ]) {
    fs.writeFileSync(path.join(data, 'daemon.json'), JSON.stringify(value));
    assert.equal(readDiscovery(data), undefined);
  }
});

test('a discovery change while a handshake waits never sends requests to the old instance', async () => {
  const key = randomBytes(32);
  const old = await fakeDaemon({ key, handlers: { status: () => ({ ok: true, body: {} }) } });
  const replacement = await fakeDaemon({ key, handlers: { status: () => ({ ok: true, body: {} }) } });
  let release, started;
  const connected = [];
  const hold = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { started = resolve; });
  const client = clientFor(old, { keys: async () => { started(); await hold; return Buffer.from(key); },
    onConnect: instance => connected.push(instance) });
  try {
    const first = client.call('status', { request: 'first' }).catch(error => error);
    await waiting;
    fs.writeFileSync(path.join(old.data, 'daemon.json'), JSON.stringify({
      port: replacement.port, instance: replacement.instance, protocols: [1], pid: process.pid, startedAt: 'fixture',
    }));
    const second = client.call('status', { request: 'second' }).catch(error => error);
    release();
    const [stale, fresh] = await Promise.all([first, second]);
    assert.ok(stale instanceof HubUnavailable);
    assert.deepEqual(fresh, {});
    assert.equal(old.requests.length, 0);
    assert.equal(replacement.requests.length, 1);
    assert.deepEqual(connected, [replacement.instance]);
  } finally { release(); client.close(); }
});

test('a call for replacement discovery authenticates without waiting for the old handshake', async () => {
  const key = randomBytes(32);
  const old = await fakeDaemon({ key });
  const next = await fakeDaemon({ key, handlers: { status: () => ({ ok: true, body: { current: true } }) } });
  let started, release;
  const waiting = new Promise(resolve => { started = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  let reads = 0;
  const client = clientFor(old, { keys: async () => {
    if (++reads === 1) { started(); await hold; }
    return Buffer.from(key);
  } });
  const stale = client.call('status', {}).catch(error => error);
  try {
    await waiting;
    fs.copyFileSync(path.join(next.data, 'daemon.json'), path.join(old.data, 'daemon.json'));
    const fresh = client.call('status', {});
    // Release the old attempt on a separate timer so a broken implementation fails promptly.
    const timer = setTimeout(release, 300);
    try { assert.deepEqual(await fresh, { current: true }); } finally { clearTimeout(timer); }
  } finally { release(); client.close(); await stale; }
  assert.ok(await stale instanceof HubUnavailable);
  assert.deepEqual(old.requests, []);
  assert.equal(next.requests.length, 1);
});

test('a null reply closes the connection and yields an unknown outcome without crashing', async () => {
  const daemon = await fakeDaemon({ behavior: { replyNull: true } });
  const script = `const path=require('node:path');
    const {HubServiceClient,HubOutcomeUnknown}=require(path.join(process.argv[1],'backend/hubService'));
    const client=new HubServiceClient({data:process.argv[2],keys:async()=>Buffer.from(process.argv[3],'hex'),callTimeoutMs:1000});
    client.call('status',{}).then(()=>process.exitCode=2,e=>{if(!(e instanceof HubOutcomeUnknown))process.exitCode=3;}).finally(()=>client.close());`;
  const child = require('node:child_process').spawn(process.execPath, ['-e', script, out, daemon.data, daemon.key.toString('hex')],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', value => { stderr += value; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, stderr);
});

test('a changed discovery port reconnects even if the instance string is unchanged', async () => {
  const key = randomBytes(32);
  const instance = randomUUID();
  const first = await fakeDaemon({ key, instance, handlers: { status: () => ({ ok: true, body: { peer: 'first' } }) } });
  const second = await fakeDaemon({ key, instance, handlers: { status: () => ({ ok: true, body: { peer: 'second' } }) } });
  const client = clientFor(first);
  try {
    assert.equal((await client.call('status', {})).peer, 'first');
    fs.copyFileSync(path.join(second.data, 'daemon.json'), path.join(first.data, 'daemon.json'));
    assert.equal((await client.call('status', {})).peer, 'second');
    assert.equal(first.requests.length, 1);
  } finally { client.close(); }
});

test('an authenticated reply with a nonboolean result is rejected as an unknown outcome', async () => {
  const daemon = await fakeDaemon({ behavior: { invalidOk: true }, handlers: { status: () => ({ ok: true, body: {} }) } });
  const client = clientFor(daemon);
  try { await assert.rejects(client.call('status', {}), HubOutcomeUnknown); }
  finally { client.close(); }
});

test('an authenticated reply missing its body is rejected as an unknown outcome', async () => {
  const daemon = await fakeDaemon({ behavior: { omitBody: true }, handlers: { status: () => ({ ok: true, body: {} }) } });
  const client = clientFor(daemon);
  try { await assert.rejects(client.call('status', {}), HubOutcomeUnknown); }
  finally { client.close(); }
});

test('handshake, then sealed requests: consecutive sequence, unique request IDs, method and payload digest', async () => {
  const daemon = await fakeDaemon({ handlers: { status: () => ({ ok: true, body: { fine: true } }) } });
  const client = clientFor(daemon);
  assert.deepEqual(await client.call('status', { a: 1 }), { fine: true });
  assert.deepEqual(await client.call('status', { a: 2 }), { fine: true });
  assert.equal(daemon.authenticated, 1, 'one handshake serves both calls');
  assert.deepEqual(daemon.requests.map(r => r.seq), [1, 2]);
  assert.notEqual(daemon.requests[0].id, daemon.requests[1].id);
  assert.deepEqual(daemon.requests.map(r => r.method), ['status', 'status']);
  const hello = daemon.received[0];
  assert.deepEqual([hello.role, hello.endpoint, hello.scope, hello.surface], ['argus-service', 'orchestration', 'none', 'service']);
  assert.equal(daemon.context.scope, 'none', 'Argus sends no company scope');
  client.close();
});

test('a wrong server MAC aborts before any application data or proof is sent', async () => {
  const impostor = randomBytes(32);
  const daemon = await fakeDaemon({ serverKey: impostor });
  const client = clientFor(daemon);
  await assert.rejects(() => client.call('status', { secret: 'argument' }), HubUnavailable);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(daemon.received.length, 1, 'only the hello left the process');
  assert.equal(daemon.received[0].t, 'hello');
  assert.equal(daemon.authenticated, 0);
  assert.equal(daemon.requests.length, 0);
  assert.ok(!JSON.stringify(daemon.received).includes('argument'));
});

test('a ready proof signed with another key is refused: the server must prove the key too', async () => {
  const daemon = await fakeDaemon({ behavior: { readyKey: randomBytes(32) }, handlers: { status: () => ({ ok: true, body: {} }) } });
  await assert.rejects(() => clientFor(daemon).call('status', {}), HubUnavailable);
  assert.equal(daemon.requests.length, 0, 'no application request was sent');
});

test('a reply sealed under another key is rejected', async () => {
  const daemon = await fakeDaemon({ behavior: { replyKey: randomBytes(32) }, handlers: { status: () => ({ ok: true, body: { forged: true } }) } });
  await assert.rejects(() => clientFor(daemon).call('status', {}), HubOutcomeUnknown);
});

test('a server whose instance differs from discovery is refused before any proof is sent', async () => {
  const daemon = await fakeDaemon();
  fs.writeFileSync(path.join(daemon.data, 'daemon.json'), JSON.stringify({ port: daemon.port, instance: 'some-other-instance', protocols: [1], pid: 1, startedAt: 'x' }));
  await assert.rejects(() => clientFor(daemon).call('status', {}), HubUnavailable);
  assert.equal(daemon.received.length, 1);
  assert.equal(daemon.authenticated, 0);
});

test('a reply sealed for another instance is rejected: the connection ends and the outcome is unknown', async () => {
  const daemon = await fakeDaemon({ handlers: { status: () => ({ ok: true, body: {} }) }, behavior: { replyInstance: 'stale-instance' } });
  const client = clientFor(daemon);
  await assert.rejects(() => client.call('status', {}), HubOutcomeUnknown);
  daemon.behavior.replyInstance = undefined;
  assert.deepEqual(await client.call('status', {}), {}, 'the next call reconnects cleanly');
  assert.equal(daemon.authenticated, 2);
  client.close();
});

test('a reply with a stale sequence is rejected, and so is a replayed event sequence', async () => {
  const daemon = await fakeDaemon({ handlers: { status: () => ({ ok: true, body: {} }) }, behavior: { replySeq: 99 } });
  const events = [];
  const client = clientFor(daemon, { onEvent: (name, body) => events.push([name, body]) });
  await assert.rejects(() => client.call('status', {}), HubOutcomeUnknown);
  daemon.behavior.replySeq = undefined;
  await client.call('status', {});
  daemon.pushEvent('maintenance', { state: 'begin' });
  await until(() => events.length === 1);
  daemon.pushEvent('maintenance', { state: 'replayed' }, 1);
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(events, [['maintenance', { state: 'begin' }]], 'the replayed event was not delivered');
  assert.equal(daemon.authenticated, 2, 'one handshake for the stale-sequence call, one for the call after it');
  await client.call('status', {});
  assert.equal(daemon.authenticated, 3, 'the replayed event ended that connection; the next call authenticated again');
  client.close();
});

test('an instance change in discovery re-authenticates before the next request, and reports the previous instance', async () => {
  const key = randomBytes(32);
  const first = await fakeDaemon({ key, handlers: { status: () => ({ ok: true, body: { who: 'first' } }) } });
  const connects = [];
  const client = clientFor(first, { onConnect: (instance, previous) => connects.push([instance, previous]) });
  assert.deepEqual(await client.call('status', {}), { who: 'first' });
  const second = await fakeDaemon({ key, handlers: { status: () => ({ ok: true, body: { who: 'second' } }) } });
  fs.copyFileSync(path.join(second.data, 'daemon.json'), path.join(first.data, 'daemon.json'));
  assert.deepEqual(await client.call('status', {}), { who: 'second' });
  assert.equal(second.authenticated, 1);
  assert.deepEqual(connects, [[first.instance, undefined], [second.instance, first.instance]]);
  client.close();
});

test('Hub unavailable: no discovery, a closed port or a missing key is a definite non-delivery', async () => {
  const empty = fs.mkdtempSync(path.join(dir, 'empty-'));
  await assert.rejects(() => new HubServiceClient({ data: empty, keys: async () => randomBytes(32) }).call('status', {}), HubUnavailable);
  const daemon = await fakeDaemon();
  daemon.close();
  await new Promise(r => setTimeout(r, 30));
  await assert.rejects(() => clientFor(daemon).call('status', {}), HubUnavailable);
  const live = await fakeDaemon();
  await assert.rejects(() => new HubServiceClient({ data: live.data, keys: async () => { throw new peers.PeerKeyError(); } }).call('status', {}), HubUnavailable);
  assert.ok(live.received.every(m => m.t === 'hello'), 'nothing but a hello can have left');
});

test('a request with no verified reply is unknown, and a refusal reply is a refusal', async () => {
  const daemon = await fakeDaemon({ handlers: { refuse: () => ({ ok: false, body: { code: 'maintenance', message: 'Hub maintenance' } }) }, behavior: { swallow: 'lost' } });
  const client = clientFor(daemon);
  await assert.rejects(() => client.call('lost', {}), HubOutcomeUnknown);
  await assert.rejects(() => client.call('refuse', {}), error => error instanceof HubRefusal && error.code === 'maintenance');
  client.close();
});

test('the interlock client maps admit refusal to a refusal and keeps unknown and unavailable distinct', async () => {
  const daemon = await fakeDaemon({ handlers: { admit: () => ({ ok: false, body: { code: 'capacity', message: 'full' } }), decide: () => ({ ok: true, body: { transitionId: 't', decision: 'abort' } }) }, behavior: { swallow: 'report' } });
  const client = clientFor(daemon);
  const hub = serviceHub(client, { company: 'scub111g' });
  assert.deepEqual(await hub.admit({ operationKey: 'op:1', digest: 'd', identityKey: 'k', principal: 'agent', kind: 'start', callerKey: 'c', bindingGeneration: 1 }), { result: 'refused', code: 'capacity' });
  assert.deepEqual(await hub.decide('t', 'abort', undefined, { company: 'scub111g', identityKey: 'k', kind: 'import' }), { transitionId: 't', decision: 'abort' });
  await assert.rejects(() => hub.report({ operationKey: 'op:1', state: 'abandoned', version: 1 }), HubOutcomeUnknown);
  await assert.rejects(() => hub.lookup('op:1'), error => error instanceof HubRefusal && error.code === 'unknown_method');
  client.close();
});

test('keys are read at each handshake (a rotated key is picked up) and discovery holds no secret', async () => {
  const first = randomBytes(32), second = randomBytes(32);
  const daemon = await fakeDaemon({ key: first, handlers: { status: () => ({ ok: true, body: {} }) } });
  let current = first, reads = 0;
  const client = new HubServiceClient({ data: daemon.data, keys: async () => { reads++; return Buffer.from(current); }, callTimeoutMs: 400, connectTimeoutMs: 800 });
  await client.call('status', {});
  assert.equal(reads, 1);
  client.close();
  daemon.key = second; current = second;
  await client.call('status', {});
  assert.equal(reads, 2);
  const text = fs.readFileSync(path.join(daemon.data, 'daemon.json'), 'utf8');
  assert.ok(!text.includes(first.toString('hex')) && !text.includes(second.toString('hex')) && !text.includes(first.toString('base64')));
  assert.deepEqual(Object.keys(readDiscovery(daemon.data)).sort(), ['instance', 'pid', 'port', 'protocols', 'startedAt']);
  client.close();
});

test('the vault key provider reads the service record through the vault library at call time, and refuses a malformed one', async () => {
  const hex = randomBytes(32).toString('hex');
  const lib = path.join(dir, 'fake-vault.cjs');
  const file = path.join(dir, 'fake-peers');
  fs.writeFileSync(lib, `exports.getKey = () => Buffer.alloc(32); exports.showFile = (f, k) => { if (f !== ${JSON.stringify(file)} || k.length !== 32) throw Error('wrong'); return require('fs').readFileSync(f, 'utf8'); };`);
  process.env.ARGUS_VAULT_LIB = lib; process.env.ARGUS_HUB_PEERS_FILE = file;
  try {
    fs.writeFileSync(file, `HUB_MCP_PROXY_KEY=${'a'.repeat(64)}\nHUB_ARGUS_SERVICE_KEY = ${hex}\n`);
    assert.equal((await peers.vaultServiceKey()).toString('hex'), hex);
    fs.writeFileSync(file, 'HUB_ARGUS_SERVICE_KEY=short\n');
    await assert.rejects(() => peers.vaultServiceKey(), peers.PeerKeyError);
    fs.writeFileSync(file, `HUB_MCP_PROXY_KEY=${'a'.repeat(64)}\n`);
    await assert.rejects(() => peers.vaultServiceKey(), error => error.message === 'Hub peer key unavailable', 'the proxy record is never used');
  } finally { delete process.env.ARGUS_VAULT_LIB; delete process.env.ARGUS_HUB_PEERS_FILE; }
});

// SP-A3: the daemon's vault read runs in a worker. These fixtures live in a disposable folder; the real vault and
// the owner's credentials are never read. A fixture library logs `start` and `end` around a busy wait, so a worker
// that was cancelled leaves `start` without `end`.
const workerThreads = require('node:worker_threads');
function countWorkers(t) {
  const Original = workerThreads.Worker;
  const counts = { created: 0, exited: 0 };
  workerThreads.Worker = class extends Original {
    constructor(...args) { super(...args); counts.created++; this.once('exit', () => { counts.exited++; }); }
  };
  t.after(() => { workerThreads.Worker = Original; });
  return counts;
}
function slowVault(t, ms, extra = '') {
  const hex = randomBytes(32).toString('hex');
  const home = fs.mkdtempSync(path.join(dir, 'slow-home-'));
  const lib = path.join(home, 'slow-vault.cjs');
  const file = path.join(home, 'slow-peers');
  const log = path.join(home, 'reads.log');
  fs.writeFileSync(file, `HUB_ARGUS_SERVICE_KEY=${hex}\n`);
  fs.writeFileSync(lib, `const fs = require('fs'); ${extra}
    exports.getKey = () => Buffer.alloc(32, 9);
    exports.showFile = (f) => { fs.appendFileSync(${JSON.stringify(log)}, 'start\\n'); const end = Date.now() + ${ms}; while (Date.now() < end);
      fs.appendFileSync(${JSON.stringify(log)}, 'end\\n'); return fs.readFileSync(f, 'utf8'); };`);
  process.env.ARGUS_VAULT_LIB = lib; process.env.ARGUS_HUB_PEERS_FILE = file;
  t.after(() => { delete process.env.ARGUS_VAULT_LIB; delete process.env.ARGUS_HUB_PEERS_FILE; });
  return { hex, lib, file, reads: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [] };
}

test('SP-A3: a slow vault key read does not block the event loop and stays inside the connect deadline', async t => {
  const vault = slowVault(t, 1500);
  const workers = countWorkers(t);
  const daemon = await fakeDaemon();
  const client = new HubServiceClient({ data: daemon.data, keys: peers.vaultServiceKey, callTimeoutMs: 400, connectTimeoutMs: 400 });
  let last = Date.now(), gap = 0;
  const probe = setInterval(() => { const now = Date.now(); gap = Math.max(gap, now - last); last = now; }, 20);
  const started = Date.now();
  let elapsed = 0;
  try { await assert.rejects(() => client.call('status', {}), HubUnavailable); elapsed = Date.now() - started; await delay(60); } finally { clearInterval(probe); }
  assert.ok(gap < 400, `the event loop stalled for ${gap} ms`);
  assert.ok(elapsed < 1200, `the connect deadline was overrun: ${elapsed} ms`);
  // The deadline cancels the read: the worker exits well before the 1.5 second read could finish.
  await until(() => workers.exited === 1, 1000);
  assert.equal(workers.created, 1);
  // A slow worker start may not reach the library inside the limit, so only `end` is ruled out.
  assert.ok(!vault.reads().includes('end'), 'the cancelled read did not run to its end');
  // A retry starts one more worker, which the deadline ends the same way.
  await assert.rejects(() => client.call('status', {}), HubUnavailable);
  await until(() => workers.exited === 2, 1000);
  assert.equal(workers.created, 2);
  await delay(1600);
  assert.ok(!vault.reads().includes('end'), 'no cancelled read ran to its end');
  assert.equal(daemon.authenticated, 0);
  client.close();
});

test('SP-A3: closing the client cancels a key read in progress', async t => {
  const vault = slowVault(t, 1500);
  const workers = countWorkers(t);
  const daemon = await fakeDaemon();
  const client = new HubServiceClient({ data: daemon.data, keys: peers.vaultServiceKey, connectTimeoutMs: 5000 });
  const call = client.call('status', {});
  await until(() => vault.reads().length === 1);
  const closed = Date.now();
  client.close();
  await assert.rejects(call, HubUnavailable);
  await until(() => workers.exited === 1, 1000);
  assert.ok(Date.now() - closed < 1000);
  await delay(1600);
  assert.deepEqual(vault.reads(), ['start']);
  assert.equal(daemon.authenticated, 0);
});

test('SP-A3: a slow read that finishes inside the deadline authenticates once, with one transferred key buffer', async t => {
  const vault = slowVault(t, 300);
  const workers = countWorkers(t);
  const key = await peers.vaultServiceKey();
  assert.equal(key.toString('hex'), vault.hex);
  assert.equal(key.buffer.byteLength, 32, 'the key owns its transferred buffer, no pooled or extra copy');
  key.fill(0);
  await until(() => workers.exited === 1, 1000);
  const daemon = await fakeDaemon({ key: Buffer.from(vault.hex, 'hex') });
  const client = new HubServiceClient({ data: daemon.data, keys: peers.vaultServiceKey, callTimeoutMs: 400, connectTimeoutMs: 2000 });
  await assert.rejects(() => client.call('status', {}), HubRefusal);
  assert.equal(daemon.authenticated, 1);
  client.close();
});

test('SP-A3: a cancelled read delivers no key, and the standalone limit ends a held worker', async t => {
  const vault = slowVault(t, 1500);
  const workers = countWorkers(t);
  const control = new AbortController();
  const cancelled = peers.vaultServiceKey(control.signal);
  await until(() => vault.reads().length === 1);
  control.abort();
  await assert.rejects(cancelled, error => error instanceof peers.PeerKeyError && error.message === 'Hub peer key unavailable');
  await assert.rejects(() => peers.vaultServiceKey(AbortSignal.abort()), peers.PeerKeyError);
  assert.equal(workers.created, 1, 'an aborted signal starts no worker');
  const started = Date.now();
  await assert.rejects(() => peers.readServiceKeyInWorker(vault.lib, vault.file, { limitMs: 300 }), peers.PeerKeyError);
  assert.ok(Date.now() - started < 1000);
  await until(() => workers.exited === 2, 1000);
  await delay(1600);
  assert.deepEqual(vault.reads(), ['start', 'start']);
});

test('SP-A3: a worker that exits early or a library that fails to load is refused at once', async t => {
  const workers = countWorkers(t);
  const home = fs.mkdtempSync(path.join(dir, 'early-home-'));
  const file = path.join(home, 'peers');
  fs.writeFileSync(file, `HUB_ARGUS_SERVICE_KEY=${'b'.repeat(64)}\n`);
  const exiting = path.join(home, 'exiting.cjs');
  fs.writeFileSync(exiting, `exports.getKey = () => Buffer.alloc(32); exports.showFile = () => process.exit(3);`);
  const broken = path.join(home, 'broken.cjs');
  fs.writeFileSync(broken, `throw Error('broken fixture library');`);
  for (const lib of [exiting, broken]) {
    const started = Date.now();
    await assert.rejects(() => peers.readServiceKeyInWorker(lib, file), error => error instanceof peers.PeerKeyError && error.message === 'Hub peer key unavailable');
    assert.ok(Date.now() - started < 2000, 'refused by the exit or error, not the 10 second limit');
  }
  await assert.rejects(() => peers.readServiceKeyInWorker(path.join(home, 'absent.cjs'), file), peers.PeerKeyError);
  await until(() => workers.exited === 2, 1000);
  assert.equal(workers.created, 2, 'an unresolvable library starts no worker');
});

test('SP-A3: a refused startup selection stays refused after the settings change, without a worker', async () => {
  const home = fs.mkdtempSync(path.join(dir, 'latch-home-'));
  const settings = path.join(home, 'settings.json');
  const marker = path.join(home, 'fixture-loaded');
  const fixture = path.join(home, 'fixture-vault.cjs');
  const peersFile = path.join(home, 'peers');
  fs.writeFileSync(peersFile, `HUB_ARGUS_SERVICE_KEY=${'c'.repeat(64)}\n`);
  fs.writeFileSync(fixture, `require('fs').writeFileSync(${JSON.stringify(marker)}, '');
    exports.getKey = () => Buffer.alloc(32); exports.showFile = f => require('fs').readFileSync(f, 'utf8');`);
  fs.writeFileSync(settings, JSON.stringify({ hubVaultLib: 'relative-vault.cjs' }));
  const script = `const path = require('node:path'); const fs = require('node:fs');
    const out = process.argv[1], settings = process.argv[2], fixture = process.argv[3];
    const threads = require('node:worker_threads'); const Original = threads.Worker; let created = 0;
    threads.Worker = class extends Original { constructor(...a) { super(...a); created++; } };
    const config = require(path.join(out, 'backend/config'));
    const pinned = config.selectHubVaultLib(config.readConfig());
    fs.writeFileSync(settings, JSON.stringify({ hubVaultLib: fixture }));
    require(path.join(out, 'backend/hubPeerKeys')).vaultServiceKey().then(
      () => process.stdout.write(JSON.stringify({ pinned, created, result: 'key' })),
      error => process.stdout.write(JSON.stringify({ pinned, created, result: error.message })));`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^ARGUS_(VAULT_LIB|HUB_PEERS_FILE|CONFIG)$/.test(name)));
  const child = require('node:child_process').spawn(process.execPath, ['-e', script, out, settings, fixture],
    { env: { ...env, ARGUS_CONFIG: settings, ARGUS_HUB_PEERS_FILE: peersFile }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', value => { stdout += value; });
  child.stderr.on('data', value => { stderr += value; });
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0, stderr);
  const reply = JSON.parse(stdout);
  assert.deepEqual(reply.pinned, { source: 'config' });
  assert.equal(reply.result, 'Hub peer key unavailable');
  assert.equal(reply.created, 0, 'no worker for a refused selection');
  assert.equal(fs.existsSync(marker), false, 'the library written after startup is never loaded');
  assert.ok((stderr.match(/shadow_effective/g) || []).length <= 1, stderr);
});

test('SP-A3: closing the client before the TCP connect completes starts no key read', async t => {
  const vault = slowVault(t, 0);
  const workers = countWorkers(t);
  const daemon = await fakeDaemon();
  const client = new HubServiceClient({ data: daemon.data, keys: peers.vaultServiceKey, connectTimeoutMs: 5000 });
  const call = client.call('status', {});
  client.close();
  await assert.rejects(call, HubUnavailable);
  await delay(300);
  assert.equal(workers.created, 0, 'no worker starts after the close');
  assert.deepEqual(vault.reads(), []);
  assert.deepEqual(daemon.received, [], 'not even a hello left the process');
  assert.equal(daemon.authenticated, 0);
});

test('the handshake wipes the service key after success, a refused server proof and an expired attempt', async () => {
  const key = randomBytes(32);
  const handed = [];
  const provide = () => { const copy = Buffer.from(key); handed.push(copy); return copy; };
  const wiped = index => handed[index].length === 32 && handed[index].every(byte => byte === 0);
  const daemon = await fakeDaemon({ key, handlers: { status: () => ({ ok: true, body: { n: 1 } }) } });
  const client = new HubServiceClient({ data: daemon.data, keys: async () => provide(), callTimeoutMs: 400, connectTimeoutMs: 800 });
  assert.deepEqual(await client.call('status', {}), { n: 1 });
  assert.ok(wiped(0), 'wiped after a successful handshake');
  assert.deepEqual(await client.call('status', {}), { n: 1 }, 'the derived session keys outlive the wipe');
  assert.equal(handed.length, 1);
  client.close();
  const impostor = await fakeDaemon({ key, serverKey: randomBytes(32) });
  await assert.rejects(() => new HubServiceClient({ data: impostor.data, keys: async () => provide(), connectTimeoutMs: 800 }).call('status', {}), HubUnavailable);
  assert.ok(wiped(1), 'wiped after a refused server proof');
  // Accepted, then refused: the provider hands the key over only after the connect limit passed.
  const slow = () => { const end = performance.now() + 400; while (performance.now() < end); return Promise.resolve(provide()); };
  await assert.rejects(() => new HubServiceClient({ data: daemon.data, keys: slow, connectTimeoutMs: 300 }).call('status', {}), HubUnavailable);
  assert.ok(wiped(2), 'wiped when the attempt expired after the key arrived');
  // Expired before the key arrived: the late key is wiped on arrival.
  await assert.rejects(() => new HubServiceClient({ data: daemon.data, keys: async () => { await delay(500); return provide(); }, connectTimeoutMs: 200 }).call('status', {}), HubUnavailable);
  await until(() => handed.length === 4, 2000);
  await delay(20);
  assert.ok(wiped(3), 'a key that arrives after the attempt ended is wiped');
});

test('SP-A3: a key reply that arrives after cancellation is wiped on arrival', async t => {
  slowVault(t, 0);
  const Original = workerThreads.Worker;
  const held = [];
  workerThreads.Worker = class extends Original {
    on(event, listener) {
      if (event !== 'message') return super.on(event, listener);
      return super.on(event, value => { held.push({ value, deliver: () => listener(value) }); });
    }
  };
  t.after(() => { workerThreads.Worker = Original; });
  const control = new AbortController();
  // The worker exits right after posting, so the read may settle by that exit before the abort.
  const read = peers.vaultServiceKey(control.signal).catch(error => error);
  await until(() => held.length === 1, 3000);
  control.abort();
  assert.ok(await read instanceof peers.PeerKeyError, 'no key is delivered');
  const reply = held[0].value;
  assert.ok(reply instanceof ArrayBuffer && reply.byteLength === 32);
  assert.ok(new Uint8Array(reply).some(byte => byte !== 0), 'the held reply carries the key');
  held[0].deliver();
  assert.ok(new Uint8Array(reply).every(byte => byte === 0), 'the late reply is wiped');
});

test('SP-A3: the worker sees the sealing variable under the case the daemon thread sees', { skip: process.platform !== 'win32' }, async () => {
  const home = fs.mkdtempSync(path.join(dir, 'env-home-'));
  const hex = randomBytes(32).toString('hex');
  const file = path.join(home, 'peers');
  fs.writeFileSync(file, `HUB_ARGUS_SERVICE_KEY=${hex}\n`);
  const lib = path.join(home, 'env-vault.cjs');
  fs.writeFileSync(lib, `exports.getKey = () => { if (process.env.SPA3_SEAL !== 'yes') throw Error('no sealing variable'); return Buffer.alloc(32); };
    exports.showFile = f => require('fs').readFileSync(f, 'utf8');`);
  const script = `const path = require('node:path'); const peers = require(path.join(process.argv[1], 'backend/hubPeerKeys'));
    const thread = process.env.SPA3_SEAL;
    peers.readServiceKeyInWorker(process.argv[2], process.argv[3]).then(
      key => process.stdout.write(JSON.stringify({ thread, key: key.toString('hex') })),
      () => process.stdout.write(JSON.stringify({ thread, key: 'refused' })));`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'SPA3_SEAL'));
  const child = require('node:child_process').spawn(process.execPath, ['-e', script, out, lib, file],
    { env: { ...env, spa3_seal: 'yes' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', value => { stdout += value; });
  child.stderr.on('data', value => { stderr += value; });
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0, stderr);
  assert.deepEqual(JSON.parse(stdout), { thread: 'yes', key: hex });
});

test('conformance: Argus and the Hub source compute identical MACs and digests', async (t) => {
  const hubWire = 'D:/_Projects/_tools/workday-hub/src/hub-wire.ts';
  if (!fs.existsSync(hubWire)) return t.skip('the Hub tree is not present');
  const script = `import('file:///${hubWire}').then(h => { const key = Buffer.alloc(32, 7);
    const ctx = { role: 'argus-service', endpoint: 'orchestration', scope: 'none', surface: 'service', instance: 'i-1', protocol: 1, cn: 'cn', sn: 'sn' };
    const keys = h.sessionKeys(key, ctx);
    process.stdout.write(JSON.stringify({ server: h.serverMac(key, ctx), client: h.clientMac(key, ctx), ready: h.readyMac(key, ctx),
      req: h.sealRequest(keys, 'i-1', 3, 'id-1', 'm', { b: [1, { z: 1, a: undefined }], a: 'x' }).mac,
      rep: h.sealReply(keys, 'i-1', 3, 'id-1', 'm', true, { v: 1 }).mac, evt: h.sealEvent(keys, 'i-1', 2, 'n', { v: 1 }).mac,
      digest: h.digest({ b: 1, a: [2, 3] }) })) })`;
  const { execFileSync } = require('node:child_process');
  const hub = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--experimental-strip-types', '-e', script], { encoding: 'utf8' }));
  const key = Buffer.alloc(32, 7);
  const ctx = { role: 'argus-service', endpoint: 'orchestration', scope: 'none', surface: 'service', instance: 'i-1', protocol: 1, cn: 'cn', sn: 'sn' };
  const keys = wire.sessionKeys(key, ctx);
  assert.deepEqual({ server: wire.serverMac(key, ctx), client: wire.clientMac(key, ctx), ready: wire.readyMac(key, ctx),
    req: wire.sealRequest(keys, 'i-1', 3, 'id-1', 'm', { b: [1, { z: 1, a: undefined }], a: 'x' }).mac,
    rep: wire.sealReply(keys, 'i-1', 3, 'id-1', 'm', true, { v: 1 }).mac, evt: wire.sealEvent(keys, 'i-1', 2, 'n', { v: 1 }).mac,
    digest: wire.digest({ b: 1, a: [2, 3] }) }, hub);
});
