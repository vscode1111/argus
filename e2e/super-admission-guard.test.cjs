const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const http = require('node:http');

test('two-server regression uses maintained fixtures', () => {
  const source = fs.readFileSync(__filename, 'utf8');
  assert.equal(source.includes(['!notes', 'tasks', 'super-notify', '.temp'].join('/')), false);
});

test('two-server regression runs in a clean source export', { timeout: 30000 }, t => {
  const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'admission-export-'));
  t.after(() => {
    const link = path.join(dir, 'node_modules');
    if (fs.existsSync(link)) fs.unlinkSync(link);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  fs.cpSync(path.resolve(__dirname, '../src'), path.join(dir, 'src'), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../tsconfig.json'), path.join(dir, 'tsconfig.json'));
  fs.mkdirSync(path.join(dir, 'e2e/fixtures'), { recursive: true });
  fs.copyFileSync(__filename, path.join(dir, 'e2e/super-admission-guard.test.cjs'));
  for (const name of ['delivery-provider.cjs', 'delivery-spawn.cjs', 'super-admission-two-server.cjs'])
    fs.copyFileSync(path.join(__dirname, 'fixtures', name), path.join(dir, 'e2e/fixtures', name));
  fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(dir, 'node_modules'), 'junction');
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; delete env.ARGUS_ADMISSION_NEGATIVE;
  const run = cp.spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-name-pattern=^two servers keep', 'e2e/super-admission-guard.test.cjs'], { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 25000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /two servers keep a notice pending/);
});

