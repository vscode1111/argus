const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { homedir } = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID, generateKeyPairSync } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const WebSocket = require('ws');
const { listAgentStates } = require('../../out/backend/channel');
const { AppServerRpc } = require('../../out/backend/providers/rpc');

function verifyLegacyReceipts(workspace) {
  const file = path.join(workspace, 'old-relay.sqlite');
  const { DetachedReceipts, provisionDetachedReceipts } = require('../../out/backend/detachedReceipt');
  const ledgerId = randomUUID();
  provisionDetachedReceipts(file, ledgerId);
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE detached_relay (id TEXT PRIMARY KEY, request TEXT, disposition TEXT, actor TEXT, enrollment TEXT, decided_at INTEGER)');
    const insert = db.prepare('INSERT INTO detached_relay VALUES (?,?,?,NULL,NULL,NULL)');
    const native = db.prepare('INSERT INTO detached_send_v1 VALUES (?,?,?,?,0,?,?,?,?)');
    const target = 'codex:inventory-review';
    const request = { target, digest: 'relay-digest', graphProof: 'relay-proof' };
    insert.run('old-approved', JSON.stringify(request), 'approved');
    insert.run('old-cancelled', JSON.stringify(request), 'cancelled');
    native.run('old-approved', target, request.graphProof, request.digest, 'old-boot', 'dispatch-unknown', null, null);
    native.run('old-cancelled', 'codex:unrelated', 'a4-proof', 'a4-digest', 'old-boot', 'terminal', 'a4-turn', 'success');
  } finally { db.close(); }
  const receipts = new DetachedReceipts(file, ledgerId, () => true);
  receipts.enableRelay();
  assert.equal(receipts.relayReceipt('old-approved').native, 'dispatch-unknown');
  assert.equal(receipts.relayReceipt('old-cancelled').native, null);
  assert.equal(receipts.lookup('old-cancelled', 'a4-proof').turnId, 'a4-turn');
  assert.equal(receipts.claim('old-approved', 'codex:unrelated', 'a4-new', 'new-digest', 1), true);
  const reopened = new DetachedReceipts(file, ledgerId, () => true);
  reopened.enableRelay();
  assert.equal(reopened.relayReceipt('old-approved').native, 'dispatch-unknown');
  assert.equal(reopened.lookup('old-approved', 'a4-new').status, 'prepared');
}

