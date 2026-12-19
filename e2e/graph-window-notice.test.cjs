const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { createServer, request } = require('node:http');
const { once } = require('node:events');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const os = require('node:os');

const argus = join(resolve(process.env.ARGUS_TEST_OUT || join(__dirname, '../out')), 'backend');
const hub = process.env.HUB_S3A_BUILD_DIR;
const owner = { quote: 'Approve the fixture graph replacement window.', quoteDate: '2026-12-19' };
const { AgentGraph } = require(join(argus, 'agentGraph'));
const { AgentDelivery } = require(join(argus, 'agentDelivery'));
const { acquireGraphRuntimeLease } = require(join(argus, 'graphRuntimeLease'));
const { bindDetachedOwner, detachedReceipts } = require(join(argus, 'detachedOwner'));
const { createSessionState } = require(join(argus, 'sessionState'));
const { createSuperNotify } = require(join(argus, 'superNotify'));
const { Ledger } = hub ? require(join(hub, 'ledger.js')) : {};
const { hubDatabasePath } = hub ? require(join(hub, 'hub-path.js')) : {};
const { pushSuperBatch } = hub ? require(join(hub, 'super-push.js')) : {};
const company = 'Sonar';


const closeServer = server => new Promise(resolve => server.close(resolve));
function post(discovery, body, deadline) {
  const { nonce, port } = JSON.parse(readFileSync(discovery, 'utf8'));
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/hub/super-notify', method: 'POST', agent: false,
      headers: { 'x-argus-nonce': nonce, ...(deadline !== undefined && { 'x-argus-receipt-deadline': String(deadline) }) },
    }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
    req.once('error', reject);
    req.end(body);
  });
}
const get = (file, sql, ...args) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).get(...args); } finally { db.close(); }
};