test('refusing authorities return a durable queued receipt without claiming', { timeout: 20000 }, async t => {
  const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'receipt-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const out = path.join(dir, 'out');
  const compiled = cp.spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  if (process.env.ARGUS_RECEIPT_NEGATIVE === '1') {
    const target = path.join(out, 'backend/agentDelivery.js'), original = fs.readFileSync(target, 'utf8');
    const changed = original.replace('return { sessionId: node.id, queued: true };', 'return { sessionId: node.id, queued: this.busy.size >= this.limits.concurrent || !this.readySuper(node, this.deps.states()) };');
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph'));
  const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery'));
  const { createSuperNotify } = require(path.join(out, 'backend/superNotify'));
  const { createSessionState } = require(path.join(out, 'backend/sessionState'));
  const { SuperOwnership } = require(path.join(out, 'backend/superOwnership'));
  for (const kind of ['refused', 'invalid', 'throws', 'wrong-session', 'inactive', 'stale']) await t.test(kind, async () => {
    const file = path.join(dir, kind + '.sqlite'), graph = new AgentGraph(file), id = 'codex:inventory-session';
    graph.putNodes([{ id, company: 'inventory', role: 'coordinator', providerId: 'codex', workspace: dir, title: 'Inventory', goal: 'stock', createdAt: 1, updatedAt: 1 }]);
    graph.registerSuper('inventory', id, 'codex', dir);
    new SuperOwnership(file);
    const state = createSessionState(dir); state.sessionId = id; state.selection.providerId = 'codex'; state.cliDone = true;
    let writes = 0, calls = 0;
    const superAdmission = { acquire: () => { calls++; if (kind === 'throws') throw Error('unavailable');
      return kind === 'refused' ? undefined : { owner: { sessionId: kind === 'wrong-session' ? 'codex:other-session' : id,
        generation: 'generation', owner: 'host', active: kind !== 'inactive' }, valid: () => kind !== 'invalid' }; } };
    const delivery = new AgentDelivery(graph, { states: () => [state], superAdmission, acquire: () => ({ state, release: () => true }),
      send: async (_state, _input, admission) => { if (admission.valid()) { admission.admitted(); writes++; } } }, {}, true);
    const accept = delivery.acceptSuper.bind(delivery);
    delivery.acceptSuper = (...args) => { const before = calls, result = accept(...args); assert.equal(calls, before, 'receipt must not acquire ownership'); return result; };
    const server = http.createServer(createSuperNotify('fixture-nonce', () => delivery));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const request = { company: 'inventory', batchId: 'batch', items: [{ id: 'item', kind: 'mention', source: 'tracker', summary: 'Inventory ready', link: 'https://example.test/inventory', created: '2026-01-02T12:00:00.000Z' }] };
    const post = () => fetch(`http://127.0.0.1:${server.address().port}/hub/super-notify`, { method: 'POST', headers: { 'x-argus-nonce': 'fixture-nonce' }, body: JSON.stringify(request) });
    try {
      const response = await post(), receipt = await response.json();
      assert.equal(response.status, 202);
      assert.equal(receipt.queued, true, kind);
      await delivery.flush(); await delivery.flush();
      assert.equal(writes, 0);
      const db = new DatabaseSync(file, { readOnly: true });
      assert.equal(db.prepare('SELECT count(*) AS n FROM super_pending').get().n, 1);
      assert.equal(db.prepare('SELECT count(*) AS n FROM super_cooldowns').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM super_receipts WHERE pendingId IS NOT NULL AND expiresAt IS NULL').get().n, 2);
      db.close();
      const replay = await post(); assert.equal(replay.status, 202); assert.deepEqual(await replay.json(), receipt);
      assert.ok(calls > 0);
    } finally { delivery.dispose(); await new Promise(resolve => server.close(resolve)); }
  });
});

test('two servers keep a notice pending when writer ownership is unknown', { timeout: 30000 }, t => {
  const base = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'admission-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const retained = path.resolve(__dirname, 'fixtures');
  fs.mkdirSync(path.join(dir, 'e2e/fixtures'), { recursive: true });
  for (const name of ['delivery-provider.cjs', 'delivery-spawn.cjs']) fs.copyFileSync(path.join(retained, name), path.join(dir, 'e2e/fixtures', name));
  fs.copyFileSync(path.join(retained, 'super-admission-two-server.cjs'), path.join(dir, 'e2e/admission-recheck.test.cjs'));
  const compiled = cp.spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', path.join(dir, 'out')], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  if (process.env.ARGUS_ADMISSION_NEGATIVE === '1') {
    const deliveryFile = path.join(dir, 'out/backend/agentDelivery.js');
    let delivery = fs.readFileSync(deliveryFile, 'utf8');
    const old = 'if (!this.deps.superAdmission || !node || !this.readyParent(node.id, states))';
    assert.ok(delivery.includes(old));
    delivery = delivery.replace(old, 'if (!node || !this.readyParent(node.id, states))');
    const acquisition = 'const admission = this.deps.superAdmission?.acquire(node);';
    assert.ok(delivery.includes(acquisition));
    delivery = delivery.replace(acquisition, "const admission = { owner: { sessionId: node.id, active: true, generation: 'test', owner: 'test' }, valid: () => true };");
    fs.writeFileSync(deliveryFile, delivery);
    const inboxFile = path.join(dir, 'out/backend/superInbox.js');
    let inbox = fs.readFileSync(inboxFile, 'utf8');
    assert.ok(inbox.includes("if (!db.prepare('SELECT 1 FROM super_session_ownership"));
    inbox = inbox.replace("if (!db.prepare('SELECT 1 FROM super_session_ownership", "if (false && !db.prepare('SELECT 1 FROM super_session_ownership");
    fs.writeFileSync(inboxFile, inbox);
  }
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const run = cp.spawnSync(process.execPath, ['--test', '--test-force-exit', 'e2e/admission-recheck.test.cjs'], { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (process.env.ARGUS_ADMISSION_NEGATIVE === '1') process.stdout.write(run.stdout + run.stderr);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('verified job handover fences a stale generation at the durable claim', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'handover-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const out = path.join(dir, 'out');
  const compiled = cp.spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  if (process.env.ARGUS_HANDOVER_NEGATIVE === '1') {
    const target = path.join(out, 'backend/superInbox.js');
    const original = fs.readFileSync(target, 'utf8');
    const changed = original.replace("if (!db.prepare('SELECT 1 FROM super_session_ownership", "if (false && !db.prepare('SELECT 1 FROM super_session_ownership");
    assert.notEqual(changed, original);
    fs.writeFileSync(target, changed);
  }
  const helper = path.join(dir, 'supervisor.exe');
  const built = cp.spawnSync('gcc', ['-O2', '-municode', path.resolve(__dirname, '../src/backend/native/argus-supervisor.c'), '-o', helper], { encoding: 'utf8', windowsHide: true });
  assert.equal(built.status, 0, built.stderr);
  const file = path.join(dir, 'graph.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE graph_super_registration (company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE)');
  db.prepare('INSERT INTO graph_super_registration VALUES (?, ?)').run('inventory', 'codex:inventory-session');
  db.close();
  const { SuperOwnership } = require(path.join(out, 'backend/superOwnership.js'));
  const { SupervisorEvidence } = require(path.join(out, 'backend/supervisorEvidence.js'));
  const { SuperInbox } = require(path.join(out, 'backend/superInbox.js'));
  const initial = new SuperOwnership(file, (_id, previous) => !previous);
  const first = initial.acquire('inventory', 'codex:inventory-session', 'host-one');
  assert.ok(first);
  const group = new SupervisorEvidence(first);
  const child = group.spawn(helper, process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  child.stdout.resume(); child.stderr.resume(); group.seal();
  const successor = new SuperOwnership(file, (id, previous) => group.verify(id, previous));
  assert.equal(successor.acquire('inventory', first.sessionId, 'host-two'), undefined);
  await once(child, 'close');
  assert.equal(group.verify(first.sessionId, first), true);
  const second = successor.acquire('inventory', first.sessionId, 'host-two');
  assert.ok(second);
  const inbox = new SuperInbox(file, () => 0);
  assert.equal(inbox.tryOwnDispatch(), true);
  t.after(() => inbox.releaseDispatch());
  const accepted = inbox.accept({ company: 'inventory', batchId: 'batch', items: [{ id: 'item' }] }, () => ({ sessionId: first.sessionId, queued: true }), () => 'notice');
  assert.ok(accepted.added);
  assert.equal(inbox.admit(accepted.added, () => true, first), false);
  assert.equal(inbox.pending().length, 1);
  assert.equal(inbox.admit(accepted.added, () => true, second), true);
  assert.equal(inbox.pending().length, 0);
  inbox.releaseDispatch();
  const { AgentGraph } = require(path.join(out, 'backend/agentGraph.js'));
  const { AgentDelivery } = require(path.join(out, 'backend/agentDelivery.js'));
  const { createSessionState } = require(path.join(out, 'backend/sessionState.js'));
  const graph = new AgentGraph(file);
  graph.putNodes([{ id: second.sessionId, company: 'inventory', role: 'coordinator', providerId: 'codex', workspace: dir,
    title: 'Inventory coordinator', goal: 'inventory', createdAt: 1, updatedAt: 1 }]);
  graph.registerSuper('inventory', second.sessionId, 'codex', dir);
  const state = createSessionState(dir); state.sessionId = second.sessionId; state.selection.providerId = 'codex'; state.cliDone = true;
  const writes = [];
  // Synthetic authority models a participating host; production supplies no authority yet.
  const delivery = new AgentDelivery(graph, { states: () => [state], superAdmission: { acquire: () => ({ owner: second, valid: () => true }) },
    acquire: () => ({ state, release: () => true }),
    send: async (_state, input, admission) => { if (!admission.valid()) return; admission.admitted(); writes.push(input.text); } }, {}, true);
  t.after(() => delivery.dispose());
  const queued = delivery.acceptSuper({ company: 'inventory', batchId: 'batch-two', items: [{ id: 'item-two' }] }, () => 'notice-two');
  assert.ok(queued.receipt);
  await delivery.flush(); await delivery.flush();
  assert.deepEqual(writes, ['notice-two']);
  delivery.dispose();
});
