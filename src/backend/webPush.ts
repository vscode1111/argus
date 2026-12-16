import { canonicalSessionId } from '../shared/sessionId';
import { execSync } from 'child_process';
import { createECDH, createHmac, createCipheriv, createPrivateKey, randomBytes, sign, type KeyObject } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_PATH, readConfig } from './config';

/**
 * Web Push for remote browsers, above all Android Chrome.
 *
 * A phone that switches to another app freezes the Argus tab and closes its socket, so a
 * turn that finishes while the user is away reaches nobody: the page's own notification
 * code is not running. The only way to reach the device then is the browser's push
 * service (FCM for Chrome), which wakes the page's service worker (`/sw.js`).
 *
 * The payload is encrypted end to end (RFC 8291, aes128gcm), so the push service carries
 * only an opaque blob plus the fact and time of a notification. Requests are signed with
 * a VAPID key (RFC 8292) whose private half is a secret: like `tlsKeyCommand`, it comes
 * from `pushKeyCommand` in the raw config file (deliberately not in DEFAULT_CONFIG, which
 * is writable over the WebSocket) and only ever lives in this process's memory.
 *
 * Subscriptions (endpoint + the browser's keys) are runtime state next to the config, as
 * `push-subscriptions.json` with mode 600; each remembers the sessions its device had
 * open, and only those sessions notify it.
 */

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  sessions: string[];
  createdAt: number;
  userAgent?: string;
}

export interface PushMessage { title: string; body: string; tag: string; url: string }

const MAX_WATCHED_SESSIONS = 50;
const KEY_RETRY_MS = 60_000;
// Only real push services: a subscription is supplied by a client, and an arbitrary
// endpoint would turn the daemon into a request relay towards any host.
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/i;

const b64u = (buf: Buffer) => buf.toString('base64url');
const fromB64u = (s: string) => Buffer.from(s, 'base64url');

export function pushStorePath(): string {
  return process.env.ARGUS_PUSH_FILE || path.join(path.dirname(CONFIG_PATH), 'push-subscriptions.json');
}

export function isAllowedEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && PUSH_HOSTS.test(url.hostname);
  } catch { return false; }
}

// ---------- RFC 8291 payload encryption ----------

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * Encrypt `plaintext` for one subscription (aes128gcm, a single record). `senderPrivate`
 * and `salt` are injectable only so the RFC 8291 Appendix A vector can be checked.
 */
