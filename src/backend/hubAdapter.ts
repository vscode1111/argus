import { createHash } from 'crypto';
import {
  HubUnavailable, HubWriteRefused, WINDOW_MARGIN_MS, type ControlClient, type ControlDecision, type HubAdmissionReply, type HubAdmissionRequest, type HubClient, type HubFact, type HubWriteGate,
} from './hubInterlock';
import type { HubInterlockStore, JournalOwner, JournalRecord, LegacyRecovery, ManagedNode, PilotReservation } from './hubInterlockStore';
import { OWNER_LOST } from './hubInterlockStore';
import { recoverDeadTurns } from './hubDeadTurns';
import type { HubDisposition, HubLookup, HubProjectionApi, ProjectedBinding } from './hubService';

// M2b adapter for a migrated company, S3a scope (design "Controller and proxy compatibility"). It maps the controller's
// messages onto identity records and the Hub's admission, and refuses what only S3b may do. It is a module with
// injected dependencies. With the interlock switch off it is not built.
// Setup and read messages never write native input; only an admitted `sendDetached` reaches `dispatch`.

export const ADAPTER_VERSION = 1;
export const S3B_MESSAGE =
  'S3a pilot is reversible; this action is not. It needs the S3b forward decision.';

/** Messages refused in S3a with a reason naming S3b (queue reads answer empty). */
export const S3B_ONLY_MESSAGES = ['reserveAgentTurn', 'updateAgentScope', 'linkAgents', 'recordCorrection', 'enableReviewSlots',
  'sendWhenIdle', 'requestRelay', 'cancelRelay'] as const;

export class AdapterError extends Error { constructor(readonly code: string, message = code) { super(message); } }
/** The dispatcher proves nothing was written; the intent is revoked and the operation abandoned. */
export class NotWritten extends Error { constructor(readonly code: string) { super(code); } }

export type ReceiptStatus = 'prepared' | 'dispatch-unknown' | 'admitted' | 'terminal' | 'refused';
export interface Receipt { operationId: string; status: ReceiptStatus; turnId?: string; outcome?: string }

