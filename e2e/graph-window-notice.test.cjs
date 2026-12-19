const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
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
const get = (file, sql, ...args) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).get(...args); } finally { db.close(); }
};

async function receiver(graphPath, discovery, dispatch, { id, drop202, port, sealed }) {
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
        if (res.statusCode === 202) { req.socket.destroy(); return res; }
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

