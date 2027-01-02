import { randomUUID } from 'crypto';
import * as fs from 'fs';
import { connect, type Socket } from 'net';
import * as path from 'path';
import {
  HANDSHAKE_TIMEOUT_MS, SERVICE_ENDPOINT, SERVICE_ROLE, SERVICE_SCOPE, SERVICE_SURFACE, clientMac, lineReader, nonce, readyMac, same,
  sealRequest, sendLine, serverMac, sessionKeys, verifyEvent, verifyReply,
  type SessionKeys, type WireContext, type WireEvent, type WireReply,
} from './hubWire';
import { HubUnavailable, type HubAdmissionReply, type HubAdmissionRequest, type HubClient, type HubDecision, type HubDecisionContext, type HubFact } from './hubInterlock';
import type { ServiceKeyProvider } from './hubPeerKeys';
import { selectHubData } from './config';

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

/** The selected discovery folder. No selection means there is no Hub to contact. */
export function hubDataDir(): string | undefined { return selectHubData().directory; }

/** Non-secret discovery: port, instance, protocols, pid, start time. Anything else is treated as no daemon. */
export function readDiscovery(dataDir: string): HubDiscovery | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, DISCOVERY_FILE), 'utf8')) as Partial<HubDiscovery> | null;
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isInteger(value.port) || value.port! < 1 || value.port! > 65535
      || typeof value.instance !== 'string' || !value.instance || !Array.isArray(value.protocols) || !value.protocols.length
      || value.protocols.some(protocol => !Number.isSafeInteger(protocol) || protocol < 1)) return undefined;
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
  notified = false;
  readonly pending = new Map<number, Pending>();
  constructor(readonly socket: Socket, readonly instance: string, readonly port: number, readonly keys: SessionKeys, private readonly onEvent?: HubServiceOptions['onEvent']) {}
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
    if (!message || typeof message !== 'object' || Array.isArray(message) || !Object.prototype.hasOwnProperty.call(message, 'body')) {
      this.close(); return;
    }
    if (message.t === 'evt') {
      if (typeof message.name !== 'string' || message.i !== this.instance
        || message.seq !== this.eventSeq + 1 || !verifyEvent(this.keys, message)) { this.close(); return; }
      this.eventSeq++;
      this.onEvent?.(message.name, message.body);
      return;
    }
    const entry = message.t === 'rep' ? this.pending.get(message.seq) : undefined;
    if (!entry || message.t !== 'rep' || typeof message.ok !== 'boolean' || message.i !== this.instance
      || message.id !== entry.id || message.method !== entry.method || !verifyReply(this.keys, message)) {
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
  private connecting?: { discovery: HubDiscovery; promise: Promise<Connection> };
  private lastInstance?: string;
  /** Handshake attempts in progress, from before the TCP connect to the end: `close` cancels them, so no key read
   *  starts or outlives the client. */
  private readonly attempts = new Set<AbortController>();
  constructor(private readonly options: HubServiceOptions) {}

  private discover(): HubDiscovery {
    const discovery = readDiscovery(this.options.data);
    if (!discovery) { this.drop(); throw new HubUnavailable(); }
    return discovery;
  }

  private connected(discovery: HubDiscovery): Connection | undefined {
    const connection = this.connection;
    if (connection && (connection.dead || connection.socket.destroyed || connection.instance !== discovery.instance || connection.port !== discovery.port)) {
      this.drop();
      return undefined;
    }
    return connection;
  }

  /** Discovery is reread on every call: an instance other than the connected one is authenticated again first. */
  async call(method: string, args: unknown, timeoutMs?: number): Promise<unknown> {
    const discovery = this.discover();
    const connection = this.connected(discovery) ?? await this.open(discovery);
    return this.request(connection, discovery, method, args, timeoutMs);
  }

  /** The prepared call keeps its authenticated connection and refuses any discovery change before writing. */
  async ready(): Promise<HubServiceClient['call']> {
    const discovery = this.discover();
    const connection = this.connected(discovery) ?? await this.open(discovery);
    this.checkDiscovery(connection, discovery);
    return (method, args, timeoutMs) => this.request(connection, discovery, method, args, timeoutMs);
  }

  private checkDiscovery(connection: Connection, discovery: HubDiscovery): void {
    const current = readDiscovery(this.options.data);
    if (!current || current.instance !== discovery.instance || current.port !== discovery.port
      || connection.instance !== current.instance || connection.port !== current.port) {
      if (this.connection === connection) this.drop(); else connection.close();
      throw new HubUnavailable();
    }
  }

  private async request(connection: Connection, discovery: HubDiscovery, method: string, args: unknown,
    timeoutMs = this.options.callTimeoutMs ?? 30_000): Promise<unknown> {
    this.checkDiscovery(connection, discovery);
    if (!connection.notified) {
      connection.notified = true;
      const previous = this.lastInstance;
      this.lastInstance = connection.instance;
      this.options.onConnect?.(connection.instance, previous);
    }
    const reply = await connection.request(method, args, timeoutMs);
    if (!reply.ok) {
      const body = replyRecord(reply.body);
      if (typeof body.code !== 'string' || !body.code || typeof body.message !== 'string') throw new HubOutcomeUnknown();
      throw new HubRefusal(body.code, body.message);
    }
    return reply.body;
  }
  close(): void {
    this.connecting = undefined;
    for (const attempt of this.attempts) attempt.abort();
    this.drop();
  }
  private drop(): void { this.connection?.close(); this.connection = undefined; }
  private open(discovery: HubDiscovery): Promise<Connection> {
    const pending = this.connecting;
    if (pending?.discovery.instance === discovery.instance && pending.discovery.port === discovery.port) return pending.promise;
    const promise = this.handshake(discovery).then(connection => {
      if (this.connecting?.promise !== promise) { connection.close(); throw new HubUnavailable(); }
      this.connection = connection;
      return connection;
    }).finally(() => { if (this.connecting?.promise === promise) this.connecting = undefined; });
    this.connecting = { discovery, promise };
    return promise;
  }

  private async handshake(discovery: HubDiscovery): Promise<Connection> {
    const attempt = new AbortController();
    this.attempts.add(attempt);
    try { return await this.authenticate(discovery, attempt.signal); }
    finally { this.attempts.delete(attempt); attempt.abort(); }
  }

  private async authenticate(discovery: HubDiscovery, cancelled: AbortSignal): Promise<Connection> {
    const timeout = this.options.connectTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const deadline = performance.now() + timeout;
    const remaining = () => deadline - performance.now();
    const socket = await new Promise<Socket>((resolve, reject) => {
      if (cancelled.aborted) { reject(new HubUnavailable()); return; }
      const s = connect({ host: '127.0.0.1', port: discovery.port });
      const stop = () => { clearTimeout(timer); s.destroy(); reject(new HubUnavailable()); };
      const timer = setTimeout(stop, timeout);
      cancelled.addEventListener('abort', stop, { once: true });
      s.once('connect', () => { clearTimeout(timer); cancelled.removeEventListener('abort', stop); resolve(s); });
      s.once('error', () => { clearTimeout(timer); cancelled.removeEventListener('abort', stop); reject(new HubUnavailable()); });
    });
    // One reader serves the socket for its whole life, so no line is lost between the handshake and the session.
    let onLine: (line: string) => void = () => { /* before the first read */ };
    let onEnd: () => void = () => { /* before the first read */ };
    const early: string[] = [];
    lineReader(socket, line => onLine(line), () => onEnd());
    // The handshake owns the provider's buffer: it is wiped after its last use on every path, and a key that
    // arrives after the handshake stopped waiting is wiped on arrival.
    let key: Buffer | undefined;
    try {
      // The key is read only now, once per handshake, so a rotated key is used by the next connection.
      // The deadline and `close` cancel the read itself, not only the wait for it.
      if (cancelled.aborted) throw new HubUnavailable();
      const read = new AbortController();
      const stop = () => read.abort();
      cancelled.addEventListener('abort', stop, { once: true });
      let keyTimer: NodeJS.Timeout | undefined;
      let waiting = true;
      const provided = Promise.resolve().then(() => this.options.keys(read.signal));
      void provided.then(late => { if (!waiting && Buffer.isBuffer(late)) late.fill(0); }, () => { /* refused below */ });
      key = await Promise.race([
        provided,
        new Promise<never>((_, reject) => {
          keyTimer = setTimeout(stop, remaining());
          read.signal.addEventListener('abort', () => reject(new HubUnavailable()), { once: true });
        }),
      ]).finally(() => { waiting = false; clearTimeout(keyTimer); cancelled.removeEventListener('abort', stop); read.abort(); });
      if (socket.destroyed || remaining() <= 0) throw new HubUnavailable();
      const cn = nonce();
      const protocol = discovery.protocols[0];
      const next = () => new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new HubUnavailable()), remaining());
        onEnd = () => { clearTimeout(timer); reject(new HubUnavailable()); };
        onLine = line => { clearTimeout(timer); onLine = extra => early.push(extra); try { resolve(JSON.parse(line)); } catch { reject(new HubUnavailable()); } };
      });
      const server = next();
      // Nothing but the hello leaves this process before the server's MAC verifies.
      sendLine(socket, { t: 'hello', role: SERVICE_ROLE, endpoint: SERVICE_ENDPOINT, scope: SERVICE_SCOPE, surface: SERVICE_SURFACE, cn, protocol });
      const offer = await server;
      if (socket.destroyed || remaining() <= 0 || !offer || typeof offer !== 'object' || Array.isArray(offer) || offer.t !== 'server' || offer.instance !== discovery.instance
        || offer.protocol !== protocol || typeof offer.sn !== 'string' || !offer.sn) throw new HubUnavailable();
      const context: WireContext = { role: SERVICE_ROLE, endpoint: SERVICE_ENDPOINT, scope: SERVICE_SCOPE, surface: SERVICE_SURFACE,
        instance: discovery.instance, protocol, cn, sn: offer.sn };
      if (!same(offer.mac, serverMac(key, context))) throw new HubUnavailable();
      const ready = next();
      sendLine(socket, { t: 'client', mac: clientMac(key, context) });
      const confirmation = await ready;
      if (socket.destroyed || remaining() <= 0 || !confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation)
        || confirmation.t !== 'ready' || !same(confirmation.mac, readyMac(key, context))) throw new HubUnavailable();
      const connection = new Connection(socket, context.instance, discovery.port, sessionKeys(key, context), this.options.onEvent);
      onLine = line => connection.line(line);
      for (const line of early.splice(0)) connection.line(line);
      onEnd = () => connection.fail();
      return connection;
    } catch (error) {
      socket.destroy();
      throw error instanceof HubUnavailable ? error : new HubUnavailable();
    } finally { key?.fill(0); }
  }
}

