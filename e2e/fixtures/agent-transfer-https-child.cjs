const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const crypto = require('node:crypto'), net = require('node:net'), https = require('node:https'), http = require('node:http');
const { EventEmitter } = require('node:events');
const { makeCerts } = require('../remote-test-helpers.cjs');
const root = process.env.ARGUS_TEST_TRANSFER_ROOT;
const oldUserInfo = os.userInfo; os.userInfo = () => ({ homedir: root });
Object.assign(process.env, { ARGUS_CONFIG: path.join(root, 'config.json'), ARGUS_GRAPH_DB: path.join(root, 'graph.sqlite'), ARGUS_AUTH_FILE: path.join(root, 'auth.json'), ARGUS_STATS_DB: path.join(root, 'stats.sqlite'), ARGUS_ACCESS_LOG_DB: path.join(root, 'access.sqlite'), ARGUS_USAGE_POLL: '0', ARGUS_MODEL_REFRESH: '0' });
fs.writeFileSync(process.env.ARGUS_CONFIG, '{}');
const serverDir = path.join(root, 'server'), clientDir = path.join(root, 'client'), otherDir = path.join(root, 'other');
for (const dir of [serverDir, clientDir, otherDir]) fs.mkdirSync(dir, { recursive: true });
const phase = process.env.ARGUS_TEST_REVIEW_PHASE;
function certificate(dir, client = false) {
  const certFile = path.join(dir, 'server.crt');
  if (!phase || phase === 'approve' || phase === 'relay') return makeCerts(dir, { client });
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
  return { certFile, cert: read('server.crt'), key: read('server.key'), ca: read('ca.crt') };
}
const serverCert = certificate(serverDir), clientCert = certificate(clientDir, true), otherCert = certificate(otherDir, true);
if (clientCert) process.env.ARGUS_HOST_WORKER_CERT_FILE = clientCert.certFile;
if (phase === 'relay') require('./delivery-spawn.cjs');
const { startServer } = require('../../out/backend/index');
const { agentGraphService } = require('../../out/backend/agentGraphRequests');
const { getOrCreateChannel, destroyChannel } = require('../../out/backend/channel');
const { setPassword, verifyPasswordAsync } = require('../../out/backend/auth');
const allocatePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
function request(port, route, body, { origin, client = clientCert, token, plain = false } = {}) {
  return new Promise((resolve, reject) => {
    const transport = plain ? http : https;
    const headers = { host: new URL(origin).host, origin, 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) };
    const req = transport.request({ host: '127.0.0.1', port, path: route, method: 'POST', headers, ...(plain ? {} : { servername: 'localhost', ca: serverCert.ca, ...(client && { cert: client.cert, key: client.key }) }), agent: false, timeout: 5000 }, res => { let data = ''; res.on('data', chunk => data += chunk); res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null })); });
    req.on('error', reject); req.on('timeout', () => req.destroy(Error('timeout'))); req.end(JSON.stringify(body));
  });
}
test('authenticated HTTPS transfer and receipt recovery use pinned host and purpose-bound passkeys', { skip: !serverCert || !clientCert || !otherCert }, async t => {
  t.after(() => { os.userInfo = oldUserInfo; });
  const tlsPort = await allocatePort(), origin = `https://localhost:${tlsPort}`, workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  const roots = { projectsRoot: path.join(root, 'projects'), codexHome: path.join(root, 'codex'), recordsFile: path.join(root, 'records.json') };
  fs.mkdirSync(roots.projectsRoot); fs.mkdirSync(roots.codexHome); fs.writeFileSync(roots.recordsFile, '[]');
  const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), id = crypto.randomBytes(24).toString('base64url');
  const credential = { id, publicKey: keys.publicKey }, enrollment = JSON.stringify(['argus/host-worker-enrollment/v1', origin, id, keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')]);
  const enrollmentSignature = crypto.sign('sha256', Buffer.from(enrollment), clientCert.key).toString('base64url');
  assert.equal(setPassword('operator', 'synthetic-password-value').ok, true);
  let releaseHeld, notifyHeld; const held = new Promise(resolve => { notifyHeld = resolve; });
  const options = { origin, credential, enrollmentSignature, roots, verifyOperator: (user, password) => user === 'held' ? new Promise(resolve => { releaseHeld = resolve; notifyHeld(); }) : verifyPasswordAsync(user, password) };
  assert.throws(() => startServer({ port: 0, transferOperator: options }), /requires .*HTTPS/);
  const tls = { port: tlsPort, cert: serverCert.cert, key: serverCert.key };
  const certificateFile = process.env.ARGUS_HOST_WORKER_CERT_FILE; delete process.env.ARGUS_HOST_WORKER_CERT_FILE;
  assert.throws(() => startServer({ port: 0, exclusiveGraphLease: true, tls, transferOperator: options }), /requires HTTPS/);
  process.env.ARGUS_HOST_WORKER_CERT_FILE = certificateFile;
  assert.throws(() => startServer({ port: 0, exclusiveGraphLease: true, tls, transferOperator: { ...options, enrollmentSignature: 'invalid' } }), /configuration_invalid/);
  assert.equal(fs.existsSync(process.env.ARGUS_GRAPH_DB), false);
  await assert.rejects(startServer({ port: 0, exclusiveGraphLease: true, tls: { ...tls, cert: 'invalid' }, transferOperator: options }));
  const { DatabaseSync } = require('node:sqlite');
  const noProtectedMarker = () => { const db = new DatabaseSync(process.env.ARGUS_GRAPH_DB, { readOnly: true }); try { assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_runtime_mode'").get(), undefined); } finally { db.close(); } };
  noProtectedMarker();
  const transferModule = require('../../out/backend/agentTransferHttp'), originalTransferFactory = transferModule.createTransferHttp;
  transferModule.createTransferHttp = () => { throw Error('fixture-route-construction-failed'); };
  try { await assert.rejects(startServer({ port: 0, exclusiveGraphLease: true, tls, transferOperator: options }), /fixture-route-construction-failed/); }
  finally { transferModule.createTransferHttp = originalTransferFactory; }
  noProtectedMarker();
  const occupied = net.createServer(); await new Promise((resolve, reject) => { occupied.once('error', reject); occupied.listen(tlsPort, '::', resolve); });
  await assert.rejects(startServer({ port: 0, exclusiveGraphLease: true, tls, transferOperator: options }), /EADDRINUSE/);
  noProtectedMarker(); await new Promise(resolve => occupied.close(resolve));
  const httpPort = await allocatePort(), originalCreateHttps = https.createServer;
  let resumeBind, bindStarted; const bindHeld = new Promise(resolve => { bindStarted = resolve; });
  https.createServer = (...args) => { const listener = originalCreateHttps(...args), listen = listener.listen.bind(listener); listener.listen = (...args) => { resumeBind = () => listen(...args); bindStarted(); return listener; }; return listener; };
  const starting = startServer({ port: httpPort, exclusiveGraphLease: true, tls, transferOperator: options });
  await bindHeld;
  assert.equal((await request(httpPort, '/operator/transfer/login', {}, { origin, plain: true })).status, 503);
  const upgrade = await new Promise((resolve, reject) => { const socket = net.connect(httpPort, '127.0.0.1', () => socket.write('GET /agent HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')); socket.once('data', data => { resolve(data.toString()); socket.destroy(); }); socket.once('error', reject); });
  assert.match(upgrade, /^HTTP\/1\.1 503/);
  options.enrollmentSignature = 'invalid-after-start'; options.roots = { ...roots, projectsRoot: path.join(root, 'changed') };
  https.createServer = originalCreateHttps; resumeBind();
  const server = await starting;
  const channel = getOrCreateChannel(workspace), sockets = [];
  t.after(() => { for (const socket of sockets) channel.removeClient(socket); destroyChannel(workspace); server.close(); agentGraphService().dispose(); });
  let ready = false; for (let i = 0; i < 100; i++) { try { const socket = net.connect(tlsPort, '127.0.0.1'); await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); }); socket.destroy(); ready = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); } } assert.ok(ready);
  const base = '/operator/transfer/', login = { user: 'operator', password: 'synthetic-password-value' };
  assert.equal((await request(server.port, base + 'login', login, { origin, plain: true })).status, 403);
  assert.equal((await request(tlsPort, base + 'login', login, { origin, client: null })).status, 403);
  assert.equal((await request(tlsPort, base + 'login', login, { origin, client: otherCert })).status, 403);
  assert.equal((await request(tlsPort, base + 'login', login, { origin: 'https://wrong.example.test' })).status, 403);
  assert.equal((await request(tlsPort, base + 'login', { ...login, password: 'wrong' }, { origin })).status, 401);
  const signedIn = await request(tlsPort, base + 'login', login, { origin }); assert.equal(signedIn.status, 200); const token = signedIn.body.token;
  assert.equal(signedIn.body.reviewCycleExtension, undefined);
  assert.equal((await request(tlsPort, base + 'prepare-review-extension', {}, { origin, token })).body.error, 'graph_review_extension_unavailable');
  assert.equal((await request(tlsPort, base + 'prepare', {}, { origin })).status, 401);
  const ids = ['claude:11111111-1111-4111-8111-111111111111', 'claude:22222222-2222-4222-8222-222222222222', 'claude:33333333-3333-4333-8333-333333333333'];
  const states = ids.map(id => { const socket = new EventEmitter(); socket.readyState = 1; socket.send = () => {}; sockets.push(socket); channel.addClient(socket, true); const state = channel.getClientState(socket); state.sessionId = id; state.selection.providerId = 'claude'; state.cliDone = true; return state; });
  const [source, target, worker] = states, store = agentGraphService().store;
  const node = (state, role) => ({ id: state.sessionId, role, providerId: 'claude', workspace, company: 'inventory', goal: 'stock', title: role, createdAt: 1, updatedAt: 1 });
  store.putNodes([node(source, 'orchestrator'), node(worker, 'work')]);
  store.updateScope('inventory', 'stock', { version: 1, goal: { title: 'Inventory', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [], orchestratorConfiguration: { sessionId: source.sessionId }, workers: { work: { role: 'work', providerId: 'claude', workspace, title: 'Work', profile: 'normal', model: '', effort: '', sessionId: worker.sessionId } } }, 0);
  store.link(source.sessionId, worker.sessionId, 'delegates');
  fs.writeFileSync(path.join(roots.projectsRoot, target.sessionId.slice(7) + '.jsonl'), JSON.stringify({ sessionId: target.sessionId.slice(7), cwd: workspace, type: 'user' }) + '\n');
  const snapshot = store.snapshot(), input = { company: 'inventory', goal: 'stock', source: { id: source.sessionId, providerId: 'claude', workspace }, target: { id: target.sessionId, providerId: 'claude', workspace }, selection: { key: 'work' }, storeId: snapshot.storeId, storeRevision: snapshot.storeRevision, scopeRevision: snapshot.scopes[0].revision };
  const sign = challenge => { const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin })), auth = Buffer.alloc(37); crypto.createHash('sha256').update('localhost').digest().copy(auth); auth[32] = 5; return { id, authenticatorData: auth.toString('base64url'), clientDataJSON: clientData.toString('base64url'), signature: crypto.sign('sha256', Buffer.concat([auth, crypto.createHash('sha256').update(clientData).digest()]), keys.privateKey).toString('base64url') }; };
  const prepared = await request(tlsPort, base + 'prepare', { input, operationId: 'move-one' }, { origin, token }); assert.equal(prepared.status, 200); assert.equal(prepared.body.preview.targetEnrollment.id, target.sessionId); assert.deepEqual(store.snapshot(), snapshot);
  const confirmed = await request(tlsPort, base + 'confirm', { handle: prepared.body.handle, assertion: sign(prepared.body.challenge) }, { origin, token }); assert.equal(confirmed.status, 200); assert.equal(confirmed.body.replayed, false);
  assert.ok(store.snapshot().edges.some(edge => edge.from === target.sessionId && edge.to === worker.sessionId));
  const reconnect = await request(tlsPort, base + 'login', login, { origin }); const token2 = reconnect.body.token;
  const lookup = await request(tlsPort, base + 'prepare-lookup', { operationId: 'move-one' }, { origin, token: token2 }); assert.equal(lookup.status, 200);
  const wrong = await request(tlsPort, base + 'lookup', { handle: lookup.body.handle, assertion: sign(prepared.body.challenge), storeId: lookup.body.storeId, operationId: 'move-one' }, { origin, token: token2 }); assert.equal(wrong.status, 409);
  const second = await request(tlsPort, base + 'prepare-lookup', { operationId: 'move-one' }, { origin, token: token2 });
  const receipt = await request(tlsPort, base + 'lookup', { handle: second.body.handle, assertion: sign(second.body.challenge), storeId: second.body.storeId, operationId: 'move-one' }, { origin, token: token2 }); assert.equal(receipt.status, 200); assert.ok(receipt.body);
  store.removeNode(target.sessionId); store.link(source.sessionId, worker.sessionId, 'delegates');
  const { chromium } = require('playwright');
  const browser = await chromium.launch(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, clientCertificates: [{ origin, cert: Buffer.from(clientCert.cert), key: Buffer.from(clientCert.key) }] });
  const page = await context.newPage(), cdp = await context.newCDPSession(page); page.setDefaultTimeout(4000); page.setDefaultNavigationTimeout(5000);
  const dashboard = await context.newPage(); dashboard.setDefaultTimeout(5000);
  await dashboard.goto(origin + '/?view=agents');
  await dashboard.getByRole('button', { name: 'Transfer worker' }).waitFor();
  await dashboard.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'serverInfo', capabilities: { agentGraph: { version: 1 } } } })));
  assert.equal(await dashboard.getByRole('button', { name: 'Transfer worker' }).count(), 0);
  await dashboard.close();
  await cdp.send('WebAuthn.enable');
  const virtual = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true } });
  await cdp.send('WebAuthn.addCredential', { authenticatorId: virtual.authenticatorId, credential: { credentialId: Buffer.from(id, 'base64url').toString('base64'), isResidentCredential: false, rpId: 'localhost', privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), signCount: 0 } });
  const pageResponse = await page.goto(origin + '/operator/transfer/?company=inventory&goal=stock'); assert.equal(pageResponse.status(), 200);
  await page.locator('input[name=user]').fill('operator'); await page.locator('input[name=password]').fill('synthetic-password-value'); await page.getByRole('button', { name: 'Sign in' }).click();
  await page.locator('#destination').fill(target.sessionId); await page.locator('#workspace').fill(workspace);
  await page.getByRole('button', { name: 'Preview transfer' }).click(); await page.locator('#previewSection').waitFor({ state: 'visible' });
  assert.match(await page.locator('#reviewSource').textContent(), new RegExp(source.sessionId)); assert.match(await page.locator('#reviewDestination').textContent(), new RegExp(target.sessionId)); assert.match(await page.locator('#reviewWorker').textContent(), new RegExp(worker.sessionId));
  await page.locator('#workspace').fill(workspace + '-changed'); assert.equal(await page.locator('#previewSection').isHidden(), true);
  await page.locator('#workspace').fill(workspace); await page.getByRole('button', { name: 'Preview transfer' }).click(); await page.locator('#previewSection').waitFor({ state: 'visible' });
  worker.pendingInputs = 1;
  await page.getByRole('button', { name: 'Confirm with passkey' }).click();
  await page.getByRole('status').getByText('The worker still has pending activity.', { exact: false }).waitFor();
  worker.pendingInputs = 0;
  await page.getByRole('button', { name: 'Preview transfer' }).click();
  await page.locator('#previewSection').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Confirm with passkey' }).click(); await page.getByText('Transfer confirmed.', { exact: false }).waitFor();
  assert.ok(store.snapshot().edges.some(edge => edge.from === target.sessionId && edge.to === worker.sessionId));
  await page.getByRole('button', { name: 'Find receipt with passkey' }).click(); await page.getByText('Receipt lookup completed.').waitFor();
  await context.close(); await browser.close();
  const pending = request(tlsPort, base + 'login', { user: 'held', password: 'synthetic-password-value' }, { origin });
  await held; server.close(); releaseHeld(true);
  const late = await pending; assert.equal(late.status, 403); assert.equal(late.body.token, undefined);
});

