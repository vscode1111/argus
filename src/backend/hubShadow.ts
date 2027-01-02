import { createHash } from 'crypto';
import { dirname, join } from 'node:path';
import { CONFIG_PATH } from './config';
import { onNativeTerminal } from './agentGraphLive';
import { HubUnavailable } from './hubInterlock';
import { HubRefusal, HubServiceClient, hubDataDir, serviceHub, type HubShadowApi, type ShadowObserveArgs } from './hubService';
import { vaultServiceKey } from './hubPeerKeys';
import { HubShadowStore, type ShadowRow } from './hubShadowStore';

// Shadow observation of the legacy detached sends of one company (design S2; Hub notes "Argus M2b change list").
// While the company is legacy and the shadow switch is on, every detached send Argus handled is reported to the Hub as
// `shadow.observe`, so the Hub can record what it would have decided next to what Argus did. This is evidence only:
// nothing here is awaited by a send, nothing it does can change a send's result, and every failure is swallowed after
// being logged. The observer sends an end only after a Hub observation acknowledgement. If the end reply is lost,
// the same version and outcome can be replayed.
export const SHADOW_COMPANY = 'scub111g';
/** MC-A2: the companies a production shadow may observe. Closed: a forward company is added by its own decision, not here. */
export const SHADOW_COMPANIES: readonly string[] = [SHADOW_COMPANY];

export interface ShadowSend {
  operationId: string; company: string; sessionId: string; callerKey: string; expectedMode?: string; text: string;
  binding?: string; digest?: string;
  outcome: 'admitted' | 'refused' | 'unknown'; code?: string; turnId?: string;
  /** The native outcome when the send had already ended when it was observed. */
  terminalOutcome?: string;
}
export interface ShadowLogEvent { code: string; key?: string; detail?: string }
export interface HubShadowOptions {
  company: string; hub: HubShadowApi; store: HubShadowStore; isLegacy: () => boolean;
  /** Longest wait for one Hub answer; a slower Hub is treated as a lost reply. */
  timeoutMs?: number;
  /** Replies lost before the Hub is given up on for one row (the row then stays open for the owner to end). */
  maxAttempts?: number;
  projectionTtlMs?: number;
  /** An observation never delivered is dropped after this long. */
  expireMs?: number;
  sweepMs?: number;
  log?: (event: ShadowLogEvent) => void;
}

/** How a legacy receipt reads in the Hub's terms. `refused` carries Argus's own code: the Hub compares it with its own. */
export function outcomeOfReceipt(receipt: { status?: unknown; turnId?: unknown; outcome?: unknown }): Pick<ShadowSend, 'outcome' | 'code' | 'turnId' | 'terminalOutcome'> {
  const turnId = typeof receipt.turnId === 'string' && receipt.turnId ? { turnId: receipt.turnId } : {};
  switch (receipt.status) {
    case 'admitted': case 'needs-input': case 'outcome-unknown':
    case 'terminal-persistence-pending': case 'terminal-persistence-failed':
      return { outcome: receipt.status === 'admitted' || turnId.turnId ? 'admitted' : 'unknown', ...turnId };
    case 'terminal': return { outcome: 'admitted', ...turnId, terminalOutcome: typeof receipt.outcome === 'string' && receipt.outcome ? receipt.outcome : 'terminal' };
    case 'refused': case 'not-dispatched': return { outcome: 'refused', code: 'argus_refused' };
    default: return { outcome: 'unknown' };
  }
}
/** A thrown legacy refusal in the Hub's vocabulary; undefined for a request that was malformed and decided nothing. */
export function outcomeOfError(message: string): Pick<ShadowSend, 'outcome' | 'code'> | undefined {
  const code = ({ detached_worker_busy: 'target_busy', detached_binding_changed: 'binding_changed', agent_forbidden: 'principal_not_parent',
    detached_owner_unavailable: 'argus_unavailable' } as Record<string, string>)[message];
  return code ? { outcome: 'refused', code } : undefined;
}

const operationKeyOf = (operationId: string): string => `detached:${operationId}`;
const digestOf = (send: ShadowSend): string =>
  createHash('sha256').update(JSON.stringify([send.binding ?? null, send.digest ?? send.text, send.sessionId, send.expectedMode ?? null])).digest('hex');
const OFF_AT_HUB = ['unknown_method', 'shadow_mode_off', 'company_not_enabled', 'pilot_mode_off'];
type Called = 'ok' | 'lost' | 'failed';