/** What the lookup of an operation returns: the Hub's disposition for a key (the Hub never answers `refused`). */
export interface HubDisposition { operationKey: string; state: 'unknown-key' | 'authorized' | 'abandoned' | 'admitted' | 'terminal'; version?: number; nativeTurn?: string; outcome?: string }
export interface HubLookup {
  lookup(operationKey: string, company?: string): Promise<HubDisposition>;
  /** Connects first, so a caller can time the lookup alone; a failed connect throws `HubUnavailable`. */
  prepareLookup?(operationKey: string, company?: string): Promise<() => Promise<HubDisposition>>;
}

/** `team.projection`: the super and every team's bindings with approved selection (design M2b `getAgentGraph`). */
export interface ProjectedBinding {
  sessionId: string; bindingGeneration: number; mode: string;
  selection: { providerId: string; model: string; effort: string; thinking: boolean };
  node: { team?: string; nodeKey: string; role: 'super' | 'work' | 'review'; workspace: string; focus?: string; parent?: string };
}
export interface HubProjection {
  company: string; super: ProjectedBinding | null;
  teams: { obligationId: string; alias: string; state: string; supervisor: string; bindings: ProjectedBinding[] }[]; omitted: string[];
}
export interface HubProjectionApi { projection(company?: string): Promise<HubProjection> }

