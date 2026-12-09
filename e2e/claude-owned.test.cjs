const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

test('Claude adapter checks the generation and groups successive supervisor launches', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'claude-owned-'));
  const oldEnv = { ...process.env }, oldExec = cp.execFileSync;
  t.after(() => { cp.execFileSync = oldExec; for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const out = path.join(dir, 'out');
  const compiled = cp.spawnSync(process.execPath, [path.resolve(__dirname, '../node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stdout || compiled.stderr);
  if (process.env.ARGUS_CLAUDE_OWNERSHIP_NEGATIVE === '1') {
    const target = path.join(out, 'backend/providers/claudeExecution.js');
    const original = fs.readFileSync(target, 'utf8');
    const changed = original.replaceAll('checkOwnership(s, ownership);', '').replaceAll('checkOwnership(s, ownership, proc);', '');
    assert.notEqual(changed, original); fs.writeFileSync(target, changed);
  }
  const helper = path.join(dir, 'supervisor with spaces.exe');
  const built = cp.spawnSync('gcc', ['-O2', '-municode', path.resolve(__dirname, '../src/backend/native/argus-supervisor.c'), '-o', helper], { encoding: 'utf8', windowsHide: true });
  assert.equal(built.status, 0, built.stderr);
  const fixture = path.join(dir, 'provider.cjs');
  fs.copyFileSync(path.resolve(__dirname, 'fixtures/claude-supervisor-provider.cjs'), fixture);
  fs.appendFileSync(fixture, '\nprocess.stdin.on("end", () => process.exit(0));\n');
  const cmd = path.join(dir, 'provider fixture.cmd');
  fs.writeFileSync(cmd, `@"${process.execPath}" "${fixture}" %*\r\n`);
  cp.execFileSync = (binary, args, options) => binary === 'where' ? cmd + '\r\n' : oldExec(binary, args, options);
  Object.assign(process.env, { ARGUS_CONFIG: path.join(dir, 'config.json'), ARGUS_CLAUDE_SUPERVISOR: helper,
    ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0', CLAUDE_FIXTURE_RESULT: path.join(dir, 'result.json'), CLAUDE_FIXTURE_MARKER: 'inventory' });
  fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));
  delete process.env.ARGUS_VPN_PROFILES;
  const file = path.join(dir, 'graph.sqlite'), db = new DatabaseSync(file);
  db.exec('CREATE TABLE graph_super_registration (company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE)');
  const id = 'claude:11111111-1111-4111-8111-111111111111';
  db.prepare('INSERT INTO graph_super_registration VALUES (?, ?)').run('inventory', id);
  const { SuperOwnership } = require(path.join(out, 'backend/superOwnership'));
  const { SupervisorEvidence } = require(path.join(out, 'backend/supervisorEvidence'));
  const { createSessionState } = require(path.join(out, 'backend/sessionState'));
  const { createClaudeSession } = require(path.join(out, 'backend/providers/claude'));
  const store = new SuperOwnership(file, (_id, previous) => !previous);
  const owner = store.acquire('inventory', id, 'host-one'); assert.ok(owner);
  const evidence = new SupervisorEvidence(owner), binding = { owner, evidence, store };
  const state = createSessionState(dir), events = [];
  state.sessionId = id; state.sendLog = () => {}; state.broadcast = raw => events.push(JSON.parse(raw)); state.resetStaleTimer = () => {}; state.watchdog = { state: {} };
  const session = createClaudeSession(state, binding);
  const wait = async predicate => { for (let i = 0; i < 100 && !predicate(); i++) await pause(30); assert.ok(predicate()); };
  try {
    delete process.env.ARGUS_CLAUDE_SUPERVISOR;
    await assert.rejects(session.send({ text: 'Unavailable supervisor' }), /requires a Windows supervisor/);
    assert.equal(state.currentProc, undefined);
    process.env.ARGUS_CLAUDE_SUPERVISOR = helper;
    db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run('other-generation', id);
    await assert.rejects(session.send({ text: 'Rejected launch' }), /ownership unavailable/);
    assert.equal(state.currentProc, undefined);
    db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run(owner.generation, id);
    await session.send({ text: 'First input' });
    await wait(() => events.some(event => event.type === 'done') && fs.existsSync(process.env.CLAUDE_FIXTURE_RESULT));
    const first = state.currentProc; assert.equal(first.spawnfile.toLowerCase(), helper.toLowerCase());
    const previous = fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8');
    db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run('other-generation', id);
    await assert.rejects(session.send({ text: 'Rejected input' }), /ownership unavailable/);
    assert.throws(() => session.respond('question', {}), /ownership unavailable/);
    assert.equal(fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8'), previous);
    state.cliDone = false;
    await assert.rejects(session.send({ text: 'Rejected injection' }), /ownership unavailable/);
    assert.equal(fs.readFileSync(process.env.CLAUDE_FIXTURE_RESULT, 'utf8'), previous);
    state.cliDone = true;
    db.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run(owner.generation, id);
    events.length = 0; await session.send({ text: 'Reused input' });
    await wait(() => events.some(event => event.type === 'done'));
    assert.equal(state.currentProc, first);
    const firstClose = once(first, 'close'); first.stdin.end(); await firstClose;
    if (state.currentProc === first) { state.currentProc = undefined; state.currentProcKey = undefined; }
    events.length = 0; await session.send({ text: 'Replacement input' });
    await wait(() => events.some(event => event.type === 'done'));
    const second = state.currentProc; assert.notEqual(second.pid, first.pid);
    evidence.seal();
    assert.equal(evidence.verify(id, owner), false);
    const secondClose = once(second, 'close'); second.stdin.end(); await secondClose;
    assert.equal(evidence.verify(id, owner), true);
  } finally { session.dispose(); db.close(); }
});
