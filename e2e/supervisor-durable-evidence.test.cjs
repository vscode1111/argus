const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

test('surviving observer persists evidence for the exact launch across restart', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'durable-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...options });
  const compiled = path.join(dir, 'out');
  const compile = run(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', compiled], { cwd: repo });
  assert.equal(compile.status, 0, compile.stderr || compile.stdout);
  const modulePath = path.join(compiled, 'backend/supervisorDurableEvidence.js');
  if (process.env.ARGUS_DURABLE_NEGATIVE === '1') {
    const original = fs.readFileSync(modulePath, 'utf8');
    const changed = original.replace('Buffer.from(row.evidence).equals(FRAME)', 'Buffer.from(row.evidence).includes(FRAME)');
    assert.notEqual(changed, original); fs.writeFileSync(modulePath, changed);
  }
  const { acquireInventoriedOwner, reserveDurableLaunch, verifyDurableLaunch } = require(modulePath);
  const { SuperOwnership } = require(path.join(compiled, 'backend/superOwnership.js'));
  const source = fs.readFileSync(path.join(repo, 'src/backend/native/argus-supervisor.c'), 'utf8');
  const build = (name, input) => {
    const exe = path.join(dir, name + '.exe');
    const result = run('gcc', ['-O2', '-municode', '-x', 'c', '-', '-o', exe], { input });
    assert.equal(result.status, 0, result.stderr); return exe;
  };
  const helper = build('supervisor', source);
  const broken = source.replace('while (QueryInformationJobObject(', 'while (0 && QueryInformationJobObject(');
  assert.notEqual(broken, source);
  const badHelper = build('failed-query', broken);
  const file = path.join(dir, 'graph.sqlite');
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE graph_super_registration(company TEXT, sessionId TEXT); INSERT INTO graph_super_registration VALUES ('fixture','session-1')"); db.close();
  new SuperOwnership(file, (_session, previous) => !previous);
  const owner = acquireInventoriedOwner(file, 'fixture', 'session-1', 'host-a');
  assert.ok(owner);
  const wait = async (predicate, description) => {
    for (let i = 0; i < 300; i++) { if (predicate()) return; await pause(20); }
    assert.fail(description());
  };
  const restartedVerify = launch => {
    const result = run(process.execPath, ['-e', 'process.stdout.write(String(require(process.argv[1]).verifyDurableLaunch(process.argv[2], JSON.parse(process.argv[3]))))', modulePath, file, JSON.stringify(launch)]);
    assert.equal(result.status, 0, result.stderr); return result.stdout;
  };
  await t.test('observer preserves the helper exit status', async () => {
    const reservation = reserveDurableLaunch(file, owner, 'exit-status');
    const backend = fork(path.join(__dirname, 'fixtures/durable-owner-backend.cjs'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    let code, errors = '';
    backend.stderr.on('data', chunk => { errors += chunk; });
    backend.stdout.resume();
    backend.on('message', message => { if ('observerExit' in message) code = message.observerExit; });
    try {
      const ticks = run('powershell.exe', ['-NoProfile', '-Command', `([Diagnostics.Process]::GetProcessById(${backend.pid})).StartTime.ToFileTimeUtc()`]);
      assert.equal(ticks.status, 0, ticks.stderr);
      backend.send({ observer: modulePath, config: { ...reservation.launch, token: reservation.token, database: file, helper,
        command: process.execPath, args: ['-e', 'process.exit(37)'], parentIdentity: `${backend.pid}:${ticks.stdout.trim()}` } });
      await wait(() => code !== undefined, () => `missing observer exit: ${errors}`);
      assert.equal(code, 37);
      assert.equal(restartedVerify(reservation.launch), 'true');
    } finally { backend.kill(); }
  });
  for (const scenario of ['owner-loss', 'observer-loss', 'failed-query']) {
    await t.test(scenario, async () => {
      const { launch, token } = reserveDurableLaunch(file, owner, scenario);
      assert.equal(restartedVerify(launch), 'false');
      const backend = fork(path.join(__dirname, 'fixtures/durable-owner-backend.cjs'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
      let output = '', errors = '', observer;
      backend.stdout.on('data', chunk => { output += chunk; });
      backend.stderr.on('data', chunk => { errors += chunk; });
      backend.on('message', message => { observer = message.observer; });
      try {
        const ticks = run('powershell.exe', ['-NoProfile', '-Command', `([Diagnostics.Process]::GetProcessById(${backend.pid})).StartTime.ToFileTimeUtc()`]);
        assert.equal(ticks.status, 0, ticks.stderr);
        const config = { ...launch, token, database: file, helper: scenario === 'failed-query' ? badHelper : helper,
          command: process.execPath, args: [path.join(__dirname, 'fixtures/supervisor-evidence-child.cjs')], parentIdentity: `${backend.pid}:${ticks.stdout.trim()}` };
        backend.send({ observer: modulePath, config });
        await wait(() => !!observer && /LEAF \d+/.test(output), () => `launch: ${output} ${errors}`);
        const leaf = Number(/LEAF (\d+)/.exec(output)[1]);
        assert.doesNotThrow(() => process.kill(leaf, 0));
        assert.equal(restartedVerify(launch), 'false');
        if (scenario === 'observer-loss') process.kill(observer);
        backend.kill();
        if (scenario === 'owner-loss') {
          await wait(() => verifyDurableLaunch(file, launch), () => `not persisted: ${output} ${errors}`);
          assert.equal(restartedVerify(launch), 'true');
          assert.equal(restartedVerify({ ...launch, launchId: 'other' }), 'false');
          assert.equal(restartedVerify({ ...launch, generation: 'other' }), 'false');
          assert.equal(restartedVerify({ ...launch, sessionId: 'other' }), 'false');
          assert.equal(restartedVerify({ ...launch, owner: 'other' }), 'false');
          assert.throws(() => reserveDurableLaunch(file, owner, scenario));
          const replay = run(process.execPath, [modulePath, JSON.stringify(config)]);
          assert.notEqual(replay.status, 0); assert.match(replay.stderr, /observer_claim_rejected/);
          const tamper = new DatabaseSync(file);
          tamper.prepare('UPDATE supervisor_durable_launch SET evidence=? WHERE launchId=?').run(Buffer.from('ARGUS_JOB_EMPTY_V1\nextra'), scenario);
          tamper.close();
          assert.equal(restartedVerify(launch), 'false');
        } else {
          await wait(() => { try { process.kill(observer, 0); return false; } catch { return true; } }, () => 'observer still running');
          assert.equal(restartedVerify(launch), 'false');
        }
      } finally {
        if (backend.exitCode === null && backend.signalCode === null) backend.kill();
        if (observer) { try { process.kill(observer); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      }
    });
  }
  const changedOwner = new DatabaseSync(file);
  changedOwner.prepare('UPDATE supervisor_durable_launch SET evidence=? WHERE launchId=?').run(Buffer.from('ARGUS_JOB_EMPTY_V1\n'), 'owner-loss');
  changedOwner.close();
  const completed = { sessionId: owner.sessionId, generation: owner.generation, owner: owner.owner, launchId: 'owner-loss' };
  assert.equal(restartedVerify(completed), 'true');
  const staleDb = new DatabaseSync(file);
  staleDb.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run('successor-generation', owner.sessionId);
  staleDb.close();
  assert.equal(restartedVerify(completed), 'false');
});