/** `shadow.observe`: what Argus did for a detached send. A retry resends these fields byte for byte. */
export interface ShadowObserveArgs {
  company: string; operationKey: string; digest: string; identityKey: string; bindingGeneration: number; callerKey: string;
  expectedMode?: string; argus: { outcome: 'admitted' | 'refused' | 'unknown'; code?: string };
}
export interface ShadowObserveReply { recorded: boolean; updated?: boolean; would: string; wouldCode: string | null; difference: string }
export interface HubShadowApi extends HubProjectionApi {
  observe(args: ShadowObserveArgs): Promise<ShadowObserveReply>;
  /** The end of an observed, admitted send: only a terminal or abandoned fact releases the Hub's shadow occupancy. */
  report(fact: HubFact): Promise<void>;
}
export type HubServiceApi = HubClient & Required<Pick<HubClient, 'prepareAdmission'>> & HubLookup & HubShadowApi & { pilotProjection(company?: string): Promise<HubProjection> };

// --- request shapes. The Hub validates every request with a strict schema (extra or missing fields are refused as
// `invalid_arguments`), so each shape is built here, in one place, and a conformance test runs them through the Hub's
// own schemas. Hub refusal codes carry no `hub_` prefix; local refusals do.
export const HUB_UNSUPPORTED = 'hub_request_unsupported';
/** MC-A2: a call names no company and the connection has none, or names another than the connection's own. Nothing is sent. */
export const HUB_COMPANY_UNKNOWN = 'hub_company_unknown';
export const HUB_COMPANY_MISMATCH = 'hub_company_mismatch';
const bounded = (value: string | undefined, max: number): string | undefined => value === undefined ? undefined : value.slice(0, max) || undefined;

