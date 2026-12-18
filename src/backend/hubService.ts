import { randomUUID } from 'crypto';
import * as fs from 'fs';
import { connect, type Socket } from 'net';
import * as path from 'path';
import {
  HANDSHAKE_TIMEOUT_MS, SERVICE_ENDPOINT, SERVICE_ROLE, SERVICE_SCOPE, SERVICE_SURFACE, clientMac, lineReader, nonce, readyMac, same,
  sealRequest, sendLine, serverMac, sessionKeys, verifyEvent, verifyReply,
  type SessionKeys, type WireContext, type WireEvent, type WireReply,
} from './hubWire';
import { HubUnavailable, type HubAdmissionReply, type HubAdmissionRequest, type HubClient, type HubDecision, type HubFact } from './hubInterlock';
import type { ServiceKeyProvider } from './hubPeerKeys';

// Argus's client for the Hub daemon, role `argus-service` (design "Channels and authentication", "Failure semantics").
// Nothing here runs unless a caller builds it: the interlock's default client still rejects every call.
//
// Failure mapping. A request that never left this process (no discovery, no connection, a failed handshake, a missing
// key) is `HubUnavailable`: nothing can have committed. A request that was sent and has no verified reply (timeout, a
// closed socket, a reply for another instance or sequence) is `HubOutcomeUnknown`: only a lookup resolves it.
export const DISCOVERY_FILE = 'daemon.json';
export interface HubDiscovery { port: number; instance: string; protocols: number[]; pid: number; startedAt: string }

/** The request was sent; its effect is unknown. Never retried under a new key. */
export class HubOutcomeUnknown extends Error { constructor() { super('hub_outcome_unknown'); } }
/** The daemon answered `ok: false`: its transaction did not commit. */
export class HubRefusal extends Error { constructor(readonly code: string, message: string) { super(message); } }

/** The Hub's data folder, named by the environment; unset means no Hub is configured and nothing may read discovery. */
export function hubDataDir(): string | undefined { return process.env.ARGUS_HUB_DATA || undefined; }

/** Non-secret discovery: port, instance, protocols, pid, start time. Anything else is treated as no daemon. */
export function readDiscovery(dataDir: string): HubDiscovery | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, DISCOVERY_FILE), 'utf8')) as Partial<HubDiscovery>;
    if (!Number.isInteger(value.port) || typeof value.instance !== 'string' || !Array.isArray(value.protocols) || !value.protocols.length) return undefined;
    return value as HubDiscovery;
  } catch { return undefined; }
}

export interface HubServiceOptions {
  data: string;
  keys: ServiceKeyProvider;
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** A verified server event. */
  onEvent?: (name: string, body: unknown) => void;
  /** An instance was authenticated; a changed instance is the cue to reconcile pending records. */
  onConnect?: (instance: string, previous: string | undefined) => void;
}

interface Pending { id: string; method: string; resolve: (reply: WireReply) => void; reject: (error: Error) => void }