export class HubShadow {
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly inflight = new Set<string>();
  private readonly again = new Set<string>();
  private readonly preparing = new Map<string, Promise<void>>();
  private readonly recent = new Map<string, { turnId: string; outcome: string; sessionId?: string }>();
  private readonly terminalRetries = new Set<string>();
  private cache?: { at: number; generations: Map<string, number> };
  private readonly timer?: NodeJS.Timeout;
  private readonly detach: () => void;
  readonly stats = { observed: 0, skipped: 0, noBinding: 0, failed: 0, ended: 0 };

  constructor(private readonly options: HubShadowOptions) {
    this.timer = setInterval(() => this.sweep(), options.sweepMs ?? 30_000);
    this.timer.unref();
    this.detach = onNativeTerminal((state, turn, outcome) => {
      if (state.sessionId) this.nativeTerminal(turn, outcome, state.sessionId);
    });
  }
  dispose(): void { clearInterval(this.timer); this.detach(); }
  /** Tests: resolves when no shadow work is running. */
  async idle(): Promise<void> { while (this.tasks.size) await Promise.allSettled([...this.tasks]); }

  private get timeoutMs(): number { return this.options.timeoutMs ?? 2000; }
  private log(event: ShadowLogEvent): void {
    try { (this.options.log ?? (e => console.warn(`[hub-shadow] ${e.code}${e.key ? ` ${e.key}` : ''}${e.detail ? ` ${e.detail}` : ''}`)))(event); } catch { /* logging never matters */ }
  }
  private track(work: Promise<unknown>, key?: string): void {
    const task = work.catch(() => {
      this.stats.failed++;
      this.log({ code: 'shadow_local_evidence_failed', key });
    }).finally(() => this.tasks.delete(task));
    this.tasks.add(task);
  }
  private bounded<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('shadow_timeout')), this.timeoutMs);
      promise.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  // --- entry points: each returns at once and never throws ----------------------------
  /** After a detached send has its result. The work runs on a later turn of the event loop. */
  observeSend(send: ShadowSend): void {
    setImmediate(() => this.track(this.start(send), operationKeyOf(send.operationId)));
  }
  skipAttempt(reason: string, key?: string): void {
    this.stats.skipped++;
    if (reason === 'shadow_no_binding') this.stats.noBinding++;
    this.log({ code: reason, key });
    try { this.options.store.recordSkip(reason, key); }
    catch { this.log({ code: 'shadow_local_evidence_failed', key }); }
  }
  /** After a receipt lookup: an `unknown` observation that became definite is updated once; a terminal receipt ends the send. */
  afterLookup(operationId: string, receipt: { status?: unknown; turnId?: unknown; outcome?: unknown }, binding?: string): void {
    const key = operationKeyOf(operationId);
    setImmediate(() => this.track(this.resolve(key, outcomeOfReceipt(receipt), binding), key));
  }
  /** Correlated native evidence that a turn ended (Argus's own terminal event). */
  nativeTerminal(turnId: string, outcome: string, sessionId?: string): void {
    const key = JSON.stringify([sessionId, turnId]);
    if (!this.recent.has(key)) this.recent.set(key, { turnId, outcome, sessionId });
    if (this.recent.size > 64) {
      const oldest = this.recent.keys().next().value!;
      this.recent.delete(oldest);
      if (this.terminalRetries.delete(oldest)) setImmediate(() => this.log({ code: 'shadow_terminal_cache_evicted' }));
    }
    setImmediate(() => this.track(this.persistTerminal(key)));
  }
  private async persistTerminal(key: string): Promise<void> {
    const fact = this.recent.get(key);
    if (!fact) return;
    this.terminalRetries.delete(key);
    let row: ShadowRow | undefined;
    try {
      row = this.options.store.byTurn(fact.turnId, fact.sessionId);
      if (!row) return;
      this.options.store.setEnd(row.opKey, 'terminal', fact.outcome);
      this.recent.delete(key);
    } catch (error) {
      this.terminalRetries.add(key);
      throw error;
    }
    await this.advance(row.opKey);
  }
  private recentOutcome(sessionId: string, turnId: string): string | undefined {
    return (this.recent.get(JSON.stringify([sessionId, turnId])) ?? this.recent.get(JSON.stringify([undefined, turnId])))?.outcome;
  }
  sweep(): void {
    try {
      const { store } = this.options;
      for (const key of [...this.terminalRetries]) this.track(this.persistTerminal(key));
      for (const row of store.due(8)) this.track(this.advance(row.opKey));
      // Retain a seven-day comparison and allow three weeks for reconciliation.
      store.prune(Date.now() - 28 * 86_400_000);
    } catch { this.log({ code: 'shadow_sweep_failed' }); }
  }

  // --- the work -----------------------------------------------------------------------
  private async start(send: ShadowSend): Promise<void> {
    const { store, company } = this.options;
    if (send.company !== company) return;
    const key = operationKeyOf(send.operationId);
    if (!this.options.isLegacy()) { this.skipAttempt('shadow_nonlegacy', key); return; }
    const pending = this.preparing.get(key);
    if (pending) await pending;
    const earlier = store.get(key);
    if (earlier) {
      const args = JSON.parse(earlier.args) as ShadowObserveArgs;
      const matches = args.digest === digestOf(send) && args.identityKey === send.sessionId
        && args.callerKey === send.callerKey && earlier.binding === send.binding;
      this.skipAttempt(matches ? 'shadow_repeated_operation' : 'shadow_identity_conflict', key);
      if (matches) await this.resolve(key, send, send.binding);
      return;
    }
    const prepare = this.prepare(send, key);
    this.preparing.set(key, prepare);
    try { await prepare; } finally { this.preparing.delete(key); }
    await this.advance(key);
  }
  private async prepare(send: ShadowSend, key: string): Promise<void> {
    const { store, company } = this.options;
    let generation: number | undefined;
    try { generation = await this.generationOf(send.sessionId); }
    catch (error) {
      this.noteRefusal(error, key, 'projection');
      this.skipAttempt(error instanceof HubUnavailable ? 'shadow_projection_hub_unavailable' : 'shadow_projection_failed', key);
      return;
    }
    if (generation === undefined) {
      // Without a Hub generation the observation cannot be stated; it is not guessed.
      this.skipAttempt('shadow_no_binding', key);
      return;
    }
    const args: ShadowObserveArgs = { company, operationKey: key, digest: digestOf(send), identityKey: send.sessionId, bindingGeneration: generation,
      callerKey: send.callerKey, ...(send.expectedMode !== undefined && { expectedMode: send.expectedMode }),
      argus: { outcome: send.outcome, ...(send.code !== undefined && { code: send.code }) } };
    const ended = send.terminalOutcome ?? (send.turnId ? this.recentOutcome(send.sessionId, send.turnId) : undefined);
    store.insert(key, company, JSON.stringify(args), send.outcome, send.turnId,
      ended ? { state: 'terminal', outcome: ended } : undefined, send.binding);
  }
  private async resolve(key: string, now: Partial<Pick<ShadowSend, 'outcome' | 'code' | 'turnId' | 'terminalOutcome'>>, binding?: string): Promise<void> {
    const { store } = this.options;
    const pending = this.preparing.get(key);
    if (pending) await pending;
    const row = store.get(key);
    if (!row || row.ended || row.binding !== binding || (row.turnId && now.turnId && row.turnId !== now.turnId)) return;
    if (now.turnId && !row.turnId) store.setTurn(key, now.turnId);
    const args = JSON.parse(row.args) as ShadowObserveArgs;
    if (row.argusOutcome === 'unknown' && now.outcome && now.outcome !== 'unknown') {
      args.argus = { outcome: now.outcome, ...(now.code !== undefined && { code: now.code }) };
      store.setUpdate(key, JSON.stringify(args), now.outcome);
    }
    const turn = now.turnId ?? row.turnId;
    const terminal = now.terminalOutcome ?? (turn ? this.recentOutcome(args.identityKey, turn) : undefined);
    if (terminal) store.setEnd(key, 'terminal', terminal);
    await this.advance(key);
  }
  private async generationOf(sessionId: string): Promise<number | undefined> {
    const ttl = this.options.projectionTtlMs ?? 5000;
    const fresh = (at: number, age: number) => Date.now() - at < age;
    if (this.cache && fresh(this.cache.at, ttl) && this.cache.generations.has(sessionId)) return this.cache.generations.get(sessionId);
    // A cache miss needs a fresh projection before it can count as an absent binding.
    const projection = await this.bounded(this.options.hub.projection(this.options.company));
    const generations = new Map<string, number>();
    for (const b of [projection.super, ...projection.teams.flatMap(t => t.bindings)]) if (b) generations.set(b.sessionId, b.bindingGeneration);
    this.cache = { at: Date.now(), generations };
    return generations.get(sessionId);
  }
  private noteRefusal(error: unknown, key: string | undefined, phase: string): string | undefined {
    if (!(error instanceof HubRefusal)) return undefined;
    // Definite refusals commit nothing. A switched-off Hub and a malformed request are logged apart from decisions.
    this.log({ code: OFF_AT_HUB.includes(error.code) ? `shadow_hub_off:${error.code}` : error.code === 'invalid_arguments' ? 'shadow_invalid_arguments'
      : `shadow_hub_refused:${error.code}`, key, detail: phase });
    return error.code;
  }

  /** One observe, replayed once byte for byte when the reply is lost. */
  private async observe(row: ShadowRow, args: string): Promise<Called> {
    const { store, hub } = this.options;
    const parsed = JSON.parse(args) as ShadowObserveArgs;
    for (let replay = 0; replay < 2; replay++) {
      if (!this.options.isLegacy()) return 'lost';
      try {
        const reply = await this.bounded(hub.observe(parsed));
        if (reply && typeof reply.recorded === 'boolean') return 'ok';
        store.setState(row.opKey, 'failed', 'bad_reply'); this.stats.failed++; return 'failed';
      } catch (error) {
        const code = this.noteRefusal(error, row.opKey, 'observe');
        if (code) { store.setState(row.opKey, 'failed', code); this.stats.failed++; return 'failed'; }
        if (error instanceof HubUnavailable) {
          store.setState(row.opKey, row.state, 'shadow_hub_unavailable');
          return 'lost';
        }
        if (store.addAttempt(row.opKey) >= (this.options.maxAttempts ?? 6)) {
          this.log({ code: 'shadow_no_reply', key: row.opKey });
          store.setState(row.opKey, 'failed', 'no_reply'); this.stats.failed++; return 'failed';
        }
      }
    }
    return 'lost';
  }
  private async end(row: ShadowRow): Promise<Called> {
    const { store, hub } = this.options;
    try {
      await this.bounded(hub.report({ operationKey: row.opKey, company: row.company, state: row.endState!, version: 1, ...(row.endOutcome && { outcome: row.endOutcome }) }));
      return 'ok';
    } catch (error) {
      const code = this.noteRefusal(error, row.opKey, 'end');
      if (code) { store.setState(row.opKey, 'failed', code); this.stats.failed++; return 'failed'; }
      store.setState(row.opKey, row.state, 'shadow_end_unacknowledged');
      return 'lost';
    }
  }
  /** Observe first, then the allowed update, then the end: never out of that order. */
  private async advance(key: string): Promise<void> {
    if (this.inflight.has(key)) { this.again.add(key); return; }
    this.inflight.add(key);
    try {
      const { store } = this.options;
      let row = store.get(key);
      if (!row || row.ended || row.state === 'failed') return;
      if (row.state === 'new') {
        if (row.attempts === 0 && Date.now() - row.createdAt > (this.options.expireMs ?? 3_600_000)) {
          store.setState(key, 'failed', 'expired_unsent'); this.stats.failed++; return;
        }
        if (await this.observe(row, row.args) !== 'ok') return;
        store.setState(key, 'observed'); store.resetAttempts(key);
        this.stats.observed++;
        row = store.get(key)!;
      }
      if (row.pendingUpdate) {
        const result = await this.observe(row, row.pendingUpdate);
        if (result === 'ok') {
          store.applyUpdate(key, (JSON.parse(row.pendingUpdate) as ShadowObserveArgs).argus.outcome);
          store.setState(key, 'observed');
          row = store.get(key)!;
        }
      }
      if (row.argusOutcome === 'refused') { store.markEnded(key); return; }
      // Ends for acknowledged admissions can drain after the local authority changes.
      if (row.argusOutcome === 'admitted' && row.endState && await this.end(row) === 'ok') {
        store.setState(key, 'observed');
        store.markEnded(key);
        this.stats.ended++;
      }
    } finally {
      this.inflight.delete(key);
      if (this.again.delete(key)) this.track(this.advance(key));
    }
  }
}

