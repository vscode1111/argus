import { createHash, randomUUID } from 'crypto';
import type { ChildProcess } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { CONFIG_PATH, readConfigFile, type ArgusConfig } from './config';
import { canonicalSessionId, isClaudeSessionId } from '../shared/sessionId';
import type { ProviderProcess } from './processes';
import { recoverDeadTurns, type ReadProcesses } from './hubDeadTurns';
import type { SessionState } from './sessionState';
import type { SendAdmission, TurnInput } from './providers/types';
import {
  hasDurableHubAuthority, HubInterlockStore, type ApprovedSelection, type CompanyMode, type IdentityRecord, type ImportAuthority, type ImportProof, type JournalOwner, type JournalRecord, type ManagedNode, type NodeBinding, type TransitionKind,
} from './hubInterlockStore';

// Argus-local half of the Hub-centric design (Revision 4, rows 2-13 and 24, decision 2).
// Enabled by durable authority or the raw config key `hubInterlock`, which is not
// in DEFAULT_CONFIG and cannot be switched by `updateSettings` over the WebSocket.

export type HubPrincipal = 'owner-ui' | 'agent' | 'tokenless' | 'system' | 'owner-relay' | 'derived';
export type HubWriteKind = 'start' | 'inject';

export interface HubAdmissionRequest {
  operationKey: string; digest: string; identityKey: string; launchId?: string; company?: string;
  bindingGeneration?: number; principal: HubPrincipal; kind: 'start';
  /** The sending agent's own session (M2 admission needs it); absent on the generic interlock path. */
  callerKey?: string; expectedMode?: string;
}
export type HubAdmissionReply =
  | { result: 'authorized'; operationKey: string; windowMs: number; bindingGeneration?: number }
  | { result: 'refused'; code: string }
  /** The key was already used: the Hub returns its disposition instead of authorizing again. */
  | { result: 'existing'; operationKey: string; state: string; version?: number; nativeTurn?: string; outcome?: string };
/** What a transition decision is about: the Hub's import decision names the company and the identity. */
export interface HubDecisionContext { company: string; identityKey: string; kind: TransitionKind }
export interface HubDecision {
  transitionId: string; decision: 'commit' | 'abort'; bindingGeneration?: number; selection?: ApprovedSelection; mode?: string;
  node?: NodeBinding;
}
export interface HubFact {
  operationKey: string; state: 'abandoned' | 'admitted' | 'terminal'; version: number; nativeTurn?: string; outcome?: string;
  /** The company of the write that produced the fact, taken from the interlock's own record; the routing client needs it. */
  company?: string;
}
/** The Hub's answers this stage needs. The production Hub client arrives with stage S1. */
export interface HubClient {
  /** Authenticate first, then return a send that cannot reconnect or wait before writing. */
  prepareAdmission?(request: HubAdmissionRequest): Promise<() => Promise<HubAdmissionReply>>;
  /** Reservation and authorization in one call (send to an idle existing session, or a launch's first send). */
  admit(request: HubAdmissionRequest): Promise<HubAdmissionReply>;
  /** Exactly one durable decision per transition ID: commit fails after abort, abort returns an earlier commit. */
  decide(transitionId: string, decision: 'commit' | 'abort', expectedGeneration?: number, context?: HubDecisionContext): Promise<HubDecision>;
  report(fact: HubFact): Promise<void>;
}
/** Delegated control grants (design "Holder proof"). No grant exists before the Hub stages. */
export interface HubGrantStore {
  holderGrant(agentToken: unknown, targetKey: string, action: 'stop' | 'inject'): { grantId: string } | undefined;
}
/** What the agent graph says about a session's company. `ambiguous` covers several companies or archived membership. */
export type GraphEvidence = { kind: 'none' } | { kind: 'company'; company: string; multipleScopes?: true;
  /** Goal-exact membership; absent when the source cannot say, which never proves a session ordinary. */
  goals?: { company: string; goal: string; archived: boolean }[] } | { kind: 'ambiguous' };

/**
 * The record clause of the ordinary proof, shared with the ordinary super registration (SP-S7.1a): no record, or a plain
 * or unknown record with no hidden flag, launch, transition, binding generation or retained prior state.
 */
export function ordinaryRecord(record: IdentityRecord | undefined): boolean {
  return !record || (record.state === 'plain' || record.state === 'unknown') && !record.hidden && !record.launchId
    && !record.transitionId && record.bindingGeneration === undefined && record.priorState === undefined;
}
/** One test for "this goal is a bound team", shared by the command gate and the ordinary proof. */
const teamBound = (bindings: { team: string }[], goal: unknown) => bindings.some(binding => binding.team && binding.team === goal);
/** The pilot's own goals (a team of any binding, pending ones included) and sessions (a binding or a managed record). */
export function pilotScope(store: HubInterlockStore, company: string) {
  const bindings = store.companyBindings(company);
  return {
    goal: (value: unknown, goal: unknown) => value === company && teamBound(bindings, goal),
    session: (value: unknown) => {
      const id = canonicalSessionId(value);
      if (typeof id !== 'string' || !/^(codex|claude):[\w-]+$/.test(id)) return false;
      if (bindings.some(binding => binding.identityKey === id)) return true;
      try {
        const identity = store.identity(id);
        return identity?.company === company && identity.state === 'managed';
      } catch { throw Error('hub_identity_unavailable'); }
    },
  };
}

/** A definite non-delivery: the request never reached a Hub, so nothing can have committed. */
export class HubUnavailable extends Error { constructor() { super('hub_unavailable'); } }
export const unavailableHub: HubClient = {
  admit: () => Promise.reject(new HubUnavailable()),
  decide: () => Promise.reject(new HubUnavailable()),
  report: () => Promise.reject(new HubUnavailable()),
};
export const noGrants: HubGrantStore = { holderGrant: () => undefined };

/**
 * Refused before any native effect; nothing was written. `disposition` is the stored record of a repeated operation.
 * `settled` marks a refusal after this input's operation was reserved: the Hub's answer, never a local entry refusal.
 */
export class HubStartRefused extends Error {
  /** Set when a turn of an earlier daemon still runs: the owner can stop that process and send again. */
  previousTurn?: ProviderProcess;
  constructor(readonly code: string, message: string, readonly disposition?: JournalRecord, readonly settled = false) { super(message); }
}
// Refusals after which the next attempt routes afresh (SP-A6, SP-A6d): only this module can add one.
const freezeMarks = new WeakSet<HubStartRefused>();
/** The interlock's own mark: the next attempt routes afresh, so a report refused with it is kept. */
export function markedAsFreeze(error: HubStartRefused): boolean { return freezeMarks.has(error); }
/** Refused at the last pre-write check. `cancelled` means a Stop won the race. */
export class HubWriteRefused extends Error {
  constructor(readonly code: string, readonly cancelled: boolean) {
    super(cancelled ? 'Stopped before the input was written' : `Input was not written: ${code}`);
  }
}

/**
 * One admitted write. The provider calls check() before its own side effects, commit()
 * synchronously right before the native frame, the evidence hooks when the provider proves
 * them, and close() on every exit.
 */
export interface HubWriteGate {
  readonly kind: HubWriteKind;
  /** Set for a journaled (managed) start. */
  readonly operationKey?: string;
  /** Every veto, with no durable effect. Throws HubWriteRefused. */
  check(kind: HubWriteKind): void;
  /**
   * Every veto, then the one durable right for a managed start, then `consume` (the
   * caller's own irreversible admission effects). Nothing irreversible precedes the
   * vetoes. If `consume` throws, the right is revoked as proven non-dispatch. `prepared`
   * is the selection the native request carries.
   */
  commit(kind: HubWriteKind, consume?: () => void, prepared?: PreparedWrite): void;
  /** Optional final check after all provider and receipt bookkeeping. */
  beforeNativeWrite?(): void;
  observeProviderEnd?(proc: ChildProcess, proven: () => boolean): void;
  /** Correlated evidence that the native turn exists (a reply naming it). */
  admitted(nativeTurn?: string, liveProof?: () => boolean): void;
  /** Correlated evidence that the native turn ended. UI completion is not evidence. */
  ended(outcome: string, nativeTurn?: string, persisted?: () => void): void;
  /** Every exit. Before commit: one durable abandoned fact and one report. After commit: no change. */
  close(): void;
}
/** The provider's write boundary. Without a gate it only runs the caller's own admission effects. */
export function commitHubWrite(gate: HubWriteGate | undefined, kind: HubWriteKind, consume?: () => void, prepared?: PreparedWrite): void {
  if (gate) gate.commit(kind, consume, prepared); else consume?.();
}

export interface HubAdmitOptions {
  admission?: SendAdmission;
  requirePlainEvidence?: boolean;
  /** An explicit Codex turn start may use current ordinary-goal evidence. */
  ordinaryCodexStart?: boolean;
  /** The provider has a running turn: the write is an injection into it. */
  active: boolean;
  /** Identity of the running native turn for an injection (Codex turn ID, Claude process). */
  activeTurn?: () => unknown;
}

const ADMIT_TIMEOUT_MS = 1500;
/** A1: an unsealed capacity ticket releases its room after this long. */
const TICKET_TTL_MS = 30_000;
const TICKET_SWEEP_MS = 60_000;
export const WINDOW_MARGIN_MS = 1000;

export interface ForwardGates {
  agent?: (company: string) => boolean;
  launch?: (company: string) => boolean;
  owner?: (company: string, role: string) => boolean;
}
export interface HubInterlockOptions {
  store: HubInterlockStore;
  hub?: HubClient;
  grants?: HubGrantStore;
  evidenceOf?: (sessionId: string) => GraphEvidence;
  /** Everything the graph records about a session, for the ordinary proof. Defaults to the live graph. */
  membershipOf?: (sessionId: string) => ReturnType<import('./agentGraph').AgentGraph['sessionMembership']>;
  admitTimeoutMs?: number;
  now?: () => number;
  alive?: (pid: number) => boolean;
  /** One company in Hub scope: the fixed-company form of `hubCompanies`. */
  pilotCompany?: string;
  /**
   * The companies in Hub scope, read when asked (the store's recorded authority in production). A company outside it is
   * never treated as a pilot: it keeps the ordinary local path. Combined with `pilotCompany` by union.
   */
  hubCompanies?: () => Iterable<string>;
  reconcilePilot?: (company: string) => Promise<void>;
  /**
   * A1 forward gates, all closed when absent (the live defaults). `agent`: an agent start of a managed child is sent to the Hub with
   * its authenticated caller key. `launch`: a fresh managed launch may start. `owner`: an owner start of a Work or Review binding.
   */
  forward?: ForwardGates;
  /** The session an agent token belongs to, from the graph's own token table; absent or undefined means unauthenticated. */
  resolveCaller?: (token: unknown) => string | undefined;
  /** How long a capacity ticket holds its room without being sealed. */
  ticketTtlMs?: number;
  /** A-REC: how often the lapsed tickets of other processes are swept (default one minute; 0 turns the sweep off). */
  ticketSweepMs?: number;
  /** A-REC: the process list the store-wide dead-turn recovery reads; the default is the live table. */
  readProcesses?: ReadProcesses;
  /** Tests only: when this host booted (epoch ms); defaults to the system uptime. */
  bootedAt?: number;
}