async function receiver(graphPath, discovery, dispatch, { id, drop202, onDrop, port, sealed }) {
  const root = resolve(graphPath, '..');
  const lease = acquireGraphRuntimeLease(graphPath, sealed, sealed);
  const owner = sealed ? bindDetachedOwner(lease) : null;
  if (sealed) assert.ok(detachedReceipts(graphPath));
  const graph = new AgentGraph(graphPath);
  const existing = graph.superTargets().get(company);
  if (existing) assert.equal(existing.id, id);
  else {
    graph.putNodes([{ id, company, role: 'coordinator', providerId: 'codex', workspace: root,
      title: 'Review coordinator', goal: 'inventory', createdAt: 1, updatedAt: 1 }]);
    graph.registerSuper(company, id, 'codex', root);
  }
  const state = createSessionState(root);
  state.sessionId = id;
  state.selection.providerId = 'codex';
  state.cliDone = true;
  const delivery = new AgentDelivery(graph, {
    states: () => [state],
    acquire: () => ({ state, release: () => true }),
    send: async (_state, input, admission) => {
      assert.ok(admission.valid());
      admission.admitted();
      dispatch.push({ sessionId: _state.sessionId, text: input.text });
    },
  }, {}, true);
  const nonce = 'disposable-graph-notification-fixture';
  const receive = createSuperNotify(nonce, () => delivery);
  const server = createServer((req, res) => {
    if (typeof drop202 === 'function' ? drop202() : drop202) {
      const end = res.end.bind(res);
      res.end = (...args) => {
        if (res.statusCode === 202) { onDrop?.(); req.socket.destroy(); return res; }
        return end(...args);
      };
    }
    return receive(req, res);
  });
  server.listen(port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  const actualPort = server.address().port;
  assert.ok(![3017,3817,44852].includes(actualPort)); // leak-check: allow (refuse reserved live ports)
  writeFileSync(discovery, JSON.stringify({ nonce, port: actualPort }));
  return { graph, delivery, actualPort, async close() {
    await closeServer(server);
    delivery.dispose();
    if (typeof owner === 'function') owner(); else owner?.release();
    lease.close();
  } };
}

test('a lost Hub 202 blocks both graph move directions until the original receiver settles the batch', { skip: !hub }, async t => {
  const home = mkdtempSync(join(os.tmpdir(), 'graph-notification-'));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: home });
  const graph = join(home, 'agent-graph.sqlite');
  const discovery = join(home, 'daemon.json');
  const data = join(home, 'hub');
  mkdirSync(data);
  const ledgerPath = hubDatabasePath(data);
  let ledger = new Ledger(ledgerPath, false, { create: true });
  let current;
  let clock = Date.now();
  let drop = true;
  const writes = [];
  const source = { company, source: 'github', key: 'fixture', interval: 1000, timeout: 1000 };
  const push = () => pushSuperBatch(ledger.superDelivery, company, new AbortController().signal, { discovery, clock: () => clock });
  const window = action => ledger.orchestration.graphWindow(action, 'scub111g', owner, clock);
  function move(from, to) {
    for (const name of readdirSync(from).filter(name => /^agent-graph\.sqlite($|[.-])/.test(name))) {
      renameSync(join(from, name), join(to, name));
    }
  }
  try {
    current = await receiver(graph, discovery, writes, { id: 'codex:former-supervisor', drop202: () => drop });
    const firstStore = current.graph.snapshot().storeId;
    const original = join(home, 'original');
    const replacement = join(home, 'replacement');
    mkdirSync(original);
    mkdirSync(replacement);
    for (const direction of ['cutover', 'rollback']) {
      drop = true;
      const now = new Date(clock).toISOString();
      const item = { item: direction, container: 'harbor', summary: 'Review requested',
        link: 'https://github.com/example-org/harbor/pull/11', created: now, attention: 'mention' };
      ledger.success(source, { events: [item] }, now, now);
      const previous = writes.length;
      await push();
      await current.delivery.flush();
      assert.equal(writes.length, previous + 1);
      assert.equal(get(graph, 'SELECT count(*) AS n FROM super_pending').n, 0);
      const blocked = window('pause');
      assert.equal(blocked.clear, false);
      assert.equal(blocked.paused, false);
      assert.deepEqual(blocked.inFlight.map(row => row.company), [company]);
      clock = ledger.superDelivery.health(clock).find(row => row.company === company).retryAt;
      drop = false;
      await push();
      await current.delivery.flush();
      assert.equal(writes.length, previous + 1);
      assert.equal(window('pause').paused, true);
      ledger.close();
      ledger = new Ledger(ledgerPath);
      assert.equal(window('status').clear, true);
      assert.equal(window('status').paused, true);
      clock += 60_001;
      const heldAt = new Date(clock).toISOString();
      ledger.success({ ...source, company: 'scub111g' }, {
        events: [{ ...item, item: 'window-' + direction, created: heldAt }],
      }, heldAt, heldAt);
      assert.ok(ledger.superDelivery.health(clock).find(row => row.company === 'scub111g').pending);
      assert.equal(ledger.superDelivery.claim('scub111g', clock), undefined);
      await current.close();
      current = undefined;
      move(home, direction === 'cutover' ? original : replacement);
      if (direction === 'rollback') move(original, home);
      current = await receiver(graph, discovery, writes, {
        id: direction === 'cutover' ? 'codex:fresh-supervisor' : 'codex:former-supervisor',
        sealed: direction === 'cutover',
        drop202: () => drop,
      });
      assert.equal(current.graph.snapshot().storeId === firstStore, direction === 'rollback');
      assert.equal(window('resume').paused, false);
      await push();
      await current.delivery.flush();
      assert.equal(writes.length, previous + 1);
    }
    assert.equal(writes.length, 2);
  } finally {
    await current?.close();
    ledger.close();
    os.userInfo = originalUserInfo;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
    catch (error) {
      if (!['EPERM', 'EBUSY'].includes(error.code)) throw error;
      t.diagnostic('Windows retained the closed disposable notification fixture: ' + home);
    }
  }
});