/** Undefined when Argus cannot state this request in the Hub's terms (the generic path has no caller session). */
export function admitArgs(company: string, request: HubAdmissionRequest): Record<string, unknown> | undefined {
  if (request.bindingGeneration === undefined) return undefined;
  if (request.principal === 'owner-ui') {
    if (request.callerKey || request.launchId) return undefined;
    return { company, operationKey: request.operationKey, digest: request.digest, identityKey: request.identityKey,
      bindingGeneration: request.bindingGeneration, principal: 'owner-ui', kind: 'start',
      ...(request.expectedMode !== undefined && { expectedMode: request.expectedMode }) };
  }
  if (request.principal !== 'agent' || !request.callerKey) return undefined;
  return { company, operationKey: request.operationKey, digest: request.digest, identityKey: request.identityKey,
    bindingGeneration: request.bindingGeneration, principal: 'agent', kind: 'start', callerKey: request.callerKey,
    ...(request.expectedMode !== undefined && { expectedMode: request.expectedMode }),
    ...(request.launchId !== undefined && { launchId: request.launchId }) };
}
export function decideArgs(company: string, transitionId: string, decision: 'commit' | 'abort', expectedGeneration: number | undefined,
  context: HubDecisionContext): Record<string, unknown> {
  return { company, transitionId, decision, kind: context.kind, identityKey: context.identityKey,
    ...(expectedGeneration !== undefined && { expectedGeneration }) };
}
export function reportArgs(company: string, fact: HubFact): Record<string, unknown> {
  return { company, operationKey: fact.operationKey, state: fact.state, version: fact.version,
    ...(fact.nativeTurn !== undefined && { nativeTurn: bounded(fact.nativeTurn, 200) }),
    ...(fact.outcome !== undefined && { outcome: bounded(fact.outcome, 80) }) };
}
export const lookupArgs = (company: string, operationKey: string): Record<string, unknown> => ({ company, operationKey });
export const projectionArgs = (company: string): Record<string, unknown> => ({ company });

function replyRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HubOutcomeUnknown();
  return value as Record<string, unknown>;
}

function dispositionReply(body: Record<string, unknown>, operationKey: string): HubDisposition {
  const { state, version, nativeTurn, outcome } = body;
  if (body.operationKey !== operationKey || !['unknown-key', 'authorized', 'admitted', 'abandoned', 'terminal'].includes(String(state))
    || typeof state !== 'string' || state !== 'unknown-key' && (!Number.isSafeInteger(version) || (version as number) < 0)
    || nativeTurn !== undefined && (typeof nativeTurn !== 'string' || !nativeTurn || nativeTurn.length > 160)
    || outcome !== undefined && (typeof outcome !== 'string' || !outcome)
    || state === 'terminal' && outcome === undefined) throw new HubOutcomeUnknown();
  return body as unknown as HubDisposition;
}

/** Hub refusals that commit nothing and mean the call itself is wrong or switched off: logged apart from decisions. */
export const DEFINITE_CALL_REFUSALS = ['unknown_method', 'invalid_arguments'];
export interface ServiceHubOptions {
  /**
   * Binds the connection to one company: a call naming another is refused before it is sent. Without it the company comes from each
   * call (the request, fact or decision context, which the interlock stamps from its own record), and a call naming none is refused.
   */
  company?: string;
  /** Called for a definite call refusal (`unknown_method`, `invalid_arguments`) with the method that drew it. */
  onCallRefusal?: (code: string, method: string) => void;
}