function sameSelection(a: ApprovedSelection | undefined, b: ApprovedSelection): boolean {
  return !!a && a.providerId === b.providerId && a.model === b.model && a.effort === b.effort && a.thinking === b.thinking;
}
function digestOf(identityKey: string, input: TurnInput): string {
  const images = (input.images ?? []).map(image => {
    const hash = createHash('sha256').update(image.mediaType).update(image.data);
    if (image.name !== undefined) hash.update('\0').update(image.name);
    return hash.digest('hex');
  });
  const body = JSON.stringify({ identityKey, text: input.text ?? '', images, mode: input.mode ?? null });
  return createHash('sha256').update(body).digest('hex');
}
function refuse(code: string, message: string, disposition?: JournalRecord): never {
  throw new HubStartRefused(code, message, disposition);
}
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

// Company association from every local record (design "Identity states"): graph nodes,
// live and archived scopes (orchestrator and workers), super registrations and provider
// ownership. Archived or provider-owned membership with no current company is ambiguous.
// A read failure throws, which callers treat as uncertain rather than as plain.
// Required at call time: agentGraphRequests pulls in the providers that import this module.
export function graphEvidence(sessionId: string): GraphEvidence {
  const { agentGraphService } = require('./agentGraphRequests') as typeof import('./agentGraphRequests');
  return evidenceFromMembership(agentGraphService().store.sessionMembership(sessionId));
}
export function evidenceFromMembership(membership: ReturnType<import('./agentGraph').AgentGraph['sessionMembership']>): GraphEvidence {
  const [company, ...others] = membership.companies;
  // An orphan ordinary slot records an association, but cannot authorize the unbound local route.
  if (others.length || membership.ordinaryRegistrationOnly) return { kind: 'ambiguous' };
  if (company) {
    return { kind: 'company', company, ...(membership.multipleScopes && { multipleScopes: true }),
      goals: membership.goals.map(each => ({ ...each })) };
  }
  return membership.archived || membership.providerOwned ? { kind: 'ambiguous' } : { kind: 'none' };
}

// One order for admissions and stops in this process. A Stop fences every admission that began
// before it, including one still waiting on the Hub, and nothing that begins after it, so a
// send still queued behind the Stop keeps its ordinary order. The fence lives outside any
// instance, so an owner Stop wins in this process even when the durable store cannot be opened.
let receiptCounter = 0;
function nextHubReceipt(): number { return ++receiptCounter; }
const stopFences = new WeakMap<SessionState, number>();
function fenceBefore(state: SessionState, receipt: number): void {
  if ((stopFences.get(state) ?? 0) < receipt) stopFences.set(state, receipt);
}

/** What admission saw; every commit compares the live state against it. */
interface AdmittedTarget {
  state: SessionState;
  /** A1: the authenticated session of an agent caller; the Hub admits an agent start only with it. */
  callerKey?: string;
  input: TurnInput;
  kind: HubWriteKind;
  principal: HubPrincipal;
  token?: unknown;
  sessionId?: string;
  launchKey?: string;
  runtime: unknown;
  activeTurn?: () => unknown;
  turnAtAdmission?: unknown;
  /** Position of this admission in the process order; a later Stop fences it. */
  receipt: number;
  durableGenerations: Map<string, number>;
  /** Selection frozen at admission; the prepared native request must still match. The mode is the frozen input's. */
  selection: ApprovedSelection;
  pilotGeneration?: number;
}
/** What the provider actually put in the native request, compared at the last veto. */
export interface PreparedWrite { selection: ApprovedSelection }
type Classified = IdentityRecord | 'legacy' | 'fresh';
type Identity = { kind: 'local'; fresh: boolean; legacy: boolean } | { kind: 'managed'; record: IdentityRecord } | { kind: 'launch'; record: IdentityRecord };
/**
 * A plain, legacy or fresh conversation runs the provider's own path unchanged, with one
 * synchronous identity veto at its native frame. Everything else waits for admission.
 */
/** `hostDenied`: the host worker authority is configured and does not admit this socket. */
export interface ControlClient { ui: boolean; agentToken: unknown; hostDenied?: boolean }
export type ControlDecision = { allowed: true } | { allowed: false; code: string };
/** SP-S7.3: a captured ordinary proof of one delegation (see `ordinaryDelegation`). `check` throws HubWriteRefused. */
export interface OrdinaryDelegation { readonly owner: string; readonly target: string; readonly proof: string; check(): void }
export type HubRoute = { local: true; veto: () => void; unbound?: true; frameVeto?: true }
  | { local: false; input: TurnInput; admit: () => Promise<HubWriteGate> };

export class HubInterlock {
  readonly store: HubInterlockStore;
  private readonly hub: HubClient;
  private readonly grants: HubGrantStore;
  private readonly evidenceOf: (sessionId: string) => GraphEvidence;
  private readonly membershipOf: NonNullable<HubInterlockOptions['membershipOf']>;
  private readonly admitTimeoutMs: number;
  private readonly now: () => number;
  private readonly pilotCompany?: string;
  private readonly hubCompanies?: () => Iterable<string>;
  private readonly reconcilePilot?: (company: string) => Promise<void>;
  private readonly forward?: ForwardGates;
  private readonly resolveCaller?: (token: unknown) => string | undefined;
  private readonly ticketTtlMs: number;
  private readonly readProcesses?: ReadProcesses;
  private sweepTimer?: NodeJS.Timeout;
  private readonly owner: JournalOwner = { pid: process.pid, instance: randomUUID() };
  private readonly launches = new WeakMap<SessionState, string>();
  private readonly principals = new WeakMap<object, { principal: HubPrincipal; token?: unknown }>();
  /** Conversations created locally with no session yet: their first ID is recorded plain. */
  private readonly freshStates = new WeakSet<SessionState>();
  /** Launch key to the native session it bound; absent while the bind has not succeeded. */
  private readonly boundLaunches = new Map<string, string>();
  /** Native sessions of a launch whose bind has not yet reached the store: hidden from memory. */
  private readonly unboundSessions = new Map<string, string>();

