const { test } = require('node:test');
const assert = require('node:assert/strict');
const tlsClient = require('node:tls');
const { spawn } = require('node:child_process');
const { createHash, createHmac, createSecretKey, generateKeyPairSync, sign, X509Certificate,
  randomBytes, randomUUID, scryptSync } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { request: httpsRequest } = require('node:https');
const { request: httpRequest } = require('node:http');
const { createServer: createHttpsServer } = require('node:https');
const { createConnection, createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('@playwright/test');
const WebSocket = require('ws');
const { makeCerts, withEnv } = require('./remote-test-helpers.cjs');
const { createSendApprovalServer } = require('../out/backend/sendApprovalServer');
const { signGrant } = require('../out/backend/sendApprovalGrant');
const { HostWorkerAuthority } = require('../out/backend/hostWorkerAuthority');

const local = '127.0.0.1';
const dns = 'approval.example';
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const operator = () => ({ user: 'reviewer', password: randomBytes(24).toString('hex') });
const hub = generateKeyPairSync('ed25519');
const authenticator = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const credential = { id: randomBytes(32).toString('base64url'), publicKey: authenticator.publicKey };

function operatorCert(root, directory = 'host-operator') {
  const dir = join(root, directory);
  mkdirSync(dir);
  return makeCerts(dir, { client: true });
}

function enrollment(origin, signer, operatorCredential = credential) {
  const publicKey = operatorCredential.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  return sign('sha256', Buffer.from(JSON.stringify([
    'argus/host-worker-enrollment/v1', origin, operatorCredential.id, publicKey,
  ])), signer.key).toString('base64url');
}

async function unusedPort(ip) {
  const reserve = createServer().listen(0, ip);
  await once(reserve, 'listening');
  const { port } = reserve.address();
  const closed = once(reserve, 'close');
  reserve.close();
  await closed;
  return port;
}

function preview(unsupported = false, base = 'main') {
  const text = 'The release notes are ready.\n  Review <before> publishing.';
  const requestId = randomUUID();
  const observedAt = new Date().toISOString();
  const pr = { channel: 'github-comment', repo: 'example/release', number: 5 };
  const headSha = 'a'.repeat(40);
  const alias = 'Release_Notes';
  const destination = { resource: 'release discussion', account: 'release  team', thread: 'September' };
  const boundTextHash = hash(text);
  const original = JSON.stringify({
    type: 'PREVIEW', id: requestId, observedAt,
    draft: { company: 'Example', channel: 'telegram', target: { chatOrThread: 'releases' },
      text: '', claims: [{ kind: 'ready-for-review', pr, headSha, base }] },
    text, boundTextHash,
    inspection: { destination: { ...destination, replyTo: 26 }, revisions: [{ ...pr, head: headSha, base }],
      issues: unsupported ? ['Revision unavailable'] : [], unsupportedClaims: unsupported ? [0] : [] },
  });
  const checks = [{ claim: `ready-for-review for github-comment example/release #5 at ${headSha} against ${base}`,
    result: unsupported ? 'unsupported' : 'supported', observedAt }];
  if (unsupported) checks.push({ claim: 'Revision unavailable', result: 'unsupported', observedAt });
  return {
    evidence: attest(original, alias),
    request: { requestId, previewDigest: hash(original), envelope: {
      company: 'Example', channel: 'telegram', destination: { ...destination, alias }, replyTo: 26,
      text, textHash: boundTextHash, referencedHeads: [{ pr, headSha, base }], checks,
    } },
  };
}

function attest(original, alias) {
  const message = Buffer.from(JSON.stringify(['workday-hub/send-preview/v1', original, alias]));
  return { original, alias, signature: sign(null, message, hub.privateKey).toString('hex') };
}

function target({ requestId, previewDigest }, decision = 'send') {
  return { requestId, previewDigest, decision };
}

function http(origin, route, { method = 'POST', operatorToken, body = {}, token = operatorToken, headers = {}, ca,
  ip = local, localAddress, client, resumeBody } = {}) {
  const json = method === 'POST' ? JSON.stringify(body) : undefined;
  const requestHeaders = {
    Origin: origin, 'Content-Type': 'application/json', Connection: 'close',
    ...(json && { 'Content-Length': Buffer.byteLength(json) }),
    ...(token && { Authorization: 'Bearer ' + token }), ...headers,
  };
  return new Promise((resolve, reject) => {
    const request = origin.startsWith('https:') ? httpsRequest : httpRequest;
    const lookup = (_host, options, done) => options.all ? done(null, [{ address: ip, family: 4 }]) : done(null, ip, 4);
    const req = request(origin + route, { method, headers: requestHeaders, ca, lookup, localAddress,
      cert: client?.cert, key: client?.key, agent: false, timeout: 5000 }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        code: res.statusCode, body: JSON.parse(Buffer.concat(chunks)),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Approval test request timed out: ' + route)));
    if (resumeBody) {
      req.flushHeaders();
      void resumeBody.then(() => req.end(json));
    } else {
      req.end(json);
    }
  });
}

function approvalFixture(t, prefix, stop) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    try { await stop(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  return root;
}

async function start(t, { ip = local, tls = false, operatorCredential = credential, duringVerify,
  hostCert, hostname = dns, verifyWorkerDaemon = async () => true } = {}) {
  let service;
  async function stop() {
    if (!service) return;
    const { listener } = service;
    service = undefined;
    const stopped = new Promise(resolve => listener.close(resolve));
    listener.closeAllConnections();
    await stopped;
  }
  const root = approvalFixture(t, 'argus-approval-', stop);
  const key = createSecretKey(randomBytes(32));
  const submitToken = randomBytes(32).toString('hex');
  const credentials = operator();
  let time = Date.now();
  let elapsed = 0;
  const certs = tls ? makeCerts(root, { ips: [ip], dns: [hostname] }) : undefined;
  const client = tls ? hostCert ?? operatorCert(root) : undefined;
  assert.ok(!tls || certs, 'A generated test CA is required');
  const port = await unusedPort(ip);
  const origin = `${tls ? 'https://' + hostname : 'http://localhost'}:${port}`;
  const database = tls ? join(root, 'approvals.sqlite') : ':memory:';
  async function listen() {
    service = createSendApprovalServer({
      origin, host: ip, port, database, key, hubPreviewPublicKey: hub.publicKey, operatorCredential,
      ...(client && { workerAuthority: new HostWorkerAuthority(new X509Certificate(client.cert)),
        enrollmentSignature: enrollment(origin, client, operatorCredential), verifyWorkerDaemon }),
      submitTokenHash: hash(submitToken), verifyOperator: async (u, p) => {
        if (duringVerify) await duringVerify(p === credentials.password);
        return u === credentials.user && p === credentials.password;
      },
      now: () => time, elapsedNow: () => elapsed, tls: certs, allowIsolatedHttpFixture: true,
    });
    service.listen();
    await once(service.listener, 'listening');
  }
  await listen();
  const call = (route, options) => http(origin, '/send-approval' + route, { client, ...options, ca: certs?.ca, ip });
  return {
    origin, certs, client, credentials, key, call, submitToken, listener: service.listener,
    advance: millis => { time += millis; elapsed += Math.max(0, millis); },
    restart: async () => { await stop(); await listen(); },
    login: async () => {
      const res = await call('/login', { body: credentials });
      assert.equal(res.code, 200);
      assert.match(res.body.token, /^[a-f0-9]{64}$/);
      return res.body.token;
    },
    submit: async body => {
      const res = await call('/requests', { body, token: submitToken });
      assert.equal(res.code, 201);
      return res.body.receipt;
    },
    result: token => call('/result', { token }),
  };
}

async function prepare(host, body, operatorToken, flags = 0x05) {
  const res = await host.call('/control/prepare', { body, operatorToken });
  assert.equal(res.code, 200);
  assert.match(res.body.ticket, /^[a-f0-9]{64}$/);
  const { ticket, challenge } = res.body;
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: host.origin, crossOrigin: false }));
  const authenticatorData = Buffer.concat([Buffer.from(hash(new URL(host.origin).hostname), 'hex'), Buffer.from([flags, 0, 0, 0, 0])]);
  const signature = sign('sha256', Buffer.concat([authenticatorData, Buffer.from(hash(clientDataJSON), 'hex')]), authenticator.privateKey);
  return { ...body, ticket, assertion: { id: credential.id, authenticatorData: authenticatorData.toString('base64url'),
    clientDataJSON: clientDataJSON.toString('base64url'), signature: signature.toString('base64url') } };
}

