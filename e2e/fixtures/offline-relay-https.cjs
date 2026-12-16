const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { listAgentStates } = require('../../out/backend/channel');
const { AppServerRpc } = require('../../out/backend/providers/rpc');
const { saveSession, sessionRecord } = require('../../out/backend/providers/store');
const { detachedReceipts } = require('../../out/backend/detachedOwner');

module.exports = async function exerciseOfflineRelay({ t, store, workspace, sign, post, connect, session }) {
  const checkpoint = path.join(workspace, 'offline-fixture.json');
  const text = 'Inspect the winter stock ledger.';
  const operationId = 'offline-stock';
  const send = (sender, sessionId, operation = operationId) =>
    sender.socket.request({ type: 'requestRelay', operationId: operation, sessionId, text, agentToken: sender.token });
  const rpc = AppServerRpc.prototype.request;
  const writes = [];
  const wrong = new Map();
  const resumeRaces = new Map();
  const deadlines = new Map();
  const crossedDeadlines = new Set();
  let lostTurn;
  AppServerRpc.prototype.request = async function(method, params, before, after, proven) {
    const track = ['thread/resume', 'thread/start', 'turn/start'].includes(method);
    const expire = method === 'thread/resume' && deadlines.get(params.threadId);
    const check = expire ? () => {
      const snapshot = store.identitySnapshot;
      const wallClock = Date.now;
      const monotonic = Object.getOwnPropertyDescriptor(performance, 'now');
      const ticks = performance.now.bind(performance);
      store.identitySnapshot = function (...args) {
        const value = snapshot.apply(this, args);
        crossedDeadlines.add(expire);
        if (expire === 'ticket') Object.defineProperty(performance, 'now', { configurable: true, value: () => ticks() + 31_000 });
        else Date.now = () => wallClock() + 121_000;
        return value;
      };
      try { before?.(); }
      finally {
        store.identitySnapshot = snapshot;
        Date.now = wallClock;
        if (monotonic) Object.defineProperty(performance, 'now', monotonic);
        else delete performance.now;
      }
    } : before;
    const result = await rpc.call(this, method, params, check, () => {
      if (track) writes.push({ method, params });
      after?.();
    }, proven && (value => {
      if (method === 'turn/start' && params.threadId === lostTurn) throw Error('Synthetic lost offline acknowledgment');
      proven(value);
    }));
    if (method !== 'thread/resume') return result;
    resumeRaces.get(params.threadId)?.(this);
    const change = wrong.get(params.threadId);
    return change ? { ...result, ...change.reply, thread: { ...result.thread, ...change.thread } } : result;
  };
  t.after(() => { AppServerRpc.prototype.request = rpc; });
  const ledger = detachedReceipts(store.file);
  if (process.env.ARGUS_TEST_OFFLINE_RELAY === 'reopen') {
    const saved = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
    const socket = await connect(saved.sender);
    const attached = await socket.request({ type: 'getSessionControl' });
    assert.equal(attached.sessionId, saved.sender);
    const state = listAgentStates().find(entry => entry.sessionId === saved.sender);
    const sender = { socket, token: state.agentToken };
    const replay = await send(sender, saved.target);
    assert.equal(replay.relay.id, saved.request);
    assert.equal(replay.relay.disposition, 'approved');
    assert.equal(replay.relay.nativeDisposition, 'terminal');
    const abandoned = await send(sender, saved.pendingTarget, 'offline-unconfirmed');
    assert.equal(abandoned.relay.disposition, 'unavailable');
    assert.equal((await post('prepare-relay', { id: abandoned.relay.id, action: 'approve' })).status, 409);
    const ambiguous = await send(sender, saved.unknownTarget, 'offline-lost-ack');
    assert.equal(ambiguous.relay.nativeDisposition, 'dispatch-unknown');
    assert.deepEqual(writes, []);
    return;
  }

  const sender = await session();
  writes.length = 0;
  const nativeWorkspaces = {};
  const node = (id, goal, dir = workspace) => ({ id, role: 'orchestrator', providerId: 'codex', workspace: dir,
    company: 'inventory', goal, title: goal, createdAt: 1, updatedAt: 1 });
  store.putNodes([node(sender.id, 'orders')]);
  function offline(cwd = workspace, recordedId, nativeWorkspace = workspace, graphWorkspace = workspace) {
    const id = 'codex:' + randomUUID();
    store.putNodes([node(id, 'stock', graphWorkspace)]);
    saveSession({ id: recordedId ?? id, cwd, selection: { ...sender.state.selection }, title: 'Saved stock', updatedAt: 1 });
    nativeWorkspaces[id.slice(6)] = nativeWorkspace;
    fs.writeFileSync(path.join(workspace, 'offline-native-workspaces.json'), JSON.stringify(nativeWorkspaces));
    return id;
  }
  const prepare = async request => {
    assert.equal(request.ok, true, JSON.stringify(request));
    const ticket = await post('prepare-relay', { id: request.relay.id, action: 'approve',
      offlineResume: { company: 'inventory', goal: 'stock' } });
    assert.equal(ticket.status, 200, JSON.stringify(ticket.body));
    return ticket.body;
  };
  const confirm = ticket => post('confirm-relay', { handle: ticket.handle, assertion: sign(ticket.challenge) });
  const focused = process.env.ARGUS_TEST_OFFLINE_CORRECTION_CASE;
  for (const deadline of ['ticket', 'request']) {
    if (focused && focused !== deadline) continue;
    const target = offline();
    const ticket = await prepare(await send(sender, target, 'deadline-' + deadline));
    deadlines.set(target.slice(6), deadline);
    const result = await confirm(ticket);
    assert.ok(crossedDeadlines.has(deadline), 'deadline crossed during the native resume write guard');
    assert.deepEqual(writes, [], deadline + ' deadline must fence native resume and turn');
    assert.equal(result.body.disposition, 'refused');
    assert.equal(ledger.relayReceipt(ticket.preview.id).native, null);
    const db = new DatabaseSync(store.file + '.detached.sqlite', { readOnly: true });
    try { assert.equal(db.prepare('SELECT operation FROM detached_send_v1 WHERE session=?').get(target), undefined); }
    finally { db.close(); }
  }
  const identityCases = ['graph-cwd', 'thread-cwd', 'effective-cwd'];
  if (process.platform === 'win32' && (!focused || identityCases.includes(focused))) {
    const alias = path.join(path.dirname(workspace), path.basename(workspace).toUpperCase());
    const alternate = fs.mkdtempSync(path.join(workspace, 'alternate-directory-'));
    const stat = fs.statSync, realpath = fs.realpathSync.native;
    // Model a case-sensitive directory on Windows using a second real directory's file ID.
    fs.realpathSync.native = (file, ...args) => file === alias ? alias : realpath(file, ...args);
    fs.statSync = (file, ...args) => stat(file === alias ? alternate : file, ...args);
    try {
      for (const label of identityCases) {
        if (focused && focused !== label) continue;
        const target = offline(workspace, undefined, workspace, label === 'graph-cwd' ? alias : workspace);
        const proposal = await send(sender, target, label);
        if (label === 'graph-cwd') {
          assert.equal(proposal.ok, false, 'different physical graph workspace must refuse');
          assert.deepEqual(writes, []);
          continue;
        }
        wrong.set(target.slice(6), label === 'thread-cwd' ? { thread: { cwd: alias } } : { reply: { cwd: alias } });
        const ticket = await prepare(proposal);
        assert.equal((await confirm(ticket)).body.disposition, 'refused', label);
        assert.equal(ledger.relayReceipt(ticket.preview.id).native, null);
        assert.deepEqual(writes.splice(0).map(write => write.method), ['thread/resume']);
      }
    } finally {
      fs.realpathSync.native = realpath;
      fs.statSync = stat;
    }
  }
  if (focused) return;
  const foreign = path.dirname(workspace);
  for (const target of ['codex:' + randomUUID(), offline(foreign), offline(workspace, 'codex:' + randomUUID())]) {
    assert.equal((await send(sender, target, 'unknown-stock')).ok, false);
  }
  const ambiguous = offline();
  const catalog = path.join(path.dirname(process.env.ARGUS_CONFIG), 'argus-provider-sessions.json');
  const entries = JSON.parse(fs.readFileSync(catalog, 'utf8'));
  fs.writeFileSync(catalog, JSON.stringify([...entries, sessionRecord(ambiguous)]));
  assert.equal((await send(sender, ambiguous, 'ambiguous-stock')).ok, false);
  const uncertain = offline();
  assert.equal(ledger.claim('offline-prior', uncertain, 'prior', 'prior', 1), true);
  ledger.beforeWrite('offline-prior');
  assert.equal((await send(sender, uncertain, 'uncertain-stock')).ok, false);
  assert.deepEqual(writes, []);

  const raced = offline();
  const stale = await prepare(await send(sender, raced, 'raced-stock'));
  const racedSocket = await connect(raced);
  assert.equal((await racedSocket.request({ type: 'getSessionControl' })).sessionId, raced);
  assert.equal((await confirm(stale)).body.disposition, 'refused');
  assert.deepEqual(writes, []);

  for (const [label, change] of [
    ['identity', { thread: { id: randomUUID() } }],
    ['workspace', {}],
    ['busy', { thread: { status: { type: 'active' } } }],
    ['sandbox', { reply: { sandbox: { type: 'workspaceWrite' } } }],
  ]) {
    const target = offline(workspace, undefined, label === 'workspace' ? foreign : workspace);
    wrong.set(target.slice(6), change);
    const ticket = await prepare(await send(sender, target, 'mismatch-stock-' + label));
    assert.equal((await confirm(ticket)).body.disposition, 'refused');
    assert.equal(ledger.relayReceipt(ticket.preview.id).native, null);
    assert.deepEqual(writes.splice(0).map(write => write.method), ['thread/resume']);
    assert.equal(listAgentStates().find(state => state.sessionId === target)?.runtime?.liveRelayThread, undefined);
    assert.equal(sessionRecord(target).updatedAt, 1);
  }
  for (const label of ['stop', 'activity']) {
    const target = offline();
    resumeRaces.set(target.slice(6), provider => {
      if (label === 'stop') store.setUserStopped(target, true);
      else provider.onMessage('thread/status/changed', { threadId: target.slice(6), status: { type: 'active' } });
    });
    const ticket = await prepare(await send(sender, target, 'race-stock-' + label));
    assert.equal((await confirm(ticket)).body.disposition, 'refused');
    assert.equal(ledger.relayReceipt(ticket.preview.id).native, null);
    assert.deepEqual(writes.splice(0).map(write => write.method), ['thread/resume']);
  }

  const pendingTarget = offline();
  assert.equal((await send(sender, pendingTarget, 'offline-unconfirmed')).relay.disposition, 'pending');
  const target = offline();
  const edges = store.snapshot().edges;
  const original = await send(sender, target);
  assert.equal(original.relay.disposition, 'pending');
  assert.deepEqual((await send(sender, target)).relay, original.relay);
  assert.deepEqual(writes, []);
  assert.equal((await post('prepare-relay', { id: original.relay.id, action: 'approve' })).status, 409);
  assert.equal((await post('prepare-relay', { id: original.relay.id, action: 'approve',
    offlineResume: { company: 'inventory', goal: 'orders' } })).status, 409);
  const ticket = await prepare(original);
  assert.deepEqual(ticket.preview.offlineScope, { company: 'inventory', goal: 'stock' });
  assert.equal(ticket.preview.target, target);
  assert.equal(ticket.preview.workspace, workspace);
  assert.equal(ticket.preview.text, text);
  const result = await confirm(ticket);
  assert.equal(result.body.disposition, 'admitted', JSON.stringify(result));
  assert.deepEqual(writes.map(write => write.method), ['thread/resume', 'turn/start']);
  const [resume, turn] = writes.map(write => write.params);
  assert.equal(resume.threadId, target.slice(6));
  assert.equal(resume.cwd, undefined);
  assert.equal(resume.excludeTurns, true);
  assert.equal(resume.sandbox, 'read-only');
  assert.equal(turn.threadId, resume.threadId);
  assert.equal(turn.sandboxPolicy.type, 'readOnly');
  assert.ok(turn.input[0].text.endsWith(text));
  for (let i = 0; i < 100 && ledger.relayReceipt(original.relay.id).native !== 'terminal'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await send(sender, target)).relay.nativeDisposition, 'terminal');
  assert.equal((await confirm(ticket)).status, 409);
  assert.equal(writes.length, 2);
  assert.deepEqual(store.snapshot().edges, edges);
  assert.equal(sessionRecord(target).updatedAt, 1);
  assert.doesNotMatch(JSON.stringify(require('../../out/backend/sessionJournal').sessionJournal.read(target, undefined, true)), /winter stock ledger/);
  writes.length = 0;
  const unknownTarget = offline();
  lostTurn = unknownTarget.slice(6);
  const unknown = await prepare(await send(sender, unknownTarget, 'offline-lost-ack'));
  assert.equal((await confirm(unknown)).body.disposition, 'outcome-unknown');
  assert.equal((await send(sender, unknownTarget, 'offline-lost-ack')).relay.nativeDisposition, 'dispatch-unknown');
  assert.equal((await confirm(unknown)).status, 409);
  assert.deepEqual(writes.map(write => write.method), ['thread/resume', 'turn/start']);
  fs.writeFileSync(checkpoint, JSON.stringify({ request: original.relay.id, sender: sender.id, target, pendingTarget, unknownTarget }));
};