  constructor(options: HubInterlockOptions) {
    this.store = options.store;
    this.store.companyCount = () => this.hubCompanyList().length;
    this.hub = options.hub ?? unavailableHub;
    this.grants = options.grants ?? noGrants;
    // A session the store holds as a managed node is placed by its own record; the graph is asked only for the rest.
    const graph = options.evidenceOf ?? graphEvidence;
    this.evidenceOf = sessionId => {
      const node = this.store.managedNode(sessionId);
      return node ? { kind: 'company', company: node.company } : graph(sessionId);
    };
    // Read-only for the proof: a graph not yet opened by this process throws (refusal) instead of being created.
    this.membershipOf = options.membershipOf ?? (sessionId => {
      const graph = (require('./agentGraphRequests') as typeof import('./agentGraphRequests')).initializedAgentGraphService();
      if (!graph) throw Error('graph_not_initialized');
      return graph.store.sessionMembership(sessionId);
    });
    this.admitTimeoutMs = options.admitTimeoutMs ?? ADMIT_TIMEOUT_MS;
    this.now = options.now ?? (() => performance.now());
    this.pilotCompany = options.pilotCompany;
    this.hubCompanies = options.hubCompanies;
    this.reconcilePilot = options.reconcilePilot;
    this.forward = options.forward;
    this.resolveCaller = options.resolveCaller;
    this.ticketTtlMs = options.ticketTtlMs ?? TICKET_TTL_MS;
    // Only a reservation whose process is gone becomes unknown (row 13); a live peer keeps its own.
    this.store.recoverDeadReservations(this.owner, options.alive ?? processAlive);
    this.store.purgeTickets(this.owner, options.alive ?? processAlive);
    this.readProcesses = options.readProcesses;
    const sweepMs = options.ticketSweepMs ?? TICKET_SWEEP_MS;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => this.sweepTickets(options.alive ?? processAlive), sweepMs);
      this.sweepTimer.unref();
    }
    // An intent or admitted row from an earlier boot becomes terminal (owner_lost), so startup reconciliation can report it.
    this.store.recoverDeadDispatches(this.owner, options.bootedAt ?? Date.now() - os.uptime() * 1000);
  }

  tagPrincipal(input: object, principal: HubPrincipal, token?: unknown): void { this.principals.set(input, { principal, token }); }
  /** Whether any company is in Hub scope at all: without one the interlock reads no graph evidence and proves nothing ordinary. */
  private get hubScope(): boolean { return !!this.pilotCompany || !!this.hubCompanies; }
  /** The one predicate for "this company is in Hub scope" (MC-A1). False for an absent company. */
  isHubCompany(company: string | undefined): boolean {
    if (!company) return false;
    if (company === this.pilotCompany) return true;
    if (!this.hubCompanies) return false;
    for (const each of this.hubCompanies()) if (each === company) return true;
    return false;
  }
  private hubCompanyList(): string[] {
    const list = new Set<string>();
    if (this.pilotCompany) list.add(this.pilotCompany);
    if (this.hubCompanies) for (const each of this.hubCompanies()) list.add(each);
    return [...list];
  }
  /** A-REC: the lapsed tickets of other processes hold no room; a busy store is swept next time. */
  /** Failures are counted, never silent: a persistent one shows in sweepFailures and on stderr once per change of message. */
  sweepFailures = 0;
  private lastSweepError = '';
  sweepTickets(alive: (pid: number) => boolean = processAlive): number {
    try { return this.store.purgeForeignTickets(this.owner, alive); } catch (error) {
      this.sweepFailures++;
      const message = error instanceof Error ? error.message : 'unknown';
      if (message !== this.lastSweepError) { this.lastSweepError = message; console.error(`hub ticket sweep failed: ${message}`); }
      return 0;
    }
  }
  stopTicketSweep(): void { if (this.sweepTimer) clearInterval(this.sweepTimer); this.sweepTimer = undefined; }
  async recoverPilotAtStartup(): Promise<void> {
    let reconciled = false;
    const failures: unknown[] = [];
    // A-REC: the rows of a daemon that is gone are finished for every company and for rows that carry none, whichever company sends next.
    try { await recoverDeadTurns(this.store, undefined, this.readProcesses); } catch (error) { failures.push(error); }
    // One company's refusal or outage never decides whether the next company is recovered.
    for (const company of this.hubCompanyList()) {
      try {
        if (this.store.companyMode(company).mode === 'legacy') continue;
        if (this.reconcilePilot) await this.reconcilePilot(company);
        else if (!reconciled) { reconciled = true; this.store.retryTransitions(); }
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
  }
  // A send nobody tagged and no scheduler names is `derived` (an error retry, a continuation):
  // managed work refuses it rather than guessing which request it repeats.
  private principalOf(input: TurnInput, admission?: SendAdmission): { principal: HubPrincipal; token?: unknown } {
    const tagged = this.principals.get(input);
    if (tagged) return tagged;
    if (admission?.relaySessionId) return { principal: 'owner-relay' };
    if (admission?.automatic || admission?.approvalNotice) return { principal: 'system' };
    if (admission?.detached || admission?.inboxOnly) return { principal: 'agent' };
    return { principal: 'derived' };
  }

  // --- cancellation -------------------------------------------------------------------
  private cancellationKeys(state: SessionState): string[] {
    const launch = this.launches.get(state);
    return [state.sessionId, launch].filter((value): value is string => !!value);
  }
  /**
   * Stop, `/clear` or the force-error kill, after its target checks: fence every admission
   * that began before this call, then advance the durable generation (row 11).
   */
  cancel(state: SessionState): void {
    fenceBefore(state, nextHubReceipt());
    const keys = this.cancellationKeys(state);
    if (keys.length) { try { this.store.advanceCancellation(...keys); } catch { /* the fence already holds in this process */ } }
  }
  private cancelled(target: AdmittedTarget): boolean {
    if ((stopFences.get(target.state) ?? 0) > target.receipt) return true;
    try {
      for (const [key, generation] of target.durableGenerations) if (this.store.cancellation(key) !== generation) return true;
      return false;
    } catch { return true; }
  }

  // --- identity -----------------------------------------------------------------------
  private companyIsLegacy(evidence: GraphEvidence): boolean {
    return evidence.kind === 'company' && this.store.companyMode(evidence.company).mode === 'legacy';
  }
  /**
   * Plain needs positive evidence: no graph membership, or ordinary pilot membership for Claude.
   * A legacy company keeps the graph rules and gets no record. Anything else is unknown. A cached
   * plain record yields when its evidence changes, and an unknown record that is now
   * provably plain is reclassified, both generation-checked. After lost state an
   * unrecorded session may have been managed, so it stays unknown until the owner recovers it.
   */
  classify(sessionId: string): IdentityRecord | 'legacy' {
    const record = this.store.identity(sessionId);
    if (record?.state === 'pending' || record?.state === 'managed') return record;
    const evidence = this.evidenceOf(sessionId);
    const claude = isClaudeSessionId(sessionId);
    const scopedPlainClaude = claude && record?.state === 'plain' && this.isHubCompany(record.company);
    // A pilot identity needs an explicit authority change before losing its company evidence
    // can turn it into an ordinary local session.
    if ((record?.state === 'unknown' || scopedPlainClaude) && record?.company && this.isHubCompany(record.company)
      && (evidence.kind !== 'company' || evidence.company !== record.company)
      && this.store.companyMode(record.company).mode !== 'legacy') {
      return scopedPlainClaude ? this.store.reclassify(sessionId, record.version, 'unknown', record.company) : record;
    }
    // SP-A6d: an unknown record takes the legacy route only when the frame would let it through (`legacyLeftover`);
    // any other stays unknown and is refused at the entry, unmarked, before anything is consumed.
    if (this.companyIsLegacy(evidence) && !record?.hidden
      && (record?.state !== 'unknown' || this.legacyLeftover(record, evidence))) return 'legacy';
    const company = evidence.kind === 'company' ? evidence.company : undefined;
    if (record?.state === 'plain' && !record.hidden && this.isHubCompany(company)
      && this.store.companyMode(company!).mode === 'frozen') return record;
    if (claude) {
      if (company && this.isHubCompany(company) && (!record?.company || record.company === company)
        && this.ordinaryProof(sessionId)) {
        if (!record) return this.store.recordFirst(sessionId, 'plain', company);
        if (record.state === 'plain' && record.company === company) return record;
        return this.store.reclassify(sessionId, record.version, 'plain', company);
      }
      if (scopedPlainClaude) {
        return this.store.reclassify(sessionId, record.version, 'unknown', record.company);
      }
    }
    const plainEvidence = evidence.kind === 'none' && !this.store.lostState;
    if (!record) return this.store.recordFirst(sessionId, plainEvidence ? 'plain' : 'unknown', company);
    if (record.state === 'plain' && evidence.kind !== 'none') return this.store.reclassify(sessionId, record.version, 'unknown', company);
    // A settled import whose prior scope was not recorded keeps its fence (`priorState`): no evidence makes it plain.
    if (record.state === 'unknown' && plainEvidence && !record.hidden && !record.launchId && !record.priorState) {
      return this.store.reclassify(sessionId, record.version, 'plain');
    }
    return record;
  }
  /**
   * Positive proof that a session of the pilot company is ordinary work, disjoint from the pilot. One canonical key
   * throughout. Graph: the pilot company only, no archived or provider-owned membership, live goals only, none bound.
   * Authority: one read of the current store (marker, store ID and durable lost-state flag), whose identity is absent
   * or a plain or unknown record with no launch, hidden flag, binding or retained management flag. Policy after a
   * committed owner release: the record is clean plain and its binding is retired, so the session is ordinary again
   * when its goals are live and unbound (the release is the owner's explicit return to local control); an aborted
   * release keeps the managed prior state and stays refused. Anything unreadable, ambiguous or changed is not ordinary.
   * Q1(b) requires hub mode: while frozen, the Hub may stage sessions for import before Argus can see
   * their bindings. This read-only proof never retries a launch bind or writes an identity, so a
   * memory-only quarantine is refused as is.
   */
  ordinary(sessionId: string): boolean {
    try { return this.ordinaryProof(sessionId); } catch { return false; }
  }
  private ordinaryProof(sessionId: string): boolean { return this.ordinaryRead(sessionId) !== undefined; }
  /**
   * The ordinary proof and what it read: the store, the company's own mode generation and the record's version, for a
   * caller that captures the proof and compares it later (SP-S7.3). The company is the session's single graph company, and
   * it must be in the Hub scope (MC-A1). `goals` false lets a coordinator without a goal of its own pass; every other
   * clause is unchanged.
   */
  private ordinaryRead(sessionId: string, goals = true): { company: string; storeId: string; generation: number; version: number } | undefined {
    if (!this.hubScope) return undefined;
    const id = canonicalSessionId(sessionId);
    // The snapshot checks the durable hidden flag without retrying a bind.
    if (this.unboundSessions.has(id)) return undefined;
    const membership = this.membershipOf(id);
    const company = membership.companies.length === 1 ? membership.companies[0] : undefined;
    if (!company || !this.isHubCompany(company) || membership.archived || membership.providerOwned
      || goals && !membership.goals.length || membership.goals.some(each => each.archived || each.company !== company)) return undefined;
    const snapshot = this.store.ordinarySnapshot(id, company);
    // A binding of this session in any company disqualifies it; a team binding counts only in the pilot company.
    if (!snapshot || snapshot.mode !== 'hub' || snapshot.bindings.some(binding => binding.identityKey === id
      || binding.company === company && membership.goals.some(each => teamBound([binding], each.goal)))) return undefined;
    // A co-member whose binding is still in flight (pending adopt or import) or missing makes the goal bound already.
    for (const other of snapshot.inFlight) {
      if (this.membershipOf(other).goals.some(each => membership.goals.some(own => own.company === each.company && own.goal === each.goal))) return undefined;
    }
    return ordinaryRecord(snapshot.record) ? { company, storeId: snapshot.storeId, generation: snapshot.generation, version: snapshot.record?.version ?? 0 } : undefined;
  }
  /**
   * SP-S7.3: positive evidence that the pilot manages this session: a binding of it, a team binding of its goal, a co-member
   * whose binding is in flight, or a managed or pending identity. False is only "not shown to be managed". An unreadable
   * store throws; it is never read as either answer.
   */
  pilotManaged(sessionId: string): boolean {
    const id = canonicalSessionId(sessionId);
    const membership = this.membershipOf(id);
    // Evidence in any company of the Hub scope counts; an unreadable snapshot of any of them throws.
    return this.hubCompanyList().some(company => {
      const snapshot = this.store.ordinarySnapshot(id, company);
      if (!snapshot) throw new HubWriteRefused('hub_identity_unavailable', false);
      return snapshot.bindings.some(binding => binding.identityKey === id
          || binding.company === company && membership.goals.some(each => teamBound([binding], each.goal)))
        || snapshot.record?.state === 'managed' || snapshot.record?.state === 'pending'
        || snapshot.inFlight.some(other => this.membershipOf(other).goals.some(each => membership.goals.some(own => own.company === each.company && own.goal === each.goal)));
    });
  }
  /**
   * SP-S7.3: the proof that a delegation is ordinary work, captured once. The caller and the target are both disjoint from
   * the pilot (each with the ordinary proof, in hub mode), and the proof names the store, the company's mode generation and
   * both record versions. `check()` reads it again and refuses on any difference, so a freeze, an adoption or a release that
   * ends in a look-alike state never renews it. Undefined: not ordinary. An unreadable store throws, so a caller can wait.
   */
  ordinaryDelegation(owner: string, target: string): OrdinaryDelegation | undefined {
    const canonicalOwner = canonicalSessionId(owner), canonicalTarget = canonicalSessionId(target);
    const read = (): string | undefined => {
      if (canonicalOwner === canonicalTarget) return undefined;
      const to = this.ordinaryRead(canonicalTarget), from = this.ordinaryRead(canonicalOwner, false);
      // Both sides are one company's ordinary work, and the generation is that company's own mode generation.
      if (!to || !from || to.company !== from.company || to.storeId !== from.storeId || to.generation !== from.generation) return undefined;
      return JSON.stringify({ v: 1, company: to.company, store: to.storeId, generation: to.generation, target: to.version, owner: from.version });
    };
    const proof = read();
    if (!proof) return undefined;
    return { owner: canonicalOwner, target: canonicalTarget, proof, check: () => {
      let now: string | undefined;
      try { now = read(); } catch { throw new HubWriteRefused('hub_identity_unavailable', false); }
      if (now !== proof) throw new HubWriteRefused('hub_identity_changed', false);
    } };
  }
  /** The caller's own managed node, or undefined: what a delegated action needs to prove, read from the identity record. */
  callerNode(sessionId: string): ManagedNode | undefined {
    try { return this.store.managedNode(sessionId); } catch { return undefined; }
  }
  /** Classification without writing: for Stop, which must not depend on recording anything. */
  private peek(sessionId: string): IdentityRecord | 'legacy' | undefined {
    const record = this.store.identity(sessionId);
    if (record?.state === 'unknown' && this.legacyLeftover(record, this.evidenceOf(sessionId))) return 'legacy';
    if (record) return record;
    const evidence = this.evidenceOf(sessionId);
    if (evidence.kind === 'none' && !this.store.lostState) return undefined;
    if (this.companyIsLegacy(evidence)) return 'legacy';
    return { key: sessionId, state: 'unknown', version: 0, hidden: false };
  }
  /**
   * SP-A6d: under legacy a visible unknown record with no launch, left by the pilot, a freeze, a lost store or an aborted
   * import, counts as untouched while every live scope of the session is in one company (any number of scopes), the record
   * names that company or none, and that company reads legacy now. One rule for the frame, the admission mark and Stop.
   * A fenced record (A8-a: `priorState` kept on a settled import whose prior scope was not recorded) never counts: under
   * legacy it gets the entry refusal before any local preparation.
   */
  private legacyLeftover(record: IdentityRecord, evidence: GraphEvidence): boolean {
    return record.state === 'unknown' && !record.hidden && !record.launchId && !record.priorState && evidence.kind === 'company'
      && (!record.company || record.company === evidence.company) && this.companyIsLegacy(evidence);
  }
  // A launch is addressed by its launch key until its native session is bound, then by the
  // session. A native session whose bind has not reached the store is refused, never treated as plain.
  private currentIdentity(state: SessionState): Classified {
    const launch = this.launches.get(state);
    if (!launch) return state.sessionId ? this.classify(state.sessionId) : 'fresh';
    if (state.sessionId && this.boundLaunches.get(launch) !== state.sessionId) this.retryBind(launch, state.sessionId);
    if (state.sessionId && this.boundLaunches.get(launch) !== state.sessionId) {
      refuse('hub_launch_unbound', 'This launch is not yet bound to its conversation');
    }
    return this.store.identity(state.sessionId ?? launch) ?? refuse('hub_launch_unbound', 'This launch has no identity record');
  }
  private resolveIdentity(state: SessionState, principal: HubPrincipal): Identity {
    const current = this.currentIdentity(state);
    if (current === 'fresh' || current === 'legacy' || current.state === 'plain') return { kind: 'local', fresh: current === 'fresh', legacy: current === 'legacy' };
    const launch = this.launches.get(state);
    if (launch && current.key === launch) return { kind: 'launch', record: this.firstSendRight(current, principal) };
    if (current.state === 'pending') {
      refuse('hub_identity_pending', 'This conversation has a pending ownership transition; input is blocked until it resolves');
    }
    if (current.state === 'unknown') {
      // The unbound exception declining during a freeze is the freeze. Whatever mode this reread sees, a candidate
      // routes afresh at the next attempt (a thaw since the route's read included); any other cause stands.
      const error = new HubStartRefused('hub_identity_unknown', 'Managed identity uncertain');
      if (this.unboundCandidate(state, current, principal)) freezeMarks.add(error);
      throw error;
    }
    if (principal === 'tokenless') refuse('hub_principal_refused', 'Only the owner or its supervisor can start managed work');
    return { kind: 'managed', record: current };
  }
  // Row 7: the one send a pending launch may make, before any native session exists.
  private firstSendRight(record: IdentityRecord, principal: HubPrincipal): IdentityRecord {
    if (record.state !== 'pending' || record.transitionKind !== 'launch') refuse('hub_identity_unknown', 'This launch was not bound');
    if (this.store.launchOperationCount(record.key) > 0) {
      refuse('hub_identity_pending', 'This launch already sent its first input; it is blocked until the Hub binds it');
    }
    if (principal === 'tokenless') refuse('hub_principal_refused', 'Only the owner or its supervisor can start managed work');
    return record;
  }

  stopDecision(state: SessionState, client: ControlClient): ControlDecision {
    // Owner Stop through the UI host is local and unconditional (decision 2).
    if (client.ui && client.agentToken === undefined && !client.hostDenied) return { allowed: true };
    // An unbound launch session is addressed by its launch, never by an ID no record names.
    const launch = this.launches.get(state);
    const key = launch && (!state.sessionId || this.boundLaunches.get(launch) !== state.sessionId) ? launch : state.sessionId;
    if (!key) return { allowed: true };
    let record: IdentityRecord | 'legacy' | undefined;
    try { record = key.startsWith('launch:') ? this.store.identity(key) : this.peek(key); }
    catch { record = { key, state: 'unknown', version: 0, hidden: false }; }
    if (!record || record === 'legacy' || record.state === 'plain') return { allowed: true };
    // A host the worker authority does not admit gets no control of managed work, whatever the message.
    if (client.hostDenied) return { allowed: false, code: 'agent_forbidden' };
    if (client.agentToken === undefined) return client.ui ? { allowed: true } : { allowed: false, code: 'hub_stop_forbidden' };
    // Delegated Stop needs a valid holder grant; none exists until the Hub grant stage.
    return this.grants.holderGrant(client.agentToken, key, 'stop') ? { allowed: true } : { allowed: false, code: 'hub_grant_required' };
  }

  // --- admission ----------------------------------------------------------------------
  /**
   * Synchronous: a plain, legacy or fresh conversation keeps the provider's own path, with no
   * await and no journal, and only re-reads its identity at the native frame. Managed work and
   * a launch's first send go through admit(). A refusal throws before any provider effect.
   */
  route(state: SessionState, input: TurnInput, options: HubAdmitOptions): HubRoute {
    const delegation = options.admission?.ordinaryDelegation;
    if (delegation) return this.delegatedRoute(state, input, options, delegation);
    const ordinaryStart = !!options.ordinaryCodexStart && !options.requirePlainEvidence && this.hubScope
      && this.principalOf(input, options.admission).principal === 'agent';
    let current: Classified;
    try {
      const id = state.sessionId;
      if (ordinaryStart && id && !this.launches.has(state) && ordinaryRecord(this.store.identity(id))) {
        const evidence = this.evidenceOf(id);
        if (evidence.kind === 'company' && this.isHubCompany(evidence.company) && this.ordinaryProof(id)) {
          return { local: true, veto: () => this.localVeto(state, false, false, 'proven') };
        }
      }
      current = this.currentIdentity(state);
      if (id && isClaudeSessionId(id) && !this.launches.has(state) && typeof current === 'object'
        && current.state === 'plain' && this.isHubCompany(current.company)) {
        if (!options.requirePlainEvidence && ordinaryRecord(current) && this.ordinaryProof(id)) {
          return { local: true, frameVeto: true, veto: () => this.ordinaryClaudeVeto(state, id) };
        }
        if (this.store.companyMode(current.company!).mode === 'frozen') {
          refuse('hub_company_frozen', 'Managed input is frozen');
        }
        refuse('hub_identity_unknown', 'Managed identity uncertain');
      }
    }
    catch (error) {
      if (error instanceof HubStartRefused) throw error;
      refuse('hub_identity_unavailable', 'Managed identity uncertain: the identity store or graph is unavailable');
    }
    if (current === 'fresh' || current === 'legacy' || current.state === 'plain') {
      if (current === 'fresh') this.freshStates.add(state);
      return { local: true, veto: () => this.localVeto(state, options.requirePlainEvidence, current === 'legacy',
        ordinaryStart ? 'candidate' : undefined) };
    }
    const unbound = typeof current === 'object' && this.unboundLocal(state, current, this.principalOf(input, options.admission).principal);
    if (unbound) return { local: true, veto: unbound, unbound: true };
    // Managed input is copied before any wait, so the mode the Hub approves is the one the provider writes.
    const frozen = { ...input, ...(input.images && { images: input.images.map(image => ({ ...image })) }) };
    const tag = this.principals.get(input);
    if (tag) this.principals.set(frozen, tag);
    return { local: false, input: frozen, admit: () => this.admit(state, frozen, options) };
  }
  /**
   * SP-S7.3: a detached send that its own entry proved ordinary. Only the entry's captured proof for this very session
   * takes this route; it writes no identity record. The proof is read here and again at the frame, and is never renewed.
   */
  private delegatedRoute(state: SessionState, input: TurnInput, options: HubAdmitOptions, delegation: OrdinaryDelegation): HubRoute {
    const id = state.sessionId;
    if (!this.hubScope || !id || options.requirePlainEvidence || !options.admission?.detached || this.launches.has(state)
      || this.principalOf(input, options.admission).principal !== 'agent' || canonicalSessionId(id) !== delegation.target) {
      refuse('hub_identity_changed', 'Ownership changed while this input was being admitted; nothing was written');
    }
    try { delegation.check(); }
    catch (error) {
      refuse(error instanceof HubWriteRefused ? error.code : 'hub_identity_unavailable', 'Managed identity uncertain: the ordinary proof is not current');
    }
    return { local: true, veto: () => delegation.check() };
  }
  /**
   * Owner input from the UI, and the reports and notices Argus itself delivers (`system`), to a
   * conversation that is not managed work (an orchestrator, a super outside the team, any company
   * member the Hub does not bind) take the local path: the Hub admits only delegation into
   * managed children. Agent and untagged sends stay refused. So does everything after lost
   * state, where the conversation may still be bound, and while a transition holds the company frozen.
   */
  private unboundLocal(state: SessionState, record: IdentityRecord, principal: HubPrincipal): (() => void) | undefined {
    const candidate = this.unboundCandidate(state, record, principal);
    if (!candidate || candidate.original.mode !== 'hub') return;
    const { sessionId, company, version, member, original: { storeId, generation } } = candidate;
    return () => {
      let current: ReturnType<HubInterlockStore['unboundAuthority']>;
      try {
        if (state.sessionId === sessionId && member()) current = this.store.unboundAuthority(sessionId, company);
      } catch { throw new HubWriteRefused('hub_identity_unavailable', false); }
      if (!current || current.storeId !== storeId || current.version !== version) {
        throw new HubWriteRefused('hub_identity_changed', false);
      }
      if (current.mode === 'frozen') throw new HubWriteRefused('hub_company_frozen', false);
      if (current.mode !== 'hub' || current.generation !== generation) {
        throw new HubWriteRefused('hub_identity_changed', false);
      }
    };
  }
  /** The unbound exception's proof up to its company mode: an unbound member record of a current store. */
  private unboundCandidate(state: SessionState, record: IdentityRecord, principal: HubPrincipal) {
    if (principal !== 'owner-ui' && principal !== 'system') return;
    const { sessionId } = state;
    const { company, version } = record;
    if (record.state !== 'unknown' || !sessionId || sessionId !== record.key || !company) return;
    const member = () => {
      const evidence = this.evidenceOf(sessionId);
      return evidence.kind === 'company' && evidence.company === company && !evidence.multipleScopes;
    };
    let original: ReturnType<HubInterlockStore['unboundAuthority']>;
    // A store that cannot be read sends the input to admission, which refuses it.
    try {
      if (!member()) return;
      original = this.store.unboundAuthority(sessionId, company);
    } catch { return; }
    if (!original || original.version !== version) return;
    return { sessionId, company, version, member, original };
  }
  /** The Claude stdin boundary must still see the routed conversation and its ordinary proof. */
  private ordinaryClaudeVeto(state: SessionState, sessionId: string): void {
    try {
      if (state.sessionId === sessionId && !this.launches.has(state) && this.ordinaryProof(sessionId)) return;
    } catch { throw new HubWriteRefused('hub_identity_unavailable', false); }
    throw new HubWriteRefused('hub_identity_changed', false);
  }
  /**
   * Check current authority at the frame. A fresh worker may have gained its session ID and
   * graph assignment since routing. The unbound exception uses its own authority proof.
   */
  private localVeto(state: SessionState, requirePlainEvidence = false, legacy = false, ordinaryStart?: 'candidate' | 'proven'): void {
    if (!state.sessionId) return;
    let record: IdentityRecord | undefined;
    let mode: CompanyMode | undefined;
    let leftover = false;
    try {
      record = this.store.identity(state.sessionId);
      // SP-A6d: a leftover unknown record passes under legacy like an untouched member (`legacyLeftover`).
      const staleUnknown = legacy && record?.state === 'unknown';
      const ordinaryCandidate = ordinaryStart && !this.launches.has(state) && ordinaryRecord(record);
      const evidence = requirePlainEvidence || staleUnknown || ordinaryCandidate || this.hubScope && (!record || record.state === 'plain')
        ? this.evidenceOf(state.sessionId) : undefined;
      if (evidence?.kind === 'company' && this.isHubCompany(evidence.company)) mode = this.store.companyMode(evidence.company).mode;
      if (ordinaryCandidate && (evidence?.kind === 'ambiguous' || ordinaryStart === 'proven' && mode === undefined)) {
        throw new HubWriteRefused('hub_identity_changed', false);
      }
      if (ordinaryCandidate && mode !== undefined && mode !== 'legacy' && this.ordinaryProof(state.sessionId)) return;
      if (requirePlainEvidence && mode !== 'frozen' && evidence?.kind !== 'none' &&
          !(legacy && evidence?.kind === 'company' && !evidence.multipleScopes && this.companyIsLegacy(evidence))) {
        throw new HubWriteRefused('hub_identity_changed', false);
      }
      leftover = staleUnknown && !!evidence && this.legacyLeftover(record!, evidence);
    } catch (error) {
      if (error instanceof HubWriteRefused) throw error;
      throw new HubWriteRefused('hub_identity_unavailable', false);
    }
    if (record && record.state !== 'plain' && !leftover) throw new HubWriteRefused('hub_identity_changed', false);
    if (mode !== undefined && mode !== 'legacy') throw new HubWriteRefused('hub_company_frozen', false);
  }
  private legacyWouldPass(state: SessionState, options: HubAdmitOptions): boolean {
    try { this.localVeto(state, options.requirePlainEvidence, true); return true; } catch { return false; }
  }
  async admit(state: SessionState, input: TurnInput, options: HubAdmitOptions): Promise<HubWriteGate> {
    const { principal, token } = this.principalOf(input, options.admission);
    let target: AdmittedTarget;
    let identity: Identity;
    try {
      target = this.describe(state, input, options, principal, token);
      identity = this.resolveIdentity(state, principal);
    } catch (error) {
      if (error instanceof HubStartRefused) throw error;
      refuse('hub_identity_unavailable', 'Managed identity uncertain: the identity store or graph is unavailable');
    }
    // Routing found managed work. A conversation that is plain by now was released in between: it is
    // refused rather than sent through a second, local gate (resend it to take the plain path).
    if (identity.kind === 'local') {
      const error = new HubStartRefused('hub_identity_changed', 'Ownership changed while this input was being admitted; nothing was written');
      // SP-A6d: a rollback to legacy since the route's read. Marked only when the legacy frame check would let this
      // write through now, so a kept report is one the next legacy route delivers; any other is dropped.
      if (identity.legacy && this.legacyWouldPass(state, options)) freezeMarks.add(error);
      throw error;
    }
    // Managed work names the request it serves; a retry or continuation that cannot is refused.
    if (principal === 'derived') refuse('hub_operation_unidentified', 'This input does not name the request it repeats');
    if (target.kind === 'inject') {
      if (identity.kind === 'launch') refuse('hub_identity_pending', 'A pending launch has no running turn to write into');
      return new ManagedInjectGate(this, target, identity.record);
    }
    if (this.isHubCompany(identity.record.company)) {
      const authority = this.store.companyMode(identity.record.company!);
      if (identity.kind === 'launch' && !this.forward?.launch?.(identity.record.company!)) refuse('hub_s3b_only', 'Fresh managed launches require S3b');
      if (authority.mode !== 'hub') refuse('hub_company_frozen', 'Pilot authority is not active');
      target.pilotGeneration = authority.generation;
      this.forwardChecks(target, identity);
    }
    if (identity.kind === 'managed') this.checkApproved(target, identity.record);
    if (target.pilotGeneration !== undefined && this.reconcilePilot) {
      try { await this.reconcilePilot(identity.record.company!); }
      catch (error) {
        const { code = 'hub_dispatch_pending', previousTurn } = error as { code?: string; previousTurn?: ProviderProcess & { session?: string } };
        if (!previousTurn) refuse(code, 'Pilot operations could not be reconciled');
        const { pid, startedAt, name, session } = previousTurn;
        // The blocking row may belong to another session of the company; name it so the Stop button is not a guess.
        const where = !session ? '' : session === identity.record.key ? ' in this session' : ` in session ${session.replace(/^[a-z]+:/, '').slice(0, 8)}`;
        throw Object.assign(new HubStartRefused(code, `A turn started before Argus restarted is still running${where} (${name}, PID ${pid})`),
          { previousTurn: { pid, startedAt, name } });
      }
    }
    const operationKey = this.reserveOperation(target, identity.record, options.admission?.operationKey,
      target.pilotGeneration !== undefined && this.forwardStart(target, identity));
    const deadline = await this.authorize(operationKey, target, identity.record).catch((error: unknown) => {
      throw error instanceof HubStartRefused ? new HubStartRefused(error.code, error.message, error.disposition, true) : error;
    });
    return new ManagedStartGate(this, target, identity.record, operationKey, deadline, identity.kind === 'launch');
  }
  private describe(state: SessionState, input: TurnInput, options: HubAdmitOptions,
    principal: HubPrincipal, token: unknown): AdmittedTarget {
    const durableGenerations = new Map<string, number>();
    for (const key of this.cancellationKeys(state)) durableGenerations.set(key, this.store.cancellation(key));
    return { state, input, principal, token, kind: options.active ? 'inject' : 'start',
      sessionId: state.sessionId, launchKey: this.launches.get(state), runtime: state.runtime,
      activeTurn: options.activeTurn, turnAtAdmission: options.activeTurn?.(),
      receipt: nextHubReceipt(), durableGenerations, selection: { ...state.selection } };
  }
  private checkApproved(target: AdmittedTarget, record: IdentityRecord): void {
    if (!record.mode) refuse('hub_mode_missing', 'This managed binding has no approved mode');
    if ((target.input.mode ?? '') !== record.mode) refuse('hub_mode_mismatch', 'The requested mode differs from the approved mode');
    if (!sameSelection(record.selection, target.state.selection)) {
      refuse('hub_selection_mismatch', 'The session selection differs from the approved selection');
    }
  }
  // A caller's stable operation ID names the same right on every retry: a repeat never gets
  // a second key, and returns the stored disposition instead of calling the Hub again.
  private reserveOperation(target: AdmittedTarget, record: IdentityRecord, callerKey?: string, ticketed = false): string {
    const operationKey = callerKey ? 'op:' + createHash('sha256').update(callerKey).digest('hex').slice(0, 48) : randomUUID();
    const digest = digestOf(record.key, target.input);
    let reserved: ReturnType<HubInterlockStore['reserve']>;
    let opened = false;
    try {
      // A1: the room is held first (the ticket carries no digest), then the exact final input is sealed on it, then the row is reserved.
      // A replayed key that already has its journal row skips the ticket and gets its stored disposition below.
      // Ticket times are the store's wall clock; the interlock's own clock is only the authorization deadline.
      if (ticketed && !this.store.journal(operationKey)) {
        const at = this.store.clock();
        try {
          const scope = target.callerKey ? target.principal + ':' + target.callerKey : target.principal;
          opened = !this.store.ticketOf(operationKey);
          this.store.openTicket(operationKey, target.launchKey ?? operationKey, scope, at, this.ticketTtlMs, this.owner);
          this.store.sealTicket(operationKey, digest, this.store.clock());
        }
        catch (error) {
          // Another process wrote the row between the read and the ticket: the replay is answered from that row below.
          if ((error as Error).message !== 'hub_journal_exists') throw error;
        }
      }
      reserved = this.store.reserve(operationKey, record.key, digest, this.owner, undefined,
        target.pilotGeneration === undefined ? undefined : { company: record.company!, generation: target.pilotGeneration,
          identity: record, cancellation: target.durableGenerations.get(record.key) });
    }
    catch (error) {
      const code = (error as Error).message;
      // A refusal before any Hub call leaves the key retryable: the ticket this call opened is released.
      if (opened && !['hub_ticket_expired', 'hub_ticket_unsealed', 'hub_idempotency_conflict'].includes(code)) this.store.releaseTicket(operationKey);
      if (code === 'hub_journal_pressure') refuse(code, 'Journal pressure: no room to record this operation');
      if (code === 'hub_idempotency_conflict') refuse(code, 'This operation ID was already used for different input');
      if (code === 'hub_ticket_expired' || code === 'hub_ticket_unsealed') refuse(code, 'The capacity ticket for this operation is not usable');
      if (['hub_company_frozen', 'hub_identity_changed', 'hub_cancelled'].includes(code)) refuse(code, 'Pilot authority changed before reservation');
      refuse('hub_identity_unavailable', 'Managed identity uncertain: the dispatch journal is unavailable');
    }
    if (!reserved.created) refuseRepeated(reserved.record);
    return operationKey;
  }
  private async authorize(operationKey: string, target: AdmittedTarget, record: IdentityRecord): Promise<number> {
    const request = this.admissionRequest(operationKey, target, record);
    let sentAt: number | undefined;
    let reply: HubAdmissionReply;
    try {
      const send = this.hub.prepareAdmission ? await this.hub.prepareAdmission(request) : () => this.hub.admit(request);
      sentAt = this.now();
      reply = await this.askHub(send);
    }
    catch (error) {
      if (sentAt === undefined || error instanceof HubUnavailable) {
        this.settle(operationKey, () => this.store.markRefused(operationKey, 'hub_unavailable'));
        refuse('hub_unavailable', 'Hub unavailable: managed work cannot start');
      }
      // A timeout or a lost reply is unknown; nothing is written and nothing is retried (row 13).
      this.settle(operationKey, () => this.store.markUnknown(operationKey));
      refuse('hub_admission_unknown', 'Hub admission outcome unknown; nothing was written');
    }
    // A reply that lands after the timeout is as uncertain as no reply, whatever the timer did.
    if (this.now() - sentAt > this.admitTimeoutMs) {
      this.settle(operationKey, () => this.store.markUnknown(operationKey));
      refuse('hub_admission_unknown', 'Hub admission reply arrived too late; nothing was written');
    }
    if (reply.result === 'refused') {
      const { code } = reply;
      this.settle(operationKey, () => this.store.markRefused(operationKey, code));
      refuse(reply.code, `Hub refused the start: ${reply.code}`);
    }
    if (reply.result === 'existing') {
      // The Hub already holds this key (its journal outlived ours): that is its answer, never an authorization.
      this.settle(operationKey, () => this.store.markRefused(operationKey, 'hub_operation_existing'));
      refuse('hub_operation_existing', `The Hub already holds this operation (${reply.state}); nothing was written`);
    }
    if (reply.operationKey !== operationKey || reply.bindingGeneration !== record.bindingGeneration) {
      if (!this.abandon(operationKey, 'hub_binding_changed', record.company)) this.settle(operationKey);
      refuse('hub_binding_changed', 'The Hub authorized a different binding');
    }
    if (!Number.isFinite(reply.windowMs) || reply.windowMs <= WINDOW_MARGIN_MS) {
      if (!this.abandon(operationKey, 'hub_window_passed', record.company)) this.settle(operationKey);
      refuse('hub_window_passed', 'Hub authorization window is invalid or too short');
    }
    return sentAt + reply.windowMs - WINDOW_MARGIN_MS;
  }
  /** A failed state write keeps retrying in the background and the caller is told the outcome is unknown. */
  private settle(operationKey: string, write?: () => unknown): void {
    if (write && this.store.persistTransition(operationKey, write)) return;
    refuse('hub_admission_unknown', 'Hub admission outcome unknown: the journal write is still pending');
  }
  /** A1: whether this start goes through the capacity ticket and carries a caller key (the forward agent route, or a fresh launch). */
  private forwardStart(target: AdmittedTarget, identity: Identity): boolean {
    const company = identity.kind === 'local' ? undefined : identity.record.company;
    if (!company) return false;
    return identity.kind === 'launch' || target.principal === 'agent' && !!this.forward?.agent?.(company);
  }
  /** A1 refusals that run before any reservation: the caller must be authenticated, and the owner's forward start must be open. */
  private forwardChecks(target: AdmittedTarget, identity: Identity): void {
    if (identity.kind === 'local' || !this.forward) return;
    const company = identity.record.company!;
    if (target.principal === 'agent' && this.forward.agent?.(company)) {
      const caller = this.resolveCaller?.(target.token);
      const node = caller ? this.callerNode(caller) : undefined;
      if (!caller || !node || node.company !== company) refuse('hub_caller_unauthenticated', 'The caller is not an authenticated member of this company');
      target.callerKey = caller;
    }
    if (target.principal === 'owner-ui' && identity.kind === 'managed') {
      const role = this.callerNode(identity.record.key)?.node.role;
      // A binding whose node cannot be read is refused: a closed gate fails closed.
      if (role !== 'super' && (!role || !this.forward.owner?.(company, role))) refuse('hub_owner_forward_closed', 'Owner starts of this binding are not open');
    }
  }
  private admissionRequest(operationKey: string, target: AdmittedTarget, record: IdentityRecord): HubAdmissionRequest {
    return { operationKey, digest: digestOf(record.key, target.input), identityKey: record.key, company: record.company,
      ...(target.callerKey && { callerKey: target.callerKey }),
      ...(record.key.startsWith('launch:') && { launchId: record.key }),
      bindingGeneration: record.bindingGeneration, principal: target.principal, kind: 'start', expectedMode: record.mode };
  }
  private askHub(send: () => Promise<HubAdmissionReply>): Promise<HubAdmissionReply> {
    return new Promise<HubAdmissionReply>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('hub_admission_timeout')), this.admitTimeoutMs);
      send().then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  // --- checks shared by the gates -----------------------------------------------------
  /**
   * Vetoes every gate shares: kind, cancellation, the same runtime and conversation. An
   * inject also needs the same running turn; a start spawns its own process before the write.
   */
  checkTarget(target: AdmittedTarget, kind: HubWriteKind): string | undefined {
    if (kind !== target.kind) return 'hub_write_kind_changed';
    if (this.cancelled(target)) return 'hub_cancelled';
    const { state } = target;
    if (target.runtime !== undefined && state.runtime !== target.runtime) return 'hub_target_changed';
    if (target.sessionId !== undefined && state.sessionId !== target.sessionId) return 'hub_target_changed';
    if (target.sessionId === undefined && state.sessionId !== undefined && target.launchKey
      && this.boundLaunches.get(target.launchKey) !== state.sessionId) return 'hub_launch_unbound';
    if (kind === 'inject' && target.activeTurn && target.activeTurn() !== target.turnAtAdmission) return 'hub_target_changed';
    return undefined;
  }
  stillManaged(target: AdmittedTarget, approved: IdentityRecord): string | undefined {
    let current: IdentityRecord | undefined;
    try { current = this.store.identity(approved.key); } catch { return 'hub_identity_unavailable'; }
    if (current?.state !== 'managed' || current.bindingGeneration !== approved.bindingGeneration) return 'hub_binding_changed';
    if (target.principal === 'owner-ui') return undefined;
    return this.grants.holderGrant(target.token, approved.key, 'inject') ? undefined : 'hub_grant_required';
  }
  /**
   * SP-A7: an inject into a running pilot turn needs `hub` mode with the generation seen at admission,
   * as a start does. Returns that generation, or the refusal; other companies have no pilot authority.
   */
  pilotInjectAuthority(approved: IdentityRecord, generation?: number): { generation?: number; code?: string } {
    // A generation captured at admission outlives the scope: a company removed from it since must refuse, not pass.
    if (!this.isHubCompany(approved.company)) return generation === undefined ? {} : { code: 'hub_company_frozen' };
    let authority: { mode: CompanyMode; generation: number };
    try { authority = this.store.companyMode(approved.company!); } catch { return { code: 'hub_identity_unavailable' }; }
    if (authority.mode !== 'hub' || (generation !== undefined && authority.generation !== generation)) return { code: 'hub_company_frozen' };
    return { generation: authority.generation };
  }
  /**
   * Runs inside the intent transaction (see HubInterlockStore.claimIntent). The selection and
   * mode frozen at admission must equal the current authority, the live session and what the
   * provider actually put in the native request; an A/B/A change in between fails one of them.
   */
  intentGuard(target: AdmittedTarget, approved: IdentityRecord, deadline: number, launch: boolean, prepared?: PreparedWrite) {
    const frozen = target.selection;
    return (identity: IdentityRecord | undefined, cancellation: number, otherDispatches: number,
      authority: { mode: string; generation: number } | undefined): string | undefined => {
      if (cancellation !== (target.durableGenerations.get(approved.key) ?? 0)) return 'hub_cancelled';
      if (target.pilotGeneration !== undefined && (authority?.mode !== 'hub' || authority.generation !== target.pilotGeneration)) {
        return 'hub_company_frozen';
      }
      if (launch) {
        if (identity?.state !== 'pending' || identity.transitionId !== approved.transitionId) return 'hub_identity_changed';
        if (otherDispatches > 0) return 'hub_launch_first_send_used';
      } else {
        if (identity?.state !== 'managed' || identity.version !== approved.version || identity.bindingGeneration !== approved.bindingGeneration
          || identity.mode !== approved.mode || !approved.selection || !sameSelection(identity.selection, approved.selection)) return 'hub_binding_changed';
      }
      if (!sameSelection(target.state.selection, frozen)) return 'hub_selection_changed';
      if (prepared && !sameSelection(prepared.selection, frozen)) return 'hub_selection_changed';
      return this.now() > deadline ? 'hub_window_passed' : undefined;
    };
  }
  report(fact: HubFact): void { void this.hub.report(fact).catch(() => { /* the journal keeps the fact for later delivery */ }); }
  abandon(operationKey: string, code: string, company?: string): boolean {
    try {
      return !!this.store.persistTransition(operationKey, () => this.store.markAbandoned(operationKey, code), entry => {
        this.report({ operationKey, state: 'abandoned', version: entry.version, outcome: code, ...(company && { company }) });
      });
    } catch { return false; /* the reservation stays until recovery; it never authorizes a second write */ }
  }

  // --- launch and visibility ----------------------------------------------------------
  /** Fresh launch: `pending(launch L)` before the reservation; the session stays hidden until bound and committed. */
  beginLaunch(state: SessionState, company: string): string {
    const launchKey = `launch:${randomUUID()}`;
    this.store.beginTransition(launchKey, 'launch', launchKey.slice(7), company);
    this.launches.set(state, launchKey);
    return launchKey;
  }
  /**
   * The native session identity, observed on the session broadcast. A conversation created here
   * with no session is plain by construction, even after lost state. A launch's session is
   * quarantined (hidden, unknown, linked to the launch) before the bind, so a failed bind can
   * never leave an ID another process would read as plain.
   */
  observeSessionId(state: SessionState, sessionId: string): void {
    const launch = this.launches.get(state);
    if (!launch) {
      const fresh = this.freshStates.has(state);
      this.freshStates.delete(state);
      try {
        if (fresh && this.evidenceOf(sessionId).kind === 'none') this.store.recordFirst(sessionId, 'plain');
        else this.classify(sessionId);
      } catch { /* recorded on first use instead */ }
      return;
    }
    this.unboundSessions.set(sessionId, launch);
    try { this.store.quarantineLaunchSession(launch, sessionId); } catch { /* hidden in memory; the bind retries */ }
    this.retryBind(launch, sessionId);
  }
  private retryBind(launch: string, sessionId: string): void {
    try {
      this.store.bindLaunchSession(launch, sessionId);
      this.boundLaunches.set(launch, sessionId);
      this.unboundSessions.delete(sessionId);
    } catch { /* stays hidden and blocked until a later attempt binds it */ }
  }
  /** Hidden while it is a launch with no bound session yet, or its session is hidden. Fails closed. */
  isStateHidden(state: SessionState): boolean {
    const launch = this.launches.get(state);
    if (launch && (!state.sessionId || this.boundLaunches.get(launch) !== state.sessionId)) {
      if (state.sessionId) return true;
      try { return this.store.identity(launch)?.hidden ?? true; } catch { return true; }
    }
    return !!state.sessionId && this.isHidden(state.sessionId);
  }
  /**
   * The owner's explicit recovery after lost state: an unknown, visible session with no
   * launch and no membership anywhere in the graph becomes plain.
   */
  recoverPlain(sessionId: string): IdentityRecord {
    const record = this.store.identity(sessionId);
    if (!record) throw Error('hub_identity_not_recorded');
    if (this.evidenceOf(sessionId).kind !== 'none') throw Error('hub_identity_has_membership');
    return this.store.ownerRecoverPlain(sessionId, record.version);
  }
  /** Fails closed: a store that cannot answer hides the session. */
  isHidden(sessionId: string): boolean {
    const id = canonicalSessionId(sessionId);
    const launch = this.unboundSessions.get(id);
    if (launch) this.retryBind(launch, id);
    if (this.unboundSessions.has(id)) return true;
    try { return !!this.store.identity(id)?.hidden; } catch { return true; }
  }
  /** Undefined when visibility cannot be established. */
  hiddenSessions(): Set<string> | undefined {
    for (const [id, launch] of [...this.unboundSessions]) this.retryBind(launch, id);
    try { return new Set([...this.store.hiddenKeys(), ...this.unboundSessions.keys()]); } catch { return undefined; }
  }

  // --- transitions --------------------------------------------------------------------
  /**
   * Persist `pending(kind, T)` first, then ask the Hub for the decision (rows 2-4, 21). A
   * lost reply leaves the record pending; reconcile() later asks `decide(T, abort)`.
   */
  async requestTransition(identityKey: string, kind: Exclude<TransitionKind, 'launch'>, company: string, expectedGeneration?: number) {
    return this.decideTransition(this.startTransition(identityKey, kind, company), expectedGeneration);
  }
  /** The synchronous compare-and-set: from here the pending identity refuses Argus input. */
  startTransition(identityKey: string, kind: Exclude<TransitionKind, 'launch'>, company: string) {
    const transitionId = randomUUID();
    return { identityKey, kind, company, transitionId, pending: this.store.beginTransition(identityKey, kind, transitionId, company) };
  }
  /** The owner import's compare-and-set: pending and its proof in one transaction, against the version the proof saw. */
  startImport(identityKey: string, company: string, expectedVersion: number, proof: ImportProof, authority: ImportAuthority) {
    const transitionId = randomUUID();
    return { identityKey, kind: 'import' as const, company, transitionId,
      pending: this.store.beginImport(identityKey, transitionId, company, expectedVersion, proof, authority) };
  }
  /** `authority`: an owner import's, required again when the Hub's reply is applied. */
  async decideTransition(started: ReturnType<HubInterlock['startTransition']>, expectedGeneration?: number, authority?: ImportAuthority) {
    const { identityKey, kind, company, transitionId, pending } = started;
    // An owner import (A8-a): the same last check as reconcile before the Hub is asked. A loss, an owner exit or another
    // ledger recorded after the compare-and-set (through another handle or another process) never reaches the Hub.
    if (authority) this.store.checkImportBeforeHub(identityKey, transitionId, company, authority);
    let decision: HubDecision;
    try { decision = await this.hub.decide(transitionId, 'commit', expectedGeneration, { company, identityKey, kind }); } catch { return pending; }
    return this.applyDecision(identityKey, transitionId, decision, authority && { company, authority });
  }
  /** `bound`: an owner import's retry, bound to the pending transition it proved and the authority it was read under. */
  async reconcile(identityKey: string, bound?: { transitionId: string; company: string; authority: ImportAuthority }): Promise<IdentityRecord> {
    // The last check before the Hub is asked: nothing written since the proof may have changed the authority or the row.
    // The request is built from the record that check read, never from a second read.
    const record = bound ? this.store.checkImportBeforeHub(identityKey, bound.transitionId, bound.company, bound.authority)
      : this.store.identity(identityKey);
    if (record?.state !== 'pending' || !record.transitionId) throw Error('hub_transition_not_pending');
    let decision: HubDecision;
    // An inspection that finds nothing is never an abort; only decide() resolves (design "Transition decisions").
    try { decision = await this.hub.decide(record.transitionId, 'abort', undefined,
      { company: record.company!, identityKey, kind: record.transitionKind! }); } catch { return record; }
    // The store settles the launch and its bound session together, in one transaction.
    return this.applyDecision(identityKey, record.transitionId, decision, bound && { company: bound.company, authority: bound.authority });
  }
  private applyDecision(identityKey: string, transitionId: string, decision: HubDecision,
    importAuthority?: { company: string; authority: ImportAuthority }): IdentityRecord {
    if (decision.transitionId !== transitionId || !['commit', 'abort'].includes(decision.decision)) throw Error('hub_transition_mismatch');
    const binding = decision.decision === 'commit' && decision.bindingGeneration !== undefined
      ? { bindingGeneration: decision.bindingGeneration, selection: decision.selection, mode: decision.mode, node: decision.node } : undefined;
    return this.store.resolveTransition(identityKey, transitionId, decision.decision, binding, importAuthority);
  }
}