// Reconstruct signing bytes independently following the consumer contract.
function verify(key, grant, checks, now = Date.now()) {
  const { requestId, company, channel, destination: d, replyTo, textHash, referencedHeads: heads, previewDigest,
    issuedAt, expiresAt, signature } = grant;
  if (Date.parse(issuedAt) > now || Date.parse(expiresAt) <= now) return false;
  const payload = ['access-api/write/v2', requestId, company, channel, [d.account, d.resource, d.alias, d.thread], replyTo,
    textHash, heads.map(h => [[h.pr.channel, h.pr.repo, h.pr.number], h.headSha, h.base]), previewDigest,
    issuedAt, expiresAt, checks.map(c => [c.claim, c.result, c.observedAt])];
  return signature === createHmac('sha256', key).update(JSON.stringify(payload), 'utf8').digest('hex');
}

test('a local drafting principal can submit but cannot watch or approve via forged UI metadata', async t => {
  const host = await start(t);
  const submission = preview();
  const { request } = submission;
  const receipt = await host.submit(submission);
  const forged = {
    token: host.submitToken, body: target(request),
    headers: { Origin: host.origin, 'User-Agent': 'Browser', 'Sec-Fetch-Site': 'same-origin' },
  };
  const forgedWatch = await host.call('/watch', { ...forged, method: 'GET' });
  const forgedPrepare = await host.call('/control/prepare', forged);
  const forgedDecision = await host.call('/control/decide', { ...forged, body: { ...forged.body, ticket: forgedPrepare.body.ticket } });
  assert.equal((await host.result(receipt)).body.status, 'pending', 'the submitting principal must not mint a grant');
  assert.deepEqual([forgedWatch.code, forgedPrepare.code, forgedDecision.code], [401, 401, 401]);
  assert.equal((await host.call('/result', { token: host.submitToken })).body.status, 'unavailable');
  assert.equal((await http(host.origin, '/agent', { token: host.submitToken, body: { type: 'sendApproval', ...target(request) } })).code, 404);
  const operatorToken = await host.login();
  assert.equal((await host.call('/control/prepare', { body: target(request), operatorToken, headers: { Origin: 'null' } })).code, 403);
  const body = await prepare(host, target(request), operatorToken);
  assert.equal((await host.call('/control/decide', { ...forged, body })).code, 401, 'even a stolen ticket lacks operator auth');
  assert.equal((await host.call('/control/decide', { body, operatorToken })).code, 200);
  assert.equal((await host.result(receipt)).body.status, 'approved');
});

test('a valid operator session needs a verified assertion for this exact decision', async t => {
  const host = await start(t);
  const submission = preview();
  const receipt = await host.submit(submission);
  const operatorToken = await host.login();
  const decision = target(submission.request);
  const { assertion, ...unconfirmed } = await prepare(host, decision, operatorToken);
  assert.equal((await host.call('/control/decide', { body: unconfirmed, operatorToken })).code, 403);
  const presenceOnly = await prepare(host, decision, operatorToken, 0x01);
  assert.equal((await host.call('/control/decide', { body: presenceOnly, operatorToken })).code, 403);
  const reject = await prepare(host, target(submission.request, 'reject'), operatorToken);
  const send = await prepare(host, decision, operatorToken);
  const swapped = { ...send, assertion: reject.assertion };
  assert.equal((await host.call('/control/decide', { body: swapped, operatorToken })).code, 403);
  assert.equal((await host.result(receipt)).body.status, 'pending');
  assert.equal((await host.call('/control/decide', { body: { ...unconfirmed, assertion }, operatorToken })).code, 409);
});

