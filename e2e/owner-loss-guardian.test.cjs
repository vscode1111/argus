const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

test('synthetic guardian retains ownership until an authenticated empty-job observation', { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  const repo = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'owner-loss-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: repo, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, `${command}: ${result.error || result.stderr || result.stdout}`);
  };
  run(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', path.join(dir, 'out')]);
  let source = fs.readFileSync(path.join(repo, 'e2e/fixtures/owner-loss-guardian.c'), 'utf8');
  if (process.env.ARGUS_OWNER_LOSS_NEGATIVE === 'early') {
    const original = 'fputs("OWNER_LOST\\n", stdout); fflush(stdout);';
    assert.ok(source.includes(original));
    source = source.replace(original, original + ' fputs("JOB_ZERO\\n", stdout); fflush(stdout);');
  }
  const fixture = path.join(dir, 'guardian.c');
  fs.writeFileSync(fixture, source);
  const executable = path.join(dir, 'guardian.exe');
  run('gcc', ['-Wall', '-Wextra', '-Wconversion', '-Werror', '-O2', '-municode', fixture, '-o', executable]);
  const { SuperOwnership } = require(path.join(dir, 'out/backend/superOwnership.js'));
  const wait = async (predicate, detail) => {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${detail()}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  for (const scenario of ['handover', 'guardian-loss', 'failed-query']) {
    await t.test(scenario, async () => {
      const dbfile = path.join(dir, `${scenario}.sqlite`);
      const db = new DatabaseSync(dbfile);
      db.exec("CREATE TABLE graph_super_registration(company TEXT, sessionId TEXT); INSERT INTO graph_super_registration VALUES ('test', 'session-1')");
      db.close();
      let verified;
      // The empty-store decision is a fixture assumption, not legacy-writer exclusion.
      const verify = (_session, previous) => !previous || previous.generation === verified;
      const firstStore = new SuperOwnership(dbfile, verify);
      const secondStore = new SuperOwnership(dbfile, verify);
      const owner = firstStore.acquire('test', 'session-1', 'backend-a');
      assert.ok(owner);
      const backend = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      const marker = path.join(dir, `${scenario}.leaf`);
      const guardian = spawn(executable, [String(backend.pid), marker, scenario === 'failed-query' ? 'fail-query' : 'normal'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let output = '', errors = '';
      guardian.stdout.setEncoding('utf8').on('data', chunk => { output += chunk.replace(/\r/g, ''); });
      guardian.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
      try {
        await wait(() => output.includes(`ARMED ${backend.pid}\n`) && fs.existsSync(marker), () => `arming: ${output} ${errors}, exit ${guardian.exitCode}`);
        assert.equal(secondStore.acquire('test', 'session-1', 'backend-b'), undefined);
        backend.kill();
        await wait(() => output.includes('OWNER_LOST\n'), () => `owner loss: ${output} ${errors}, exit ${guardian.exitCode}`);
        assert.equal(guardian.exitCode, null);
        assert.equal(firstStore.isActive(owner), true);
        assert.equal(firstStore.release(owner), false);
        assert.equal(secondStore.acquire('test', 'session-1', 'backend-b'), undefined);
        guardian.stdin.write('L\n');
        await wait(() => output.includes('SEALED\n'), () => `seal: ${output} ${errors}`);
        assert.deepEqual(output.trim().split(/\r?\n/), [`ARMED ${backend.pid}`, 'OWNER_LOST', 'SEALED']);
        const leaf = Number(fs.readFileSync(marker, 'utf8').trim());
        assert.doesNotThrow(() => process.kill(leaf, 0));
        if (scenario === 'guardian-loss') guardian.kill();
        else guardian.stdin.write('C\n');
        await wait(() => guardian.exitCode !== null || guardian.signalCode !== null, () => `guardian exit: ${output} ${errors}`);
        if (scenario === 'handover') {
          assert.equal(guardian.exitCode, 0);
          assert.deepEqual(output.trim().split(/\r?\n/), [`ARMED ${backend.pid}`, 'OWNER_LOST', 'SEALED', 'JOB_ZERO']);
          verified = owner.generation;
          assert.equal(firstStore.release(owner), true);
          const successor = secondStore.acquire('test', 'session-1', 'backend-b');
          assert.ok(successor);
          assert.notEqual(successor.generation, owner.generation);
          assert.equal(firstStore.release(owner), false);
          assert.equal(secondStore.isActive(successor), true);
        } else {
          if (scenario === 'failed-query') assert.equal(guardian.exitCode, 14);
          assert.equal(output.includes('JOB_ZERO'), false);
          assert.equal(firstStore.release(owner), false);
          assert.equal(secondStore.acquire('test', 'session-1', 'backend-b'), undefined);
          assert.equal(firstStore.isActive(owner), true);
        }
      } finally {
        if (guardian.exitCode === null && guardian.signalCode === null) guardian.kill();
        if (backend.exitCode === null && backend.signalCode === null) backend.kill();
        await wait(() => guardian.exitCode !== null || guardian.signalCode !== null, () => 'guardian cleanup');
      }
    });
  }
});
