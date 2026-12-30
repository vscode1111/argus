// SP-A14: a daemon restarted in the middle of a pilot turn left its journal row open until the host rebooted, and every
// later send was refused. The row is finished once the provider process that ran the turn is proven gone; while that
// process runs, the refusal names it. Only processes started here are ever stopped.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-dead-turns-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
fs.writeFileSync(process.env.ARGUS_CONFIG, '{}');

const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock } = require(path.join(out, 'backend/hubInterlock'));
const { HubAdapter } = require(path.join(out, 'backend/hubAdapter'));
const { recordTurnProcess, recoverDeadTurns } = require(path.join(out, 'backend/hubDeadTurns'));
const { findProviderProcess, killCliProcess, processTable, sameProcess } = require(path.join(out, 'backend/processes'));

const COMPANY = 'scub111g';
const SUPER = 'claude:super1';
const SELECTION = { providerId: 'claude', model: 'm-1', effort: 'medium', thinking: true };
const OLD_DAEMON = 900_001;
const CLI = { pid: 900_010, startedAt: 5_000, name: 'claude.exe' };
const windows = process.platform === 'win32';
const started = new Set();

after(() => {
  for (const pid of started) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

let files = 0;
function newStore() {
  const store = new HubInterlockStore(path.join(dir, `store-${++files}.sqlite`));
  store.setCompanyMode(COMPANY, 'hub', 1);
  store.recordFirst(SUPER, 'plain');
  store.beginTransition(SUPER, 'adopt', 't-super', COMPANY);
  store.resolveTransition(SUPER, 't-super', 'commit', { bindingGeneration: 1, selection: SELECTION, mode: 'edit',
    node: { nodeKey: 'super', role: 'super', workspace: 'D:/w/super' } });
  return store;
}

function openTurn(store, { pid = OLD_DAEMON, provider = CLI } = {}) {
  store.reserve('op:turn', SUPER, 'digest', { pid, instance: 'old-daemon' });
  store.claimIntent('op:turn', () => undefined);
  store.markAdmitted('op:turn');
  if (provider) store.recordProvider('op:turn', provider);
}

function table(...procs) {
  const rows = procs.map(proc => ({ ppid: 0, cpuSeconds: 0, cpuPercent: null, memBytes: 0, command: '', ...proc }));
  return { at: 9e15, all: new Map(rows.map(proc => [proc.pid, proc])), clis: rows.filter(proc => proc.name === 'claude.exe') };
}

const recover = (store, ...procs) => recoverDeadTurns(store, COMPANY, async () => table(...procs));
const state = store => store.journal('op:turn').state;

test('a turn is finished once its daemon and its provider process are both gone', async () => {
  const store = newStore();
  openTurn(store);

  assert.deepEqual(await recover(store), []);

  assert.deepEqual([state(store), store.journal('op:turn').outcome], ['terminal', 'owner_lost']);
});

test('a turn whose provider process still runs stays open and is reported', async () => {
  const store = newStore();
  openTurn(store);

  assert.deepEqual(await recover(store, CLI), [{ opKey: 'op:turn', ...CLI }]);

  assert.equal(state(store), 'admitted');
});

test('a live daemon keeps its turn even when the provider process is gone', async () => {
  const store = newStore();
  openTurn(store);

  await recover(store, { pid: OLD_DAEMON, startedAt: 1_000, name: 'node.exe' });

  assert.equal(state(store), 'admitted');
});

test('reused PIDs of the daemon and the provider do not keep the turn open', async () => {
  const store = newStore();
  openTurn(store);
  const later = Date.now() + 60_000;

  await recover(store, { pid: OLD_DAEMON, startedAt: later, name: 'node.exe' }, { ...CLI, startedAt: later });

  assert.equal(state(store), 'terminal');
});

test('missing evidence keeps the turn open', async () => {
  const unrecorded = newStore();
  openTurn(unrecorded, { provider: null });
  unrecorded.recordProvider('op:other', CLI);
  await recover(unrecorded);
  assert.equal(state(unrecorded), 'admitted', 'no process was recorded for the turn');

  const unreadable = newStore();
  openTurn(unreadable);
  await recoverDeadTurns(unreadable, COMPANY, async () => undefined);
  assert.equal(state(unreadable), 'admitted', 'the process list could not be read');

  await recover(unreadable, { pid: OLD_DAEMON, startedAt: 9e15, name: 'node.exe' });
  assert.equal(state(unreadable), 'admitted', 'the start time of the daemon PID is unreadable');

  await recover(unreadable, { ...CLI, startedAt: 9e15 });
  assert.equal(state(unreadable), 'admitted', 'the start time of the provider PID is unreadable');
});

test('the turns of this daemon never cause a process listing', async () => {
  const store = newStore();
  openTurn(store, { pid: process.pid });

  await recoverDeadTurns(store, COMPANY, () => assert.fail('listed'));

  assert.equal(state(store), 'admitted');
});

test('the provider is the CLI below the launcher, not a CLI it started itself', () => {
  const shell = { pid: 10, startedAt: 1, name: 'cmd.exe' };
  const cli = { pid: 11, ppid: 10, startedAt: 2, name: 'claude.exe' };
  const nested = { pid: 13, ppid: 12, startedAt: 4, name: 'claude.exe' };
  const tree = table(shell, cli, { pid: 12, ppid: 11, startedAt: 3, name: 'bash.exe' }, nested);

  assert.deepEqual(findProviderProcess(tree, 10), { pid: 11, startedAt: 2, name: 'claude.exe' });
  assert.deepEqual(findProviderProcess(tree, 11), { pid: 11, startedAt: 2, name: 'claude.exe' });
  assert.equal(findProviderProcess(tree, 99), undefined);
  assert.equal(findProviderProcess(table(shell, cli, { ...cli, pid: 14 }), 10), undefined, 'two candidates prove nothing');
});

test('a provider that appears late is still recorded, and one that exits meanwhile is not', async () => {
  const store = newStore();
  openTurn(store, { provider: null });
  const proc = { pid: 10, exitCode: null, signalCode: null };
  const shell = { pid: 10, startedAt: 1, name: 'cmd.exe' };
  const cli = { pid: 11, ppid: 10, startedAt: 2, name: 'claude.exe' };
  const reads = [table(shell), table(shell, cli)];

  await recordTurnProcess(store, 'op:turn', proc, async () => reads.shift(), [0, 1]);
  assert.deepEqual(store.foreignDispatches(COMPANY)[0].provider, { pid: 11, startedAt: 2, name: 'claude.exe' });

  const gone = newStore();
  openTurn(gone, { provider: null });
  const exiting = { pid: 10, exitCode: null, signalCode: null };
  await recordTurnProcess(gone, 'op:turn', exiting, async () => {
    exiting.exitCode = 0;
    return table(shell, cli);
  }, [0]);
  assert.deepEqual(gone.foreignDispatches(COMPANY), []);
});

test('recording never runs before the caller continues, and a finished turn is not looked up', async () => {
  const store = newStore();
  openTurn(store, { provider: null });
  const proc = { pid: 10, exitCode: null, signalCode: null };
  let reads = 0;
  const read = async () => {
    reads++;
    return undefined;
  };

  const recording = recordTurnProcess(store, 'op:turn', proc, read, [0]);
  assert.equal(reads, 0, 'the turn is written before any process listing starts');
  await recording;
  assert.equal(reads, 1);

  store.markTerminal('op:turn', 'success');
  await recordTurnProcess(store, 'op:turn', proc, read, [0]);
  assert.equal(reads, 1);
});

async function until(check, label) {
  const deadline = Date.now() + 40_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, label);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

test('a restart in the middle of a turn: the refusal names the live process, and stopping it reopens the session', { timeout: 120_000 }, async () => {
  const store = newStore();
  const cli = path.join(dir, windows ? 'claude.exe' : 'claude');
  fs.copyFileSync(process.execPath, cli);
  fs.chmodSync(cli, 0o755);
  // The old daemon: starts the CLI through a shell, as Argus does, and records the turn.
  const daemon = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const { HubInterlockStore } = require(process.argv[1]);
    const store = new HubInterlockStore(process.argv[2]);
    store.reserve('op:turn', process.argv[4], 'digest', { pid: process.pid, instance: 'old-daemon' });
    store.claimIntent('op:turn', () => undefined);
    const proc = spawn('"' + process.argv[3] + '" -e "setInterval(Date, 1000)"', { shell: true, stdio: 'ignore', windowsHide: true });
    store.observeProviderEnd('op:turn', proc, () => false);
    store.markAdmitted('op:turn');
    setInterval(Date, 1000);`, path.join(out, 'backend/hubInterlockStore'), store.file, cli, SUPER], { stdio: 'inherit', windowsHide: true });
  started.add(daemon.pid);

  let provider;
  await until(() => {
    provider = store.foreignDispatches(COMPANY)[0]?.provider;
    return provider;
  }, 'the provider process was recorded');
  started.add(provider.pid);
  assert.equal(provider.name, path.basename(cli));
  daemon.kill('SIGKILL');
  await new Promise(resolve => daemon.once('exit', resolve));
  started.delete(daemon.pid);

  const facts = [];
  const hub = {
    lookup: async operationKey => ({ operationKey, state: 'admitted', version: 3 }),
    report: async fact => { facts.push(fact); },
    admit: async request => ({ result: 'authorized', operationKey: request.operationKey, windowMs: 10_000, bindingGeneration: 1 }),
  };
  const interlock = new HubInterlock({ store, hub, evidenceOf: () => ({ kind: 'none' }), pilotCompany: COMPANY,
    reconcilePilot: () => HubAdapter.reconcile(store, hub, COMPANY) });
  const session = { sessionId: SUPER, runtime: undefined, selection: SELECTION };
  const admit = () => {
    const input = { text: 'continue', mode: 'edit' };
    interlock.tagPrincipal(input, 'owner-ui');
    return interlock.route(session, input, { active: false }).admit();
  };

  await assert.rejects(admit, error => {
    assert.equal(error.code, 'hub_dispatch_pending');
    assert.match(error.message, new RegExp(`still running in this session \\(${provider.name}, PID ${provider.pid}\\)`));
    assert.deepEqual(error.previousTurn, provider);
    return true;
  });
  assert.equal(state(store), 'admitted');

  const wrong = await killCliProcess(provider.pid, provider.startedAt - 60_000);
  assert.deepEqual([wrong.killed, wrong.error], [false, 'the process has already ended']);
  assert.ok(sameProcess(await processTable(), provider), 'a different start time stops nothing');

  await killCliProcess(provider.pid, provider.startedAt);
  await until(async () => !sameProcess(await processTable(), provider), 'the previous turn was stopped');
  started.delete(provider.pid);

  const gate = await admit();
  gate.close();
  assert.deepEqual([state(store), store.journal('op:turn').outcome], ['acknowledged', 'owner_lost']);
  assert.deepEqual(facts.filter(fact => fact.operationKey === 'op:turn').map(fact => [fact.state, fact.outcome]), [['terminal', 'owner_lost']]);
  assert.equal(providerRows(store), 0, 'the finished turn leaves no provider record');
});

const providerRows = store => store.database(db => db.prepare('SELECT COUNT(*) AS n FROM hub_dispatch_provider').get().n);

test('a provider record lives only while its turn may run, and an old store drops leftovers on open', async () => {
  const store = newStore();
  openTurn(store);
  assert.equal(providerRows(store), 1);
  await recover(store);
  assert.equal(state(store), 'terminal');
  assert.equal(providerRows(store), 0, 'leaving intent/admitted deletes the record');

  // A store written before the pruning keeps a record of a finished turn; the next open removes it.
  store.database(db => db.prepare('INSERT INTO hub_dispatch_provider VALUES(?,?,?,?)').run('op:turn', CLI.pid, CLI.startedAt, CLI.name));
  assert.equal(providerRows(store), 1);
  assert.equal(providerRows(new HubInterlockStore(store.file)), 0);
});

test('the refusal names another session whose turn blocks the company', async () => {
  const store = newStore();
  const previous = { pid: 4242, startedAt: 7_000, name: 'claude.exe' };
  const reconcilePilot = async () => {
    throw Object.assign(new Error('pending'), { code: 'hub_dispatch_pending', previousTurn: { ...previous, session: 'claude:otherworker-1' } });
  };
  const hub = { lookup: async () => undefined, report: async () => {}, admit: async () => { throw Error('not reached'); } };
  const interlock = new HubInterlock({ store, hub, evidenceOf: () => ({ kind: 'none' }), pilotCompany: COMPANY, reconcilePilot });
  const input = { text: 'continue', mode: 'edit' };
  interlock.tagPrincipal(input, 'owner-ui');
  await assert.rejects(() => interlock.route({ sessionId: SUPER, runtime: undefined, selection: SELECTION }, input, { active: false }).admit(),
    error => {
      assert.match(error.message, /still running in session otherwor \(claude\.exe, PID 4242\)$/);
      assert.deepEqual(error.previousTurn, previous, 'the client still gets only the process to stop');
      return true;
    });
});

test('recovery reuses a listing for a few seconds, recording and a default read stay fresh', async () => {
  const first = await processTable(3_000);
  assert.ok(first);
  assert.equal(await processTable(3_000), first, 'a retry inside the window reuses the listing');
  assert.notEqual(await processTable(), first, 'the default read is fresh');
});