test('submission requires the signed original digest and complete checks', async t => {
  const host = await start(t);
  const submission = preview(true);
  const submit = body => host.call('/requests', { token: host.submitToken, body });
  const omitCheck = structuredClone(submission);
  omitCheck.request.envelope.checks.length = 0;
  assert.equal((await submit(omitCheck)).code, 400);
  const mismatch = structuredClone(submission);
  mismatch.request.previewDigest = hash('Different preview');
  assert.equal((await submit(mismatch)).code, 400);
  const forged = structuredClone(submission);
  forged.evidence.original = forged.evidence.original.replace('unavailable', 'checked');
  forged.request.previewDigest = hash(forged.evidence.original);
  assert.equal((await submit(forged)).code, 400);
  const ambiguousIdentity = structuredClone(submission);
  const original = JSON.parse(ambiguousIdentity.evidence.original);
  original.inspection.destination.account += '\u200b';
  ambiguousIdentity.request.envelope.destination.account = original.inspection.destination.account;
  ambiguousIdentity.evidence = attest(JSON.stringify(original), ambiguousIdentity.evidence.alias);
  ambiguousIdentity.request.previewDigest = hash(ambiguousIdentity.evidence.original);
  assert.equal((await submit(ambiguousIdentity)).code, 400);
  for (const invalidBase of ['main branch', 'main..backup', 'main/.hidden']) {
    assert.equal((await submit(preview(false, invalidBase))).code, 400);
  }
  assert.equal((await submit(submission)).code, 201);
});

test('attested GitHub inline and GitLab discussion replies get explicit submission refusals', async t => {
  const host = await start(t);
  const operatorToken = await host.login();
  const standalone = [];
  for (const [channel, thread, path, expected] of [
    ['github-comment', '26', '10/pull/5', 'GitHub inline review replies'],
    ['gitlab-comment', 'a'.repeat(40), 'projects/10/merge_requests/5', 'GitLab discussion replies'],
  ]) {
    const submission = preview();
    const original = JSON.parse(submission.evidence.original);
    const parent = 26;
    const revision = { ...original.inspection.revisions[0], channel, resourceId: 10 };
    const destination = { ...original.inspection.destination, resource: 'code.example/' + path, thread, replyTo: parent };
    original.draft = { company: 'Example', channel, target: { repo: revision.repo, number: revision.number },
      text: original.text, replyTo: parent };
    original.boundHeadSha = revision.head;
    original.inspection = { destination, revisions: [revision], issues: [] };
    submission.evidence = attest(JSON.stringify(original), submission.evidence.alias);
    submission.request.previewDigest = hash(submission.evidence.original);
    // A relay cannot turn the attested reply into a standalone comment by dropping its fields.
    submission.request.envelope = { ...submission.request.envelope, channel, replyTo: null,
      destination: { ...submission.request.envelope.destination, resource: destination.resource, thread: null },
      checks: [], referencedHeads: [{ pr: { channel, repo: revision.repo, number: revision.number },
        headSha: revision.head, base: revision.base }] };
    const refused = await host.call('/requests', { token: host.submitToken, body: submission });
    assert.deepEqual(refused, { code: 422, body: { error: 'unsupported-code-host-reply',
      message: expected + ' are unsupported by the protected writer.' } });
    delete original.draft.replyTo;
    delete destination.replyTo;
    delete destination.thread;
    const text = JSON.stringify(original);
    standalone.push({ request: { ...submission.request, previewDigest: hash(text) },
      evidence: attest(text, submission.evidence.alias) });
  }
  assert.deepEqual((await host.call('/watch', { method: 'GET', operatorToken })).body.requests, []);
  for (const submission of standalone) await host.submit(submission);
});

test('an active or locked-out login peer leaves an independent socket peer able to sign in', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const host = await start(t, { duringVerify: async valid => {
    if (!valid) {
      started.resolve();
      await release.promise;
    }
  } });
  const failedLogin = { body: { user: host.credentials.user, password: 'incorrect' }, localAddress: local };
  const otherClient = { body: host.credentials, localAddress: '127.0.0.2' };
  const active = host.call('/login', failedLogin);
  try {
    await Promise.race([started.promise, active.then(() => assert.fail('expected a verification in flight'))]);
    assert.equal((await host.call('/login', failedLogin)).code, 429);
    assert.equal((await host.call('/login', otherClient)).code, 200);
  } finally {
    release.resolve();
  }
  assert.equal((await active).code, 401);
  for (let count = 0; count < 4; count++) assert.equal((await host.call('/login', failedLogin)).code, 401);
  assert.equal((await host.call('/login', { ...failedLogin, body: host.credentials,
    headers: { 'X-Forwarded-For': otherClient.localAddress } })).code, 429);
  assert.equal((await host.call('/login', otherClient)).code, 200);
  host.advance(30_000);
  assert.equal((await host.login()).length, 64);
});

