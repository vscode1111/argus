const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

test('supervisor evidence binds all launches to the exact owner generation', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const root = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'evidence-binding-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const out = path.join(dir, 'out');
  const compile = spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
  assert.equal(compile.status, 0, compile.stdout || compile.stderr);
  if (process.env.ARGUS_BINDING_NEGATIVE) {
    const target = path.join(out, 'backend/supervisorEvidence.js');
    const original = fs.readFileSync(target, 'utf8');
    const changed = process.env.ARGUS_BINDING_NEGATIVE === 'generation'
      ? original.replace('previous.generation === this.owner.generation', 'true')
      : process.env.ARGUS_BINDING_NEGATIVE === 'framing'
        ? original.replace('bytes.length + chunk.length > FRAME.length', 'bytes.length + chunk.length > FRAME.length * 4').replace('bytes.equals(FRAME)', 'bytes.includes(FRAME)')
        : original.replace('this.launches.every(', 'this.launches.some(');
    assert.notEqual(changed, original);
    fs.writeFileSync(target, changed);
  }
  const { SupervisorEvidence } = require(path.join(out, 'backend/supervisorEvidence.js'));
  const { SuperOwnership } = require(path.join(out, 'backend/superOwnership.js'));
  const file = path.join(dir, 'graph.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE graph_super_registration (company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE)');
  db.prepare('INSERT INTO graph_super_registration VALUES (?, ?)').run('inventory', 'codex:inventory-session');
  db.close();
  let evidence;
  const store = new SuperOwnership(file, (session, previous) => !previous || !previous.active || !!evidence?.verify(session, previous));
  const owner = store.acquire('inventory', 'codex:inventory-session', 'host');
  assert.ok(owner);
  const writer = path.resolve(__dirname, 'fixtures/supervisor-evidence-writer.cjs');
  const launch = (group, mode) => group.spawn(process.execPath, writer, [mode], { windowsHide: true });
  async function done(child) { child.stdout.resume(); child.stderr.resume(); await once(child, 'close'); }
  for (const mode of ['stdout', 'missing', 'truncated', 'trailing', 'duplicate', 'binary']) {
    const group = new SupervisorEvidence(owner);
    const child = launch(group, mode);
    group.seal(); await done(child);
    assert.equal(group.verify(owner.sessionId, owner), false, mode);
  }
  const mixed = new SupervisorEvidence(owner);
  const good = launch(mixed, 'valid'), missing = launch(mixed, 'missing');
  mixed.seal(); await Promise.all([done(good), done(missing)]);
  assert.equal(mixed.verify(owner.sessionId, owner), false, 'every launch must provide evidence');
  const stillOpen = new SupervisorEvidence(owner);
  const open = launch(stillOpen, 'open');
  await once(open.stdout, 'data');
  stillOpen.seal();
  assert.equal(stillOpen.verify(owner.sessionId, owner), false, 'frame is not complete before pipe EOF');
  open.stdin.end('finish');
  await done(open);
  assert.equal(stillOpen.verify(owner.sessionId, owner), true);
  evidence = new SupervisorEvidence(owner);
  const partial = launch(evidence, 'partial');
  const second = launch(evidence, 'valid');
  assert.equal(evidence.verify(owner.sessionId, owner), false, 'unsealed');
  evidence.seal();
  assert.throws(() => launch(evidence, 'valid'), /sealed/);
  assert.equal(store.release(owner), false, 'incomplete launch');
  await Promise.all([done(partial), done(second)]);
  assert.equal(evidence.verify('codex:another-session', owner), false);
  assert.equal(evidence.verify(owner.sessionId, { ...owner, generation: 'other-generation' }), false);
  assert.equal(evidence.verify(owner.sessionId, { ...owner, owner: 'other-host' }), false);
  assert.equal(evidence.verify(owner.sessionId, owner), true);
  assert.equal(store.release(owner), true);
  const next = store.acquire('inventory', owner.sessionId, 'host');
  assert.ok(next);
  assert.notEqual(next.generation, owner.generation);
  assert.equal(store.release(next), false, 'old launch evidence cannot release a new generation');

  const real = path.join(dir, 'supervisor.exe');
  const build = spawnSync('gcc', ['-O2', '-municode', path.resolve(__dirname, '../src/backend/native/argus-supervisor.c'), '-o', real], { encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stderr);
  evidence = new SupervisorEvidence(next);
  const supervised = evidence.spawn(real, process.execPath, ['-e', 'process.stdout.write("fixture output"); process.exit(37)'], { windowsHide: true });
  let stdout = '';
  supervised.stdout.on('data', data => stdout += data);
  evidence.seal();
  await done(supervised);
  assert.equal(supervised.exitCode, 37);
  assert.equal(stdout, 'fixture output');
  assert.equal(store.release(next), true);
});