module.exports = async function exerciseRelay({ t, server, store, workspace, origin, call, login, token, sign,
  keys, id, serverCert, clientCert, otherCert }) {
  const post = (route, body, options) => call(route, body, { token, ...options });
  async function connect(sessionId) {
    const url = new URL('/agent', origin.replace('https:', 'wss:'));
    url.searchParams.set('nonce', server.nonce);
    url.searchParams.set('dir', workspace);
    url.searchParams.set('panel', randomUUID());
    if (sessionId) url.searchParams.set('session', sessionId);
    const ws = new WebSocket(url, { ca: serverCert.ca, cert: clientCert.cert, key: clientCert.key });
    t.after(() => ws.terminate());
    const frames = [];
    ws.on('message', message => frames.push(JSON.parse(message)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    async function wait(predicate, label = 'frame') {
      for (let i = 0; i < 500; i++) {
        const index = frames.findIndex(predicate);
        if (index !== -1) return frames.splice(index, 1)[0];
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw Error('Relay fixture ' + label + ' timed out');
    }
    const send = message => ws.send(JSON.stringify(message));
    return { send, wait, count: predicate => frames.filter(predicate).length, clear: () => { frames.length = 0; }, async request(message) {
      const requestId = randomUUID();
      send({ ...message, requestId });
      return wait(frame => frame.requestId === requestId);
    } };
  }
  async function session() {
    const socket = await connect();
    assert.equal((await socket.request({ type: 'configureSession', providerId: 'codex', model: 'inventory-model', effort: 'low' })).type, 'sessionConfigured');
    socket.send({ type: 'send', text: 'List inventory', mode: 'edit' });
    const identity = await socket.wait(frame => frame.type === 'sessionId');
    await socket.wait(frame => frame.type === 'done');
    const state = listAgentStates().find(entry => entry.sessionId === identity.id);
    assert.ok(state?.agentToken);
    return { socket, state, id: identity.id, token: state.agentToken };
  }
  if (['dispatch', 'reopen'].includes(process.env.ARGUS_TEST_OFFLINE_RELAY)) {
    await require('./offline-relay-https.cjs')({ t, server, store, workspace, origin, sign, post, connect, session,
      clientCert, id, keys });
    return;
  }
  verifyLegacyReceipts(workspace);
  const sender = await session(), target = await session();
  const node = (current, goal) => ({ id: current.id, role: 'orchestrator', providerId: 'codex', workspace,
    company: 'inventory', goal, title: goal, createdAt: 1, updatedAt: 1 });
  store.putNodes([node(sender, 'orders'), node(target, 'stock')]);
  store.updateScope('inventory', 'stock', {
    version: 1, goal: { title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
    workers: {}, reviewCycles: []
  }, 0);
  const rpc = AppServerRpc.prototype.request;
  const push = require('../../out/backend/webPush');
  const notifyPush = push.notifyPush, notifications = [];
  push.notifyPush = (state, event) => {
    if (state === target.state && event.type === 'done') notifications.push(push.pushMessageFor(state, event));
  };
  t.after(() => { push.notifyPush = notifyPush; });
  const writes = [], automaticSandboxes = [];
  const retryInputs = [];
  let gate, loseAcknowledgement = false, lateRelay;
  AppServerRpc.prototype.request = async function(method, params, before, after, proven) {
    const text = params.input?.[0]?.text;
    if (!text?.startsWith('🤖 From session ')) {
      if (process.env.ARGUS_TEST_RELAY_RETRY === '1' && method === 'turn/start' && params.threadId === target.id.slice(6)) {
        return rpc.call(this, method, params, before, () => { retryInputs.push(text); after?.(); }, proven);
      }
      if (lateRelay && method === 'turn/start' && params.threadId === target.id.slice(6)) {
        this.onMessage('item/agentMessage/delta', lateRelay);
        this.onMessage('turn/completed', { threadId: lateRelay.threadId, turn: { id: lateRelay.turnId, status: 'interrupted' } });
        lateRelay = undefined;
      }
      if (method === 'turn/start' && text?.includes('Details: watch --session ' + sender.id)) {
        return rpc.call(this, method, params, before, () => {
          automaticSandboxes.push(params.sandboxPolicy.type);
          after?.();
        }, proven);
      }
      return rpc.call(this, method, params, before, after, proven);
    }
    if (gate) { gate.reached(); await gate.resume; }
    return rpc.call(this, method, params, before, () => { writes.push({ method, params }); after?.(); }, result => {
      if (loseAcknowledgement) throw Error('Synthetic lost native acknowledgment');
      proven(result);
    });
  };
  t.after(() => { AppServerRpc.prototype.request = rpc; });
  const text = 'Compare stock against the closing ledger.';
  const relay = (operationId, options = {}) => sender.socket.request({
    type: 'requestRelay', operationId, sessionId: target.id, agentToken: sender.token, text, ...options
  });
  const cancel = operationId => sender.socket.request({ type: 'cancelRelay', operationId, agentToken: sender.token });
  const prepare = async (requestId, action = 'approve') => {
    const result = await post('prepare-relay', { id: requestId, action });
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.body;
  };
  const confirm = (ticket, proof = sign(ticket.challenge), options) =>
    post('confirm-relay', { handle: ticket.handle, assertion: proof }, options);
  const propose = async op => {
    const result = await relay(op);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.relay.id;
  };
  assert.equal((await relay('forged', { agentToken: 'a'.repeat(64) })).ok, false);
  assert.equal((await relay('noncanonical', { sessionId: target.id.slice(6) })).ok, false);
  assert.equal((await relay('forged-decision', { action: 'approve' })).ok, false);
  assert.equal((await post('list-relays', {}, { client: otherCert })).status, 403);

  const controller = process.env.ARGUS_TEST_CONTROLLER || path.join(homedir(), '.agents', 'skills', 'orchestrate', 'scripts', 'control.js');
  const promptFile = path.join(workspace, 'relay-brief.txt'), discovery = path.join(workspace, 'relay-daemon.json');
  fs.writeFileSync(promptFile, text);
  fs.writeFileSync(discovery, JSON.stringify({ port: server.port, nonce: server.nonce }));
  const submitted = await promisify(execFile)(process.execPath,
    [controller, 'request-relay', '--operation-id', 'browser', '--session', target.id, '--text-file', promptFile],
    { cwd: workspace, env: { ...process.env, ARGUS_AGENT_TOKEN: sender.token, ARGUS_DAEMON_FILE: discovery }, timeout: 10000, windowsHide: true });
  assert.equal(submitted.stdout.includes(text), false);
  const { id: browserRequest, disposition } = JSON.parse(submitted.stdout);
  assert.equal(disposition, 'pending');
  const ledger = require('../../out/backend/detachedOwner').detachedReceipts(store.file);
  const ordinaryTarget = 'codex:other-inventory';
  assert.equal(ledger.claim(browserRequest, ordinaryTarget, 'ordinary', 'ordinary-digest', 1), true);
  ledger.beforeWrite(browserRequest);
  ledger.accepted(browserRequest, 'ordinary-turn-original');
  ledger.terminal(browserRequest, 'ordinary-turn-original', 'success');
  const ordinaryMessage = target.state.lastMessage;
  assert.equal((await relay('browser')).relay.id, browserRequest);
  assert.equal((await relay('browser', { text: 'Changed text.' })).error.code, 'graph_relay_conflict');
  const list = (await post('list-relays', {})).body;
  assert.equal(list.length, 1);
  assert.equal(JSON.stringify(list).includes(text), false);
  const graph = await sender.socket.request({ type: 'getAgentGraph' });
  assert.equal(JSON.stringify(graph).includes(text), false);
  const forged = await prepare(browserRequest);
  const wrongKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  assert.equal((await confirm(forged, sign(forged.challenge, wrongKey))).status, 409);
  const otherSession = await call('login', login);
  const first = await prepare(browserRequest), second = await prepare(browserRequest, 'reject');
  assert.equal((await confirm(first, sign(first.challenge), { token: otherSession.body.token })).status, 409);
  assert.equal((await confirm(second, sign(first.challenge))).status, 409);
  assert.equal(writes.length, 0);

  const { chromium } = require('playwright');
  const browser = await chromium.launch(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, clientCertificates: [
    { origin, cert: Buffer.from(clientCert.cert), key: Buffer.from(clientCert.key) }
  ] });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true
  } });
  await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: {
    credentialId: Buffer.from(id, 'base64url').toString('base64'), isResidentCredential: false, rpId: 'localhost',
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), signCount: 0
  } });
  await page.goto(origin + '/operator/transfer/');
  await page.locator('input[name=user]').fill(login.user);
  await page.locator('input[name=password]').fill(login.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Refresh relay requests' }).click();
  await page.getByLabel('Relay request').selectOption(browserRequest);
  await page.getByRole('button', { name: 'Preview relay', exact: true }).click();
  await page.getByText(text, { exact: true }).waitFor();
  assert.match(await page.locator('#relaySummary').textContent(), new RegExp(target.id));
  assert.equal(writes.length, 0);
  const concurrent = await prepare(browserRequest);
  let reached, resume;
  const atNativeBoundary = new Promise(resolve => { reached = resolve; });
  gate = { reached, resume: new Promise(resolve => { resume = resolve; }) };
  const browserResponse = page.waitForResponse(response => response.url().endsWith('/confirm-relay'));
  await page.getByRole('button', { name: 'Confirm relay action with passkey' }).click();
  await Promise.race([atNativeBoundary, browserResponse.then(() => { throw Error('Relay completed before native hold'); })]);
  try { assert.equal((await confirm(concurrent)).status, 409); }
  finally { gate = undefined; resume(); }
  const delivered = await browserResponse;
  assert.equal(delivered.status(), 200);
  assert.equal((await delivered.json()).disposition, 'admitted');
  assert.equal((await target.socket.wait(frame => frame.type === 'done')).relayedTurn, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'turn/start');
  assert.equal(writes[0].params.threadId, target.id.slice(6));
  assert.equal(writes[0].params.sandboxPolicy.type, 'readOnly');
  assert.equal(writes[0].params.input[0].text, `🤖 From session ${sender.id} on the owner's behalf.\n\n${text}`);
  assert.ok((await target.socket.wait(frame => frame.type === 'text_chunk' && frame.text?.includes(text))).text);
  const journal = require('../../out/backend/sessionJournal').sessionJournal.read(target.id, undefined, true);
  assert.equal(JSON.stringify(journal).includes(text), false);
  assert.equal((await relay('browser')).relay.disposition, 'approved');
  assert.equal(ledger.lookup(browserRequest, 'ordinary', 'ordinary-digest').turnId, 'ordinary-turn-original');
  assert.deepEqual(target.state.lastMessage, ordinaryMessage);
  assert.equal(target.state.lastInputMode, 'edit');
  assert.equal(notifications.at(-1).body, 'Relayed turn complete');
  if (process.env.ARGUS_TEST_RELAY_RETRY === '1') {
    const root = path.resolve(__dirname, '../..');
    const { build, loadConfigFromFile } = await import('vite');
    const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'webview/vite.config.ts'));
    const bundle = await build({ ...loaded.config, configFile: false,
      plugins: loaded.config.plugins.filter(plugin => plugin.name !== 'copy-ws-bridge'),
      build: { ...loaded.config.build, write: false } });
    const chat = await context.newPage();
    chat.setDefaultTimeout(7000);
    const types = { 'webview.js': 'text/javascript', 'webview.css': 'text/css', 'agent-flow.js': 'text/javascript' };
    for (const asset of bundle.output) {
      await chat.route(origin + '/' + asset.fileName, route =>
        route.fulfill({ contentType: types[asset.fileName], body: asset.type === 'chunk' ? asset.code : Buffer.from(asset.source) }));
    }
    await chat.addInitScript(() => {
      window.completionBodies = [];
      window.Notification = class {
        static permission = 'granted';
        constructor(_title, options) { window.completionBodies.push(options?.body); }
        close() {}
      };
    });
    const url = new URL('/', origin);
    url.searchParams.set('dir', workspace);
    url.searchParams.set('session', target.id);
    await chat.goto(url.href);
    const ordinary = 'Recount stored inventory.';
    const excluded = 'Compare the disputed inventory.';
    const following = 'Review the new intake.';
    const prompt = chat.getByPlaceholder('Ask Argus');
    const bodies = () => chat.evaluate(() => window.completionBodies);
    async function sendOrdinary(text) {
      target.socket.clear();
      await prompt.fill(text);
      await prompt.press('Enter');
      await target.socket.wait(frame => frame.type === 'done');
      await chat.waitForFunction(body => window.completionBodies.includes(body), text);
    }
    await sendOrdinary(ordinary);
    target.socket.clear();
    const request = await relay('browser-retry', { text: excluded });
    assert.equal((await confirm(await prepare(request.relay.id))).status, 200);
    await target.socket.wait(frame => frame.type === 'done' && frame.relayedTurn === true);
    assert.equal(notifications.at(-1).body, 'Relayed turn complete');
    await chat.getByRole('button', { name: 'Retry', exact: true }).waitFor();
    await chat.waitForFunction(() => window.completionBodies.includes('Relayed turn complete'));
    const before = (await bodies()).length;
    await chat.getByRole('button', { name: 'Retry', exact: true }).click();
    await target.socket.wait(frame => frame.type === 'done' && frame.relayedTurn !== true);
    assert.deepEqual(retryInputs, [ordinary, ordinary]);
    assert.equal(notifications.at(-1).body, ordinary);
    await chat.waitForFunction(count => window.completionBodies.length > count, before);
    assert.deepEqual((await bodies()).slice(before), [ordinary], 'foreground Retry must use the saved ordinary prompt');
    await sendOrdinary(following);
    assert.deepEqual(retryInputs, [ordinary, ordinary, following]);
    assert.equal(notifications.at(-1).body, following);
    assert.equal((await bodies()).some(body => body.includes(excluded)), false);
    return;
  }
  const native = ledger.relayReceipt(browserRequest);
  const readDb = new DatabaseSync(store.file + '.detached.sqlite', { readOnly: true });
  const relayTurn = readDb.prepare('SELECT native FROM detached_send_v1 WHERE session=? AND digest=?')
    .get(target.id, native.request.digest).native;
  readDb.close();
  lateRelay = { threadId: target.id.slice(6), turnId: relayTurn, itemId: randomUUID(), delta: 'Late relay echo ' + text };
  target.socket.clear();
  target.socket.send({ type: 'send', text: 'List intake after relay', mode: 'edit' });
  assert.equal((await target.socket.wait(frame => frame.type === 'done')).relayedTurn, undefined);
  const nextJournal = require('../../out/backend/sessionJournal').sessionJournal.read(target.id, undefined, true);
  assert.doesNotMatch(JSON.stringify(nextJournal), /Late relay echo/);
  assert.match(JSON.stringify(nextJournal), /New ordinary response before acknowledgment/);
  assert.match(JSON.stringify(nextJournal), /Synthetic inventory response/);
  assert.match(notifications.at(-1).body, /List intake after relay/);
  for (const cap of ['frame', 'byte']) {
    lateRelay = { threadId: target.id.slice(6), turnId: relayTurn, itemId: randomUUID(), delta: 'Late relay echo ' + text };
    target.socket.clear();
    target.socket.send({ type: 'send', text: 'Probe relay ' + cap + ' cap', mode: 'edit' });
    const done = await target.socket.wait(frame => frame.type === 'done', cap + ' cap completion');
    assert.equal(done.interrupted, false);
    assert.equal(target.socket.count(frame => frame.type === 'done'), 0);
    assert.equal(target.socket.count(frame => frame.type === 'text_chunk'), cap === 'frame' ? 32 : 4);
    assert.equal(target.state.runtime.active, false);
    assert.doesNotMatch(JSON.stringify(require('../../out/backend/sessionJournal').sessionJournal.read(target.id, undefined, true)), /Late relay echo/);
    target.socket.send({ type: 'send', text: 'Check after ' + cap + ' cap', mode: 'edit' });
    await target.socket.wait(frame => frame.type === 'done');
    assert.equal(target.state.runtime.active, false);
  }
  assert.deepEqual(store.snapshot().edges, []);
  const direct = await sender.socket.request({ type: 'sendDetached', agentToken: sender.token, sessionId: target.id,
    company: 'inventory', goal: 'stock', key: 'review', operationId: 'not-a-child', text });
  assert.equal(direct.ok, false);

  const rejected = await prepare(await propose('owner-reject'), 'reject');
  assert.equal((await confirm(rejected)).body.disposition, 'rejected');
  const expired = await prepare(await propose('expired'));
  const { performance } = require('node:perf_hooks'), now = performance.now.bind(performance);
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + 31_000 });
  try { assert.equal((await confirm(expired)).status, 409); }
  finally { delete performance.now; }
  assert.equal((await cancel('expired')).relay.cancelled, true);
  assert.equal(ledger.claim(expired.preview.id, ordinaryTarget, 'ordinary', 'ordinary-digest', 1), true);
  ledger.beforeWrite(expired.preview.id);
  ledger.accepted(expired.preview.id, 'ordinary-turn');
  ledger.terminal(expired.preview.id, 'ordinary-turn', 'success');
  assert.equal((await relay('expired')).relay.nativeDisposition, undefined);
  const expiredRequest = await prepare(await propose('request-expired'));
  const originalDate = Date.now;
  Date.now = () => originalDate() + 121_000;
  try {
    assert.equal((await post('list-relays', {})).body.length, 0);
    assert.equal((await confirm(expiredRequest)).status, 409);
  } finally { Date.now = originalDate; }

  const busy = await prepare(await propose('became-busy'));
  target.socket.clear();
  target.socket.send({ type: 'send', text: 'Hold inventory' });
  await target.socket.wait(frame => frame.type === 'thinking_start');
  assert.equal((await relay('busy-now')).error.code, 'graph_relay_busy');
  assert.equal((await confirm(busy)).body.disposition, 'refused');
  await target.socket.request({ type: 'stop' });
  await target.socket.wait(frame => frame.type === 'done');
  target.socket.clear();
  target.socket.send({ type: 'send', text: 'List inventory', mode: 'edit' });
  await target.socket.wait(frame => frame.type === 'done');
  assert.equal(target.state.runtime.liveRelayThread, target.id);
  assert.equal((await relay('still-stopped')).error.code, 'graph_relay_target');
  store.setUserStopped(target.id, false);
  const beforeInvalidatedRelays = target.state.lastMessage;

  async function invalidateAtWrite(op, invalidate) {
    const ticket = await prepare(await propose(op));
    let reached, resume;
    const ready = new Promise(resolve => { reached = resolve; });
    gate = { reached, resume: new Promise(resolve => { resume = resolve; }) };
    const confirmation = confirm(ticket);
    await Promise.race([ready, confirmation.then(result => { throw Error(JSON.stringify(result)); })]);
    try { await invalidate(); }
    finally { gate = undefined; resume(); }
    assert.equal((await confirmation).body.disposition, 'refused');
    assert.equal(writes.length, 1);
    assert.equal(ledger.relayReceipt(ticket.preview.id).native, null);
    assert.equal(target.state.lastInputMode, 'edit');
    assert.deepEqual(target.state.lastMessage, beforeInvalidatedRelays);
  }
  await invalidateAtWrite('cancel-at-native', async () => assert.equal((await cancel('cancel-at-native')).relay.cancelled, true));
  await invalidateAtWrite('scope-drift', async () => {
    const scope = store.readScope('inventory', 'stock');
    store.updateScope(scope.company, scope.goal, { ...scope.data, goal: { ...scope.data.goal, title: 'Stock closeout' } }, scope.revision);
  });
  assert.equal(target.state.lastInputMode, 'edit');
  const originalSnapshot = store.identitySnapshot;
  try {
    await invalidateAtWrite('expires-during-graph-read', async () => {
      store.identitySnapshot = function (...args) {
        const result = originalSnapshot.apply(this, args);
        Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + 31_000 });
        return result;
      };
    });
  } finally {
    store.identitySnapshot = originalSnapshot;
    delete performance.now;
  }
  try {
    await invalidateAtWrite('request-expires-during-graph-read', async () => {
      store.identitySnapshot = function (...args) {
        const result = originalSnapshot.apply(this, args);
        Date.now = () => originalDate() + 121_000;
        return result;
      };
    });
  } finally {
    store.identitySnapshot = originalSnapshot;
    Date.now = originalDate;
  }
  const { AgentGraph } = require('../../out/backend/agentGraph');
  const { AgentDelivery } = require('../../out/backend/agentDelivery');
  const reportStore = new AgentGraph(path.join(workspace, 'report-control.sqlite'));
  reportStore.putNodes([node(target, 'stock'), { ...node(sender, 'stock'), role: 'review' }]);
  reportStore.link(target.id, sender.id, 'reviews');
  const automaticModes = [];
  const delivery = new AgentDelivery(reportStore, {
    states: () => [sender.state, target.state],
    acquire: () => ({ state: target.state, release: () => true }),
    send: async (state, input, admission) => {
      assert.ok(admission.valid());
      automaticModes.push(input.mode);
      await state.runtime.send(input, admission);
    },
  }, { coalesce: 0, interval: 0 });
  try {
    target.socket.clear();
    delivery.observe(sender.state, { type: 'done' });
    await delivery.flushParent(target.id);
    await target.socket.wait(frame => frame.type === 'done');
  } finally { delivery.dispose(); }
  assert.deepEqual(automaticModes, ['edit']);
  assert.deepEqual(automaticSandboxes, ['workspaceWrite']);

  // Existing transfer destinations and moved workers are not newly enrolled destinations.
  const worker = await session(), source = await session();
  store.putNodes([{ ...node(worker, 'stock'), role: 'work' }, node(source, 'stock')]);
  const stock = store.readScope('inventory', 'stock');
  const workerBinding = { role: 'work', providerId: 'codex', workspace, title: 'Stock worker', profile: 'normal',
    model: 'inventory-model', effort: 'low', sessionId: worker.id };
  const boundScope = store.updateScope(stock.company, stock.goal, { ...stock.data,
    orchestratorConfiguration: { sessionId: source.id }, workers: { work: workerBinding } }, stock.revision);
  store.link(source.id, worker.id, 'delegates');
  const transferGraph = store.snapshot();
  const transferInput = { company: 'inventory', goal: 'stock', storeId: transferGraph.storeId,
    storeRevision: transferGraph.storeRevision, scopeRevision: boundScope.revision,
    source: { id: source.id, providerId: 'codex', workspace }, target: { id: target.id, providerId: 'codex', workspace },
    selection: { key: 'work' } };
  const transfer = await post('prepare', { input: transferInput, operationId: 'move-existing-worker' });
  assert.equal(transfer.status, 200, JSON.stringify(transfer.body));
  assert.equal((await post('confirm', { handle: transfer.body.handle, assertion: sign(transfer.body.challenge) })).status, 200);
  assert.equal(store.isTransferEnrolled(target.id), false);
  assert.equal(store.isTransferEnrolled(worker.id), false);
  assert.equal((await relay('moved-worker', { sessionId: worker.id })).relay.disposition, 'pending');
  assert.equal((await cancel('moved-worker')).relay.cancelled, true);
  const graphDb = new DatabaseSync(store.file);
  try { graphDb.prepare('INSERT INTO graph_transfer_enrollment VALUES (?)').run(worker.id); }
  finally { graphDb.close(); }
  assert.equal((await relay('marked-destination', { sessionId: worker.id })).error.code, 'graph_relay_target');
  const transferredEdges = store.snapshot().edges;
  const unknown = await prepare(await propose('unknown-native'));
  loseAcknowledgement = true;
  assert.equal((await confirm(unknown)).body.disposition, 'outcome-unknown');
  assert.equal(writes.length, 2);
  assert.equal((await confirm(unknown)).status, 409);
  assert.equal((await relay('unknown-native')).relay.nativeDisposition, 'dispatch-unknown');
  assert.equal(ledger.claim(unknown.preview.id, ordinaryTarget, 'other-a4', 'other-digest', 1), true);
  assert.equal(ledger.lookup(unknown.preview.id, 'other-a4').status, 'prepared');
  assert.equal((await relay('unknown-native')).relay.nativeDisposition, 'dispatch-unknown');
  assert.equal(writes.length, 2);
  assert.deepEqual(store.snapshot().edges, transferredEdges);
  const db = new DatabaseSync(store.file + '.detached.sqlite', { readOnly: true });
  try {
    const audit = db.prepare('SELECT * FROM detached_relay ORDER BY id').all();
    assert.equal(JSON.stringify(audit).includes(text), false);
    assert.equal(audit.filter(row => row.disposition === 'approved').length, 2);
    assert.equal(audit.find(row => row.id === browserRequest).actor, id);
    const bound = audit.find(row => row.id === unknown.preview.id);
    assert.equal(db.prepare('SELECT status FROM detached_send_v1 WHERE operation=?').get(bound.native_operation).status, 'dispatch-unknown');
  } finally { db.close(); }
};