const contractRoot = process.env.ARGUS_APPROVAL_CONTRACT_ROOT;
test('real Hub company IDs and aliases pass Argus and the Access API v2 writer boundary',
  { skip: contractRoot ? false : 'Set ARGUS_APPROVAL_CONTRACT_ROOT to the built Hub and Access API checkout parent' }, async t => {
    const hubRoot = join(contractRoot, 'workday-hub');
    const writerRoot = join(contractRoot, 'access-api');
    for (const file of ['sendApproval.ts', 'sendApprovalProtocol.ts']) {
      const contract = readFileSync(join(__dirname, '../src/shared', file), 'utf8').replace(/\r\n/g, '\n');
      for (const root of [hubRoot, writerRoot]) {
        assert.equal(readFileSync(join(root, 'src', file), 'utf8').replace(/\r\n/g, '\n'), contract);
      }
    }
    const { companies, makeApprovalFixture } = require(join(hubRoot, 'dist/test/fixtures/send-approval.js'));
    const { forwardProtectedSend } = require(join(hubRoot, 'dist/src/send-access.js'));
    const { parseWriteRequestV2 } = require(join(writerRoot, 'dist/src/write-request.js'));
    const { isAlias } = require(join(writerRoot, 'dist/src/validate.js'));
    assert.deepEqual([...companies].sort(), ['CCS', 'GMTrade', 'Sonar']);
    const host = await start(t);
    const operatorToken = await host.login();
    for (const company of companies) {
      const { attested, route } = await makeApprovalFixture(company, hub.privateKey);
      const { request } = attested;
      const retargeted = structuredClone(attested);
      const original = JSON.parse(retargeted.evidence.original);
      original.inspection.revisions[0].resourceId++;
      retargeted.evidence = attest(JSON.stringify(original), retargeted.evidence.alias);
      retargeted.request.previewDigest = hash(retargeted.evidence.original);
      assert.equal((await host.call('/requests', { body: retargeted, token: host.submitToken })).code, 400);
      const receipt = await host.submit(attested);
      const decide = await prepare(host, target(request), operatorToken);
      assert.equal((await host.call('/control/decide', { body: decide, operatorToken })).code, 200);
      const { grant } = (await host.result(receipt)).body;
      assert.equal(grant.company, company);
      assert.ok(isAlias(company) && isAlias(grant.destination.alias));
      assert.equal(grant.destination.alias, 'Release_Notes');
      const { channel, destination, replyTo } = request.envelope;
      const verification = { route: { company, channel, destination, replyTo }, hubPreviewPublicKey: hub.publicKey,
        verifyGrant: async (payload, signature) => createHmac('sha256', host.key).update(payload).digest('hex') === signature };
      let forwarded;
      const writer = { verifiedSingleAttempt: () => true, write: value => {
        forwarded = value;
        return parseWriteRequestV2(value, verification);
      } };
      const verified = await forwardProtectedSend(writer, route, attested, grant);
      assert.deepEqual(verified, { id: grant.requestId.replaceAll('-', ''), request });
      for (const patch of [
        { checks: [] },
        { grant: { ...grant, previewDigest: hash('Mismatched original') } },
        { grant: { ...grant, signature: randomBytes(32).toString('hex') } },
        { text: forwarded.text + ' Changed' },
      ]) {
        await assert.rejects(parseWriteRequestV2({ ...forwarded, ...patch }, verification), { code: 'APPROVAL_REFUSED' });
      }
      await assert.rejects(parseWriteRequestV2(forwarded, {
        ...verification, route: { ...verification.route, company: company.toLowerCase() },
      }), { code: 'APPROVAL_REFUSED' });
      const blocked = (await makeApprovalFixture(company, hub.privateKey, true)).attested;
      const refusedGrant = signGrant(host.key, blocked.request, Date.parse(grant.issuedAt));
      await assert.rejects(parseWriteRequestV2({ grant: refusedGrant,
        checks: blocked.request.envelope.checks, text: blocked.request.envelope.text, evidence: blocked.evidence,
      }, verification), { code: 'APPROVAL_REFUSED' }, 'a valid HMAC does not override an unsupported check');
    }
  });

test('strict target, concurrent decisions and receipt redemption, tamper detection, restart replay', async t => {
  const host = await start(t, { tls: true });
  const submission = preview();
  const { request } = submission;
  const receipt = await host.submit(submission);
  const first = await host.login();
  const second = await host.login();
  const [a, b] = await Promise.all([prepare(host, target(request), first), prepare(host, target(request), second)]);
  const tampered = { ...a, previewDigest: '1'.repeat(64) };
  assert.equal((await host.call('/control/decide', { body: tampered, operatorToken: first })).code, 409);
  const decisions = await Promise.all([
    host.call('/control/decide', { body: a, operatorToken: first }),
    host.call('/control/decide', { body: b, operatorToken: second }),
  ]);
  assert.deepEqual(decisions.map(res => res.code).sort(), [200, 409]);
  const results = await Promise.all([host.result(receipt), host.result(receipt)]);
  assert.deepEqual(results.map(res => res.body.status).sort(), ['approved', 'unavailable']);
  const { grant } = results.find(res => res.body.status === 'approved').body;
  assert.deepEqual(Object.keys(grant).sort(), ['requestId', 'company', 'channel', 'destination', 'replyTo', 'textHash',
    'referencedHeads', 'previewDigest', 'issuedAt', 'expiresAt', 'signature'].sort());
  assert.ok(verify(host.key, grant, request.envelope.checks));
  for (const mutate of [
    value => { value.previewDigest = hash('Another preview'); },
    value => {
      value.envelope.text = 'Another message';
      value.envelope.textHash = hash(value.envelope.text);
    },
    value => { value.envelope.destination.alias = 'DifferentRoute'; },
    value => { value.envelope.referencedHeads[0].headSha = 'b'.repeat(40); },
  ]) {
    const changed = structuredClone(request);
    mutate(changed);
    assert.notEqual(signGrant(host.key, changed, Date.parse(grant.issuedAt)).signature, grant.signature);
  }
  assert.equal(verify(host.key, { ...grant, previewDigest: tampered.previewDigest }, request.envelope.checks), false);
  assert.equal(verify(host.key, grant, [{ ...request.envelope.checks[0], result: 'unsupported' }]), false);
  assert.equal(verify(host.key, grant, request.envelope.checks, Date.parse(grant.expiresAt)), false);
  await host.restart();
  assert.equal((await host.result(receipt)).body.status, 'unavailable');
  assert.equal((await host.call('/control/decide', { body: a, operatorToken: first })).code, 401);
  const fresh = await host.login();
  assert.equal((await host.call('/control/prepare', { body: target(request), operatorToken: fresh })).code, 409);
  const requestId = request.requestId.replaceAll('-', '');
  const original = submission.evidence.original.replace(request.requestId, requestId);
  const duplicate = { request: { ...request, requestId, previewDigest: hash(original) },
    evidence: attest(original, submission.evidence.alias) };
  assert.equal((await host.call('/requests', { token: host.submitToken, body: duplicate })).code, 409);
});

