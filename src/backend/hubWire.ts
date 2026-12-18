import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { Socket } from 'net';

// Argus side of the wire contract with the Hub daemon (design "Channels and authentication"). It mirrors
// workday-hub src/hub-wire.ts: newline-delimited JSON, a mutual handshake, then sealed messages. The Hub tree
// cannot be imported, so a conformance test compares both implementations when the Hub build is present.
// Only the `argus-service` role exists on this side; the proxy key is never read here.
export const SERVICE_ROLE = 'argus-service' as const;
export const SERVICE_ENDPOINT = 'orchestration' as const;
export const SERVICE_SURFACE = 'service' as const;
/** Argus sends no company scope (design: "Argus sends none"); the Hub's literal for it is `none`. */
export const SERVICE_SCOPE = 'none' as const;
export const MAX_LINE = 1 << 20;
export const HANDSHAKE_TIMEOUT_MS = 5000;

export interface WireContext {
  role: string; endpoint: string; scope: string; surface: string; instance: string; protocol: number; cn: string; sn: string;
}

export function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter(k => record[k] !== undefined).map(k => `${JSON.stringify(k)}:${canon(record[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
export const mac = (key: Buffer, label: string, value: unknown): string =>
  createHmac('sha256', key).update(`${label}\n${canon(value)}`).digest('base64');
export const digest = (value: unknown): string => createHash('sha256').update(canon(value)).digest('hex');
export const nonce = (): string => randomBytes(16).toString('base64');
export function same(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface SessionKeys { req: Buffer; rep: Buffer; evt: Buffer }
/** Request, reply and event keys are derived separately, so none can be replayed as another. */
export function sessionKeys(key: Buffer, context: WireContext): SessionKeys {
  const secret = createHmac('sha256', key).update(`session\n${canon(context)}`).digest();
  const derive = (label: string) => createHmac('sha256', secret).update(label).digest();
  return { req: derive('request'), rep: derive('reply'), evt: derive('event') };
}

export interface WireRequest { t: 'req'; i: string; seq: number; id: string; method: string; args: unknown; mac: string }
export interface WireReply { t: 'rep'; i: string; seq: number; id: string; method: string; ok: boolean; body: unknown; mac: string }
export interface WireEvent { t: 'evt'; i: string; seq: number; name: string; body: unknown; mac: string }

const requestMac = (keys: SessionKeys, m: { i: string; seq: number; id: string; method: string; args: unknown }) =>
  mac(keys.req, 'req', { i: m.i, seq: m.seq, id: m.id, method: m.method, d: digest(m.args) });
const replyMac = (keys: SessionKeys, m: { i: string; seq: number; id: string; method: string; ok: boolean; body: unknown }) =>
  mac(keys.rep, 'rep', { i: m.i, seq: m.seq, id: m.id, method: m.method, ok: m.ok, d: digest(m.body) });
const eventMac = (keys: SessionKeys, m: { i: string; seq: number; name: string; body: unknown }) =>
  mac(keys.evt, 'evt', { i: m.i, seq: m.seq, name: m.name, d: digest(m.body) });

export function sealRequest(keys: SessionKeys, instance: string, seq: number, id: string, method: string, args: unknown): WireRequest {
  const m = { i: instance, seq, id, method, args };
  return { t: 'req', ...m, mac: requestMac(keys, m) };
}
export const verifyReply = (keys: SessionKeys, m: WireReply): boolean => same(m.mac, replyMac(keys, m));
export const verifyEvent = (keys: SessionKeys, m: WireEvent): boolean => same(m.mac, eventMac(keys, m));
// Sealing replies and events, and verifying requests, is the daemon's side. They exist here so the fake daemon
// of the tests and the conformance test use one implementation of the formulas, never a second guess at them.
export function sealReply(keys: SessionKeys, instance: string, seq: number, id: string, method: string, ok: boolean, body: unknown): WireReply {
  const m = { i: instance, seq, id, method, ok, body };
  return { t: 'rep', ...m, mac: replyMac(keys, m) };
}
export function sealEvent(keys: SessionKeys, instance: string, seq: number, name: string, body: unknown): WireEvent {
  const m = { i: instance, seq, name, body };
  return { t: 'evt', ...m, mac: eventMac(keys, m) };
}
export const verifyRequest = (keys: SessionKeys, m: WireRequest): boolean => same(m.mac, requestMac(keys, m));

export const serverMac = (key: Buffer, context: WireContext): string => mac(key, 'server', context);
export const clientMac = (key: Buffer, context: WireContext): string => mac(key, 'client', context);
export const readyMac = (key: Buffer, context: WireContext): string => mac(key, 'ready', context);

/** Splits a socket into lines. A line above the limit, or a closed socket, ends the reader. */
export function lineReader(socket: Socket, onLine: (line: string) => void, onEnd: () => void): void {
  let pending = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    pending += chunk;
    if (pending.length > MAX_LINE * 2) { socket.destroy(); return; }
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (line.length > MAX_LINE) { socket.destroy(); return; }
      if (line) onLine(line);
    }
  });
  socket.on('close', onEnd);
  socket.on('error', () => { /* the close handler ends the reader */ });
}
export const sendLine = (socket: Socket, message: unknown): void => { if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`); };
