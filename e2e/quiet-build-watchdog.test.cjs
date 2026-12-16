const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const browserAssets = process.env.ARGUS_TEST_BROWSER_ASSETS;
const browserHome = Object.fromEntries(['HOME', 'USERPROFILE'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
const fixture = path.join(__dirname, 'fixtures/quiet-build-provider.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-quiet-build-'));
const originalHome = os.userInfo;
os.userInfo = (...args) => ({ ...originalHome(...args), homedir: root });
process.env.USERPROFILE = process.env.HOME = root;
for (const key of Object.keys(process.env)) {
  if (/^(ARGUS_|CODEX_|CLAUDE|ANTHROPIC_|OPENAI_|VSCODE_)/.test(key)) delete process.env[key];
}
process.env.ARGUS_CONFIG = path.join(root, 'config.json');
process.env.ARGUS_GRAPH_DB = path.join(root, 'graph.sqlite');
process.env.ARGUS_CODEX_LONG_BUILD_SECONDS = '38';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ watchdogTimeout: 30 }));
const { AppServerRpc } = require(path.join(out, 'backend/providers/rpc'));
const { CodexSession } = require(path.join(out, 'backend/providers/codex'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));
const { defaultSelection } = require(path.join(out, 'backend/providers/store'));
const { createErrorRetry } = require(path.join(out, 'backend/errorRetry'));

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const directive = '@argus-long-build\nBuild inventory';
const timeoutError = 'Provider stopped reporting progress';

test('the exact directive and limits are fail-closed', () => {
  const { readLongBuildRequest } = require(path.join(out, 'backend/providers/codexLongBuild'));
  const original = process.env.ARGUS_CODEX_LONG_BUILD_SECONDS;
  try {
    for (const value of ['', '0', '-1', '901', '9e2', '30.5']) {
      process.env.ARGUS_CODEX_LONG_BUILD_SECONDS = value;
      assert.equal(readLongBuildRequest(directive), undefined);
    }
    process.env.ARGUS_CODEX_LONG_BUILD_SECONDS = '900';
    for (const text of ['Build inventory', 'Quoted:\n' + directive, '@argus-long-build\n  ']) {
      assert.equal(readLongBuildRequest(text), undefined);
    }
    assert.equal(readLongBuildRequest(directive.replace('\n', '\r\n')).prompt, 'Build inventory');
  } finally { process.env.ARGUS_CODEX_LONG_BUILD_SECONDS = original; }
});

test('completed items cannot reopen the allowance and tracking overflow disables it', () => {
  const { readLongBuildRequest } = require(path.join(out, 'backend/providers/codexLongBuild'));
  const { allowance } = readLongBuildRequest(directive);
  allowance.begin();
  allowance.prove({ turn: { id: 'active-turn' } });
  const command = { turnId: 'active-turn', item: { id: 'build-step', type: 'commandExecution', status: 'inProgress' } };
  allowance.observe('item/started', command);
  assert.ok(allowance.remaining() > 0);
  allowance.observe('item/completed', command);
  allowance.observe('item/started', command);
  assert.equal(allowance.remaining(), 0);
  for (let index = 0; index < 129; index++) {
    allowance.observe('item/started', { ...command, item: { ...command.item, id: `step-${index}` } });
  }
  assert.equal(allowance.remaining(), 0);
});
async function until(read, seconds = 5) {
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  assert.fail(`Condition did not arrive within ${seconds}s`);
}

async function open(t, scenario, input = { text: directive }, admission, options = {}) {
  const dir = fs.mkdtempSync(path.join(root, `${scenario}-`));
  const state = createSessionState(dir);
  state.selection = defaultSelection('codex');
  const rpc = new AppServerRpc(process.execPath, [fixture, dir, scenario]);
  const runtime = new CodexSession(state, rpc, options.validate || (async () => {}));
  const frames = [], retries = [];
  state.runtime = runtime;
  const retry = createErrorRetry({ broadcast: frame => frames.push(JSON.parse(frame)),
    getLastMessage: () => runtime.relayRetrySuppressed ? null : state.lastMessage,
    retry: request => retries.push(request), log() {} });
  state.broadcast = retry.broadcast;
  t.after(() => { retry.cancel(false); runtime.dispose(); });
  const begin = performance.now();
  const sending = runtime.send(input, admission);
  if (!options.validate) await sending;
  const done = () => until(() => frames.find(frame => frame.type === 'done'), 44);
  const errors = () => frames.filter(frame => frame.type === 'error').map(frame => frame.text);
  const starts = () => fs.readFileSync(path.join(dir, 'starts'), 'utf8').trim().split('\n').map(JSON.parse);
  return { dir, frames, runtime, state, retry, retries, begin, done, errors, starts, sending };
}