test('expiry applies to pending previews, control tickets, and unredeemed grants; unsupported checks can only be rejected', async t => {
  const host = await start(t);
  const invalid = preview();
  invalid.request.envelope.text += ' changed';
  assert.equal((await host.call('/requests', { token: host.submitToken, body: invalid })).code, 400);
  const operatorToken = await host.login();
  const submission = preview();
  const { request } = submission;
  const receipt = await host.submit(submission);
  const old = await prepare(host, target(request), operatorToken);
  host.advance(60_000);
  host.advance(-1000);
  assert.equal((await host.call('/control/decide', { body: old, operatorToken })).code, 409);
  const current = await prepare(host, target(request), operatorToken);
  assert.equal((await host.call('/control/decide', { body: current, operatorToken })).code, 200);
  host.advance(120_000);
  assert.equal((await host.result(receipt)).body.status, 'unavailable');
  const unsupported = preview(true);
  const rejected = await host.submit(unsupported);
  assert.equal((await host.call('/control/prepare', { body: target(unsupported.request), operatorToken })).code, 409);
  const reject = await prepare(host, target(unsupported.request, 'reject'), operatorToken);
  assert.equal((await host.call('/control/decide', { body: reject, operatorToken })).code, 200);
  assert.deepEqual((await host.result(rejected)).body, { status: 'rejected' });
  const expired = preview();
  const expiredReceipt = await host.submit(expired);
  host.advance(600_000);
  assert.equal((await host.call('/control/prepare', { body: target(expired.request), operatorToken })).code, 409);
  const watch = () => host.call('/watch', { method: 'GET', operatorToken });
  assert.deepEqual((await watch()).body.requests, []);
  host.advance(-1000);
  assert.deepEqual((await watch()).body.requests, []);
  assert.equal((await host.result(expiredReceipt)).body.status, 'unavailable');
});

test('expiry observed first through prepare stays terminal through wall clock rollback', async t => {
  const host = await start(t);
  const operatorToken = await host.login();
  const submission = preview();
  const receipt = await host.submit(submission);
  const callPrepare = () => host.call('/control/prepare', { body: target(submission.request), operatorToken });
  host.advance(600_000);
  assert.equal((await callPrepare()).code, 409);
  host.advance(-1000);
  // Prepare again before any watch or receipt lookup can prune the row.
  assert.equal((await callPrepare()).code, 409);
  assert.deepEqual((await host.call('/watch', { method: 'GET', operatorToken })).body.requests, []);
  assert.equal((await host.result(receipt)).body.status, 'unavailable');
});

test('loopback requires TLS and an untrusted certificate cannot receive the login', async t => {
  const host = await start(t, { tls: true });
  const port = await unusedPort(local);
  const origin = `https://${dns}:${port}`;
  assert.throws(() => createSendApprovalServer({
    origin: `http://localhost:${port}`, port, key: host.key, hubPreviewPublicKey: hub.publicKey,
    database: ':memory:', operatorCredential: credential, submitTokenHash: hash(host.submitToken),
    verifyOperator: () => true,
  }), /Invalid approval listener/);
  const root = mkdtempSync(join(tmpdir(), 'argus-untrusted-approval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const other = makeCerts(root, { dns: [dns] });
  let loginRequests = 0;
  const untrusted = createHttpsServer(other, (_req, response) => { loginRequests++; response.end('{}'); });
  untrusted.listen(port, local);
  await once(untrusted, 'listening');
  t.after(() => new Promise(resolve => untrusted.close(resolve)));
  await assert.rejects(http(origin, '/send-approval/login', { ca: host.certs.ca, body: host.credentials }),
    { code: /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN)$/ });
  const browser = await chromium.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP ' + dns + ' ' + local] });
  try {
    const page = await browser.newPage();
    await assert.rejects(page.goto(origin), /ERR_CERT_AUTHORITY_INVALID/);
  } finally {
    await browser.close();
  }
  assert.equal(loginRequests, 0);
  assert.equal((await host.call('/login', { body: host.credentials })).code, 200);
});

test('mobile browser completes approval over HTTPS with host authority', { timeout: 30_000 }, async t => {
  const host = await start(t, { hostname: 'localhost', tls: true });
  assert.equal((await host.call('/watch', { method: 'GET' })).code, 401);
  assert.equal((await host.call('/control/decide', { body: target(preview().request), token: host.submitToken })).code, 401);
  const submission = preview();
  const { request } = submission;
  const receipt = await host.submit(submission);
  const denied = await host.submit(preview(true, 'main\u200B'));
  const defaultRoots = tlsClient.getCACertificates('default');
  tlsClient.setDefaultCACertificates([...defaultRoots, host.certs.ca]);
  t.after(() => tlsClient.setDefaultCACertificates(defaultRoots));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true,
    clientCertificates: [{ origin: host.origin, certPath: host.client.certFile, keyPath: host.client.keyFile }] });
  await page.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    window.approvalFetchModes = {};
    window.fetch = (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith('/send-approval/')) window.approvalFetchModes[path] = request.credentials;
      return nativeFetch(request);
    };
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasUserVerification: true, isUserVerified: true,
    automaticPresenceSimulation: true,
  } });
  await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: {
    credentialId: Buffer.from(credential.id, 'base64url').toString('base64'), isResidentCredential: false, rpId: 'localhost',
    privateKey: authenticator.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), signCount: 0,
  } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(host.origin);
  assert.deepEqual(errors, []);
  await page.getByLabel('Operator').fill(host.credentials.user);
  await page.getByLabel('Password').fill(host.credentials.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const blocked = page.getByRole('article', { name: 'Send approval' }).filter({ hasText: 'Send is unavailable' });
  await blocked.getByRole('button', { name: 'Reject' }).waitFor();
  assert.ok(await blocked.getByRole('button', { name: 'Send' }).isDisabled());
  const allowed = page.getByRole('article', { name: 'Send approval' }).filter({ hasNotText: 'Send is unavailable' });
  // These two valid bases previously rendered the same. The card and check now spell out the hidden code point.
  assert.deepEqual(await allowed.locator('li code').allTextContents(), ['example/release', 'main', 'a'.repeat(40)]);
  assert.deepEqual(await blocked.locator('li code').allTextContents(), ['example/release', 'main\\u{200B}', 'a'.repeat(40)]);
  assert.ok((await blocked.innerText()).includes('against main\\u{200B}'));
  assert.equal(await allowed.locator('pre').textContent(), request.envelope.text);
  for (const value of ['release  team', 'release discussion', 'September', '26', 'example/release', 'ready-for-review']) {
    assert.ok((await allowed.innerText()).includes(value));
  }
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 760 });
    const bounds = await allowed.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, 'The approval card fits the viewport');
  }
  await page.setViewportSize({ width: 390, height: 760 });
  await allowed.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('Grant approved.').waitFor();
  const { grant } = (await host.result(receipt)).body;
  assert.ok(verify(host.key, grant, request.envelope.checks));
  await blocked.getByRole('button', { name: 'Reject' }).click();
  await page.getByText('Request rejected.').waitFor();
  assert.deepEqual((await host.result(denied)).body, { status: 'rejected' });
  const watch = '**/send-approval/watch';
  await page.route(watch, route => route.abort());
  const retry = page.getByRole('button', { name: 'Retry' });
  await retry.waitFor();
  await page.unroute(watch);
  await retry.click();
  await page.getByText('No pending requests.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.approvalFetchModes), {
    '/send-approval/watch': 'same-origin',
    '/send-approval/login': 'same-origin',
    '/send-approval/control/prepare': 'same-origin',
    '/send-approval/control/decide': 'same-origin',
  });
  assert.deepEqual(errors, []);
  await browser.close();
});

