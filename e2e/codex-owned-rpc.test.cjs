const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

test('owned Codex RPC binds its actual supervisor launch to one reservation', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'owned-rpc-'));
  const prior = { config: process.env.ARGUS_CONFIG, helper: process.env.ARGUS_CODEX_SUPERVISOR };
  t.after(() => {
    for (const [key, value] of Object.entries({ ARGUS_CONFIG: prior.config, ARGUS_CODEX_SUPERVISOR: prior.helper })) value === undefined ? delete process.env[key] : process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const out = path.join(dir, 'out');
  const compiled = spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  if (process.env.ARGUS_OWNED_RPC_NEGATIVE === '1') {
    const target = path.join(out, 'backend/providers/rpc.js');
    const original = fs.readFileSync(target, 'utf8');
    const changed = original.replaceAll('this.checkOwnership();', '');
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  const helper = path.join(dir, 'supervisor with spaces.exe');
  const built = spawnSync('gcc', ['-O2', '-municode', path.resolve(__dirname, '../src/backend/native/argus-supervisor.c'), '-o', helper], { encoding: 'utf8', windowsHide: true });
  assert.equal(built.status, 0, built.stderr);
  process.env.ARGUS_CONFIG = path.join(dir, 'config.json'); fs.writeFileSync(process.env.ARGUS_CONFIG, '{}');
  process.env.ARGUS_CODEX_SUPERVISOR = helper;
  const file = path.join(dir, 'graph.sqlite'), db = new DatabaseSync(file);
  db.exec('CREATE TABLE graph_super_registration (company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE)');
  db.prepare('INSERT INTO graph_super_registration VALUES (?, ?)').run('inventory', 'codex:inventory-session');
  const { SuperOwnership } = require(path.join(out, 'backend/superOwnership.js'));
  const { SupervisorEvidence } = require(path.join(out, 'backend/supervisorEvidence.js'));
  const { AppServerRpc } = require(path.join(out, 'backend/providers/rpc.js'));
  const firstStore = new SuperOwnership(file, (_id, previous) => !previous);
  const owner = firstStore.acquire('inventory', 'codex:inventory-session', 'host-one');
  assert.ok(owner);
  const evidence = new SupervisorEvidence(owner);
  const agent = { sessionId: owner.sessionId };
  const binding = { owner, evidence, store: firstStore };
  const fixture = path.resolve(__dirname, 'fixtures/supervised-rpc.cjs');
  const ordinary = new AppServerRpc(process.execPath, [fixture]);
  await ordinary.start();
  assert.ok(await ordinary.request('probe'));
  ordinary.dispose();
  const stale = { ...owner, generation: 'stale-generation' };
  const refused = new AppServerRpc(process.execPath, [fixture], agent, { owner: stale, evidence: new SupervisorEvidence(stale), store: firstStore });
  try {
    await assert.rejects(refused.start(), /ownership unavailable/);
    assert.equal(refused.pid, undefined);
  } finally { refused.dispose(); }
  delete process.env.ARGUS_CODEX_SUPERVISOR;
  const noHelper = new AppServerRpc(process.execPath, [fixture], agent, binding);
  await assert.rejects(noHelper.start(), /requires a Windows supervisor/);
  assert.equal(noHelper.pid, undefined);
  process.env.ARGUS_CODEX_SUPERVISOR = helper;
  const rpc = new AppServerRpc(process.execPath, [fixture], agent, binding);
  let retryRpc;
  try {
    await rpc.start();
    assert.equal(rpc.proc.spawnfile.toLowerCase(), helper.toLowerCase());
    assert.ok(await rpc.request('probe'));
    retryRpc = new AppServerRpc(process.execPath, [fixture], agent, binding);
    await retryRpc.start();
    assert.ok(await retryRpc.request('probe'));
    evidence.seal();
    const successor = new SuperOwnership(file, (id, previous) => evidence.verify(id, previous));
    assert.equal(successor.acquire('inventory', owner.sessionId, 'host-two'), undefined);
    db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run('stale-generation', owner.sessionId);
    await assert.rejects(rpc.request('probe'), /ownership unavailable/);
    db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run(owner.generation, owner.sessionId);
    const closed = once(rpc.proc, 'close'); rpc.proc.stdin.end(); await closed;
    assert.equal(evidence.provesProcessEnd(rpc.proc), true);
    assert.equal(evidence.provesProcessEnd(retryRpc.proc), false);
    assert.equal(evidence.verify(owner.sessionId, owner), false, 'second launch still owns a writer');
    const retryClosed = once(retryRpc.proc, 'close'); retryRpc.proc.stdin.end(); await retryClosed;
    assert.equal(evidence.verify(owner.sessionId, owner), true);
    const next = successor.acquire('inventory', owner.sessionId, 'host-two');
    assert.ok(next);
    const nextEvidence = new SupervisorEvidence(next);
    const nextRpc = new AppServerRpc(process.execPath, [fixture], agent, { owner: next, evidence: nextEvidence, store: successor });
    await nextRpc.start();
    const closedAfterDispose = once(nextRpc.proc, 'close');
    nextEvidence.seal(); nextRpc.dispose(); await closedAfterDispose;
    assert.equal(nextEvidence.provesProcessEnd(nextRpc.proc), false);
    assert.equal(nextEvidence.verify(next.sessionId, next), false);
    assert.equal(successor.isActive(next), true, 'forced disposal cannot release without job-empty evidence');
  } finally { rpc.dispose(); retryRpc?.dispose(); db.close(); }
});