function refuseRepeated(record: JournalRecord): never {
  const refusedCode = record.outcome?.startsWith('refused:') ? record.outcome.slice('refused:'.length) : undefined;
  const code = record.state === 'reserved' ? 'hub_operation_in_progress'
    : record.state === 'unknown' ? 'hub_admission_unknown'
    : ['intent', 'admitted', 'terminal'].includes(record.state) ? 'hub_operation_dispatched'
    : record.state === 'abandoned' ? 'hub_operation_abandoned'
    : refusedCode ?? 'hub_operation_settled';
  refuse(code, `This operation was already recorded (${record.state}); nothing was sent again`, record);
}

/** Injection into a running managed turn: local, by the owner or a holder with a still-valid grant. */
class ManagedInjectGate implements HubWriteGate {
  readonly kind: HubWriteKind = 'inject';
  private readonly pilotGeneration?: number;
  constructor(private readonly interlock: HubInterlock, private readonly target: AdmittedTarget, private readonly approved: IdentityRecord) {
    if (target.principal !== 'owner-ui' && interlock.stillManaged(target, approved)) {
      refuse('hub_grant_required', 'A valid delegated grant is required to write into this running turn');
    }
    const { generation, code } = interlock.pilotInjectAuthority(approved);
    if (code === 'hub_identity_unavailable') refuse(code, 'Managed identity uncertain: the identity store or graph is unavailable');
    if (code) refuse('hub_company_frozen', 'Pilot authority is not active');
    this.pilotGeneration = generation;
  }
  check(kind: HubWriteKind): void {
    const code = this.interlock.checkTarget(this.target, kind) ?? this.interlock.stillManaged(this.target, this.approved)
      ?? (this.pilotGeneration === undefined ? undefined : this.interlock.pilotInjectAuthority(this.approved, this.pilotGeneration).code);
    if (code) throw new HubWriteRefused(code, code === 'hub_cancelled');
  }
  commit(kind: HubWriteKind, consume?: () => void): void { this.check(kind); consume?.(); }
  admitted(): void { /* injections are not journaled */ }
  ended(): void { /* injections are not journaled */ }
  close(): void { /* nothing reserved */ }
}

