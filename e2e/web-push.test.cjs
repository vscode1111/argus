// src/backend/webPush.ts: Web Push for phones whose Argus tab is frozen in the background.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// CONFIG_PATH resolves at import, so the isolated config and store come first.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-web-push-'));
const config = path.join(dir, 'config.json');
const keyFile = path.join(dir, 'vapid.pem');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
const keyCommand = `"${process.execPath}" -e "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))" "${keyFile}"`;
fs.writeFileSync(config, JSON.stringify({ notifyOnComplete: true, pushKeyCommand: keyCommand }));
const prior = { ARGUS_CONFIG: process.env.ARGUS_CONFIG, ARGUS_PUSH_FILE: process.env.ARGUS_PUSH_FILE };
process.env.ARGUS_CONFIG = config;
process.env.ARGUS_PUSH_FILE = path.join(dir, 'push-subscriptions.json');
const push = require('../out/backend/webPush');

after(() => {
  push.setPushTransport(undefined);
  for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const b64u = (s) => Buffer.from(s, 'base64url');

// A browser's side of RFC 8291, written from the RFC independently of the module.
function decrypt(body, uaEcdh, authSecret) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen);
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const shared = uaEcdh.computeSecret(asPublic);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaEcdh.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const data = body.subarray(21 + idlen);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter');
  return plain.subarray(0, -1).toString('utf8');
}

function browserSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/device-one') {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, json: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
}

test('payload encryption reproduces the RFC 8291 Appendix A example byte for byte', () => {
  const body = push.encryptPayload(
    b64u('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24'),
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    'BTBZMqHH6r4Tts7J_aSIgg',
    b64u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
    b64u('DGv6ra1nlYgDCS1FRnbzlw'));
  assert.equal(body.toString('base64url'),
    // Copied from the raw RFC text (lines 410-412), not from a summary of it.
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('a fresh encryption decrypts on the browser side', () => {
  const sub = browserSubscription();
  const body = push.encryptPayload(Buffer.from('Inventory report ready'), sub.json.keys.p256dh, sub.json.keys.auth);
  assert.equal(decrypt(body, sub.ecdh, sub.auth), 'Inventory report ready');
});

test('the VAPID header is an ES256 JWT for the push service origin, signed by the configured key', () => {
  const v = push.vapidFromPem(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const jwk = publicKey.export({ format: 'jwk' });
  assert.equal(v.publicKey, Buffer.concat([Buffer.from([4]), b64u(jwk.x), b64u(jwk.y)]).toString('base64url'));
  const header = push.vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', v, 'mailto:ops@example.com', 1_700_000_000_000);
  const [, t, k] = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, v.publicKey);
  const [h, c, s] = t.split('.');
  assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + c), { key: publicKey, dsaEncoding: 'ieee-p1363' }, b64u(s)));
  assert.deepEqual(JSON.parse(b64u(c)), { aud: 'https://fcm.googleapis.com', exp: 1_700_000_000 + 12 * 3600, sub: 'mailto:ops@example.com' });
});

test('only real push services are accepted as endpoints', () => {
  for (const ok of ['https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
    assert.equal(push.isAllowedEndpoint(ok), true, ok);
  }
  for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://evilfcm.googleapis.com.example.org/x', 'https://notfcm.googleapis.com.evil/x', 'file:///etc/passwd', 42]) {
    assert.equal(push.isAllowedEndpoint(bad), false, String(bad));
  }
  assert.deepEqual(push.saveSubscription({ endpoint: 'https://127.0.0.1/x', keys: browserSubscription().json.keys }), { ok: false, error: 'unsupported push endpoint' });
  assert.deepEqual(push.saveSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'short', auth: 'x' } }), { ok: false, error: 'invalid subscription keys' });
});

