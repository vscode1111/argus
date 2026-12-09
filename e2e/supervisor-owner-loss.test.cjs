const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');

test('owner-bound supervisor reports only a drained job', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'owner-supervisor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  let source = fs.readFileSync(path.join(repo, 'src/backend/native/argus-supervisor.c'), 'utf8');
  if (process.env.ARGUS_OWNER_MODE_NEGATIVE === '1') {
    const old = 'if (owner && observed == WAIT_OBJECT_0 + 1) rootExited = TRUE;';
    assert.ok(source.includes(old));
    source = source.replace(old, 'if (owner && observed == WAIT_OBJECT_0 + 1) rootExited = FALSE;');
  }
  const build = (name, text) => {
    const exe = path.join(dir, name + '.exe');
    const result = spawnSync('gcc', ['-O2', '-municode', '-x', 'c', '-', '-o', exe], { input: text, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr); return exe;
  };
  const normal = build('normal', source);
  const altered = source.replace('while (QueryInformationJobObject(', 'while (0 && QueryInformationJobObject(');
  assert.notEqual(altered, source);
  const failedQuery = build('failed-query', altered);
  const wait = async (predicate, description) => {
    for (let i = 0; i < 250; i++) { if (predicate()) return; await pause(20); }
    assert.fail(description());
  };
  for (const scenario of ['owner-loss', 'normal-exit', 'guardian-loss', 'invalid-parent', 'failed-query']) {
    await t.test(scenario, async () => {
      const backend = fork(path.join(__dirname, 'fixtures/owner-loss-backend.cjs'), [], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true });
      let out = '', err = '', evidence = '', evidenceEnded = false, guardianPid, ownerPid, guardianExit;
      backend.stdout.on('data', chunk => { out += chunk; });
      backend.stderr.on('data', chunk => { err += chunk; });
      backend.stdio[3].on('data', chunk => { evidence += chunk; });
      backend.stdio[3].on('end', () => { evidenceEnded = true; });
      backend.on('message', m => { if (m.pid) guardianPid = m.pid; if (m.owner) ownerPid = m.owner; if ('code' in m) guardianExit = m.code; });
      try {
        await wait(() => !!ownerPid, () => `no owner: ${err}`);
        const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command', `([Diagnostics.Process]::GetProcessById(${ownerPid})).StartTime.ToFileTimeUtc()`], { encoding: 'utf8', windowsHide: true });
        assert.equal(ps.status, 0, ps.stderr);
        const ticks = ps.stdout.trim();
        assert.match(ticks, /^\d+$/);
        backend.send({ helper: scenario === 'failed-query' ? failedQuery : normal, fixture: path.join(__dirname, 'fixtures/supervisor-evidence-child.cjs'), identity: `${ownerPid}:${scenario === 'invalid-parent' ? '1' : ticks}` });
        await wait(() => !!guardianPid, () => `no guardian: ${err}`);
        if (scenario === 'invalid-parent') {
          await wait(() => evidenceEnded, () => `invalid identity did not fail closed: ${out} ${err}`);
          assert.equal(out, ''); assert.equal(evidence, '');
        } else {
          await wait(() => /LEAF \d+/.test(out), () => `no synthetic descendant: ${out} ${err}`);
          const leaf = Number(/LEAF (\d+)/.exec(out)[1]);
          assert.doesNotThrow(() => process.kill(leaf, 0));
          assert.equal(evidence, '');
          assert.equal(evidenceEnded, false, `evidence closed before owner loss: ${err}`);
          if (scenario === 'guardian-loss') process.kill(guardianPid);
          else if (scenario === 'normal-exit') backend.send({ input: 'exit\n' });
          else backend.send({ killOwner: true });
          await wait(() => evidenceEnded, () => `missing evidence close: ${out} ${err}`);
          if (scenario === 'owner-loss' || scenario === 'normal-exit') {
            let guardianAlive = true; try { process.kill(guardianPid, 0); } catch { guardianAlive = false; }
            assert.equal(evidence, 'ARGUS_JOB_EMPTY_V1\n', `output=${out} stderr=${err} guardianAlive=${guardianAlive}`);
            assert.throws(() => process.kill(leaf, 0), { code: 'ESRCH' });
            if (scenario === 'normal-exit') {
              await wait(() => guardianExit !== undefined, () => 'missing normal guardian exit');
              assert.equal(guardianExit, 37);
            }
          } else assert.equal(evidence, '');
        }
      } finally {
        if (guardianPid && !evidenceEnded) { try { process.kill(guardianPid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
        if (ownerPid) { try { process.kill(ownerPid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
        if (backend.exitCode === null && backend.signalCode === null) backend.kill();
        if (backend.connected) backend.disconnect();
      }
    });
  }
});