export function encryptPayload(plaintext: Buffer, p256dh: string, auth: string,
  senderPrivate?: Buffer, salt: Buffer = randomBytes(16)): Buffer {
  const uaPublic = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error('invalid subscription keys');
  const ecdh = createECDH('prime256v1');
  if (senderPrivate) ecdh.setPrivateKey(senderPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(hmac(authSecret, shared), keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

// ---------- VAPID (RFC 8292) ----------

interface Vapid { key: KeyObject; publicKey: string }
let vapid: Vapid | undefined;
let vapidError: string | undefined;
let vapidFailedAt = 0;

export function vapidFromPem(pem: string): Vapid {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ec') throw new Error('the VAPID key must be an EC P-256 key');
  const jwk = key.export({ format: 'jwk' }) as { crv?: string; x?: string; y?: string };
  if (jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('the VAPID key must be an EC P-256 key');
  return { key, publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])) };
}

function rawConfig(): { pushKeyCommand?: unknown; pushSubject?: unknown } {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}

/** The VAPID key, loaded once through `pushKeyCommand`. Never throws; the error says why. */
export function loadVapid(): { vapid?: Vapid; error?: string } {
  if (vapid) return { vapid };
  if (vapidError && Date.now() - vapidFailedAt < KEY_RETRY_MS) return { error: vapidError };
  const command = rawConfig().pushKeyCommand;
  if (typeof command !== 'string' || !command) {
    vapidError = 'push notifications are not configured on the server (pushKeyCommand)';
  } else {
    try {
      vapid = vapidFromPem(execSync(command, { encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
      vapidError = undefined;
      return { vapid };
    } catch (err) {
      // stderr only: stdout is the key.
      const e = err as { status?: number; stderr?: string; message?: string };
      vapidError = `pushKeyCommand failed: ${String(e.stderr || e.message || '').trim().slice(0, 200)}`;
    }
  }
  vapidFailedAt = Date.now();
  return { error: vapidError };
}

export function vapidAuthorization(endpoint: string, v: Vapid, subject: string, now = Date.now()): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const signature = sign('sha256', Buffer.from(header + '.' + claims), { key: v.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${v.publicKey}`;
}

// ---------- subscription store ----------

function readStore(): PushSubscriptionRecord[] {
  try {
    const list = JSON.parse(fs.readFileSync(pushStorePath(), 'utf8'));
    return Array.isArray(list) ? list.map((s: PushSubscriptionRecord) => ({ ...s, sessions: (s.sessions ?? []).map(canonicalSessionId) })) : [];
  } catch { return []; }
}

function writeStore(list: PushSubscriptionRecord[]): void {
  const file = pushStorePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 });
}

export function listSubscriptions(): PushSubscriptionRecord[] { return readStore(); }

/** Add or refresh a subscription; `sessionId` becomes the most recent session it watches. */
export function saveSubscription(input: unknown, sessionId?: string, userAgent?: string): { ok: boolean; error?: string } {
  const sub = input as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!sub || !isAllowedEndpoint(sub.endpoint)) return { ok: false, error: 'unsupported push endpoint' };
  const p256dh = sub.keys?.p256dh, auth = sub.keys?.auth;
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || fromB64u(p256dh).length !== 65 || fromB64u(auth).length < 16) {
    return { ok: false, error: 'invalid subscription keys' };
  }
  const list = readStore();
  const existing = list.find(s => s.endpoint === sub.endpoint);
  const record: PushSubscriptionRecord = existing ?? { endpoint: sub.endpoint, keys: { p256dh, auth }, sessions: [], createdAt: Date.now() };
  record.keys = { p256dh, auth };
  if (userAgent) record.userAgent = userAgent.slice(0, 200);
  sessionId = canonicalSessionId(sessionId);
  if (typeof sessionId === 'string' && sessionId) {
    record.sessions = [sessionId, ...record.sessions.filter(id => id !== sessionId)].slice(0, MAX_WATCHED_SESSIONS);
  }
  writeStore(existing ? list : [...list, record]);
  return { ok: true };
}

export function removeSubscription(endpoint: unknown): boolean {
  const list = readStore();
  const next = list.filter(s => s.endpoint !== endpoint);
  if (next.length === list.length) return false;
  writeStore(next);
  return true;
}

// ---------- when to notify ----------

interface PushState { sessionId?: string | null; workspaceDir: string; lastMessage: { text: string } | null }

/**
 * The message a broadcast event should push, or null. Mirrors the webview's own rules
 * (App.tsx): a finished turn notifies unless it was interrupted, is a link in a chain of
 * background-task turns, or is a graph turn still waiting on children; a question the
 * user must answer notifies too.
 */
export function pushMessageFor(state: PushState, event: Record<string, unknown>): PushMessage | null {
  const id = state.sessionId;
  if (!id) return null;
  let body: string;
  if (event.type === 'done') {
    if (event.interrupted) return null;
    if (event.autonomous === true && Number(event.pendingBackgroundTasks ?? 0) > 0) return null;
    if (event.notificationOrigin === 'graph' && (Number(event.pendingAgentChildren ?? 0) > 0
      || Number(event.unknownAgentChildren ?? 0) > 0 || event.notificationBlocked === true)) return null;
    body = event.relayedTurn === true ? 'Relayed turn complete'
      : event.notificationBody === null ? 'Task complete'
      : (typeof event.notificationBody === 'string' ? event.notificationBody : state.lastMessage?.text)?.trim().slice(0, 120) || 'Task complete';
  } else if (event.type === 'tool_start') {
    const call = event.call as { name?: string; kind?: string } | undefined;
    if (call?.name !== 'AskUserQuestion' || call.kind === 'mcp' || event.notificationOrigin === 'graph') return null;
    body = 'Waiting for your answer';
  } else {
    return null;
  }
  return { title: `Argus - ${path.basename(state.workspaceDir) || 'session'}`, body, tag: `argus:${id}`, url: `/?session=${encodeURIComponent(id)}` };
}

// ---------- delivery ----------

type Transport = (endpoint: string, init: { method: string; headers: Record<string, string>; body: Buffer }) => Promise<{ status: number }>;
// The Buffer body is valid for fetch; the cast only bridges Node's and DOM's body typings.
const httpTransport: Transport = (endpoint, init) => fetch(endpoint, { ...init, body: init.body as unknown as NonNullable<RequestInit['body']>, signal: AbortSignal.timeout(15_000) });
let transport: Transport = httpTransport;
/** Tests replace the network; production never calls this. */
export function setPushTransport(next: Transport | undefined): void {
  transport = next ?? httpTransport;
}

/** Send `message` to every subscription watching `sessionId`. Resolves to the number delivered. */
export async function deliver(sessionId: string, message: PushMessage, log: (msg: string) => void = () => {}): Promise<number> {
  sessionId = canonicalSessionId(sessionId);
  const targets = readStore().filter(s => s.sessions.includes(sessionId));
  if (!targets.length) return 0;
  const { vapid: v, error } = loadVapid();
  if (!v) { log(`[argus-push] ${error}`); return 0; }
  const subject = typeof rawConfig().pushSubject === 'string' ? String(rawConfig().pushSubject) : 'mailto:argus@example.com';
  const payload = Buffer.from(JSON.stringify(message));
  let delivered = 0;
  await Promise.all(targets.map(async sub => {
    try {
      const res = await transport(sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '3600',
          Urgency: 'high',
          Topic: message.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(-32),
          Authorization: vapidAuthorization(sub.endpoint, v, subject),
        },
        body: encryptPayload(payload, sub.keys.p256dh, sub.keys.auth),
      });
      if (res.status === 404 || res.status === 410) removeSubscription(sub.endpoint);
      else if (res.status >= 200 && res.status < 300) delivered++;
      else log(`[argus-push] push service answered HTTP ${res.status}`);
    } catch (err) {
      log(`[argus-push] delivery failed: ${(err as Error).message}`);
    }
  }));
  return delivered;
}

/** Hook for every broadcast event of a session entry. Fire and forget; never throws. */
export function notifyPush(state: PushState, event: Record<string, unknown>): void {
  try {
    if (event.type !== 'done' && event.type !== 'tool_start') return;
    if (!readConfig().notifyOnComplete) return;
    const message = pushMessageFor(state, event);
    if (message && state.sessionId) void deliver(state.sessionId, message, console.log);
  } catch { /* a push problem must never disturb the session */ }
}