async function endpoint(dir) {
  const file = path.join(dir, 'endpoint');
  return until(() => fs.existsSync(file) && Number(fs.readFileSync(file, 'utf8')));
}

async function occupant(port) {
  let socket;
  try {
    socket = net.createConnection({ port, host: '127.0.0.1' });
    socket.setTimeout(1000, () => socket.destroy(new Error('Fixture endpoint did not reply')));
    const [data] = await once(socket, 'data');
    return String(data);
  } catch (error) {
    if (error.code === 'ECONNREFUSED') return undefined;
    throw error;
  } finally { socket?.destroy(); }
}

async function waitForEndpointClosed(port) {
  await until(async () => {
    try { return await occupant(port) === undefined; }
    catch (error) {
      // A connection accepted just before Windows tree termination can reset.
      // It does not prove the listener is gone. Wait for connection refusal.
      if (error.code === 'ECONNRESET') return false;
      throw error;
    }
  });
}

test('quiet owned build completes beyond the ordinary watchdog deadline', { timeout: 47_000 }, async t => {
  const run = await open(t, 'healthy');
  const port = await endpoint(run.dir);
  assert.match(await occupant(port), /^\d+$/);
  assert.equal((await run.done()).interrupted, false);
  t.diagnostic(`Elapsed ${((performance.now() - run.begin) / 1000).toFixed(1)}s; errors ${JSON.stringify(run.errors())}`);
  assert.deepEqual(run.errors(), []);
  assert.deepEqual(run.starts(), [[{ type: 'text', text: 'Build inventory' }]]);
  await waitForEndpointClosed(port);
});