export interface PilotTarget { company: string; node: ManagedNode }
export interface DispatchRequest { operationId: string; text: string; mode: string; target: ManagedNode; sessionId: string }
export interface DetachedExecution {
  binding: string;
  stopped: () => boolean;
  validate: (target: ManagedNode) => void;
  isLive?: (turn: string) => boolean;
  revokeWrite?: () => void;
  legacyDigest?: string;
  legacyRevision?: number;
  preserveReceipt?: (receipt: Receipt, digest?: string) => void;
  dispatch: (gate: HubWriteGate, target: ManagedNode) => Promise<void>;
}
export interface AdapterDeps {
  company: string;
  store: HubInterlockStore;
  hub: Pick<HubClient, 'prepareAdmission' | 'admit' | 'report'> & HubLookup & Partial<HubProjectionApi>;
  /** The caller's session from `agentToken`, or undefined when the token names no live session. */
  resolveCaller: (agentToken: unknown) => string | undefined;
  /** The named pilot supervisor of the company, recorded at cutover (design S3a). */
  pilotSupervisor: () => string | undefined;
  /** The native write, called only after authorization and the local intent. Live delivery is not wired in this stage. */
  dispatch: (request: DispatchRequest) => Promise<{ nativeTurn?: string }>;
  stopDecision: (sessionId: string, client: ControlClient) => ControlDecision;
  cancel?: (sessionId: string) => void;
  captureStop?: (sessionId: string) => (() => boolean) | undefined;
  interrupt: (sessionId: string) => void;
  owner: JournalOwner;
  admitTimeoutMs?: number;
  now?: () => number;
  preserveRecovered?: (receipt: Receipt, record: JournalRecord, context: LegacyRecovery) => void;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MODES = ['edit', 'plan', 'full-access'];
const DETACHED_FIELDS = ['type', 'requestId', 'agentToken', 'company', 'goal', 'key', 'operationId', 'sessionId'];
const SEND_FIELDS = ['text', 'expectedStoreId', 'expectedRevision', 'expectedMode', 'observedGrants'];

/** Journal row to the receipt vocabulary the controller already reads. */
export function receiptOf(operationId: string, record: JournalRecord): Receipt {
  const base = { operationId, ...(record.nativeTurn && { turnId: record.nativeTurn }) };
  // A turn cut by the loss of its process may have done part of its work: with a native turn it reads as interrupted,
  // without one the write itself is unproven and stays unknown, never refused.
  if (record.outcome === OWNER_LOST && (record.state === 'terminal' || record.state === 'acknowledged')) {
    return record.nativeTurn ? { ...base, status: 'terminal', outcome: 'interrupted' } : { ...base, status: 'dispatch-unknown' };
  }
  switch (record.state) {
    case 'reserved': return { ...base, status: 'prepared' };
    // An intent exists: the write may have happened, so the outcome stays unknown until a native fact arrives.
    case 'unknown': case 'intent': return { ...base, status: 'dispatch-unknown' };
    case 'admitted': return { ...base, status: record.nativeTurn ? 'admitted' : 'dispatch-unknown' };
    case 'terminal': return record.nativeTurn ? { ...base, status: 'terminal', ...(record.outcome && { outcome: record.outcome }) }
      : { ...base, status: 'dispatch-unknown' };
    case 'abandoned': return { ...base, status: 'refused', outcome: record.outcome ?? 'abandoned' };
    case 'acknowledged': return record.nativeTurn ? { ...base, status: 'terminal', ...(record.outcome && { outcome: record.outcome }) }
      : { ...base, status: 'refused', outcome: record.outcome?.replace(/^refused:/, '') ?? 'abandoned' };
  }
}
interface GraphView { storeId: string; company: string; supers: { key: string; sessionId: string }[];
  scopes: { goal: string; workers: Record<string, Record<string, unknown>> }[]; omitted: { key: string; reason: string }[] }
/** The Hub's disposition for a key it already holds, in the receipt vocabulary. */
export function receiptOfDisposition(operationId: string, disposition: { state: string; nativeTurn?: string; outcome?: string }): Receipt {
  const base = { operationId, ...(disposition.nativeTurn && { turnId: disposition.nativeTurn }) };
  const outcome = disposition.outcome === OWNER_LOST ? 'interrupted' : disposition.outcome;
  switch (disposition.state) {
    case 'admitted': return { ...base, status: disposition.nativeTurn ? 'admitted' : 'dispatch-unknown' };
    case 'terminal': return disposition.nativeTurn ? { ...base, status: 'terminal', ...(outcome && { outcome }) }
      : { ...base, status: 'dispatch-unknown' };
    case 'abandoned': return { ...base, status: 'refused', outcome: disposition.outcome ?? 'abandoned' };
    default: return { ...base, status: 'dispatch-unknown' };
  }
}
export const operationKeyOf = (operationId: string): string => 'op:' + createHash('sha256').update(`detached:${operationId}`).digest('hex').slice(0, 48);
const hash = (...parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export class HubAdapter {
  constructor(private readonly deps: AdapterDeps) {}

  /** Authority ID of the projection: bound to this store and the company's authority generation. */
  authorityId(): string {
    const { generation, mode } = this.deps.store.companyMode(this.deps.company);
    return `hub:${this.deps.store.storeId}:${this.deps.company}:${mode}:${generation}`;
  }

  /** `agentGraph` capability: the existing flags, plus the adapter; `detachedSend: 2` is kept. */
  serverInfo(base: Record<string, unknown>): Record<string, unknown> {
    return { ...base, teamAdapter: ADAPTER_VERSION, detachedSend: 2 };
  }

  /**
   * The graph in the snapshot's own terms: team alias as goal, node key, role, provider, model, effort, mode, focus,
   * thinking, session and workspace. With a Hub `team.projection` available it is the source, so the controller sees
   * what the Hub holds; otherwise the local identity records are. A binding without a stored approved mode, selection
   * or generation is listed under `omitted` and never defaulted to full access.
   */
  async agentGraph(): Promise<GraphView> {
    if (!this.deps.hub.projection) return this.localGraph();
    let projection: Awaited<ReturnType<HubProjectionApi['projection']>>;
    try { projection = await this.withTimeout(this.deps.hub.projection(this.deps.company)); }
    catch { throw new AdapterError('hub_unavailable', 'Hub unavailable: the team graph cannot be read'); }
    const worker = (b: ProjectedBinding) => ({ role: b.node.role, providerId: b.selection.providerId, model: b.selection.model,
      effort: b.selection.effort, mode: b.mode, thinking: b.selection.thinking, workspace: b.node.workspace, sessionId: b.sessionId,
      revision: b.bindingGeneration, ...(b.node.focus && { focus: b.node.focus }), ...(b.node.parent && { parent: b.node.parent }) });
    return { storeId: this.authorityId(), company: projection.company,
      supers: projection.super ? [{ key: projection.super.node.nodeKey, sessionId: projection.super.sessionId }] : [],
      scopes: projection.teams.map(team => ({ goal: team.alias,
        workers: Object.fromEntries(team.bindings.map(b => [b.node.nodeKey, worker(b)])) })),
      omitted: projection.omitted.map(key => ({ key, reason: 'hub_omitted' })) };
  }
  private localGraph(): GraphView {
    const nodes = this.deps.store.companyNodes(this.deps.company);
    const scopes = new Map<string, Record<string, Record<string, unknown>>>();
    const supers: { key: string; sessionId: string }[] = [];
    const omitted: { key: string; reason: string }[] = [];
    for (const { identity, node } of nodes) {
      const selection = identity.selection;
      const reason = !identity.mode ? 'hub_mode_missing' : !selection ? 'hub_selection_missing' : identity.bindingGeneration === undefined ? 'hub_generation_missing' : undefined;
      if (reason) { omitted.push({ key: node.nodeKey, reason }); continue; }
      if (node.role === 'super') { supers.push({ key: node.nodeKey, sessionId: identity.key }); continue; }
      const workers = scopes.get(node.team!) ?? {};
      workers[node.nodeKey] = { role: node.role, providerId: selection!.providerId, model: selection!.model, effort: selection!.effort,
        mode: identity.mode, thinking: selection!.thinking, workspace: node.workspace, sessionId: identity.key,
        revision: identity.bindingGeneration, ...(node.focus && { focus: node.focus }), ...(node.parent && { parent: node.parent }) };
      scopes.set(node.team!, workers);
    }
    return { storeId: this.authorityId(), company: this.deps.company, supers,
      scopes: [...scopes].map(([goal, workers]) => ({ goal, workers })), omitted };
  }

  // --- detached sends -----------------------------------------------------------------
  private checkFields(msg: Record<string, unknown>, lookup: boolean): { operationId: string; sessionId: string } {
    const allowed = lookup ? DETACHED_FIELDS : [...DETACHED_FIELDS, ...SEND_FIELDS];
    const { operationId, sessionId } = msg;
    if (Object.keys(msg).some(k => msg[k] !== undefined && !allowed.includes(k)) || typeof operationId !== 'string' || !OPERATION_ID.test(operationId)
      || typeof sessionId !== 'string' || !/^codex:[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new AdapterError('invalid_detached_request');
    if (msg.company !== this.deps.company) throw new AdapterError('invalid_detached_request');
    return { operationId, sessionId };
  }
  /** The caller must be the named pilot supervisor, managed and current, and the direct parent of the target. */
  private authorize(msg: Record<string, unknown>, sessionId: string): { caller: ManagedNode; target: ManagedNode } {
    const callerKey = this.deps.resolveCaller(msg.agentToken);
    const supervisor = this.deps.pilotSupervisor();
    const caller = callerKey ? this.deps.store.managedNode(callerKey) : undefined;
    if (!caller || !callerKey || callerKey === sessionId || caller.company !== this.deps.company || caller.node.role !== 'super') throw new AdapterError('agent_forbidden');
    if (supervisor !== callerKey) throw new AdapterError('s3a_pilot_supervisor_only', 'In S3a only the named pilot supervisor may send');
    const team = typeof msg.goal === 'string' ? msg.goal : undefined;
    const target = typeof msg.key === 'string' && team ? this.deps.store.findNode(this.deps.company, team, msg.key) : undefined;
    if (!target || target.identity.key !== sessionId || !['work', 'review'].includes(target.node.role)
      || target.identity.selection?.providerId !== 'codex' || target.node.parent !== caller.node.nodeKey) throw new AdapterError('agent_forbidden');
    return { caller, target };
  }

  async sendDetached(msg: Record<string, unknown>, execution?: DetachedExecution): Promise<Receipt> {
    const { operationId, sessionId } = this.checkFields(msg, false);
    const { caller, target } = this.authorize(msg, sessionId);
    const { identity } = target;
    // The approved mode is stored with the binding or the send is refused: no default exists (design M2b `getAgentGraph`).
    if (!identity.mode) throw new AdapterError('hub_mode_missing', 'This binding has no stored approved mode');
    const text = msg.text;
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) throw new AdapterError('invalid_detached_text');
    if (!MODES.includes(String(msg.expectedMode)) || !Array.isArray(msg.observedGrants) || !Number.isSafeInteger(msg.expectedRevision)) {
      throw new AdapterError('detached_binding_changed');
    }
    const digest = hash('send', text, msg.expectedMode, identity.key, identity.bindingGeneration, ...(execution ? [execution.binding] : []));
    const opKey = operationKeyOf(operationId);
    const retrying = this.deps.store.hasTransition(opKey) || this.deps.store.hasProviderEnd(opKey);
    if (retrying) this.retryReceipt(opKey);
    const existing = this.deps.store.journal(opKey);
    // A repeated operation ID returns its own disposition, whatever the binding is now. Only a request that never
    // reached a Hub (a definite non-delivery) may ask again under the same ID.
    if (existing && (retrying || !(existing.state === 'acknowledged' && existing.outcome === 'refused:hub_unavailable'))) {
      const receipt = this.repeat(operationId, existing, digest);
      if (this.deps.store.hasTransition(opKey) || this.deps.store.hasProviderEnd(opKey)) return { operationId, status: 'dispatch-unknown' };
      return this.deps.store.existingDisposition(opKey) ? this.preserve(opKey, operationId, execution?.preserveReceipt) : receipt;
    }
    const authority = this.deps.store.companyMode(this.deps.company);
    if (authority.mode !== 'hub') throw new AdapterError('hub_company_frozen');
    if ((!execution && (msg.expectedStoreId !== this.authorityId() || msg.expectedRevision !== identity.bindingGeneration)) || msg.expectedMode !== identity.mode) {
      throw new AdapterError('detached_binding_changed');
    }
    execution?.validate(target);
    // Both Stop signals must cover reconciliation as well as the admission RPC.
    const generation = this.deps.store.cancellation(sessionId);
    const stopped = execution?.stopped ?? this.deps.captureStop?.(sessionId);
    await HubAdapter.reconcile(this.deps.store, this.deps.hub, this.deps.company, this.deps.admitTimeoutMs, opKey, sessionId, this.deps.preserveRecovered);
    return this.run(operationId, opKey, digest, text, target, caller, authority.generation, generation, stopped, execution);
  }
  static async reconcile(store: HubInterlockStore, hub: AdapterDeps['hub'], company: string, timeout?: number, exclude?: string,
    target?: string, preserve?: AdapterDeps['preserveRecovered']): Promise<void> {
    const mirror = (opKey: string) => {
      if (!preserve) return;
      store.confirmLegacyFence(opKey, (disposition, record, context) => {
        if (!context) return false;
        preserve(receiptOfDisposition(context.operationId, disposition), record, context);
        return true;
      });
    };
    store.retryTransitions();
    const running = await recoverDeadTurns(store, company);
    for (const record of store.unsettled(company)) {
      const { opKey } = record;
      const repair = record.state === 'acknowledged' && record.outcome === OWNER_LOST;
      if (opKey === exclude) continue;
      if (store.providerEndPending(opKey) || store.hasTransition(opKey)) throw new AdapterError('hub_dispatch_pending');
      if (record.state === 'admitted' && store.isSupervised(opKey)) {
        if (record.identityKey === target) throw new AdapterError('hub_dispatch_pending');
        continue;
      }
      let existing = store.existingDisposition(opKey);
      if (existing?.state === 'terminal') { mirror(opKey); continue; }
      if (record.state === 'reserved' && !existing) throw new AdapterError('hub_dispatch_pending');
      let disposition: HubDisposition;
      // The connect runs under the client's own deadline; only the lookup spends this budget. Either failure fails closed,
      // and so does a reply that settles after the budget while the loop held the timer back (as admission checks).
      try {
        const send = hub.prepareLookup ? await hub.prepareLookup(opKey, company) : () => hub.lookup(opKey, company);
        const sentAt = performance.now();
        disposition = await withTimeout(send, timeout);
        if (performance.now() - sentAt >= (timeout ?? 1500)) throw Error('hub_lookup_late');
      } catch { if (repair) continue; throw new AdapterError('hub_unavailable'); }
      if (store.hasProviderEnd(opKey) || store.hasTransition(opKey)) throw new AdapterError('hub_dispatch_pending');
      if (repair) {
        const context = store.legacyRecovery(opKey), { state, nativeTurn, outcome } = disposition;
        if (disposition.operationKey === opKey && state === 'terminal' && nativeTurn && outcome && (!record.nativeTurn || record.nativeTurn === nativeTurn)
          && preserve && context && operationKeyOf(context.operationId) === opKey) try {
          preserve(receiptOfDisposition(context.operationId, disposition), record, context);
          store.acknowledge(opKey, { nativeTurn, outcome });
        } catch { /* Keep the legacy fence when settlement cannot be verified. */ }
        continue;
      }
      if (disposition.operationKey !== opKey) throw new AdapterError('hub_dispatch_pending');
      const { state, nativeTurn, outcome, version } = disposition;
      existing = store.existingDisposition(opKey) ?? existing;
      if (existing?.state === 'terminal') { mirror(opKey); continue; }
      if (existing) {
        if (state !== 'terminal' && state !== 'abandoned') throw new AdapterError('hub_dispatch_pending');
        if (existing.nativeTurn && nativeTurn !== existing.nativeTurn) throw new AdapterError('hub_dispatch_pending');
        store.recordExistingDisposition(opKey, { state, nativeTurn, outcome, version });
        mirror(opKey);
        continue;
      }
      let current = store.journal(opKey);
      if (current?.state === 'unknown' && state === 'terminal' && nativeTurn && outcome) {
        store.recordExistingDisposition(opKey, { state, nativeTurn, outcome, version });
        mirror(opKey);
        continue;
      }
      if (current?.state === 'unknown' && ['unknown-key', 'refused', 'authorized', 'abandoned'].includes(state)) {
        current = store.markAbandoned(opKey, 'hub_abandoned_after_lookup');
      }
      if (current?.state === 'intent' || current?.state === 'admitted') {
        if (state !== 'terminal' || !nativeTurn || !outcome || current.nativeTurn && current.nativeTurn !== nativeTurn) {
          throw Object.assign(new AdapterError('hub_dispatch_pending'), {
            previousTurn: (turn => turn && { ...turn, session: record.identityKey })(running.find(turn => turn.opKey === opKey)) });
        }
        current = store.markTerminal(opKey, outcome, nativeTurn);
      }
      if (current?.state === 'abandoned' || current?.state === 'terminal') {
        // A row finished locally as owner_lost may meet a Hub that already holds the real terminal fact for that turn.
        const lostAgreed = current.state === 'terminal' && current.outcome === OWNER_LOST && state === 'terminal'
          && (!nativeTurn || !!outcome) && (!current.nativeTurn || current.nativeTurn === nativeTurn);
        const context = current.outcome === OWNER_LOST ? store.legacyRecovery(opKey) : undefined;
        const claudeOutcome = !context && !nativeTurn && !current.nativeTurn && current.identityKey.startsWith('claude:');
        let recovered = lostAgreed && outcome && (nativeTurn || claudeOutcome) ? { nativeTurn, outcome } : undefined;
        if (state === 'terminal' && !lostAgreed
          && (current.state !== 'terminal' || current.nativeTurn !== nativeTurn || current.outcome !== outcome)) {
          throw new AdapterError('hub_dispatch_pending');
        }
        if (current.state === 'terminal' && state === 'admitted' && nativeTurn && current.nativeTurn !== nativeTurn) {
          throw new AdapterError('hub_dispatch_pending');
        }
        if (state !== current.state && !(current.state === 'abandoned' && ['unknown-key', 'refused'].includes(state))) {
          try { await withTimeout(hub.report({ operationKey: opKey, company, state: current.state, version: current.version,
            nativeTurn: current.nativeTurn, outcome: current.outcome }), timeout); }
          catch { throw new AdapterError('hub_dispatch_pending'); }
        }
        // The detached ledger keeps the lost send open and fences its worker; a proven native turn settles it too.
        // Without a native turn the write is unproven and the fence stays (receipt dispatch-unknown).
        if (context) {
          const settled = recovered ? receiptOfDisposition(context.operationId, { state, ...recovered })
            : receiptOf(context.operationId, current);
          if (settled.status === 'terminal') {
            if (!preserve) throw new AdapterError('hub_dispatch_pending');
            try { preserve(settled, current, context); } catch { throw new AdapterError('hub_dispatch_pending'); }
            recovered ??= { nativeTurn: settled.turnId!, outcome: OWNER_LOST };
          }
        }
        try { store.acknowledge(opKey, recovered); } catch (error) { if (store.journal(opKey)?.state !== 'acknowledged') throw error; }
      } else if (current?.state !== 'acknowledged') {
        throw new AdapterError('hub_dispatch_pending');
      }
    }
  }
  private repeat(operationId: string, record: JournalRecord, digest: string): Receipt {
    if (record.digest !== digest) throw new AdapterError('hub_idempotency_conflict', 'This operation ID was used for different input');
    const existing = this.deps.store.existingDisposition(record.opKey);
    if (existing) return receiptOfDisposition(operationId, existing);
    return receiptOf(operationId, record);
  }
  private preserve(opKey: string, operationId: string, save?: DetachedExecution['preserveReceipt']): Receipt {
    const { store, preserveRecovered } = this.deps;
    if (!save && !preserveRecovered) return receiptOfDisposition(operationId, store.existingDisposition(opKey)!);
    const digest = save ? store.legacyDigest(opKey) : undefined;
    const disposition = store.confirmLegacyFence(opKey, (current, record, context) => {
      const receipt = receiptOfDisposition(operationId, current);
      if (save) save(receipt, digest);
      else if (context) preserveRecovered!(receipt, record, context);
      else return false;
      return true;
    });
    return receiptOfDisposition(operationId, disposition);
  }
  private async run(operationId: string, opKey: string, digest: string, text: string, target: ManagedNode, caller: ManagedNode,
    authorityGeneration: number, generation: number, stopped: (() => boolean) | undefined, execution?: DetachedExecution): Promise<Receipt> {
    const { store, hub } = this.deps;
    const { identity } = target;
    const authority: PilotReservation = { company: this.deps.company, generation: authorityGeneration, identity, caller: caller.identity, cancellation: generation };
    let reservation: ReturnType<HubInterlockStore['reserve']>;
    try {
      reservation = store.reserve(opKey, identity.key, digest, this.deps.owner, execution?.legacyDigest, authority,
        execution?.legacyRevision === undefined ? undefined : { operationId, binding: execution.binding, revision: execution.legacyRevision });
    }
    catch (error) {
      const code = (error as Error).message;
      if (['hub_identity_changed', 'hub_company_frozen', 'hub_cancelled'].includes(code)) return { operationId, status: 'refused', outcome: code };
      throw new AdapterError(code === 'hub_journal_pressure' ? code : 'hub_identity_unavailable');
    }
    // An overlapping repeat answers like the sequential one: its own disposition and the receipt writer's own refusal.
    if (!reservation.created) {
      const receipt = this.repeat(operationId, reservation.record, digest);
      return store.existingDisposition(opKey) ? this.preserve(opKey, operationId, execution?.preserveReceipt) : receipt;
    }
    let reply: HubAdmissionReply | undefined;
    const now = this.deps.now ?? (() => performance.now());
    const request: HubAdmissionRequest = { operationKey: opKey, digest, identityKey: identity.key, company: this.deps.company,
      bindingGeneration: identity.bindingGeneration, principal: 'agent', kind: 'start', callerKey: caller.identity.key, expectedMode: identity.mode };
    let sentAt: number | undefined;
    // A failed state write keeps retrying in the background; the caller only learns that the outcome is unknown.
    const settle = (write: () => JournalRecord | undefined, written?: (row: JournalRecord | undefined) => void): Receipt => {
      const row = store.persistTransition(opKey, write, written);
      return row ? receiptOf(operationId, row) : { operationId, status: 'dispatch-unknown' };
    };
    try {
      const send = hub.prepareAdmission ? await hub.prepareAdmission(request) : () => hub.admit(request);
      sentAt = now();
      reply = await this.withTimeout(send);
    } catch (error) {
      // Never reached the Hub: a definite non-delivery. Anything else may have committed there: unknown, nothing is written.
      return settle(sentAt === undefined || error instanceof HubUnavailable
        ? () => store.markRefused(opKey, 'hub_unavailable') : () => store.markUnknown(opKey));
    }
    if (now() - sentAt >= (this.deps.admitTimeoutMs ?? 1500)) return settle(() => store.markUnknown(opKey));
    if (reply.result === 'refused') { const { code } = reply; return settle(() => store.markRefused(opKey, code)); }
    if (reply.result === 'existing') {
      if (reply.operationKey !== opKey) return settle(() => store.markUnknown(opKey));
      const { state, version, nativeTurn, outcome } = reply;
      if (store.persistTransition(opKey, () => {
        store.recordExistingDisposition(opKey, { state, version, nativeTurn, outcome });
        return true;
      })) try { return this.preserve(opKey, operationId, execution?.preserveReceipt); }
      catch (error) { if (error instanceof AdapterError) throw error; }
      return { operationId, status: 'dispatch-unknown' };
    }
    const abandoned = (row?: JournalRecord) => {
      if (row?.state === 'abandoned') this.fact({ operationKey: opKey, state: 'abandoned' }, row.version);
    };
    if (reply.operationKey !== opKey) return settle(() => store.markUnknown(opKey));
    if (reply.bindingGeneration !== identity.bindingGeneration) return settle(() => store.markAbandoned(opKey, 'hub_binding_changed'), abandoned);
    const deadline = sentAt + reply.windowMs - WINDOW_MARGIN_MS;
    if (!Number.isFinite(deadline) || now() >= deadline) return settle(() => store.markAbandoned(opKey, 'hub_window_passed'), abandoned);
    let claimed = false;
    let revocation: Receipt | undefined;
    let unclaimedCode = 'hub_not_written';
    const refuse = (code: string): never => {
      unclaimedCode = code;
      throw new HubWriteRefused(code, code === 'hub_cancelled');
    };
    const revoke = (code: string) => {
      try { execution?.revokeWrite?.(); }
      finally {
        claimed = false;
        revocation = settle(() => store.revokeUnwrittenIntent(opKey, code), abandoned);
      }
    };
    const gate: HubWriteGate = {
      kind: 'start', operationKey: opKey,
      check: kind => {
        if (kind !== 'start') refuse('hub_kind_changed');
        if (stopped?.() || store.cancellation(identity.key) !== generation) refuse('hub_cancelled');
        if (now() >= deadline) refuse('hub_window_passed');
      },
      commit: (kind, consume, prepared) => {
        gate.check(kind);
        if (execution) {
          const actual = prepared?.selection, approved = identity.selection;
          const currentCaller = store.managedNode(caller.identity.key);
          if (currentCaller?.identity.version !== caller.identity.version) refuse('hub_identity_changed');
          // Codex turn/start carries model and effort. Its selection's thinking flag is not a native argument.
          if (!actual || !approved || actual.providerId !== approved.providerId || actual.model !== approved.model
            || actual.effort !== approved.effort) refuse('hub_selection_changed');
        }
        const claim = store.claimIntent(opKey, (current, cancellation, others, authority) =>
          authority?.mode !== 'hub' || authority.generation !== authorityGeneration ? 'hub_company_frozen'
            : current?.state !== 'managed' || current.version !== identity.version || current.bindingGeneration !== identity.bindingGeneration ? 'hub_identity_changed'
            : current.mode !== identity.mode ? 'hub_mode_changed' : cancellation !== generation || stopped?.() ? 'hub_cancelled'
            : now() >= deadline ? 'hub_window_passed' : others ? 'hub_dispatch_pending' : undefined,
        execution ? caller.identity : undefined);
        if (!claim.won) throw new HubWriteRefused(unclaimedCode = claim.code, claim.code === 'hub_cancelled');
        try {
          consume?.();
          if (now() >= deadline) refuse('hub_window_passed');
        }
        catch (error) {
          revoke(error instanceof HubWriteRefused ? error.code : (error as Error).message);
          throw error;
        }
        claimed = true;
      },
      beforeNativeWrite: () => {
        let code: string | undefined;
        try { code = store.pilotWriteRefusal(authority); } catch { code = 'hub_identity_unavailable'; }
        code ??= stopped?.() ? 'hub_cancelled' : now() >= deadline ? 'hub_window_passed' : undefined;
        if (!code) return;
        revoke(code);
        refuse(code);
      },
      observeProviderEnd: (proc, proven) => store.observeProviderEnd(opKey, proc, proven),
      admitted: nativeTurn => {
        if (!claimed) return;
        // Never thrown into the provider's result handler: a failed write retries, and the intent keeps the fence closed.
        store.retainNativeTurn(opKey, nativeTurn);
        try {
          store.persistTransition(opKey, () => store.markAdmitted(opKey, nativeTurn), row => {
            if (nativeTurn && execution?.isLive) store.supervise(opKey, () => execution.isLive!(nativeTurn));
            this.fact({ operationKey: opKey, state: 'admitted', nativeTurn }, row.version);
          }, true);
        } catch { /* the row moved on (a received end won): nothing left to admit */ }
      },
      ended: (outcome, nativeTurn, persisted) => {
        if (!claimed) return;
        store.recordProviderResult(opKey, outcome, nativeTurn, row => {
          persisted?.();
          this.fact({ operationKey: opKey, state: 'terminal', nativeTurn, outcome }, row.version);
        });
      },
      close: () => {},
    };
    try {
      if (execution) await execution.dispatch(gate, target);
      else {
        gate.commit('start');
        gate.beforeNativeWrite?.();
        const written = await this.deps.dispatch({ operationId, text, mode: identity.mode!, target, sessionId: identity.key });
        gate.admitted(written.nativeTurn);
      }
    } catch (error) {
      // Only a proven non-write abandons; any other failure keeps the intent and the outcome unknown.
      if (!claimed && error instanceof AdapterError) unclaimedCode = error.code;
      if (claimed && error instanceof NotWritten) revoke(error.code);
    }
    if (revocation) return revocation;
    if (!claimed) return settle(() => {
      const row = store.journal(opKey);
      if (row?.state !== 'reserved') return row;
      const code = stopped?.() || store.cancellation(identity.key) !== generation ? 'hub_cancelled' : unclaimedCode;
      return store.markAbandoned(opKey, code);
    }, abandoned);
    try { return receiptOf(operationId, store.journal(opKey)!); }
    catch { return { operationId, status: 'dispatch-unknown' }; }
  }
  private fact(fact: Omit<HubFact, 'version'>, version: number): void {
    // Fire and forget: a lost fact is reconciled by lookup when the Hub is reached again.
    void this.deps.hub.report({ company: this.deps.company, ...fact, version }).then(() => {
      if (fact.state !== 'admitted') this.deps.store.acknowledge(fact.operationKey);
    }).catch(() => { /* reconciled later */ });
  }
  private retryReceipt(opKey: string): boolean {
    const { store } = this.deps;
    if (store.providerEndPending(opKey)) return true;
    store.retryTransitions(opKey);
    return store.hasTransition(opKey);
  }
  private withTimeout<T>(work: Promise<T> | (() => Promise<T>)): Promise<T> {
    return withTimeout(work, this.deps.admitTimeoutMs);
  }

  /**
   * Receipt lookup, also after a lost reply. A local `unknown` row is resolved against the Hub: the Hub never
   * committed or authorized a key that has no local intent, so the key is abandoned, once. A Hub that cannot be
   * reached leaves the row unknown.
   */
  async getDetachedReceipt(msg: Record<string, unknown>, preserve?: DetachedExecution['preserveReceipt'],
    read?: import('./detachedReceipt').DetachedReceipts['lookup']): Promise<Receipt> {
    const { operationId, sessionId } = this.checkFields(msg, true);
    this.authorize(msg, sessionId);
    const opKey = operationKeyOf(operationId);
    let record = this.deps.store.journal(opKey);
    if (!record || record.identityKey !== sessionId) throw new AdapterError('unknown_operation');
    if (this.deps.store.hasTransition(opKey) || this.deps.store.hasProviderEnd(opKey)) {
      if (this.retryReceipt(opKey)) return { operationId, status: 'dispatch-unknown' };
      record = this.deps.store.journal(opKey) ?? record;
    }
    const existing = this.deps.store.existingDisposition(opKey);
    if (existing) {
      if (existing.state !== 'terminal' && existing.state !== 'abandoned') try {
        const disposition = await this.withTimeout(this.deps.hub.lookup(opKey, this.deps.company));
        if (disposition.operationKey === opKey && (disposition.state === 'terminal' || disposition.state === 'abandoned')
          && (!existing.nativeTurn || disposition.nativeTurn === existing.nativeTurn)
          && (disposition.version ?? 0) >= (existing.version ?? 0)) this.deps.store.recordExistingDisposition(opKey, disposition);
      } catch { /* Keep the last proof when a lookup cannot advance it. */ }
      return this.preserve(opKey, operationId, preserve);
    }
    if (record.state === 'terminal') {
      let receipt = receiptOf(operationId, record);
      const context = this.deps.store.legacyRecovery(opKey);
      if (record.outcome === OWNER_LOST && context) try {
        const saved = read?.(context.operationId, context.binding, context.digest);
        if (saved?.operationId === operationId && saved.sessionId === sessionId && saved.status === 'terminal'
          && saved.turnId && saved.outcome && (!record.nativeTurn || record.nativeTurn === saved.turnId))
          receipt = { operationId, status: 'terminal', turnId: saved.turnId, outcome: saved.outcome };
      } catch { /* The journal receipt remains when the ledger cannot be read. */ }
      try {
        const remote = await this.withTimeout(this.deps.hub.lookup(opKey, this.deps.company));
        if (remote.operationKey !== opKey || remote.state !== 'terminal') return receipt;
        const recovered = record.outcome === OWNER_LOST && remote.nativeTurn && remote.outcome
          && (!record.nativeTurn || remote.nativeTurn === record.nativeTurn)
          ? { nativeTurn: remote.nativeTurn, outcome: remote.outcome } : undefined;
        if (!recovered && (record.outcome === OWNER_LOST || remote.nativeTurn !== record.nativeTurn
          || remote.outcome !== record.outcome || (remote.version ?? 0) < record.version)) return receipt;
        if (context) {
          const settled = receiptOfDisposition(operationId, remote);
          if (!preserve || settled.status !== 'terminal') return receipt;
          preserve(settled, context.digest);
          receipt = settled;
        } else if (recovered) return receipt;
        this.deps.store.acknowledge(opKey, recovered);
      } catch { /* Release stays fenced unless another caller has already settled it. */ }
      return receipt;
    }
    if (record.state !== 'unknown') return receiptOf(operationId, record);
    let disposition: HubDisposition;
    try { disposition = await this.withTimeout(this.deps.hub.lookup(opKey, this.deps.company)); } catch { return receiptOf(operationId, record); }
    const latestDisposition = this.deps.store.existingDisposition(opKey);
    if (latestDisposition && (latestDisposition.state === 'terminal' || latestDisposition.state === 'abandoned'
      || (latestDisposition.version ?? 0) > (disposition.version ?? 0))) {
      return this.preserve(opKey, operationId, preserve);
    }
    if (disposition.operationKey !== opKey) return receiptOf(operationId, record);
    if (disposition.state === 'admitted' || disposition.state === 'terminal') {
      this.deps.store.recordExistingDisposition(opKey, disposition);
      return this.preserve(opKey, operationId, preserve);
    }
    if (['unknown-key', 'refused', 'authorized', 'abandoned'].includes(disposition.state)) {
      // No intent exists locally for an `unknown` row, so a write is impossible: this is proven non-dispatch.
      try {
        const settled = this.deps.store.markAbandoned(opKey, `hub_${disposition.state}`);
        this.fact({ operationKey: opKey, state: 'abandoned' }, settled.version);
        return receiptOf(operationId, settled);
      } catch (error) {
        if (this.deps.store.existingDisposition(opKey)) return this.preserve(opKey, operationId, preserve);
        const latest = this.deps.store.journal(opKey);
        if (latest?.state === 'abandoned' || latest?.state === 'acknowledged') return receiptOf(operationId, latest);
        throw error;
      }
    }
    return receiptOf(operationId, record);
  }

  // --- stop and the rest ---------------------------------------------------------------
  /** Local only: the owner's UI host always, or a holder with a valid grant. No reservation and no Hub call. */
  stop(msg: Record<string, unknown>, client: ControlClient): { type: 'sessionStopAccepted'; requestId?: unknown; sessionId: string } {
    const sessionId = msg.expectedSessionId;
    if (typeof sessionId !== 'string') throw new AdapterError('invalid_stop_request');
    const decision = this.deps.stopDecision(sessionId, client);
    if (!decision.allowed) throw new AdapterError(decision.code);
    if (this.deps.cancel) this.deps.cancel(sessionId);
    else this.deps.store.advanceCancellation(sessionId);
    this.deps.interrupt(sessionId);
    return { type: 'sessionStopAccepted', requestId: msg.requestId, sessionId };
  }

  /**
   * One entry for the live path to use later. `handled: false` means the message belongs to the local runtime and
   * this adapter has no row for it. A `reserveAgentTurn` from respond (no `fresh` field) is a local check.
   */
  async handle(msg: Record<string, unknown>, client: ControlClient, baseInfo: Record<string, unknown> = {}):
    Promise<{ handled: false } | { handled: true; reply: unknown } | { handled: true; error: { code: string; message: string } }> {
    const type = String(msg.type);
    try {
      switch (type) {
        case 'getServerInfo': return { handled: true, reply: { agentGraph: this.serverInfo(baseInfo) } };
        case 'getAgentGraph': return { handled: true, reply: await this.agentGraph() };
        case 'sendDetached': return { handled: true, reply: await this.sendDetached(msg) };
        case 'getDetachedReceipt': return { handled: true, reply: await this.getDetachedReceipt(msg) };
        case 'stop': return { handled: true, reply: this.stop(msg, client) };
        case 'reserveAgentTurn':
          // Only the respond variant is a local check; run and send always carry `fresh`.
          if (msg.fresh === undefined) return { handled: false };
          return this.refuse(type);
        case 'getIdleQueue': return { handled: true, reply: { queue: [] } };
        case 'listArchivedAgentScopes': case 'filterLegacyAgentGoals':
          return { handled: true, reply: { archived: [], goals: [], pointer: 'This company is managed by Hub teams.' } };
        case 'registerAgentSuper':
          return { handled: true, error: { code: 'hub_super_registered_before_cutover', message: 'The root is registered before the freeze; it cannot be registered after cutover' } };
        default:
          return (S3B_ONLY_MESSAGES as readonly string[]).includes(type) ? this.refuse(type) : { handled: false };
      }
    } catch (error) {
      if (error instanceof AdapterError) return { handled: true, error: { code: error.code, message: error.message } };
      throw error;
    }
  }
  private refuse(type: string) { return { handled: true as const, error: { code: 'hub_s3b_only', message: `${S3B_MESSAGE} (${type})` } }; }
}

function withTimeout<T>(work: Promise<T> | (() => Promise<T>), ms = 1500): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(Error('hub_admission_timeout')), ms);
    const promise = typeof work === 'function' ? work() : work;
    promise.then(resolve, reject);
  }).finally(() => clearTimeout(timer));
}