test('which events push mirrors the webview rules', () => {
  const state = { sessionId: 'session-a', workspaceDir: path.join(dir, 'inventory'), lastMessage: { text: 'Count the stock' } };
  assert.deepEqual(push.pushMessageFor(state, { type: 'done' }),
    { title: 'Argus - inventory', body: 'Count the stock', tag: 'argus:session-a', url: '/?session=session-a' });
  assert.equal(push.pushMessageFor(state, { type: 'done', notificationBody: 'List intake' }).body, 'List intake');
  assert.equal(push.pushMessageFor(state, { type: 'done', notificationBody: null }).body, 'Task complete');
  assert.equal(push.pushMessageFor(state, { type: 'done', relayedTurn: true, notificationBody: 'Protected text' }).body, 'Relayed turn complete');
  assert.equal(push.pushMessageFor(state, { type: 'done', interrupted: true }), null);
  assert.equal(push.pushMessageFor(state, { type: 'done', autonomous: true, pendingBackgroundTasks: 2 }), null);
  assert.ok(push.pushMessageFor(state, { type: 'done', autonomous: true, pendingBackgroundTasks: 0 }), 'the last turn of a chain still notifies');
  assert.equal(push.pushMessageFor(state, { type: 'done', notificationOrigin: 'graph', pendingAgentChildren: 1 }), null);
  assert.equal(push.pushMessageFor(state, { type: 'tool_start', call: { name: 'AskUserQuestion' } }).body, 'Waiting for your answer');
  assert.equal(push.pushMessageFor(state, { type: 'tool_start', call: { name: 'Read' } }), null);
  assert.equal(push.pushMessageFor({ ...state, sessionId: null }, { type: 'done' }), null);
});

test('delivery reaches only devices watching the session, encrypted, and drops expired subscriptions', async () => {
  const phone = browserSubscription('https://fcm.googleapis.com/fcm/send/phone');
  const tablet = browserSubscription('https://fcm.googleapis.com/fcm/send/tablet');
  const other = browserSubscription('https://fcm.googleapis.com/fcm/send/other');
  assert.equal(push.saveSubscription(phone.json, 'session-a', 'Android phone').ok, true);
  assert.equal(push.saveSubscription(tablet.json, 'session-a').ok, true);
  assert.equal(push.saveSubscription(other.json, 'session-b').ok, true);
  // Re-subscribing refreshes instead of duplicating, and moves the session to the front.
  push.saveSubscription(phone.json, 'session-c');
  push.saveSubscription(phone.json, 'session-a');
  const stored = push.listSubscriptions();
  assert.equal(stored.length, 3);
  assert.deepEqual(stored.find(s => s.endpoint === phone.json.endpoint).sessions, ['session-a', 'session-c']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(push.pushStorePath()).mode & 0o777, 0o600);

  const sent = [];
  push.setPushTransport(async (endpoint, init) => { sent.push({ endpoint, init }); return { status: endpoint.endsWith('/tablet') ? 410 : 201 }; });
  const message = { title: 'Argus - inventory', body: 'Count the stock', tag: 'argus:session-a', url: '/?session=session-a' };
  assert.equal(await push.deliver('session-a', message), 1);
  assert.deepEqual(sent.map(s => s.endpoint).sort(), [phone.json.endpoint, tablet.json.endpoint]);
  const toPhone = sent.find(s => s.endpoint === phone.json.endpoint).init;
  assert.equal(toPhone.headers['Content-Encoding'], 'aes128gcm');
  assert.match(toPhone.headers.Authorization, /^vapid t=.+, k=.+$/);
  assert.deepEqual(JSON.parse(decrypt(toPhone.body, phone.ecdh, phone.auth)), message);
  assert.ok(!toPhone.body.includes(Buffer.from('Count the stock')), 'the push service never sees the text');
  assert.deepEqual(push.listSubscriptions().map(s => s.endpoint).sort(), [other.json.endpoint, phone.json.endpoint], 'HTTP 410 removes the subscription');
});

test('the broadcast hook sends on a finished turn and respects the notify setting', async () => {
  const sub = browserSubscription('https://fcm.googleapis.com/fcm/send/hook');
  push.saveSubscription(sub.json, 'session-hook');
  const sent = [];
  push.setPushTransport(async (endpoint) => { sent.push(endpoint); return { status: 201 }; });
  const state = { sessionId: 'session-hook', workspaceDir: dir, lastMessage: { text: 'Sort the shelves' } };
  push.notifyPush(state, { type: 'text_chunk', text: 'x' });
  push.notifyPush(state, { type: 'done' });
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(sent, [sub.json.endpoint]);
  // Config mtime must move for the cached reader to notice the change.
  fs.writeFileSync(config, JSON.stringify({ notifyOnComplete: false, pushKeyCommand: keyCommand }));
  const later = new Date(Date.now() + 5000); fs.utimesSync(config, later, later);
  push.notifyPush(state, { type: 'done' });
  await new Promise(r => setTimeout(r, 200));
  assert.equal(sent.length, 1);
});