class Connection {
  seq = 0;
  eventSeq = 0;
  dead = false;
  readonly pending = new Map<number, Pending>();
  constructor(readonly socket: Socket, readonly instance: string, readonly keys: SessionKeys, private readonly onEvent?: HubServiceOptions['onEvent']) {}
  fail(): void {
    this.dead = true;
    for (const entry of this.pending.values()) entry.reject(new HubOutcomeUnknown());
    this.pending.clear();
  }
  close(): void { this.socket.destroy(); this.fail(); }
  /** Any reply or event that is not sealed for this instance and the next sequence ends the connection. */
  line(line: string): void {
    let message: WireReply | WireEvent;
    try { message = JSON.parse(line); } catch { this.close(); return; }
    if (message.t === 'evt') {
      if (message.i !== this.instance || message.seq !== this.eventSeq + 1 || !verifyEvent(this.keys, message)) { this.close(); return; }
      this.eventSeq++;
      this.onEvent?.(message.name, message.body);
      return;
    }
    const entry = message.t === 'rep' ? this.pending.get(message.seq) : undefined;
    if (!entry || message.i !== this.instance || message.id !== entry.id || message.method !== entry.method || !verifyReply(this.keys, message)) {
      this.close();
      return;
    }
    this.pending.delete(message.seq);
    entry.resolve(message);
  }
  request(method: string, args: unknown, timeoutMs: number): Promise<WireReply> {
    return new Promise((resolve, reject) => {
      if (this.dead || this.socket.destroyed) { reject(new HubUnavailable()); return; }
      const seq = ++this.seq;
      const id = randomUUID();
      const timer = setTimeout(() => { this.pending.delete(seq); this.close(); reject(new HubOutcomeUnknown()); }, timeoutMs);
      this.pending.set(seq, {
        id, method,
        resolve: reply => { clearTimeout(timer); resolve(reply); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      sendLine(this.socket, sealRequest(this.keys, this.instance, seq, id, method, args));
    });
  }
}

export class HubServiceClient {
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  private lastInstance?: string;
  constructor(private readonly options: HubServiceOptions) {}

  /** Discovery is reread on every call: an instance other than the connected one is authenticated again first. */
  async call(method: string, args: unknown, timeoutMs = this.options.callTimeoutMs ?? 30_000): Promise<unknown> {
    const discovery = readDiscovery(this.options.data);
    if (!discovery) { this.drop(); throw new HubUnavailable(); }
    let connection = this.connection;
    if (connection && (connection.dead || connection.instance !== discovery.instance)) { this.drop(); connection = undefined; }
    connection ??= await this.open(discovery);
    const reply = await connection.request(method, args, timeoutMs);
    if (!reply.ok) {
      const body = (reply.body ?? {}) as { code?: string; message?: string };
      throw new HubRefusal(body.code ?? 'refused', body.message ?? 'Request refused');
    }
    return reply.body;
  }
  close(): void { this.drop(); }
  private drop(): void { this.connection?.close(); this.connection = undefined; }
  private open(discovery: HubDiscovery): Promise<Connection> {
    this.connecting ??= this.handshake(discovery).then(connection => {
      this.connection = connection;
      const previous = this.lastInstance;
      this.lastInstance = connection.instance;
      this.options.onConnect?.(connection.instance, previous);
      return connection;
    }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async handshake(discovery: HubDiscovery): Promise<Connection> {
    const timeout = this.options.connectTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect({ host: '127.0.0.1', port: discovery.port });
      const timer = setTimeout(() => { s.destroy(); reject(new HubUnavailable()); }, timeout);
      s.once('connect', () => { clearTimeout(timer); resolve(s); });
      s.once('error', () => { clearTimeout(timer); reject(new HubUnavailable()); });
    });
    // One reader serves the socket for its whole life, so no line is lost between the handshake and the session.
    let onLine: (line: string) => void = () => { /* before the first read */ };
    let onEnd: () => void = () => { /* before the first read */ };
    const early: string[] = [];
    lineReader(socket, line => onLine(line), () => onEnd());
    try {
      // The key is read only now, once per handshake, so a rotated key is used by the next connection.
      const key = await this.options.keys().catch(() => { throw new HubUnavailable(); });
      const cn = nonce();
      const protocol = discovery.protocols[0];
      const next = () => new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new HubUnavailable()), timeout);
        onEnd = () => { clearTimeout(timer); reject(new HubUnavailable()); };
        onLine = line => { clearTimeout(timer); onLine = extra => early.push(extra); try { resolve(JSON.parse(line)); } catch { reject(new HubUnavailable()); } };
      });
      const server = next();
      // Nothing but the hello leaves this process before the server's MAC verifies.
      sendLine(socket, { t: 'hello', role: SERVICE_ROLE, endpoint: SERVICE_ENDPOINT, scope: SERVICE_SCOPE, surface: SERVICE_SURFACE, cn, protocol });
      const offer = await server;
      const context: WireContext = { role: SERVICE_ROLE, endpoint: SERVICE_ENDPOINT, scope: SERVICE_SCOPE, surface: SERVICE_SURFACE,
        instance: String(offer.instance), protocol: Number(offer.protocol), cn, sn: String(offer.sn) };
      if (offer.t !== 'server' || context.instance !== discovery.instance || context.protocol !== protocol || typeof offer.sn !== 'string'
        || !same(offer.mac, serverMac(key, context))) throw new HubUnavailable();
      const ready = next();
      sendLine(socket, { t: 'client', mac: clientMac(key, context) });
      const confirmation = await ready;
      if (confirmation.t !== 'ready' || !same(confirmation.mac, readyMac(key, context))) throw new HubUnavailable();
      const connection = new Connection(socket, context.instance, sessionKeys(key, context), this.options.onEvent);
      onLine = line => connection.line(line);
      for (const line of early.splice(0)) connection.line(line);
      onEnd = () => connection.fail();
      return connection;
    } catch (error) {
      socket.destroy();
      throw error instanceof HubUnavailable ? error : new HubUnavailable();
    }
  }
}

/** What the lookup of an operation returns: the Hub's disposition for a key, used after a lost reply. */
export interface HubDisposition { operationKey: string; state: 'unknown-key' | 'refused' | 'authorized' | 'abandoned' | 'admitted' | 'terminal'; nativeTurn?: string; outcome?: string }
/** The calls the adapter needs beyond the interlock's three. */
export interface HubLookup { lookup(operationKey: string): Promise<HubDisposition> }
export type HubServiceApi = HubClient & HubLookup;

/**
 * The interlock's `HubClient` over the service channel. Method names `admit`, `decide`, `report` and `lookup` are
 * Argus's proposal: the daemon answers `unknown_method` until M2 defines them. A refusal reply on `admit` is a
 * definite refusal; everything else keeps the error classes above.
 */
export function serviceHub(client: Pick<HubServiceClient, 'call'>): HubServiceApi {
  return {
    async admit(request: HubAdmissionRequest): Promise<HubAdmissionReply> {
      try { return await client.call('admit', request) as HubAdmissionReply; }
      catch (error) { if (error instanceof HubRefusal) return { result: 'refused', code: error.code }; throw error; }
    },
    decide: async (transitionId, decision, expectedGeneration) =>
      await client.call('decide', { transitionId, decision, expectedGeneration }) as HubDecision,
    report: async (fact: HubFact) => { await client.call('report', fact); },
    lookup: async operationKey => await client.call('lookup', { operationKey }) as HubDisposition,
  };
}