test('A6 review regressions', { concurrency: true }, async t => {
  fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ watchdogTimeout: 30, errorRetryDelay: 1,
    errorRetryPatterns: 'Inventory interrupt refused|Stop was not acknowledged|Provider stopped reporting progress' }));
  await Promise.all([
    ...['reject-stop', 'silent-stop', 'late-stop-ack', 'ack-without-terminal', 'missing-turn-id', 'terminal-before-interrupt-reply'].map(scenario => t.test(`Stop settles ${scenario} without replay`, { timeout: 12_000 }, async t => {
      const run = await open(t, scenario);
      const port = await endpoint(run.dir);
      assert.ok(await occupant(port));
      await run.runtime.stop();
      assert.equal(run.runtime.active, false, 'Stop must release the busy state');
      assert.equal(run.retry.pending, false, 'Stop failure must never schedule a retry');
      assert.equal((await run.done()).interrupted, true);
      await delay(1100);
      assert.deepEqual(run.retries, []);
      assert.equal(run.starts().length, 1);
      const file = path.join(run.dir, 'interrupts');
      assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0,
        scenario === 'missing-turn-id' ? 0 : 1);
      if (process.platform === 'win32') await waitForEndpointClosed(port);
    })),
    ...['within', 'after'].map(releaseTime => t.test(`Stop fences validation released ${releaseTime} fallback`, { timeout: 10_000 }, async t => {
      let release, entered = false;
      const validation = new Promise(resolve => { release = resolve; });
      t.after(release);
      const run = await open(t, 'held-validation', undefined, undefined, { validate: () => { entered = true; return validation; } });
      run.sending.catch(() => {});
      await until(() => entered);
      const stopped = run.runtime.stop();
      if (releaseTime === 'within') { await delay(50); release(); }
      await Promise.race([stopped, delay(7000, undefined, { ref: false }).then(() => assert.fail('Stop waited past its bound'))]);
      assert.equal((await run.done()).interrupted, true);
      assert.equal(run.retry.pending, false);
      release();
      await run.sending.catch(() => {});
      for (const file of ['starts', 'steers', 'interrupts']) assert.equal(fs.existsSync(path.join(run.dir, file)), false, file);
      assert.deepEqual(run.retries, []);
    })),
    t.test('Stop with an exact interrupted terminal and no reply keeps the provider reusable', { timeout: 11_000 }, async t => {
      const run = await open(t, 'terminal-without-ack');
      const pid = run.runtime.pid;
      await endpoint(run.dir);
      await Promise.race([run.runtime.stop(), delay(2000, undefined, { ref: false }).then(() => assert.fail('Exact terminal did not settle Stop'))]);
      assert.equal((await run.done()).interrupted, true);
      await delay(5100);
      assert.deepEqual(run.errors(), []);
      assert.deepEqual(run.retries, []);
      assert.equal(run.runtime.pid, pid);
      assert.equal(run.runtime.reconnectNeeded, false);
      assert.equal(run.starts().length, 1);
      assert.equal(fs.readFileSync(path.join(run.dir, 'interrupts'), 'utf8').trim().split('\n').length, 1);
      await run.runtime.send({ text: 'Inspect the next pallet' });
      assert.equal(run.runtime.pid, pid);
      assert.equal(run.starts().length, 2);
      await run.runtime.stop();
    }),
    t.test('an exact async answer preserves provider-supplied directive text and keeps the ordinary watchdog', { timeout: 37_000 }, async t => {
      const run = await open(t, 'answer', { text: 'Review the shipment' });
      await run.done();
      const request = run.state.interaction;
      assert.ok(request?.async);
      const text = `${request.questions[0].question}\nFirst batch`;
      run.frames.length = 0;
      const begin = performance.now();
      await run.runtime.send({ text, expectedInteractionId: request.id });
      assert.deepEqual(run.starts()[1], [{ type: 'text', text }]);
      await until(() => run.frames.some(frame => frame.type === 'retry_status' && frame.errorRetry), 35);
      t.diagnostic(`Elapsed ${((performance.now() - begin) / 1000).toFixed(1)}s`);
    }),
    ...['pre-ack', 'post-ack'].map(order => t.test(`a ${order} command after a proven relay retains its original eligibility`, { timeout: 45_000 }, async t => {
      const beforeProof = order === 'pre-ack';
      const run = await open(t, beforeProof ? 'after-relay' : 'after-relay-ack', { text: 'Review stock levels' });
      await run.done();
      const native = [];
      run.frames.length = 0;
      await run.runtime.send({ text: 'Check the disputed batch' }, {
        automatic: true, inboxOnly: true, relaySessionId: run.state.sessionId, valid: () => true, admitted() {},
        detached: { accepted: id => native.push(id), terminal: (id, outcome) => native.push(id, outcome) },
      });
      assert.equal((await run.done()).relayedTurn, true);
      assert.deepEqual(native, ['inventory-turn-2', 'inventory-turn-2', 'success']);
      run.frames.length = 0;
      const begin = performance.now();
      await run.runtime.send({ text: directive });
      assert.equal((await run.done()).interrupted, beforeProof);
      const elapsed = (performance.now() - begin) / 1000;
      t.diagnostic(`Elapsed ${elapsed.toFixed(1)}s`);
      if (beforeProof) {
        assert.ok(elapsed >= 30 && elapsed < 36, `expected ordinary timeout, got ${elapsed.toFixed(1)}s`);
        assert.match(run.errors().join('\n'), new RegExp(timeoutError));
      } else {
        assert.ok(elapsed >= 32);
        assert.deepEqual(run.errors(), []);
      }
      assert.ok(run.frames.some(frame => frame.type === 'tool_start'), 'keep the buffered command visible');
      assert.equal(run.starts().length, 3);
    })),
    t.test('actual watchdog and failed Stop events render in the production browser bundle',
      { skip: !browserAssets && 'Set ARGUS_TEST_BROWSER_ASSETS to the privately built media directory', timeout: 55_000 }, async t => {
        const show = await require('./fixtures/watchdog-browser.cjs')(t, browserAssets, browserHome);
        const run = await open(t, 'hung');
        assert.equal((await run.done()).interrupted, true);
        assert.deepEqual(run.retries, []);
        assert.equal(run.starts().length, 1);
        const error = run.frames.find(frame => frame.type === 'error');
        assert.match(error.text, /descendant cleanup is unverified/);
        await show(error, 'Build watchdog timed out');
        const stopped = await open(t, 'reject-stop');
        await stopped.runtime.stop();
        assert.equal((await stopped.done()).interrupted, true);
        assert.equal(stopped.retry.pending, false);
        const stopError = stopped.frames.find(frame => frame.type === 'error');
        assert.match(stopError.text, /descendant cleanup is unverified/);
        await show(stopError, 'Stop could not be confirmed');
      }),
    t.test('an unknown error category uses the generic transcript fallback',
      { skip: !browserAssets && 'Set ARGUS_TEST_BROWSER_ASSETS to the privately built media directory', timeout: 15_000 }, async t => {
        const show = await require('./fixtures/watchdog-browser.cjs')(t, browserAssets, browserHome);
        await show({ type: 'error', text: 'Inventory service is unavailable', errorKind: 'future-category' }, 'Something went wrong');
        await show({ type: 'error', text: 'Inventory manifest is unavailable', errorKind: 'constructor' }, 'Something went wrong');
      }),
  ]);
});