/** An authorized managed start, or a launch's first send: one journaled operation. */
class ManagedStartGate implements HubWriteGate {
  readonly kind: HubWriteKind = 'start';
  private phase: 'authorized' | 'claimed' | 'admitted' | 'closed' = 'authorized';
  constructor(private readonly interlock: HubInterlock, private readonly target: AdmittedTarget, private readonly approved: IdentityRecord,
    readonly operationKey: string, private readonly deadline: number, private readonly launch: boolean) {}

  check(kind: HubWriteKind): void {
    if (this.phase !== 'authorized') throw new HubWriteRefused('hub_operation_used', false);
    const code = this.interlock.checkTarget(this.target, kind);
    if (code) this.refuse(code);
  }
  commit(kind: HubWriteKind, consume?: () => void, prepared?: PreparedWrite): void {
    this.check(kind);
    const guard = this.interlock.intentGuard(this.target, this.approved, this.deadline, this.launch, prepared);
    let result: ReturnType<HubInterlockStore['claimIntent']>;
    try { result = this.interlock.store.claimIntent(this.operationKey, guard); } catch { return this.refuse('hub_journal_unavailable'); }
    if (!result.won) {
      if (result.code === 'hub_duplicate_operation') { this.phase = 'closed'; throw new HubWriteRefused(result.code, false); }
      return this.refuse(result.code);
    }
    this.phase = 'claimed';
    try { consume?.(); } catch (error) { this.revoke((error as Error).message || 'admission_refused'); throw error; }
  }
  observeProviderEnd(proc: ChildProcess, proven: () => boolean): void {
    this.interlock.store.observeProviderEnd(this.operationKey, proc, proven);
  }
  admitted(nativeTurn?: string, liveProof?: () => boolean): void {
    if (this.phase !== 'claimed') return;
    // The process-backed Claude proof is used for the pilot's live-supervision exception.
    if (liveProof && this.target.pilotGeneration === undefined) return;
    try {
      const entry = this.interlock.store.markAdmitted(this.operationKey, nativeTurn);
      this.phase = 'admitted';
      const state = this.target.state;
      const runtime = state.runtime;
      this.interlock.store.supervise(this.operationKey, liveProof ?? (() => !!runtime?.active && state.runtime === runtime
        && (!nativeTurn || !runtime.activeTurnId || runtime.activeTurnId === nativeTurn)));
      this.interlock.report({ operationKey: this.operationKey, state: 'admitted', version: entry.version, ...(this.approved.company && { company: this.approved.company }), ...(nativeTurn && { nativeTurn }) });
    } catch { /* journal keeps `intent`: dispatch-uncertain until a fact or recovery */ }
  }
  ended(outcome: string, nativeTurn?: string, persisted?: () => void): void {
    if (this.phase !== 'claimed' && this.phase !== 'admitted') return;
    this.phase = 'closed';
    this.interlock.store.recordProviderResult(this.operationKey, outcome, nativeTurn, entry => {
      persisted?.();
      const turn = entry.nativeTurn ?? nativeTurn;
      this.interlock.report({ operationKey: this.operationKey, state: 'terminal', version: entry.version, outcome, ...(this.approved.company && { company: this.approved.company }), ...(turn && { nativeTurn: turn }) });
    });
  }
  close(): void {
    if (this.phase !== 'authorized') return;
    this.phase = 'closed';
    this.interlock.abandon(this.operationKey, 'hub_not_written', this.approved.company);
  }
  private refuse(code: string): never {
    this.phase = 'closed';
    this.interlock.abandon(this.operationKey, code, this.approved.company);
    throw new HubWriteRefused(code, code === 'hub_cancelled');
  }
  // The intent existed only for the synchronous step before the write, which did not happen.
  private revoke(reason: string): void {
    this.phase = 'closed';
    try {
      const entry = this.interlock.store.revokeUnwrittenIntent(this.operationKey, reason);
      this.interlock.report({ operationKey: this.operationKey, state: 'abandoned', version: entry.version, outcome: reason, ...(this.approved.company && { company: this.approved.company }) });
    } catch { /* intent stays: dispatch-uncertain, resolved by recovery, never retried */ }
  }
}

