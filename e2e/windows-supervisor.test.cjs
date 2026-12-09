const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

test('Windows supervisor contains descendants and forwards standard streams', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const root = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'supervisor-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const source = path.resolve(__dirname, '../src/backend/native/argus-supervisor.c');
  const fixture = path.resolve(__dirname, 'fixtures/supervisor-child.cjs');
  function build(name, mutation = text => text) {
    const exe = path.join(dir, name + '.exe');
    const copy = path.join(dir, name + '.c');
    fs.writeFileSync(copy, mutation(fs.readFileSync(source, 'utf8')));
    const result = spawnSync('gcc', ['-O2', '-municode', copy, '-o', exe], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return exe;
  }
  const normal = build('supervisor', process.env.ARGUS_SUPERVISOR_TEST_DISABLE_KILL === '1'
    ? text => text.replace('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE', '0') : undefined);
  const exitRun = spawnSync(normal, [process.execPath, '-e', 'process.exit(37)'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(exitRun.status, 37, exitRun.stderr);
  const denied = build('denied', text => text.replace('HANDLE jobs[] = { job };', 'HANDLE jobs[] = { NULL };'));
  const deniedRun = spawnSync(denied, [process.execPath, fixture, 'normal'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.ok([4, 5].includes(deniedRun.status), deniedRun.stderr);
  assert.doesNotMatch(deniedRun.stdout, /LEAF|INPUT/);
  const paused = build('paused', text => text.replace('    HeapFree(GetProcessHeap(), 0, childCommand);',
    '    fprintf(stderr, "CREATED %lu\\n", (unsigned long)child.dwProcessId); fflush(stderr); Sleep(10000);\n    HeapFree(GetProcessHeap(), 0, childCommand);'));
  const crash = spawn(paused, [process.execPath, fixture, 'hold'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostic = '', crashOutput = '', crashPid = 0, rootExited = false;
  crash.stderr.on('data', data => diagnostic += data);
  crash.stdout.on('data', data => crashOutput += data);
  const crashExit = new Promise(resolve => crash.once('exit', resolve));
  const crashClose = new Promise(resolve => crash.once('close', resolve));
  try {
    for (let i = 0; i < 100 && !/CREATED \d+/.test(diagnostic); i++) await pause(50);
    crashPid = Number(/CREATED (\d+)/.exec(diagnostic)?.[1]);
    assert.ok(crashPid, diagnostic);
    crash.kill(); await crashExit;
    const alive = () => { try { process.kill(crashPid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
    for (let i = 0; i < 100 && alive(); i++) await pause(50);
    assert.equal(alive(), false, 'suspended root survived supervisor death');
    rootExited = true;
    await Promise.race([crashClose, pause(5000).then(() => { throw Error('child retained stream handles'); })]);
    assert.equal(crashOutput, '', 'suspended payload ran');
  } finally {
    if (crash.exitCode === null && crash.signalCode === null) crash.kill();
    if (crashPid && !rootExited) { try { process.kill(crashPid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    crash.stdin.destroy(); crash.stdout.destroy(); crash.stderr.destroy();
  }
  async function run(mode) {
    const child = spawn(normal, [process.execPath, fixture, mode], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let pid = 0;
    let descendantExited = false;
    let stdout = '', stderr = '';
    child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
    const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    try {
      for (let i = 0; i < 100 && !/LEAF \d+/.test(stdout); i++) await pause(50);
      pid = Number(/LEAF (\d+)/.exec(stdout)?.[1]);
      assert.ok(pid, `launcher did not start: ${stdout} ${stderr}`);
      child.stdin.write('inventory check\n');
      for (let i = 0; i < 100 && !stdout.includes('INPUT inventory check'); i++) await pause(50);
      assert.match(stdout, /INPUT inventory check/); assert.match(stderr, /fixture stderr/);
      if (mode === 'hold') child.kill();
      const result = await exit;
      if (mode === 'normal') assert.equal(result.code, 0);
      const launcher = Number(/LAUNCHER (\d+)/.exec(stdout)?.[1]);
      assert.ok(launcher);
      const alive = () => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
      for (let i = 0; i < 100 && alive(); i++) await pause(50);
      assert.equal(alive(), false, 'synthetic descendant remains alive');
      descendantExited = true;
      assert.throws(() => process.kill(launcher, 0), { code: 'ESRCH' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (pid && !descendantExited) { try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    }
  }
  await run('normal');
  await run('hold');
});