test('watchdog bounds and isolation', { concurrency: true }, async t => {
  fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ watchdogTimeout: 30,
    errorRetryPatterns: 'Provider stopped reporting progress', errorRetryDelay: 1 }));
  await Promise.all([
    t.test('hung current command stops at its hard deadline, with no automatic retry or successful done', { timeout: 47_000 }, async t => {
      const run = await open(t, 'hung');
      const port = await endpoint(run.dir);
      assert.match(await occupant(port), /^\d+$/);
      const decoyDir = fs.mkdtempSync(path.join(run.dir, 'decoy-'));
      const decoy = spawn(process.execPath, [fixture, decoyDir, 'child', 'noise'], { windowsHide: true, stdio: 'ignore' });
      t.after(async () => { if (decoy.exitCode === null && decoy.signalCode === null) { const exited = once(decoy, 'exit'); decoy.kill(); await exited; } });
      const decoyPort = await endpoint(decoyDir);
      await delay(31_000);
      assert.equal(run.runtime.active, true, 'the current command earns an allowance');
      assert.equal((await run.done()).interrupted, true);
      const elapsed = (performance.now() - run.begin) / 1000;
      t.diagnostic(`Elapsed ${elapsed.toFixed(1)}s`);
      assert.ok(elapsed >= 38 && elapsed < 43, `expected bounded expiry, got ${elapsed}s`);
      assert.match(run.errors().join('\n'), /descendant cleanup is unverified/);
      if (process.platform === 'win32') await waitForEndpointClosed(port);
      assert.equal(await occupant(decoyPort), String(decoy.pid));
      assert.ok(fs.statSync(path.join(decoyDir, 'unrelated.log')).size > 0);
      await delay(1100);
      assert.deepEqual(run.retries, []);
      assert.equal(run.starts().length, 1);
    }),
    ...['foreign', 'unproven'].map(scenario => t.test(`${scenario} command evidence keeps the ordinary deadline`, { timeout: 39_000 }, async t => {
      const run = await open(t, scenario);
      assert.equal((await run.done()).interrupted, true);
      const elapsed = (performance.now() - run.begin) / 1000;
      t.diagnostic(`Elapsed ${elapsed.toFixed(1)}s`);
      assert.ok(elapsed >= 30 && elapsed < 36);
      assert.match(run.errors().join('\n'), new RegExp(timeoutError));
    })),
    t.test('explicit stop interrupts the owned child promptly during the allowance', { timeout: 41_000 }, async t => {
      const run = await open(t, 'stop');
      const port = await endpoint(run.dir);
      assert.match(await occupant(port), /^\d+$/);
      await delay(31_000);
      assert.equal(run.runtime.active, true);
      const stop = performance.now();
      await run.runtime.stop();
      assert.equal((await run.done()).interrupted, true);
      assert.ok(performance.now() - stop < 5000);
      assert.deepEqual(run.errors(), []);
      await waitForEndpointClosed(port);
    }),
    t.test('a pending native approval stays open past the allowance, then answers once', { timeout: 46_000 }, async t => {
      const run = await open(t, 'approval');
      const request = await until(() => run.state.interaction);
      await delay(39_000);
      assert.equal(run.state.interaction?.id, request.id);
      assert.deepEqual(run.errors(), []);
      run.runtime.respond(request.id, { decision: 'accept' });
      assert.equal((await run.done()).interrupted, false);
      assert.throws(() => run.runtime.respond(request.id, { decision: 'accept' }), /no longer pending/);
      assert.equal(run.starts().length, 1);
    }),
    t.test('an automatic approval wake is never opted in or replayed', { timeout: 38_000 }, async t => {
      const run = await open(t, 'notice', { text: directive }, { automatic: true, approvalNotice: true, valid: () => true, admitted() {} });
      assert.equal((await run.done()).interrupted, false);
      assert.match(run.errors().join('\n'), new RegExp(timeoutError));
      assert.deepEqual(run.starts(), [[{ type: 'text', text: directive }]]);
      await delay(1100);
      assert.deepEqual(run.retries, []);
      assert.equal(run.state.lastMessage, null);
    }),
  ]);
});