test('daemon pin changes during password verification or control body reads prevent admission', async t => {
  let matches = true;
  let passwordGate;
  const host = await start(t, { tls: true, verifyWorkerDaemon: async () => matches, duringVerify: async () => {
    if (!passwordGate) return;
    passwordGate.started.resolve();
    await passwordGate.resume.promise;
  } });
  const token = await host.login();
  const submission = preview();
  const receipt = await host.submit(submission);
  const bound = target(submission.request);
  const refusal = { code: 403, body: { error: 'host-worker-authority-unavailable' } };

  passwordGate = { started: Promise.withResolvers(), resume: Promise.withResolvers() };
  const login = host.call('/login', { body: host.credentials });
  await passwordGate.started.promise;
  matches = false;
  passwordGate.resume.resolve();
  assert.deepEqual(await login, refusal);

  async function rotateDuringBody(route, body) {
    matches = true;
    const arrived = once(host.listener, 'request');
    const resume = Promise.withResolvers();
    const response = host.call('/control/' + route, { body, operatorToken: token, resumeBody: resume.promise });
    await arrived;
    matches = false;
    resume.resolve();
    assert.deepEqual(await response, refusal);
  }

  await rotateDuringBody('prepare', bound);
  for (const decision of ['send', 'reject']) {
    matches = true;
    const proof = await prepare(host, target(submission.request, decision), token);
    await rotateDuringBody('decide', proof);
    assert.equal((await host.result(receipt)).body.status, 'pending');
  }
});