// --- process-wide switch and the entry points the rest of Argus calls -----------------
let enabled: boolean | undefined;
let switchError: Error | undefined;
let startupConfig: ArgusConfig | undefined;
let startupRetry: (() => ArgusConfig) | undefined;
let startupRecovery: (() => void) | undefined;
let instance: HubInterlock | undefined;
/**
 * The company Hub scope starts from, and the company every caller that names none means. It is a default, not the
 * scope: a company joins Hub scope only by a recorded authority row, which only the owner's transition path writes.
 * The callers that still pass no company (agentCommands, detachedSend, hubPilotOperator) belong to MC-A3.
 */
export const DEFAULT_HUB_COMPANY = 'scub111g';
const hubApis = new Map<string, import('./hubService').HubServiceApi>();
function readSwitch(): boolean {
  try { if (((startupConfig ?? readConfigFile()) as { hubInterlock?: unknown }).hubInterlock === true) return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return hasDurableHubAuthority(hubInterlockDbPath());
}
export function initializeHubInterlock(config: ArgusConfig | undefined, retry: () => ArgusConfig): boolean {
  startupConfig = config;
  if (!config) {
    startupRetry = retry;
    switchError = Error('hub_identity_unavailable');
    return true;
  }
  return hubInterlockEnabled();
}
/** Recovery becomes eligible only after the daemon is ready and authority is verified. */
export function recoverHubWhenVerified(recover: () => void): void {
  startupRecovery = recover;
  hubInterlockEnabled();
}
export function hubInterlockDbPath(): string {
  return process.env.ARGUS_HUB_INTERLOCK_DB || path.join(path.dirname(CONFIG_PATH), 'hub-interlock.sqlite');
}
/** Latch only a verified result. Uncertainty must use the protected path and retry. */
export function hubInterlockEnabled(): boolean {
  try {
    startupConfig ??= startupRetry?.();
    enabled ??= readSwitch();
    if (enabled && startupRecovery) queueMicrotask(startupRecovery);
    startupRecovery = undefined;
    startupRetry = undefined;
    switchError = undefined;
    return enabled;
  } catch (error) {
    switchError = error instanceof HubStartRefused ? error : Error('hub_identity_unavailable');
    return true;
  }
}
/** Startup or WebSocket routing has checked the switch. Cold local reads do no I/O. */
export function hubInterlockActive(): boolean { return enabled === true || switchError !== undefined; }
export function hubPilotService(company: string = DEFAULT_HUB_COMPANY): import('./hubService').HubServiceApi | undefined {
  const known = hubApis.get(company);
  if (known) return known;
  const service = require('./hubService') as typeof import('./hubService');
  const data = service.hubDataDir();
  if (!data) return undefined;
  const { vaultServiceKey } = require('./hubPeerKeys') as typeof import('./hubPeerKeys');
  const api = service.serviceHub(new service.HubServiceClient({ data, keys: vaultServiceKey }), { company });
  hubApis.set(company, api);
  return api;
}
/**
 * One service connection per company, each bound to its own company (MC-A1). The company comes from the interlock's own
 * record (the identity's company, the company the writing gate stamped on a fact, the decision context), never from a caller's field, and
 * only a company in the Hub scope has a connection: any other is refused as unavailable. The per-call authority of the
 * Hub side (review round 2, blocker 3) is MC-A2.
 */
export function hubClientByCompany(
  hubCompanies: () => Iterable<string>,
  serviceOf: (company: string) => import('./hubService').HubServiceApi | undefined,
  forwardAgent?: (company: string) => boolean,
): { apiFor: (company: string | undefined) => import('./hubService').HubServiceApi | undefined; hub: HubClient } {
  // The default company is always in the scope (the production scope lists it first), so it needs no store read.
  const apiFor = (company: string | undefined) => company === DEFAULT_HUB_COMPANY || company && [...hubCompanies()].includes(company)
    ? serviceOf(company) : undefined;
  // A1: an agent start is routed only with its authenticated caller key and only for a company whose forward agent gate is open.
  const ownerAdmission = (request: HubAdmissionRequest) => request.principal === 'owner-ui' ? apiFor(request.company)
    : request.principal === 'agent' && request.callerKey && request.company && forwardAgent?.(request.company) ? apiFor(request.company) : undefined;
  const hub: HubClient = {
    prepareAdmission: request => ownerAdmission(request)?.prepareAdmission(request) ?? Promise.reject(new HubUnavailable()),
    admit: request => ownerAdmission(request)?.admit(request) ?? Promise.reject(new HubUnavailable()),
    decide: (transitionId, decision, expectedGeneration, context) => apiFor(context?.company)?.decide(transitionId, decision, expectedGeneration, context)
      ?? Promise.reject(new HubUnavailable()),
    // Off the caller's stack: a scope read that fails or waits on a locked store rejects this promise (the journal keeps the
    // fact for reconciliation) and never throws into the write path that reports.
    report: fact => Promise.resolve().then(() => apiFor(fact.company)?.report(fact) ?? Promise.reject(new HubUnavailable())),
  };
  return { apiFor, hub };
}
export function hubInterlock(): HubInterlock {
  if (!hubInterlockEnabled()) throw Error('hub_interlock_disabled');
  if (switchError) throw switchError;
  if (instance) return instance;
  const store = new HubInterlockStore(hubInterlockDbPath());
  // The Hub scope: the default company plus every company the store records an authority for. Read each time.
  const hubCompanies = (): string[] => [DEFAULT_HUB_COMPANY, ...store.hubAuthorityCompanies().filter(each => each !== DEFAULT_HUB_COMPANY)];
  // The routing client's scope never waits on a locked store: a busy store reads as unreadable and the call is refused.
  const routedCompanies = (): string[] => [DEFAULT_HUB_COMPANY, ...store.hubAuthorityCompanies({ failFast: true }).filter(each => each !== DEFAULT_HUB_COMPANY)];
  if (!hubPilotService()) return instance = new HubInterlock({ store, hubCompanies });
  const { apiFor, hub } = hubClientByCompany(routedCompanies, hubPilotService);
  return instance = new HubInterlock({ store, hub, hubCompanies, reconcilePilot: company => {
    const { HubAdapter } = require('./hubAdapter') as typeof import('./hubAdapter');
    const { preserveRecoveredReceipt } = require('./detachedSend') as typeof import('./detachedSend');
    const { agentGraphService } = require('./agentGraphRequests') as typeof import('./agentGraphRequests');
    const api = apiFor(company);
    if (!api) return Promise.reject(new HubUnavailable());
    return HubAdapter.reconcile(store, api, company, undefined, undefined, undefined,
      (receipt, record, context) => preserveRecoveredReceipt(agentGraphService().store, receipt, record, context));
  } });
}
/** Tests only: install an instance (or disable with undefined) without touching the config. */
export function installHubInterlockForTest(value: HubInterlock | undefined): void {
  instance = value;
  enabled = !!value;
  switchError = undefined;
  startupConfig = undefined;
  startupRetry = undefined;
  startupRecovery = undefined;
}

/** Owner Stop: never throws, whatever the state of the durable store. */
export function cancelHubStart(state: SessionState): void {
  let interlock: HubInterlock | undefined;
  try { interlock = hubInterlock(); } catch { fenceBefore(state, nextHubReceipt()); return; }
  interlock.cancel(state);
}
/**
 * An owner Stop on arrival, before the ordered queue reaches it: fences admissions already
 * waiting on the Hub. Memory only; the ordered handler still advances the durable generation.
 */
export function fenceHubStop(state: SessionState): void { fenceBefore(state, nextHubReceipt()); }
/** Capture the same fence for a detached operation before it asks the Hub. */
export function captureHubStop(state: SessionState): () => boolean {
  const receipt = nextHubReceipt();
  return () => (stopFences.get(state) ?? 0) > receipt;
}
/** Decision 2 for every handler that ends or replaces work: Stop, /clear and the force-error kill. */
export function hubControlDecision(state: SessionState, client: ControlClient): ControlDecision {
  // The owner's UI host never depends on the store (decision 2).
  if (client.ui && client.agentToken === undefined && !client.hostDenied) return { allowed: true };
  try { return hubInterlock().stopDecision(state, client); } catch { return { allowed: false, code: 'hub_identity_unavailable' }; }
}
/** Session identity broadcasts: fresh conversations are recorded at assignment, launches bound. */
export function observeHubBroadcast(state: SessionState, message: string): void {
  if (!message.startsWith('{"type":"sessionId"')) return;
  try { hubInterlock().observeSessionId(state, canonicalSessionId((JSON.parse(message) as { id: string }).id)); } catch { /* fail closed later */ }
}
/** A live entry's conversation, including a launch that has no session ID yet. Fails closed. */
export function isHubHiddenState(state: SessionState): boolean {
  try { return hubInterlock().isStateHidden(state); } catch { return !!state.sessionId; }
}
/** A managed session's approved mode, read from current authority; undefined when not managed or unreadable. */
export function hubApprovedMode(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  try { const record = hubInterlock().store.identity(sessionId); return record?.state === 'managed' ? record.mode : undefined; }
  catch { return undefined; }
}
/** Fails closed: a store that cannot answer hides the session. */
export function isHubHidden(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  try { return hubInterlock().isHidden(sessionId); } catch { return true; }
}
/** Keeps hidden sessions out of a listing. Undefined when visibility cannot be established. */
export function filterHubVisible<T extends { id: string }>(sessions: T[]): T[] | undefined {
  let hidden: Set<string> | undefined;
  try { hidden = hubInterlock().hiddenSessions(); } catch { return undefined; }
  return hidden && sessions.filter(session => !hidden!.has(canonicalSessionId(session.id)));
}
export function tagHubPrincipal(input: object, principal: HubPrincipal, token?: unknown): void {
  try { hubInterlock().tagPrincipal(input, principal, token); } catch { /* admission will refuse without a store */ }
}
/** The provider's entry point: synchronous, so a local conversation keeps its own path and timing. */
export function routeHubSend(state: SessionState, input: TurnInput, options: HubAdmitOptions): HubRoute {
  let interlock: HubInterlock;
  try { interlock = hubInterlock(); }
  catch (error) {
    if (error instanceof HubStartRefused) throw error;
    refuse('hub_identity_unavailable', 'Managed identity uncertain: the identity store is unavailable');
  }
  return interlock.route(state, input, options);
}

// Claude has no native turn ID: the `result` that ends the user's turn on the same process is the
// correlated evidence. The process close observer handles a missing result.
const claudeTurns = new WeakMap<SessionState, { gate: HubWriteGate; proc: object }>();
export function awaitClaudeTurnEnd(state: SessionState, proc: NonNullable<SessionState['currentProc']>, gate: HubWriteGate): void {
  if (!gate.operationKey) return;
  claudeTurns.set(state, { gate, proc });
  gate.admitted(undefined, () => claudeTurns.get(state)?.gate === gate && state.currentProc === proc
    && !proc.killed && proc.exitCode == null && !!proc.stdin?.writable && !state.cliDone);
}
export function claudeTurnTracked(state: SessionState, proc: object | undefined): boolean {
  return !!proc && claudeTurns.get(state)?.proc === proc;
}
export function claudeTurnEnded(state: SessionState, proc: object | undefined, outcome: string): void {
  const turn = claudeTurns.get(state);
  if (!turn || turn.proc !== proc) return;
  claudeTurns.delete(state);
  turn.gate.ended(outcome);
}
