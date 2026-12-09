const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

test('job evidence is separate from provider output and follows an empty job', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const root = path.resolve(__dirname, '../tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'job-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const compiled = path.join(dir, 'out');
  const compile = spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', compiled], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(compile.status, 0, compile.stderr || compile.stdout);
  const { SuperOwnership } = require(path.join(compiled, 'backend/superOwnership.js'));
  const dbFile = path.join(dir, 'graph.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE graph_super_registration (company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE)');
  db.prepare('INSERT INTO graph_super_registration VALUES (?, ?)').run('inventory', 'codex:inventory-session');
  db.close();
  let proof = '';
  const store = new SuperOwnership(dbFile, (_id, previous) => previous ? proof === 'ARGUS_JOB_EMPTY_V1\n' : true);
  const owned = store.acquire('inventory', 'codex:inventory-session', 'supervisor');
  assert.ok(owned);
  const original = fs.readFileSync(path.resolve(__dirname, '../src/backend/native/argus-supervisor.c'), 'utf8');
  const anchor = '    if (evidence && rootExited && TerminateJobObject(job, 1)) {';
  assert.ok(original.includes(anchor));
  const early = process.env.ARGUS_EVIDENCE_NEGATIVE === '1' ? 'DWORD written; WriteFile(evidence, "ARGUS_JOB_EMPTY_V1\\n", 19, &written, NULL); ' : '';
  const source = original.replace(anchor, '    if (evidence && rootExited) { ' + early + 'fputs("ROOT_EXITED\\n", stderr); fflush(stderr); Sleep(1500); }\n' + anchor);
  const fixture = path.resolve(__dirname, 'fixtures/supervisor-evidence-child.cjs');
  const exe = path.join(dir, 'supervisor.exe');
  const build = spawnSync('gcc', ['-O2', '-municode', '-x', 'c', '-', '-o', exe], { input: source, encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stderr);
  const invalid = spawnSync(exe, [process.execPath, '-e', 'process.stdout.write("UNSAFE")'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ARGUS_SUPERVISOR_EVIDENCE_FD: 'bad' },
  });
  assert.equal(invalid.status, 7);
  assert.doesNotMatch(invalid.stdout, /UNSAFE/);
  const queryExe = path.join(dir, 'failed-query.exe');
  const querySource = original.replace('while (QueryInformationJobObject(', 'while (0 && QueryInformationJobObject(');
  assert.notEqual(querySource, original);
  const queryBuild = spawnSync('gcc', ['-O2', '-municode', '-x', 'c', '-', '-o', queryExe], { input: querySource, encoding: 'utf8', windowsHide: true });
  assert.equal(queryBuild.status, 0, queryBuild.stderr);
  const queryRun = spawnSync(queryExe, [process.execPath, '-e', 'process.exit(0)'], {
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, ARGUS_SUPERVISOR_EVIDENCE_FD: '3' }, timeout: 5000,
  });
  assert.equal(queryRun.status, 0, queryRun.stderr);
  assert.equal(queryRun.output[3], '', 'failed accounting query provides no evidence');
  const child = spawn(exe, [process.execPath, fixture], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: { ...process.env, ARGUS_SUPERVISOR_EVIDENCE_FD: '3' } });
  let output = '', diagnostic = '', evidence = '', pid = 0;
  child.stdout.on('data', data => output += data);
  child.stderr.on('data', data => diagnostic += data);
  child.stdio[3].on('data', data => { evidence += data; proof += data; });
  const evidenceEnd = new Promise(resolve => child.stdio[3].once('end', resolve));
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    for (let i = 0; i < 100 && !output.includes('ARGUS_JOB_EMPTY_V1'); i++) await pause(50);
    pid = Number(/LEAF (\d+)/.exec(output)?.[1]);
    assert.ok(pid);
    assert.match(output, /ARGUS_JOB_EMPTY_V1/);
    assert.doesNotMatch(output, /CONTROL_WRITE_SUCCEEDED/);
    assert.equal(evidence, '', 'provider output is not evidence');
    child.stdin.end('exit\n');
    for (let i = 0; i < 100 && !diagnostic.includes('ROOT_EXITED'); i++) await pause(20);
    assert.match(diagnostic, /ROOT_EXITED/);
    assert.doesNotThrow(() => process.kill(pid, 0));
    assert.equal(evidence, '', 'root exit is not job quiescence');
    assert.equal(store.release(owned), false);
    const result = await exit;
    await evidenceEnd;
    assert.equal(result.code, 37);
    assert.equal(evidence, 'ARGUS_JOB_EMPTY_V1\n');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(store.release(owned), true);
    pid = 0;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    if (pid) { try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.stdio[3].destroy();
  }
  const crash = spawn(exe, [process.execPath, fixture], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: { ...process.env, ARGUS_SUPERVISOR_EVIDENCE_FD: '3' } });
  const crashStore = new SuperOwnership(dbFile, (_id, previous) => previous ? proof === 'ARGUS_JOB_EMPTY_V1\n' : true);
  const crashOwned = crashStore.acquire('inventory', 'codex:inventory-session', 'supervisor');
  assert.ok(crashOwned);
  proof = '';
  let crashOutput = '', crashDiagnostic = '', crashEvidence = '', crashPid = 0;
  crash.stdout.on('data', data => crashOutput += data);
  crash.stderr.on('data', data => crashDiagnostic += data);
  crash.stdio[3].on('data', data => { crashEvidence += data; proof += data; });
  const crashExit = new Promise(resolve => crash.once('exit', resolve));
  const crashEnd = new Promise(resolve => crash.stdio[3].once('end', resolve));
  try {
    for (let i = 0; i < 100 && !crashOutput.includes('ARGUS_JOB_EMPTY_V1'); i++) await pause(50);
    crashPid = Number(/LEAF (\d+)/.exec(crashOutput)?.[1]);
    assert.ok(crashPid);
    crash.stdin.end('exit\n');
    for (let i = 0; i < 100 && !crashDiagnostic.includes('ROOT_EXITED'); i++) await pause(20);
    assert.match(crashDiagnostic, /ROOT_EXITED/);
    assert.doesNotThrow(() => process.kill(crashPid, 0));
    crash.kill();
    await crashExit; await crashEnd;
    assert.equal(crashEvidence, '', 'supervisor loss provides no evidence');
    assert.equal(crashStore.release(crashOwned), false);
  } finally {
    if (crash.exitCode === null && crash.signalCode === null) crash.kill();
    if (crashPid) { try { process.kill(crashPid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    crash.stdin.destroy(); crash.stdout.destroy(); crash.stderr.destroy(); crash.stdio[3].destroy();
  }
});