// --- the production instance ----------------------------------------------------------
const instances = new Map<string, HubShadow>();
let override: HubShadow | undefined;
/** The process's shadow, or undefined when no Hub directory is configured. Callers check the switch first. */
export function hubShadow(company: string = SHADOW_COMPANY): HubShadow | undefined {
  if (override) return override;
  if (!SHADOW_COMPANIES.includes(company)) return undefined;
  const known = instances.get(company);
  if (known) return known;
  const data = hubDataDir();
  if (!data) return undefined;
  const client = new HubServiceClient({ data, keys: vaultServiceKey, callTimeoutMs: 2000, connectTimeoutMs: 2000 });
  const hub = serviceHub(client, { company, onCallRefusal: (code, method) => console.warn(`[hub-shadow] shadow_call_refused:${code} ${method}`) });
  const db = process.env.ARGUS_HUB_SHADOW_DB || join(dirname(CONFIG_PATH), 'hub-shadow.sqlite');
  const created = new HubShadow({ company, hub, store: new HubShadowStore(db), isLegacy: () => isLegacy(company) });
  instances.set(company, created);
  return created;
}
function isLegacy(company: string): boolean {
  const { hubInterlockEnabled, hubInterlock } = require('./hubInterlock') as typeof import('./hubInterlock');
  return !hubInterlockEnabled() || hubInterlock().store.companyMode(company).mode === 'legacy';
}
/** Tests only. */
export function installHubShadowForTest(value: HubShadow | undefined): void { override = value; }