test('approval-only entry point loads a signing key privately and uses its dedicated password verifier', { timeout: 15_000 }, async t => {
  let authority, child, exited;
  const root = approvalFixture(t, 'argus-approval-main-', async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    } finally {
      if (authority) {
        const stopped = new Promise(resolve => authority.close(resolve));
        authority.closeAllConnections();
        await stopped;
      }
    }
  });
  const port = await unusedPort(local);
  const origin = `https://${dns}:${port}`;
  const certs = makeCerts(root, { dns: [dns] });
  const client = operatorCert(root);
  const authorityPort = await unusedPort(local);
  authority = createHttpsServer(certs, (req, res) => {
    assert.equal(req.url, '/host-worker-authority');
    res.writeHead(204, { 'argus-host-worker-certificate': new X509Certificate(client.cert).fingerprint256 });
    res.end();
  }).listen(authorityPort, local);
  await once(authority, 'listening');
  const credentials = operator();
  const salt = randomBytes(16).toString('hex');
  const key = randomBytes(32).toString('hex');
  const submitToken = randomBytes(32).toString('hex');
  const authFile = join(root, 'operator.json');
  const loader = join(root, 'load.cjs');
  const hubKeyFile = join(root, 'hub.pub');
  const credentialFile = join(root, 'operator.pub');
  const configFile = join(root, 'service.json');
  writeFileSync(authFile, JSON.stringify({
    user: credentials.user, salt, hash: scryptSync(credentials.password, salt, 64).toString('hex'), updatedAt: Date.now(),
  }));
  writeFileSync(loader, `process.stdout.write(${JSON.stringify(key)}); process.stderr.write(${JSON.stringify(key)});`);
  writeFileSync(hubKeyFile, hub.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(credentialFile, credential.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(configFile, JSON.stringify({
    port, origin, operatorAuthFile: authFile, database: join(root, 'test.sqlite'), submitTokenHash: hash(submitToken),
    hostWorkerControlOrigin: `https://${local}:${authorityPort}`, hostWorkerControlCaFile: join(root, 'ca.crt'),
    hubPreviewPublicKeyFile: hubKeyFile, operatorCredential: { id: credential.id, publicKeyFile: credentialFile,
      enrollmentSignature: enrollment(origin, client) },
    signingKeyCommand: { file: process.execPath, args: [loader] },
    tls: { certificate: join(root, 'server.crt'),
      keyCommand: { file: process.execPath, args: ['-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))", join(root, 'server.key')] } },
  }));
  child = spawn(process.execPath, [join(__dirname, '..', 'out', 'backend', 'sendApprovalMain.js'), configFile], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, ARGUS_HOST_WORKER_CERT_FILE: client.certFile },
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  exited = once(child, 'exit');
  t.after(() => {
    assert.ok(!logs.includes(key), 'key loader streams must never be forwarded to logs');
  });
  const reached = await Promise.any(Array.from({ length: 20 }, (_, index) => new Promise((resolve, reject) => {
    setTimeout(() => {
      if (child.exitCode !== null) return reject(new Error('Approval process exited'));
      const socket = createConnection({ host: local, port });
      socket.on('error', reject);
      socket.on('connect', () => { socket.destroy(); resolve(true); });
    }, index * 50);
  })));
  assert.ok(reached);
  const call = (route, options) => http(origin, '/send-approval' + route, { client, ...options, ca: certs.ca });
  assert.equal((await call('/login', { body: { ...credentials, password: 'wrong password' } })).code, 401);
  const login = await call('/login', { body: credentials });
  assert.equal(login.code, 200);
  const submission = preview();
  const { request } = submission;
  const submit = await call('/requests', { body: submission, token: submitToken });
  assert.equal(submit.code, 201);
  const body = await prepare({ call, origin }, target(request), login.body.token);
  assert.equal((await call('/control/decide', { body, operatorToken: login.body.token })).code, 200);
  const { grant } = (await call('/result', { token: submit.body.receipt })).body;
  assert.ok(verify(Buffer.from(key, 'hex'), grant, request.envelope.checks));
});

test('approval fixtures remove database files even when setup does not reach a listening server', async t => {
  const { DatabaseSync } = require('node:sqlite');
  let root;
  await t.test('partial setup', subtest => {
    root = approvalFixture(subtest, 'argus-approval-', async () => {});
    const db = new DatabaseSync(join(root, 'test.sqlite'));
    try { db.exec('CREATE TABLE fixture (id INTEGER)'); } finally { db.close(); }
    assert.ok(existsSync(root));
  });
  assert.equal(existsSync(root), false);
});

function prepareApprovalRuntime(cleanup, root, env, load) {
  cleanup.push(withEnv(env));
  writeFileSync(join(root, 'daemon.json'), JSON.stringify({ watchdogEnabled: false }));
  cleanup.push(require('./fixtures/runtime-home.cjs')(root));
  return load();
}

async function unwind(cleanup) {
  const errors = [];
  while (cleanup.length) {
    try { await cleanup.pop()(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Approval fixture cleanup failed');
}

test('approval setup restores the runtime environment when backend loading fails', async t => {
  const home = require('./fixtures/owned-home.cjs')(tmpdir(), 'approval-setup-');
  t.after(home.remove);
  const os = require('node:os');
  const previous = [os.userInfo, process.env.ARGUS_AGY_BIN, process.env.ARGUS_CONFIG];
  const cleanup = [];
  try {
    assert.throws(() => prepareApprovalRuntime(cleanup, home.root, { ARGUS_CONFIG: join(home.root, 'daemon.json') }, () => {
      assert.equal(os.userInfo().homedir, home.root);
      assert.equal(process.env.ARGUS_AGY_BIN, join(home.root, 'absent-agy.exe'));
      assert.equal(process.env.ARGUS_CONFIG, join(home.root, 'daemon.json'));
      throw Error('before backend load');
    }), /before backend load/);
  } finally { await unwind(cleanup); }
  assert.deepEqual([os.userInfo, process.env.ARGUS_AGY_BIN, process.env.ARGUS_CONFIG], previous);
});

test('host worker controls and approval enrollment and decisions require the same certificate', { timeout: 20_000 }, async t => {
  const cleanup = [];
  const home = require('./fixtures/owned-home.cjs')(tmpdir(), 'argus-host-authority-');
  t.after(async () => { await unwind(cleanup); await home.remove(); });
  const { root } = home;
  const client = operatorCert(root);
  const outsider = operatorCert(root, 'unbound-operator');
  let verifyWorkerDaemon = async () => true;
  const host = await start(t, { tls: true, hostCert: client, verifyWorkerDaemon: () => verifyWorkerDaemon() });
  const unboundCredential = { ...credential, id: randomBytes(32).toString('base64url') };
  assert.throws(() => createSendApprovalServer({
    origin: host.origin, port: Number(new URL(host.origin).port), tls: host.certs,
    database: ':memory:', key: host.key, submitTokenHash: hash(host.submitToken),
    hubPreviewPublicKey: hub.publicKey, verifyOperator: () => true, operatorCredential: unboundCredential,
    workerAuthority: new HostWorkerAuthority(new X509Certificate(client.cert)),
    enrollmentSignature: enrollment(host.origin, outsider, unboundCredential), verifyWorkerDaemon,
  }), /not enrolled by the host worker-control authority/);
  assert.equal((await host.call('/login', { body: host.credentials, client: outsider })).code, 403);
  const token = await host.login();
  const request = preview();
  const receipt = await host.submit(request);
  for (const decision of ['send', 'reject']) {
    const bound = target(request.request, decision);
    const proof = await prepare(host, bound, token);
    for (const untrustedClient of [undefined, outsider]) {
      for (const [route, body] of [['prepare', bound], ['decide', proof]]) {
        assert.deepEqual(await host.call('/control/' + route, { body, operatorToken: token, client: untrustedClient }),
          { code: 403, body: { error: 'host-worker-authority-required' } });
      }
    }
  }

  const acquire = prepareApprovalRuntime(cleanup, root, {
    ARGUS_HOST_WORKER_CERT_FILE: client.certFile, ARGUS_CONFIG: join(root, 'daemon.json'),
    ARGUS_AUTH_FILE: join(root, 'daemon-auth.json'), ARGUS_GRAPH_DB: join(root, 'graph.sqlite'),
    ARGUS_USAGE_POLL: '0', ARGUS_MANAGED_APPROVALS: '1',
  }, () => t.mock.method(require('../out/backend/graphRuntimeLease'), 'acquireGraphRuntimeLease'));
  let daemon, graphService;
  const { startServer } = require('../out/backend/index');
  const channels = require('../out/backend/channel');
  const sockets = [];
  cleanup.push(async () => {
    for (const socket of sockets) socket.terminate();
    if (daemon) {
      const closed = once(daemon.httpServer, 'close');
      daemon.close();
      await closed;
      channels.destroyChannel(root);
    }
    graphService?.dispose();
    acquire.mock.calls[0]?.result?.close();
  });
  const tlsPort = await unusedPort(local);
  daemon = await startServer({ port: 0, tls: { ...host.certs, port: tlsPort }, detachedOwner: true, exclusiveGraphLease: true });
  graphService = require('../out/backend/agentGraphRequests').agentGraphService();
  const targetChannel = channels.getOrCreateChannel(root, daemon.port);
  const seed = Object.assign(new EventEmitter(), { readyState: 1, send() {} });
  targetChannel.addClient(seed, true);
  const state = targetChannel.getClientState(seed);
  state.sessionId = 'claude:' + randomUUID();
  const effects = [];
  const seen = Promise.withResolvers();
  state.runtime = { active: true, respond: () => effects.push('respond'), stop: () => {
    effects.push('stop');
    seen.resolve();
  }, dispose() {} };
  const route = new URL(`wss://${local}:${tlsPort}/agent`);
  route.searchParams.set('dir', root);
  route.searchParams.set('nonce', daemon.nonce);
  const connect = (url, identity) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { ca: host.certs.ca, cert: identity?.cert, key: identity?.key });
    sockets.push(ws);
    const frames = [];
    ws.on('message', raw => frames.push(JSON.parse(raw)));
    ws.once('open', () => resolve({ ws, frames }));
    ws.once('unexpected-response', (_req, response) => { response.resume(); resolve(response.statusCode); });
    ws.on('error', reject);
  });
  const { ws: worker } = await connect(route);
  const denied = new Promise(resolve => worker.on('message', raw => {
    if (JSON.parse(raw).requestId === 'worker-stop') resolve(JSON.parse(raw));
  }));
  worker.send(JSON.stringify({ type: 'stop', requestId: 'worker-stop' }));
  assert.equal((await denied).code, 'agent_forbidden');
  worker.send(JSON.stringify({ type: 'sendApproval', requestId: request.request.requestId, operatorToken: token }));
  route.searchParams.set('purpose', 'dashboard-target');
  route.searchParams.set('session', state.sessionId);
  route.searchParams.set('provider', state.selection.providerId);
  assert.equal(await connect(route, outsider), 403);
  const { ws: operatorWs } = await connect(route, client);
  for (const type of ['toolAnswer', 'stop']) {
    operatorWs.send(JSON.stringify({ type, id: 'fixture-question', expectedSessionId: state.sessionId, expectedWorkspace: root }));
  }
  await seen.promise;
  assert.deepEqual(effects, ['respond', 'stop']);
  state.sessionId = 'codex:' + randomUUID();
  state.selection = { providerId: 'codex', model: 'inventory-model', effort: 'low' };
  const command = 'node --test stock.test.cjs';
  state.interaction = { id: 'inventory-approval', kind: 'approval', title: 'Approve operation?',
    operation: { kind: 'command', command, cwd: root }, detail: command };
  const supervisor = 'claude:' + randomUUID();
  graphService.store.putNodes([{
    id: state.sessionId, providerId: 'codex', role: 'work', workspace: root, company: 'inventory', goal: 'stock',
    title: 'Inventory', createdAt: 1, updatedAt: 1,
  }, {
    id: supervisor, providerId: 'claude', role: 'orchestrator', workspace: root, company: 'inventory', goal: 'stock',
    title: 'Inventory supervisor', createdAt: 1, updatedAt: 1,
  }]);
  const requestWorkerFrame = (socket, message) => new Promise(resolve => {
    function read(raw) {
      const frame = JSON.parse(raw);
      if (frame.requestId !== message.requestId) return;
      socket.off('message', read);
      resolve(frame);
    }
    socket.on('message', read);
    socket.send(JSON.stringify(message));
  });
  const visible = await requestWorkerFrame(operatorWs, { type: 'getSessionControl', requestId: 'host-approval' });
  const hidden = await requestWorkerFrame(worker, { type: 'getSessionControl', requestId: 'worker-approval' });
  assert.equal(visible.pendingInteraction.operation.command, command);
  assert.equal(hidden.pendingInteraction.protectedApproval, 1);
  assert.equal(hidden.pendingInteraction.operation, undefined);
  const edge = { parent: supervisor, child: state.sessionId, kind: 'delegates' };
  route.searchParams.delete('purpose');
  route.searchParams.delete('session');
  route.searchParams.delete('provider');
  const { ws: outsiderWs } = await connect(route, outsider);
  for (const ws of [worker, outsiderWs]) {
    const deniedLink = await requestWorkerFrame(ws, { type: 'linkAgents', ...edge, requestId: 'denied-link' });
    assert.equal(deniedLink.error?.code, 'graph_forbidden');
  }
  for (const type of ['linkAgents', 'unlinkAgents', 'linkAgents']) {
    const changed = await requestWorkerFrame(operatorWs, { type, ...edge, requestId: type });
    assert.equal(changed.ok, true);
  }
  route.searchParams.set('purpose', 'dashboard-target');
  route.searchParams.set('session', state.sessionId);
  route.searchParams.set('provider', state.selection.providerId);
  const { ws: approvalHost } = await connect(route, client);
  const accepted = await requestWorkerFrame(approvalHost, { type: 'providerResponse', id: state.interaction.id,
    expectedSessionId: state.sessionId, expectedWorkspace: root, response: { decision: 'accept' }, requestId: 'host-response' });
  assert.equal(accepted.type, 'providerResponseAccepted');
  assert.deepEqual(effects, ['respond', 'stop', 'respond']);
  assert.equal((await host.result(receipt)).body.status, 'pending');
  const daemonOrigin = new URL(`https://${local}:${tlsPort}`);
  const verification = identity => new HostWorkerAuthority(new X509Certificate(identity.cert))
    .verifiesDaemon(daemonOrigin, Buffer.from(host.certs.ca));
  verifyWorkerDaemon = () => verification(client);
  const proof = await prepare(host, target(request.request), token);
  verifyWorkerDaemon = () => verification(outsider);
  assert.deepEqual(await host.call('/control/decide', { body: proof, operatorToken: token }),
    { code: 403, body: { error: 'host-worker-authority-unavailable' } });
  assert.equal((await host.result(receipt)).body.status, 'pending');
  verifyWorkerDaemon = () => verification(client);
  assert.equal((await host.call('/control/decide', { body: proof, operatorToken: token })).code, 200);
  assert.equal((await host.result(receipt)).body.status, 'approved');
});
