// Hub client skeleton for the `argus-service` role, against a fake daemon that speaks the Hub's wire contract with
// EPHEMERAL keys only. No real credentials file, daemon or Argus process is touched. A conformance test compares the
// wire formulas with the Hub's own source when that tree is present (read-only).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { randomBytes, randomUUID } = require('node:crypto');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-argus-client-'));
const wire = require(path.join(out, 'backend/hubWire'));
const { HubServiceClient, HubOutcomeUnknown, HubRefusal, readDiscovery, serviceHub } = require(path.join(out, 'backend/hubService'));
const { HubUnavailable } = require(path.join(out, 'backend/hubInterlock'));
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
        wire.sendLine(socket, { t: 'server', instance: state.instance, sn: context.sn, protocol: context.protocol, mac: wire.serverMac(state.serverKey ?? state.key, context) });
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
        if (state.behavior.swallow === message.method) return;
        const handler = state.handlers[message.method];
        const result = handler ? handler(message.args) : { ok: false, body: { code: 'unknown_method', message: 'Unknown method' } };
        const instanceOut = state.behavior.replyInstance ?? state.instance;
        const sealKeys = state.behavior.replyKey ? wire.sessionKeys(state.behavior.replyKey, context) : keys;
        const seqOut = state.behavior.replySeq ?? message.seq;
        wire.sendLine(socket, wire.sealReply(sealKeys, instanceOut, seqOut, message.id, message.method, result.ok, result.body));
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
const clientFor = (daemon, extra = {}) => new HubServiceClient({ data: daemon.data, keys: async () => daemon.key, callTimeoutMs: 400, connectTimeoutMs: 800, ...extra });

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
  const client = new HubServiceClient({ data: daemon.data, keys: async () => { reads++; return current; }, callTimeoutMs: 400, connectTimeoutMs: 800 });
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