test(phase === 'relay' ? 'A7 dedicated one-shot relay' : 'A5 dedicated owner approval and audit', async t => {
  assert.ok(serverCert && clientCert && otherCert, 'Disposable TLS certificates required');
  const reopen = phase === 'reopen' || phase === 'rotated' || process.env.ARGUS_TEST_OFFLINE_RELAY === 'reopen';
  const tlsPort = await allocatePort(), origin = 'https://localhost:' + tlsPort;
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const roots = { projectsRoot: workspace, codexHome: workspace, recordsFile: path.join(root, 'records.json') };
  const credentialPath = path.join(root, 'synthetic-authenticator.json');
  const savedCredential = reopen ? JSON.parse(fs.readFileSync(credentialPath, 'utf8')) : undefined;
  const id = savedCredential?.id ?? crypto.randomBytes(24).toString('base64url');
  const freshKeys = phase !== 'reopen' && process.env.ARGUS_TEST_OFFLINE_RELAY !== 'reopen' && crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKey = freshKeys ? freshKeys.privateKey : crypto.createPrivateKey(savedCredential.key);
  const keys = { privateKey, publicKey: crypto.createPublicKey(privateKey) };
  if (!reopen) fs.writeFileSync(credentialPath, JSON.stringify({ id, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  const enrollment = JSON.stringify(['argus/host-worker-enrollment/v1', origin, id,
    keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')]);
  const enrollmentSignature = crypto.sign('sha256', Buffer.from(enrollment), clientCert.key).toString('base64url');
  const login = { user: 'operator', password: 'synthetic-password-value' };
  if (!reopen) assert.equal(setPassword(login.user, login.password).ok, true);
  const server = await startServer({ port: 0, exclusiveGraphLease: true, detachedOwner: true,
    tls: { port: tlsPort, cert: serverCert.cert, key: serverCert.key },
    transferOperator: { origin, credential: { id, publicKey: keys.publicKey }, enrollmentSignature, roots, verifyOperator: verifyPasswordAsync } });
  const store = agentGraphService().store;
  t.after(() => { server.close(); agentGraphService().dispose(); os.userInfo = oldUserInfo; });
  const company = 'inventory', goal = 'stock', deliverable = 'ledger';
  const read = () => store.readScope(company, goal);
  const call = (route, value, options) => request(tlsPort, '/operator/transfer/' + route, value, { origin, ...options });
  const signedIn = await call('login', login);
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn));
  assert.equal(signedIn.body.reviewCycleExtension, 1);
  const token = signedIn.body.token;
  const post = (route, value, options) => call(route, value, { token, ...options });
  const sign = (challenge, privateKey = keys.privateKey) => {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
    const auth = Buffer.alloc(37);
    crypto.createHash('sha256').update('localhost').digest().copy(auth);
    auth[32] = 5;
    return { id, authenticatorData: auth.toString('base64url'), clientDataJSON: clientData.toString('base64url'),
      signature: crypto.sign('sha256', Buffer.concat([auth, crypto.createHash('sha256').update(clientData).digest()]), privateKey).toString('base64url') };
  };
  if (phase === 'relay') {
    await require('./live-relay-https.cjs')({ t, server, store, workspace, origin, call, login, token,
      sign, keys, id, serverCert, clientCert, otherCert });
    return;
  }
  const WebSocket = require('ws');
  const wsUrl = new URL('/agent', origin.replace('https:', 'wss:'));
  wsUrl.searchParams.set('nonce', server.nonce);
  wsUrl.searchParams.set('dir', workspace);
  const ws = new WebSocket(wsUrl, { ca: serverCert.ca, cert: clientCert.cert, key: clientCert.key });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  function wire(value) {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.off('message', receive); reject(Error('No graph response')); }, 3000);
      function receive(data) {
        const frame = JSON.parse(data);
        if (frame.requestId !== requestId) return;
        clearTimeout(timer);
        ws.off('message', receive);
        resolve(frame);
      }
      ws.on('message', receive);
      ws.send(JSON.stringify({ ...value, company, goal, requestId }));
    });
  }
  const correction = correctionId => wire({ type: 'recordCorrection', deliverable, correctionId });
  const input = (operationId, changes = {}) => ({
    storeId: store.snapshot().storeId, scopeRevision: read().revision, company, goal, deliverable,
    increment: 1, reason: 'Verify inventory reconciliation', operationId, ...changes
  });
  const prepare = (operationId, changes) => post('prepare-review-extension', input(operationId, changes));
  const confirm = ({ handle, challenge }, proof = sign(challenge), options) =>
    post('confirm-review-extension', { handle, assertion: proof }, options);
  const audit = () => {
    const db = new (require('node:sqlite').DatabaseSync)(store.file, { readOnly: true });
    try {
      const { schema_version } = db.prepare('SELECT schema_version FROM graph_meta').get();
      const rows = db.prepare('SELECT payload FROM graph_review_extensions ORDER BY operation_id').all();
      return { schema_version, records: rows.map(row => JSON.parse(row.payload)) };
    } finally { db.close(); }
  };
  if (reopen) {
    assert.equal(audit().schema_version, 4);
    assert.equal(audit().records.length, 2);
    const recorded = audit().records.find(record => record.countAtApproval === 3);
    const replay = await prepare(recorded.grant.operationId);
    if (phase === 'rotated') {
      assert.equal(replay.body.error, 'graph_review_extension_conflict', 'a different enrollment with the same actor ID cannot replay the grant');
      return;
    }
    assert.equal(replay.status, 200);
    assert.deepEqual((await confirm(replay.body)).body, { ...recorded, replayed: true });
    assert.equal((await correction('round-four')).count, 4);
    assert.equal((await correction('round-five')).maximum, 5);
    assert.equal((await correction('round-six')).error.code, 'graph_review_cycle_limit');
    assert.equal(audit().records.length, 2);
    store.updateScope(company, 'dispatch', {
      version: 1, goal: { title: 'Dispatch', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
      reviewCycles: [], workers: {}
    }, 0);
    store.enableReviewSlots(company, 'dispatch', 1, () => {});
    assert.equal(audit().schema_version, 4);
    return;
  }
  const admit = () => {};
  const node = (id, role) => ({ id, role, providerId: 'claude', workspace, company, goal, title: role, createdAt: 1, updatedAt: 1 });
  const owner = node('claude:11111111-1111-4111-8111-111111111111', 'orchestrator');
  const data = { version: 1, goal: { title: 'Inventory', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 },
    reviewCycles: [{ deliverable, count: 1 }], workers: {} };
  store.putNodes([owner]);
  store.updateScope(company, goal, data, 0);
  assert.equal((await prepare('unexpanded')).body.error, 'graph_review_extension_target');
  store.enableReviewSlots(company, goal, read().revision, admit);
  for (const [key, nativeId] of [['review-ledger', '22222222-2222-4222-8222-222222222222'], ['review-orders', '33333333-3333-4333-8333-333333333333']]) {
    const binding = { role: 'review', providerId: 'claude', workspace, title: key, profile: 'normal',
      model: '', effort: '', focus: key, sessionId: null, slotClaimId: key };
    const prepared = store.prepareWorkerSlot(company, goal, key, binding, admit);
    store.bindWorker(company, goal, key, owner, node('claude:' + nativeId, 'review'), prepared.revision,
      { binding: prepared.data.workers[key], admit });
  }
  const reports = Object.keys(read().data.workers);
  assert.deepEqual(reports, ['review-ledger', 'review-orders']);
  const rounds = await Promise.all(reports.map(() => correction('round-two')));
  assert.deepEqual(rounds.map(item => [item.count, item.maximum]), [[2, 3], [2, 3]]);
  assert.equal((await correction('round-three')).count, 3);
  const exhausted = read();
  assert.equal((await correction('round-four')).error.code, 'graph_review_cycle_limit');
  assert.equal((await call('prepare-review-extension', input('owner-round'))).status, 401);
  assert.equal((await post('prepare-review-extension', input('owner-round'), { client: otherCert })).status, 403);
  assert.equal((await prepare('owner-round', { increment: 0 })).status, 409);
  assert.equal((await prepare('owner-round', { increment: 4 })).status, 409);
  assert.equal((await prepare('owner-round', { reason: '' })).status, 409);
  assert.equal((await prepare('owner-round', { company: 'orders' })).status, 409);
  assert.equal((await prepare('owner-round', { goal: 'orders' })).status, 409);
  assert.equal((await prepare('owner-round', { deliverable: 'ledger-extension' })).status, 409);
  assert.deepEqual(read(), exhausted);
  const newTicket = async operationId => {
    const response = await prepare(operationId);
    assert.equal(response.status, 200, JSON.stringify(response));
    return response.body;
  };
  const denied = await newTicket('denied-round');
  const unrelated = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.equal((await confirm(denied, sign(denied.challenge, unrelated.privateKey))).status, 409);
  const foreign = await newTicket('foreign-round');
  const otherLogin = await call('login', login);
  assert.equal((await confirm(foreign, sign(foreign.challenge), { token: otherLogin.body.token })).status, 409);
  const expired = await newTicket('expired-round');
  const { performance } = require('node:perf_hooks'), now = performance.now.bind(performance);
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + 31_000 });
  try { assert.equal((await confirm(expired)).status, 409); }
  finally { delete performance.now; }
  const stale = await newTicket('stale-round');
  await wire({ type: 'updateAgentScope', workerSlotsVersion: 1, expectedRevision: exhausted.revision,
    data: { ...exhausted.data, goal: { ...exhausted.data.goal, title: 'Inventory review' } } });
  assert.equal((await confirm(stale)).body.error, 'graph_revision_conflict');
  assert.equal((await correction('round-four')).error.code, 'graph_review_cycle_limit');
  assert.equal(read().data.reviewCycles[0].extraCycles, undefined);
  const [first, duplicate, competing] = await Promise.all([newTicket('owner-round'), newTicket('owner-round'), newTicket('competing-round')]);
  assert.equal((await confirm(duplicate, sign(first.challenge))).status, 409);
  assert.equal((await post('confirm-review-extension', { handle: first.handle, assertion: sign(first.challenge), increment: 2 })).status, 409);
  const [winner, loser] = await Promise.all([confirm(first), confirm(competing)]);
  assert.deepEqual([winner.status, loser.status].sort(), [200, 409]);
  const winnerTicket = winner.status === 200 ? first : competing;
  const winnerReceipt = winner.status === 200 ? winner.body : loser.body;
  const winningId = winnerTicket.preview.grant.operationId;
  assert.equal(winnerReceipt.grant.actor, id);
  assert.equal(winnerReceipt.maximum, 4);
  assert.equal(winnerReceipt.countAtApproval, 3);
  assert.equal(audit().schema_version, 4);
  assert.equal(audit().records.length, 1);
  assert.equal((await confirm(winnerTicket)).status, 409);
  assert.equal((await prepare(winningId, { reason: 'Changed reason' })).body.error, 'graph_review_extension_conflict');
  const retryTickets = await Promise.all([newTicket(winningId), newTicket(winningId)]);
  const retries = await Promise.all(retryTickets.map(ticket => confirm(ticket)));
  for (const retry of retries) assert.deepEqual(retry.body, { ...winnerReceipt, replayed: true });
  assert.equal(audit().records.length, 1);
  assert.equal((await correction('round-four')).count, 4);
  assert.equal((await correction('round-five')).error.code, 'graph_review_cycle_limit');
  const extended = read();
  const [{ extraCycles: _extraCycles, ...oldCycle }] = extended.data.reviewCycles;
  assert.equal((await wire({ type: 'updateAgentScope', workerSlotsVersion: 1, expectedRevision: extended.revision,
    data: { ...extended.data, reviewCycles: [{ ...oldCycle, count: 3, correctionIds: oldCycle.correctionIds.slice(0, 2) }] } })).ok, false);
  assert.deepEqual(read(), extended);
  const { chromium } = require('playwright');
  const browser = await chromium.launch(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true,
    clientCertificates: [{ origin, cert: Buffer.from(clientCert.cert), key: Buffer.from(clientCert.key) }] });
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
  await page.getByLabel('Reason', { exact: true }).fill('Audit the closing ledger');
  await page.getByLabel('Extension operation ID').fill('browser-round');
  await page.getByRole('button', { name: 'Preview extension' }).click();
  await page.getByText('Increase the limit from 4 to 5.', { exact: false }).waitFor();
  await page.getByLabel('Reason', { exact: true }).fill('Audit the closing ledger again');
  assert.equal(await page.getByRole('button', { name: 'Approve extension with passkey' }).isVisible(), false);
  const previewButton = page.getByRole('button', { name: 'Preview extension' });
  const confirmButton = page.getByRole('button', { name: 'Approve extension with passkey' });
  const confirmInBrowser = async () => {
    const response = page.waitForResponse(response => response.url().endsWith('/confirm-review-extension'));
    await confirmButton.click();
    return response;
  };
  await previewButton.click();
  await confirmButton.waitFor({ state: 'visible' });
  const updated = await wire({ type: 'updateAgentScope', workerSlotsVersion: 1, expectedRevision: extended.revision,
    data: { ...extended.data, goal: { ...extended.data.goal, title: 'Inventory closeout' } } });
  assert.equal(updated.ok, true);
  const beforeApproval = read();
  const staleResponse = await confirmInBrowser();
  assert.equal(staleResponse.status(), 409);
  assert.deepEqual(await staleResponse.json(), { error: 'graph_revision_conflict' });
  await page.getByRole('status').getByText('graph_revision_conflict', { exact: true }).waitFor();
  assert.deepEqual(read(), beforeApproval);
  assert.equal(audit().records.length, 1);

  await page.getByRole('button', { name: 'Refresh goals' }).click();
  await page.getByText('Select an exact worker and destination.', { exact: true }).waitFor();
  await previewButton.click();
  let publisherCalls = 0;
  const removeFault = store.onChange(() => {
    publisherCalls++;
    throw Error('synthetic post-commit graph listener failure');
  });
  try {
    const committedResponse = await confirmInBrowser();
    const body = await committedResponse.json();
    assert.equal(publisherCalls, 1);
    assert.equal(audit().records.length, 2);
    const receipt = audit().records.find(receipt => receipt.grant.operationId === 'browser-round');
    assert.equal(receipt.maximum, 5);
    assert.equal(read().data.reviewCycles[0].extraCycles, 2);
    assert.equal(committedResponse.status(), 200, JSON.stringify(body));
    assert.deepEqual(body, { ...receipt, replayed: false });
    await page.getByText('Review-cycle extension approved.', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Extension operation ID').inputValue(), 'browser-round');

    const committedScope = read();
    await page.getByRole('button', { name: 'Refresh goals' }).click();
    await page.getByText('Select an exact worker and destination.', { exact: true }).waitFor();
    await page.getByLabel('Reason', { exact: true }).fill('Changed recovery reason');
    await previewButton.click();
    await page.getByRole('status').getByText('graph_review_extension_conflict', { exact: true }).waitFor();
    assert.equal(await confirmButton.isVisible(), false);
    await page.getByLabel('Reason', { exact: true }).fill(receipt.grant.reason);
    await previewButton.click();
    await page.getByText('Recover the recorded approval.', { exact: false }).waitFor();
    await page.evaluate(() => {
      const fetchResponse = window.fetch;
      window.fetch = async (...args) => {
        const response = await fetchResponse(...args);
        if (response.url.endsWith('/confirm-review-extension')) {
          window.fetch = fetchResponse;
          throw Error('synthetic lost confirmation response');
        }
        return response;
      };
    });
    await confirmInBrowser();
    await page.getByRole('status').getByText(/Confirmation outcome is unknown for browser-round.*original details/).waitFor();
    assert.equal(await page.getByLabel('Extension operation ID').inputValue(), 'browser-round');
    assert.equal(await confirmButton.isVisible(), false);
    assert.deepEqual(read(), committedScope);
    await previewButton.click();
    await page.getByText('Recover the recorded approval.', { exact: false }).waitFor();
    const recoveredResponse = await confirmInBrowser();
    assert.equal(recoveredResponse.status(), 200);
    assert.deepEqual(await recoveredResponse.json(), { ...receipt, replayed: true });
    await page.getByText('Existing extension receipt recovered.', { exact: true }).waitFor();
    assert.deepEqual(read(), committedScope);
    assert.equal(publisherCalls, 1);
  } finally {
    removeFault();
  }
  assert.equal(audit().records.length, 2);
  assert.equal((await prepare('too-large', { increment: 2 })).body.error, 'graph_review_extension_limit');
  assert.equal(read().data.reviewCycles[0].count, 4);
  assert.equal(read().data.reviewCycles[0].extraCycles, 2);
});