/**
 * The interlock's `HubClient` and the shadow and lookup calls over the service channel, in the Hub's M2 contract.
 * A refusal on `admit` is a definite refusal; everything else keeps the error classes above.
 */
export function serviceHub(client: Pick<HubServiceClient, 'call'> & Partial<Pick<HubServiceClient, 'ready'>>, options: ServiceHubOptions): HubServiceApi {
  const bound = options.company;
  const routeOf = (named?: string): string => {
    const routed = named ?? bound;
    if (!routed) throw new HubRefusal(HUB_COMPANY_UNKNOWN, 'The call names no company');
    if (bound !== undefined && routed !== bound) throw new HubRefusal(HUB_COMPANY_MISMATCH, 'The call names another company than this connection');
    return routed;
  };
  const admitArgsOf = (request: HubAdmissionRequest): { args?: Record<string, unknown>; refusal?: string } => {
    try { return { args: admitArgs(routeOf(request.company), request) }; }
    catch (error) { if (error instanceof HubRefusal) return { refusal: error.code }; throw error; }
  };
  const transport = client.call.bind(client);
  const call = async (method: string, args: unknown, send = transport): Promise<unknown> => {
    try { return await send(method, args); }
    catch (error) {
      if (error instanceof HubRefusal && DEFINITE_CALL_REFUSALS.includes(error.code)) options.onCallRefusal?.(error.code, method);
      throw error;
    }
  };
  const admit = async (request: HubAdmissionRequest, args: Record<string, unknown> | undefined,
    send?: HubServiceClient['call'], refusal?: string): Promise<HubAdmissionReply> => {
    if (refusal) return { result: 'refused', code: refusal };
    if (!args) return { result: 'refused', code: HUB_UNSUPPORTED };
    try {
      const body = replyRecord(await call('admit', args, send));
      if (body.result === 'authorized' && body.operationKey === request.operationKey
        && typeof body.windowMs === 'number' && Number.isFinite(body.windowMs) && body.windowMs > 0
        && Number.isSafeInteger(body.bindingGeneration) && (body.bindingGeneration as number) > 0) return body as unknown as HubAdmissionReply;
      if (body.result === 'existing') {
        const disposition = dispositionReply(body, request.operationKey);
        if (disposition.state !== 'unknown-key') return { ...disposition, result: 'existing' };
      }
      throw new HubOutcomeUnknown();
    }
    catch (error) { if (error instanceof HubRefusal) return { result: 'refused', code: error.code }; throw error; }
  };
  return {
    admit: request => { const { args, refusal } = admitArgsOf(request); return admit(request, args, undefined, refusal); },
    async prepareAdmission(request) {
      const { args, refusal } = admitArgsOf(request);
      const send = args && await client.ready?.();
      return () => admit(request, args, send, refusal);
    },
    decide: async (transitionId, decision, expectedGeneration, context) => {
      // The M2 Hub decides imports only; any other transition stays pending, like a lost reply.
      if (!context || context.kind !== 'import') throw new HubRefusal(HUB_UNSUPPORTED, 'The Hub decides imports only');
      return await call('decide', decideArgs(routeOf(context.company), transitionId, decision, expectedGeneration, context)) as HubDecision;
    },
    report: async (fact: HubFact) => {
      const body = replyRecord(await call('report', reportArgs(routeOf(fact.company), fact)));
      if (body.operationKey !== fact.operationKey || typeof body.applied !== 'boolean' || !Number.isSafeInteger(body.version)
        || body.state !== fact.state || (body.version as number) < fact.version) throw new HubOutcomeUnknown();
    },
    lookup: async (operationKey, named) => dispositionReply(replyRecord(await call('lookup', lookupArgs(routeOf(named), operationKey))), operationKey),
    async prepareLookup(operationKey, named) {
      const company = routeOf(named);
      const send = await client.ready?.();
      return async () => dispositionReply(replyRecord(await call('lookup', lookupArgs(company, operationKey), send)), operationKey);
    },
    projection: async named => await call('team.projection', projectionArgs(routeOf(named))) as HubProjection,
    pilotProjection: async named => await call('team.pilot-projection', projectionArgs(routeOf(named))) as HubProjection,
    observe: async args => await call('shadow.observe', { ...args, company: routeOf(args.company) }) as ShadowObserveReply,
  };
}