test('clock rollback during receiver admission cannot replay on forward skew or clear a restarted Hub hold', { skip: !hub }, async t => {
  const home = mkdtempSync(join(os.tmpdir(), 'graph-clock-'));
  const userInfo = os.userInfo, realNow = Date.now;
  os.userInfo = () => ({ homedir: home });
  const first = realNow();
  let hubClock = first, receiverClock = first;
  Date.now = () => receiverClock;
  const graph = join(home, 'agent-graph.sqlite'), discovery = join(home, 'daemon.json');
  const data = join(home, 'hub');
  mkdirSync(data);
  const file = hubDatabasePath(data);
  let ledger = new Ledger(file, false, { create: true });
  let current;
  const writes = [];
  let drop = true;
  t.after(async () => {
    await current?.close();
    ledger.close();
    Date.now = realNow;
    os.userInfo = userInfo;
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const created = new Date(first).toISOString();
  ledger.success({ company, source: 'github', key: 'fixture', interval: 1000, timeout: 1000 }, {
    events: [{ item: 'clock-step', container: 'harbor', summary: 'Inventory review requested',
      link: 'https://github.com/example-org/harbor/pull/11', created, attention: 'mention' }],
  }, created, created);
  const push = () => pushSuperBatch(ledger.superDelivery, company, new AbortController().signal, { discovery, clock: () => hubClock });
  const status = () => ledger.orchestration.graphWindow('status', 'scub111g', owner, hubClock);
  current = await receiver(graph, discovery, writes, { id: 'codex:original-supervisor', drop202: () => drop,
    onDrop: () => { receiverClock = first - 10_000; } });
  await push();
  await current.delivery.flush();
  assert.equal(writes.length, 1);
  const batchId = status().inFlight[0].batchId;
  const { body } = get(file, 'SELECT body FROM super_delivery WHERE batch_id=?', batchId);
  // The receiver moves forward past its old local expiry while Hub is still inside its retry horizon.
  hubClock = first + 6 * 24 * 60 * 60_000;
  receiverClock = first + 7 * 24 * 60 * 60_000 - 10_000;
  drop = false;
  await push();
  await current.delivery.flush();
  assert.equal(writes.length, 1);
  assert.equal(status().inFlight[0].ownerHold, true);
  ledger.close();
  ledger = new Ledger(file);
  hubClock = first + 2 * 24 * 60 * 60_000;
  receiverClock = hubClock;
  await push();
  assert.equal(status().inFlight[0].ownerHold, true);
  const delayed = await post(discovery, body, first + (7 * 24 - 1) * 60 * 60_000);
  assert.equal(delayed, 409);
  assert.equal(writes.length, 1);
});

test('the exact publisher deadline holds a lost-202 batch before Argus receipt expiry', { skip: !hub }, async t => {
  const home = mkdtempSync(join(os.tmpdir(), 'graph-expiry-'));
  const userInfo = os.userInfo, realNow = Date.now;
  os.userInfo = () => ({ homedir: home });
  let clock = realNow();
  Date.now = () => clock;
  const proof = clock + (7 * 24 - 1) * 60 * 60_000;
  const graph = join(home, 'agent-graph.sqlite');
  const discovery = join(home, 'daemon.json');
  const data = join(home, 'hub');
  mkdirSync(data);
  const ledger = new Ledger(hubDatabasePath(data), false, { create: true });
  t.after(() => {
    Date.now = realNow;
    os.userInfo = userInfo;
    ledger.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const writes = [];
  let drop = true;
  const current = await receiver(graph, discovery, writes, { id: 'codex:original-supervisor', drop202: () => drop });
  try {
    const created = new Date(clock).toISOString();
    ledger.success({ company, source: 'github', key: 'fixture', interval: 1000, timeout: 1000 }, {
      events: [{ item: 'expired-receipt', container: 'harbor', summary: 'Review requested',
        link: 'https://github.com/example-org/harbor/pull/11', created, attention: 'mention' }],
    }, created, created);
    const push = () => pushSuperBatch(ledger.superDelivery, company, new AbortController().signal, { discovery, clock: () => clock });
    await push();
    await current.delivery.flush();
    assert.equal(writes.length, 1);
    clock = proof - 1;
    drop = false;
    const before = ledger.orchestration.graphWindow('status', 'scub111g', owner, clock);
    clock = proof;
    await push();
    await current.delivery.flush();
    assert.equal(writes.length, 1);
    assert.equal(before.inFlight[0].ownerHold, false);
    const held = ledger.orchestration.graphWindow('pause', 'scub111g', owner, clock);
    assert.equal(held.paused, false);
    assert.equal(held.inFlight[0].ownerHold, true);
    const batch = get(hubDatabasePath(data), 'SELECT batch_id AS id,body FROM super_delivery WHERE company=?', company);
    const receipt = () => get(graph, 'SELECT expiresAt FROM super_receipts WHERE company=? AND kind=? AND id=?', company, 'batch', batch.id);
    assert.ok(receipt().expiresAt > proof);
    assert.equal(await post(discovery, batch.body, proof), 409);

    // An unrelated intake can prune the original receipt while the publisher is offline.
    clock = receipt().expiresAt + 1_000;
    assert.equal(await post(discovery, JSON.stringify({ ...JSON.parse(batch.body), company: 'scub111g' })), 404);
    assert.equal(receipt(), undefined);
    clock = proof - 1;
    assert.equal(await post(discovery, batch.body, proof), 409);
    await push();
    assert.equal(ledger.orchestration.graphWindow('status', 'scub111g', owner, clock).inFlight[0].ownerHold, true);
    await current.delivery.flush();
    assert.equal(writes.length, 1);
  } finally { await current.close(); }
});

