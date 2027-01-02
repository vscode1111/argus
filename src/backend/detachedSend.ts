import { detachedReceipts } from './detachedOwner';
import { duringGraphAdmission, graphDraining } from './graphDrain';
import { onAgentGraphChange, onNativeTerminal } from './agentGraphLive';
import type { DetachedReceipts, IdleRow } from './detachedReceipt';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentGraph } from './agentGraph';
import { name } from './agentGraphValidation';
import { scheduledRetry } from './agentDelivery';
import { acquireSessionEntry, findAgentState, listAgentStates } from './channel';
import { hasPendingWorkspaceInput } from './agentPendingInputs';
import { withAutomaticMarker } from './automaticMarker';
import { runtime, restoreSelection } from './providers/registry';
import { sameWorkspace } from './providers/store';
import { captureHubStop, hubInterlock, hubInterlockActive, hubInterlockEnabled, hubPilotService, HubUnavailable, HubWriteRefused } from './hubInterlock';
import type { OrdinaryDelegation } from './hubInterlock';
import type { Receipt } from './hubAdapter';
import type { JournalOwner, JournalRecord, LegacyRecovery, ManagedNode } from './hubInterlockStore';
import { CodexSession } from './providers/codex';
import { hubShadowEnabled } from './hubShadowSwitch';
import type { SessionState } from './sessionState';

const hash = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

function resolveAuthority(store: AgentGraph, company: string, goal: string, key: string, sessionId: string, owner: string, caller?: SessionState, pilot = false) {
  return store.identitySnapshot((graph, archived, companySuperSessions) => {
    const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
    const binding = scope?.data?.workers[key];
    const child = graph.nodes.find(n => n.id === sessionId);
    const parent = graph.nodes.find(n => n.id === owner);
    const edge = graph.edges.find(e => e.from === owner && e.to === sessionId && e.kind !== 'peer');
    if (!scope || !binding || binding.sessionId !== sessionId || binding.providerId !== 'codex'
      || !child || child.company !== company || child.goal !== goal || child.providerId !== 'codex'
      || child.role !== binding.role || !['work','review'].includes(child.role) || !sameWorkspace(child.workspace, binding.workspace)
      || !parent || parent.company !== company || pilot && companySuperSessions.get(company) !== owner
      || caller && (parent.providerId !== caller.selection.providerId || !sameWorkspace(parent.workspace, caller.workspaceDir))
      || archived.has(owner) || archived.has(sessionId as string)
      || !edge?.grantId) throw Error('agent_forbidden');
    return { binding, stop: child.stopGeneration ?? 0, stopped: child.userStopped === true, storeId: graph.storeId, grant: edge.grantId, revision: scope.revision,
      identity: hash([graph.storeId, company, goal, key, owner, parent.createdAt, sessionId, child.createdAt, child.role, child.workspace, edge.kind, edge.grantId]) };
  }, pilot);
}

type Authority = ReturnType<typeof resolveAuthority>;
export function idleQueueStatus(store: AgentGraph, message: Record<string, unknown>) {
  const caller = findAgentState(message.agentToken);
  if (!caller?.sessionId) throw Error('agent_forbidden');
  const company = name(message.company);
  const goal = message.goal === undefined ? '' : name(message.goal);
  const key = message.key === undefined ? '' : name(message.key);
  const receipts = detachedReceipts(store.file);
  if (!receipts?.idleEnabled) throw Error('idle_queue_unavailable');
  return receipts.idleSummary(caller.sessionId, company, goal, key).flatMap(row => {
    try {
      const current = resolveAuthority(store, row.company, row.goal, row.key, row.session, row.owner, caller);
      if (current.identity !== row.binding || current.revision !== row.revision || current.stop !== row.stop || current.stopped) return [];
      // An ordinary row is listed only while a fresh read proves what it stored (read only; the drain cancels it).
      if (row.route === 'ordinary' && typeof rowRoute(row, { down: false }) !== 'object') return [];
      return [{ operationId: row.operation, sessionId: row.session, goal: row.goal, key: row.key,
        status: 'queued' as const, expiresAt: row.expires }];
    } catch (error) {
      if (error instanceof Error && error.message === 'agent_forbidden') return [];
      throw error;
    }
  });
}

type Init = (s: SessionState) => void;
type Reserved = (id: string) => boolean;

/**
 * With the shadow switch off this is the original function, returned as is. With it on, a scub111g `sendDetached` or
 * receipt lookup is also reported to the Hub as evidence, after its result is known, without waiting for the Hub and
 * without being able to change the result (see hubShadow.ts).
 */
export function detachedCommand(store: AgentGraph, msg: Record<string, unknown>, init: (s: SessionState) => void,
  reserved: (id: string) => boolean) {
  // SP-S7.3: while the interlock is active the policy follows the company the target is stored under; the company the request
  // asserts is only checked against it. A target that is not stored keeps the asserted company, and its claim fails closed.
  const stored = hubInterlockActive() ? storedCompany(store, msg.sessionId) : undefined;
  // Either mismatch is refused before a policy is chosen.
  if (stored !== undefined && msg.company !== stored) return Promise.reject(Error('agent_forbidden'));
  if ((stored ?? msg.company) === PILOT && hubInterlockActive()) {
    try {
      if (hubInterlock().store.companyMode('scub111g').mode !== 'legacy') {
        // SP-S7.3: chosen from the stored target and the authenticated caller; a failed read refuses, it never falls through.
        const route = ordinaryRoute(store, msg);
        return route ? detachedCommandOriginal(store, msg, init, reserved, undefined, route) : pilotDetached(store, msg, init, reserved);
      }
    } catch { return Promise.reject(Error('hub_identity_unavailable')); }
  }
  if (!hubShadowEnabled() || msg.company !== 'scub111g'
    || (msg.type !== 'sendDetached' && msg.type !== 'getDetachedReceipt' && msg.type !== 'sendWhenIdle')) {
    return detachedCommandOriginal(store, msg, init, reserved);
  }
  return shadowedDetached(store, msg, init, reserved);
}
let pilotOwner: JournalOwner | undefined;

const PILOT = 'scub111g';
const storedCompany = (graph: AgentGraph, sessionId: unknown): string | undefined =>
  typeof sessionId === 'string' ? graph.identitySnapshot(stored => stored.nodes.find(node => node.id === sessionId)?.company) : undefined;
/** How a detached command in the pilot company runs locally: under a captured ordinary proof, or as a replay of a stored local operation. */
interface Route { delegation?: OrdinaryDelegation; replay?: true }
const pilotSlotHolder = (graph: AgentGraph, owner: string) => graph.identitySnapshot((_graph, _archived, supers) => supers.get(PILOT) === owner);
/** A captured proof with the read that repeats it. */
interface Ordinary { delegation: OrdinaryDelegation; check(): void }
const ordinaryOf = (graph: AgentGraph, delegation: OrdinaryDelegation): Ordinary => ({ delegation, check: () => assertOrdinary(graph, delegation) });
/** The captured proof, read again. A refusal keeps its code; an unreadable store is `hub_identity_unavailable`. */
function assertOrdinary(graph: AgentGraph, delegation: OrdinaryDelegation): void {
  try { delegation.check(); } catch (error) { throw Error(error instanceof HubWriteRefused ? error.code : 'hub_identity_unavailable'); }
  if (pilotSlotHolder(graph, delegation.owner)) throw Error('hub_identity_changed');
}
/**
 * SP-S7.3: the route of a detached command while the pilot company is not in legacy mode. It comes from the stored target and
 * the authenticated caller, never from the goal or key the request names (those are checked against the stored assignment
 * afterwards and fail closed). An operation the Hub journal or a Hub receipt already knows stays on the pilot route, whatever
 * the target is now. Otherwise the route is local for a delegation proved ordinary, or for a replay or lookup of an operation
 * this ledger stores as its own local receipt: that writes nothing and needs no proof. Unreadable evidence throws.
 */
function ordinaryRoute(graph: AgentGraph, msg: Record<string, unknown>): Route | undefined {
  if (msg.type !== 'sendDetached' && msg.type !== 'getDetachedReceipt' && msg.type !== 'sendWhenIdle') return;
  const { sessionId, operationId } = msg;
  const owner = findAgentState(msg.agentToken)?.sessionId;
  if (typeof sessionId !== 'string' || typeof operationId !== 'string' || !owner || owner === sessionId) return;
  const interlock = hubInterlock();
  // A queue request for a target the pilot positively manages is refused by the pilot route before the receipt ledger is opened.
  // A target that is only not proved ordinary (frozen, for one) still lets an exact replay of a stored local request through.
  if (msg.type === 'sendWhenIdle' && (pilotSlotHolder(graph, owner) || interlock.pilotManaged(sessionId))) return;
  const receipts = detachedReceipts(graph.file);
  if (!receipts) return;
  const { operationKeyOf } = require('./hubAdapter') as typeof import('./hubAdapter');
  if (interlock.store.journal(operationKeyOf(operationId))) return;
  const stored = receipts.provenance(operationId);
  if (stored?.hub) return;
  const delegation = pilotSlotHolder(graph, owner) ? undefined : interlock.ordinaryDelegation(owner, sessionId);
  if (delegation) return { delegation };
  if (stored?.session === sessionId) return { replay: true };
}

export function preserveRecoveredReceipt(graph: AgentGraph, receipt: Receipt, record: JournalRecord, context: LegacyRecovery): void {
  const receipts = detachedReceipts(graph.file);
  if (!receipts) throw Error('detached_owner_unavailable');
  receipts.preserveHubReceipt(receipt, record.identityKey, context.binding, context.revision, context.digest, record.state === 'acknowledged');
}

/**
 * The pilot's detached receipt writer, rechecking the caller's graph authority before the ledger write. Lost authority
 * and a ledger row held by another send are refusals and keep their code on every path; any other failure stays
 * untyped, so a first answer stays `dispatch-unknown`.
 */
export function pilotReceiptWriter(authority: () => { identity: string }, selected: { identity: string; revision: number },
  receipts: Pick<DetachedReceipts, 'preserveHubReceipt'>, sessionId: string): (receipt: Receipt, digest?: string) => void {
  const { AdapterError } = require('./hubAdapter') as typeof import('./hubAdapter');
  const refusal = (error: unknown, code: string): never => {
    if (error instanceof Error && !(error instanceof AdapterError) && error.message === code) throw new AdapterError(code);
    throw error;
  };
  return (receipt, digest) => {
    let latest: { identity: string };
    try { latest = authority(); } catch (error) { return refusal(error, 'agent_forbidden'); }
    if (latest.identity !== selected.identity) throw new AdapterError('detached_binding_changed');
    try { receipts.preserveHubReceipt(receipt, sessionId, selected.identity, selected.revision, digest); }
    catch (error) { refusal(error, 'receipt_hub_conflict'); }
  };
}

async function pilotDetached(graph: AgentGraph, msg: Record<string, unknown>, init: Init, reserved: Reserved) {
  const { AdapterError, HubAdapter } = require('./hubAdapter') as typeof import('./hubAdapter');
  if (msg.type === 'sendWhenIdle') throw new AdapterError('hub_s3b_only');
  const receipts = detachedReceipts(graph.file);
  if (!receipts) throw Error('detached_owner_unavailable');
  const { goal, key } = msg;
  const company = 'scub111g';
  const sessionId = msg.sessionId;
  const caller = findAgentState(msg.agentToken);
  const owner = caller?.sessionId;
  if (typeof sessionId !== 'string' || !caller || !owner || sessionId === owner) throw Error('agent_forbidden');
  const authority = () => {
    if (findAgentState(msg.agentToken) !== caller || caller.sessionId !== owner) throw new AdapterError('agent_forbidden');
    return resolveAuthority(graph, company, name(goal), name(key), sessionId, owner, caller, true);
  };
  const selected = authority();
  const store = hubInterlock().store;
  const hub = hubPilotService();
  const unavailable = async (): Promise<never> => { throw new HubUnavailable(); };
  const adapter = new HubAdapter({ company, store, hub: hub ?? { admit: unavailable, report: unavailable, lookup: unavailable },
    owner: pilotOwner ??= { pid: process.pid, instance: randomUUID() }, resolveCaller: token => findAgentState(token)?.sessionId,
    preserveRecovered: (receipt, record, context) => preserveRecoveredReceipt(graph, receipt, record, context),
    pilotSupervisor: () => store.companyNodes(company).find(node => node.node.role === 'super')?.identity.key,
    dispatch: unavailable, stopDecision: () => ({ allowed: false, code: 'agent_forbidden' }), interrupt: () => {} });
  const response = (receipt: Receipt) => ({ version: 1 as const, sessionId, ...receipt });
  const preserve = pilotReceiptWriter(authority, selected, receipts, sessionId);
  if (msg.type === 'getDetachedReceipt') return response(await adapter.getDetachedReceipt(msg, preserve, receipts.lookup.bind(receipts)));
  const validate = (target: ManagedNode) => {
    let current: Authority;
    try { current = authority(); }
    catch { throw new AdapterError('agent_forbidden'); }
    const { binding, grant, revision, storeId, identity } = current;
    const selection = target.identity.selection;
    if (selected.stop !== current.stop) throw new AdapterError('hub_cancelled');
    if (selected.identity !== identity || msg.expectedStoreId !== storeId || msg.expectedRevision !== revision
      || !Array.isArray(msg.observedGrants) || !msg.observedGrants.includes(grant) || msg.expectedMode !== binding.mode
      || binding.mode !== target.identity.mode || binding.role !== target.node.role || !sameWorkspace(binding.workspace, target.node.workspace)
      || selection?.model !== binding.model || selection?.effort !== binding.effort
      || binding.thinking !== undefined && binding.thinking !== selection.thinking) throw new AdapterError('detached_binding_changed');
    if (!receipts.available()) throw new AdapterError('detached_owner_unavailable');
  };
  if (typeof msg.text !== 'string' || !msg.text.trim()) throw Error('invalid_detached_text');
  const text = withAutomaticMarker(msg.text);
  if (Buffer.byteLength(text) > 65536) throw Error('invalid_detached_text');
  const lease = acquireSessionEntry(selected.binding.workspace, sessionId, caller.daemonPort ?? 0);
  const state = lease.state;
  const operationId = msg.operationId as string;
  const digest = hash(['send', msg.text, selected.storeId, selected.grant, msg.expectedRevision, msg.expectedMode,
    selected.binding.model, selected.binding.effort]);
  let legacyClaimed = false;
  try {
    if (lease.created) restoreSelection(state, sessionId);
    init(state);
    const stopped = captureHubStop(state);
    return response(await adapter.sendDetached(msg, {
      binding: selected.identity, stopped, validate,
      legacyDigest: digest, legacyRevision: selected.revision, preserveReceipt: receipt => preserve(receipt, digest),
      isLive: turn => state.runtime?.activeTurnId === turn && state.runtime.active,
      revokeWrite: () => { if (legacyClaimed) receipts.revokeUnwritten(operationId); },
      async dispatch(gate, adapterTarget) {
        const eligible = () => workerReady(state, sessionId, selected.binding, reserved);
        if (!eligible() || state.runtime?.active || state.currentProc && !state.cliDone) throw new AdapterError('detached_worker_busy');
        const provider = runtime(state);
        if (!(provider instanceof CodexSession)) throw new AdapterError('agent_forbidden');
        await provider.send({ text, mode: msg.expectedMode as 'edit' | 'plan' | 'full-access' }, {
          inboxOnly: true, nextTurnOnly: true, valid: () => state.runtime === provider && eligible(),
          admitted: () => {
            validate(adapterTarget);
            // Preserve the local duplicate fence across rollback to legacy authority.
            if (!receipts.claim(operationId, sessionId, selected.identity, digest, selected.revision)) {
              throw new AdapterError('detached_operation_already_recorded');
            }
            legacyClaimed = true;
            receipts.beforeWrite(operationId);
          },
          detached: { accepted: turn => receipts.accepted(operationId, turn),
            terminal: (turn, outcome) => receipts.terminal(operationId, turn, outcome) },
        }, gate);
      },
    }));
  } finally { lease.release(); }
}
async function shadowedDetached(store: AgentGraph, msg: Record<string, unknown>, init: (s: SessionState) => void, reserved: (id: string) => boolean) {
  const evidence: DetachedShadowEvidence = {};
  function publish(receipt?: Awaited<ReturnType<typeof detachedCommandOriginal>>, error?: unknown) {
    // Owner settlement releases the local fence. It is not a native outcome observation.
    if (receipt && 'ownerSettled' in receipt) return;
    if (msg.type === 'getDetachedReceipt' && !receipt) return;
    const key = typeof msg.operationId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(msg.operationId)
      ? 'detached:' + msg.operationId : undefined;
    setImmediate(() => {
      try {
        const api = require('./hubShadow') as typeof import('./hubShadow');
        const observer = api.hubShadow();
        if (!observer) { console.warn('[hub-shadow] shadow_no_hub_configured', key ?? ''); return; }
        if (msg.type === 'sendWhenIdle') { observer.skipAttempt('shadow_queued_outside_cohort', key); return; }
        if (msg.type === 'getDetachedReceipt' && receipt) {
          observer.afterLookup(receipt.operationId, receipt, evidence.identity);
          return;
        }
        const outcome = receipt ? api.outcomeOfReceipt(receipt) : error instanceof Error ? api.outcomeOfError(error.message) : undefined;
        if (outcome && evidence.caller && evidence.digest && evidence.identity && (receipt || evidence.claimed)) {
          const terminal = evidence.terminal && receipt?.turnId === evidence.terminal.turnId ? evidence.terminal.outcome : undefined;
          observer.observeSend({ operationId: msg.operationId as string, company: 'scub111g', sessionId: msg.sessionId as string,
            callerKey: evidence.caller, text: msg.text as string, expectedMode: msg.expectedMode as string,
            binding: evidence.identity, digest: evidence.digest, ...outcome, ...(terminal && { terminalOutcome: terminal }) });
        } else {
          const reason = error instanceof Error ? error.message : '';
          observer.skipAttempt(reason === 'invalid_detached_request' || reason === 'invalid_detached_text' || reason === 'detached_binding_changed'
            ? 'shadow_invalid_or_stale_input' : outcome ? 'shadow_unproven_refusal' : 'shadow_unmapped_result', key);
        }
      } catch {
        console.warn('[hub-shadow] shadow_observer_unavailable', key ?? '');
      }
    });
  }
  try {
    const receipt = await detachedCommandOriginal(store, msg, init, reserved, evidence);
    publish(receipt);
    return receipt;
  } catch (error) {
    publish(undefined, error);
    throw error;
  }
}

interface DetachedShadowEvidence {
  identity?: string; caller?: string; digest?: string; claimed?: boolean;
  terminal?: { turnId: string; outcome: string };
}

async function detachedCommandOriginal(store: AgentGraph, msg: Record<string, unknown>, init: (s: SessionState) => void, reserved: (id: string) => boolean,
  shadow?: DetachedShadowEvidence, route?: Route) {
  const receipts = detachedReceipts(store.file);
  if (!receipts) throw Error('detached_owner_unavailable');
  const lookup = msg.type === 'getDetachedReceipt';
  const queued = msg.type === 'sendWhenIdle';
  if (queued && (!receipts.idleEnabled || idleQueue?.store !== store)) throw Error('idle_queue_unavailable');
  const fields = ['type', 'requestId', 'agentToken', 'company', 'goal', 'key', 'operationId', 'sessionId'];
  if (!lookup) fields.push('text', 'expectedStoreId', 'expectedRevision', 'expectedMode', 'observedGrants');
  const { operationId, sessionId } = msg;
  if (Object.keys(msg).some(k => msg[k] !== undefined && !fields.includes(k)) || typeof operationId !== 'string'
    || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId) || typeof sessionId !== 'string'
    || !/^codex:[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw Error('invalid_detached_request');
  const company = name(msg.company), goal = name(msg.goal), key = name(msg.key);
  const caller = findAgentState(msg.agentToken);
  if (!caller?.sessionId || caller.sessionId === sessionId) throw Error('agent_forbidden');
  const owner = caller.sessionId;
  function graphAuthority() {
    if (findAgentState(msg.agentToken) !== caller || caller?.sessionId !== owner) throw Error('agent_forbidden');
    return resolveAuthority(store, company, goal, key, sessionId as string, owner, caller);
  }
  // A claim, an enqueue and the final write read the proof too; a replay or a lookup reads the receipt only.
  function authority() {
    const current = graphAuthority();
    if (route?.delegation) assertOrdinary(store, route.delegation);
    return current;
  }
  const selected = authority();
  const { binding, storeId, grant, revision, identity } = selected;
  if (shadow) { shadow.identity = identity; shadow.caller = owner; }
  const readReceipt = (digest?: string) => {
    if (graphAuthority().identity !== identity) throw Error('agent_forbidden');
    const receipt = receipts.lookup(operationId as string, identity, digest);
    if (receipt.status === 'admitted' && 'assignmentRevision' in receipt) {
      const live = listAgentStates().find(s => s.sessionId === sessionId && sameWorkspace(s.workspaceDir, binding.workspace));
      if (live?.runtime?.activeTurnId !== receipt.turnId) return { ...receipt, status: 'outcome-unknown' };
      if (live?.runtime?.detachedTerminalStorage) return { ...receipt, status: live.runtime.detachedTerminalStorage };
      if (live?.interaction && receipt.turnId && live.runtime?.hasDetachedInteraction?.(receipt.turnId, live.interaction.id)) {
        return { ...receipt, status: 'needs-input' };
      }
      if (live?.runtime?.detachedTerminalGap) return { ...receipt, status: 'outcome-unknown' };
    }
    return receipt;
  };
  if (lookup) return readReceipt();
  if (typeof msg.text !== 'string' || !msg.text.trim()) throw Error('invalid_detached_text');
  const text = withAutomaticMarker(msg.text);
  if (Buffer.byteLength(text) > 65536) throw Error('invalid_detached_text');
  const mode = binding.mode ?? 'full-access';
  if (msg.expectedStoreId !== storeId || !Array.isArray(msg.observedGrants) ||
    !msg.observedGrants.includes(grant) || !Number.isSafeInteger(msg.expectedRevision) ||
    !['edit', 'plan', 'full-access'].includes(String(msg.expectedMode))) throw Error('detached_binding_changed');
  const digest = hash([queued ? 'when-idle' : 'send', msg.text, storeId, grant, msg.expectedRevision, msg.expectedMode, binding.model, binding.effort]);
  if (shadow) shadow.digest = digest;
  if (msg.expectedRevision !== revision || msg.expectedMode !== mode) {
    try { return readReceipt(digest); } catch { throw Error('detached_binding_changed'); }
  }
  // A replay of a stored local operation: no claim, no queue row, no write.
  if (route?.replay) return readReceipt(digest);
  if (queued) {
    const live = listAgentStates().find(s => s.sessionId === sessionId && sameWorkspace(s.workspaceDir, binding.workspace));
    let predecessor: string | null | undefined;
    if (live?.runtime && !live.runtime.reconnectNeeded && !live.interaction?.async && !selected.stopped) {
      const turn = live.runtime.provenTurnId;
      predecessor = live.runtime.active ? turn && turn.length <= 160 ? turn : undefined : null;
    }
    const created = receipts.enqueueIdle({ operation: operationId, session: sessionId, owner, company, goal, key, revision,
      stop: selected.stop, expires: Date.now() + idleQueue!.ttl, text, binding: identity, digest, predecessor,
      route: route?.delegation ? 'ordinary' : 'legacy', proof: route?.delegation?.proof,
      ...(route?.delegation && { generation: Number(JSON.parse(route.delegation.proof).generation) }) }, idleQueue!.limits);
    if (!created && route?.delegation) {
      // A replay re-arms only the row this very proof enqueued. The receipt must be this request's own (session, binding and
      // digest) before anything is cancelled; a different row is fenced by a cancel that names that receipt, and it needs a fresh operation.
      readReceipt(digest);
      const stored = receipts.provenance(operationId);
      if (!stored || stored.session !== sessionId || stored.binding !== identity) throw Error('receipt_unavailable');
      if (stored.route !== 'ordinary' || stored.proof !== route.delegation.proof) {
        receipts.cancelIdle(operationId, { session: sessionId, binding: identity, digest, route: stored.route ?? null, proof: stored.proof ?? null });
      }
    }
    const result = readReceipt(digest);
    if (result.status === 'queued') idleQueue!.arm(operationId, msg.agentToken);
    return result;
  }
  if (!receipts.claim(operationId, sessionId, identity, digest, revision)) return readReceipt(digest);
  if (shadow) shadow.claimed = true;

  await dispatch(receipts, operationId, sessionId, text, mode, caller, init, reserved, selected, authority, undefined, shadow,
    route?.delegation && ordinaryOf(store, route.delegation));
  return readReceipt(digest);
}

function workerReady(state: SessionState, sessionId: string, binding: Authority['binding'], reserved: Reserved): boolean {
  const configuration = state.runtime?.getSessionControl?.().configuration?.status;
  return state.sessionId === sessionId &&
    state.selection.providerId === 'codex' && state.selection.model === binding.model && state.selection.effort === binding.effort &&
    listAgentStates().filter(s => s.sessionId === sessionId).length === 1 &&
    !state.interaction && !state.stopping && !state.pendingBgTasks.size && !state.pendingFollowUp &&
    !state.pendingFollowUpScheduled && !scheduledRetry(state) && !reserved(sessionId) &&
    !hasPendingWorkspaceInput(state.workspaceDir) && configuration !== 'queued' && configuration !== 'applied';
}

async function dispatch(receipts: DetachedReceipts, operationId: string, sessionId: string, text: string, mode: 'edit' | 'plan' | 'full-access',
  caller: SessionState, init: Init, reserved: Reserved, selected: Authority, authority: () => Authority, queueStore?: AgentGraph,
  shadow?: DetachedShadowEvidence, ordinary?: Ordinary) {
  const { binding, revision, identity } = selected;
  const queued = !!queueStore;
  let prepared = true;
  let submitted = false;
  let superseded = false;
  let lease: ReturnType<typeof acquireSessionEntry> | undefined;
  try {
    lease = acquireSessionEntry(binding.workspace, sessionId, caller.daemonPort ?? 0);
    const state = lease.state;
    if (lease.created) restoreSelection(state, sessionId);
    init(state);
    const eligible = () => workerReady(state, sessionId, binding, reserved);
    if (!eligible() || state.runtime?.active || state.currentProc && !state.cliDone) {
      if (queued) return;
      throw Error('detached_worker_busy');
    }
    const adapter = runtime(state);
    await adapter.send({ text, mode }, {
      inboxOnly: true, nextTurnOnly: true, ...(hubInterlockEnabled() && { operationKey: `detached:${operationId}` }),
      ...(ordinary && { ordinaryDelegation: ordinary.delegation }),
      yieldToNewInput: queueStore ? () => {
        if (submitted || superseded) return;
        // This fence must succeed before manual input can proceed. The queue
        // ledger can be busy right now, so invalidate through the bound graph.
        queueStore.supersedeIdle(sessionId);
        superseded = true;
      } : undefined,
      valid: () => state.runtime === adapter && eligible(),
      admitted: () => {
        if (!queued) {
          receipts.beforeWrite(operationId);
          prepared = false;
        }
        try {
          const current = authority();
          if (current.revision !== revision || current.identity !== identity || (current.binding.mode ?? 'full-access') !== mode
            || current.binding.model !== binding.model || current.binding.effort !== binding.effort || !eligible()) {
            throw Error('detached_binding_changed');
          }
          if (!receipts.available()) throw Error('detached_owner_unavailable');
          // SP-S7.3: read last, after every callback that could change it. A write that loses the proof stays unwritten.
          ordinary?.check();
          if (queued) receipts.idleBeforeWrite(operationId);
          submitted = true;
        } catch (error) {
          // Still inside RPC.beforeWrite: stdin has received zero bytes for this request.
          if (!queued) receipts.refuse(operationId, 'dispatch-unknown');
          throw error;
        }
      },
      detached: {
        accepted: id => receipts.accepted(operationId, id),
        terminal: (id, outcome) => {
          const saved = receipts.terminal(operationId, id, outcome);
          if (shadow) shadow.terminal = { turnId: id, outcome };
          return saved;
        },
      },
    });
  } finally {
    lease?.release();
    if (!queued && prepared) receipts.refuse(operationId);
  }
}

function queueLimit(name: string, fallback: number, maximum: number): number {
  const value = Number(process.env['ARGUS_IDLE_' + name]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

type RowRoute = 'legacy' | 'hold' | 'cancel' | OrdinaryDelegation;
/** What a scan learned about the Hub: after one failed read every later Hub-dependent row of that scan is held without another read. */
interface HubScan { down: boolean; mode?: string; generation?: number }
/** The company mode and generation, read once per scan and fail-fast; one failure marks the scan down. */
function scanMode(scan: HubScan): { mode: string; generation: number } | undefined {
  if (scan.down) return undefined;
  try {
    const store = hubInterlock().store;
    if (scan.mode === undefined) store.failFastReads(() => { const current = store.companyMode(PILOT); scan.mode = current.mode; scan.generation = current.generation; });
    return { mode: scan.mode!, generation: scan.generation! };
  } catch { scan.down = true; return undefined; }
}
/** An ordinary row whose mode generation is no longer the company's, or whose company is legacy: it can never dispatch. */
function provablyStale(row: { company: string; route: string | null; route_proof: string | null }, scan: HubScan): boolean {
  if (row.route !== 'ordinary' || row.company !== PILOT || unreadRoute(row)) return false;
  const current = scanMode(scan);
  if (!current) return false;
  if (current.mode === 'legacy') return true;
  try { return Number(JSON.parse(row.route_proof ?? '{}').generation) !== current.generation; } catch { return true; }
}
/** The decision that needs no Hub read: another company, or an inactive interlock. */
const unreadRoute = (row: { company: string; route: string | null }): 'legacy' | 'cancel' | undefined =>
  row.company !== PILOT || !hubInterlockActive() ? row.route === 'ordinary' ? 'cancel' : 'legacy' : undefined;
/**
 * What a queued row may do now (SP-S7.3). A row enqueued under the ordinary proof dispatches only while a fresh proof equals
 * the one it stored: a freeze, an adoption or a release that ends in a look-alike state changes the mode generation or a
 * record version and the row is cancelled; it is never renewed. While the pilot is frozen, or its evidence cannot be read,
 * the row waits under its own expiry. A row with no recorded route is never armed into a Hub route. The reads fail fast.
 */
export function rowRoute(row: { company: string; owner: string; session: string; route: string | null; route_proof: string | null }, scan: HubScan): RowRoute {
  const quick = unreadRoute(row);
  if (quick) return quick;
  if (scan.down) return 'hold';
  try {
    const interlock = hubInterlock();
    return interlock.store.failFastReads((): RowRoute => {
      const mode = scanMode(scan)?.mode;
      if (!mode) throw Error('hub_identity_unavailable');
      if (mode === 'legacy') return row.route === 'ordinary' ? 'cancel' : 'legacy';
      if (row.route !== 'ordinary' || !row.route_proof || mode !== 'hub') return 'hold';
      const current = interlock.ordinaryDelegation(row.owner, row.session);
      return current && current.proof === row.route_proof ? current : 'cancel';
    });
  } catch { scan.down = true; return 'hold'; }
}

class IdleQueue {
  readonly ttl = queueLimit('TTL_SECONDS', 900, 3600) * 1000;
  readonly limits = [
    queueLimit('TARGET_COUNT', 2, 8), queueLimit('TARGET_BYTES', 128 * 1024, 512 * 1024),
    queueLimit('COMPANY_COUNT', 8, 32), queueLimit('COMPANY_BYTES', 512 * 1024, 2 * 1024 * 1024),
    queueLimit('TOTAL_COUNT', 32, 128), queueLimit('TOTAL_BYTES', 2 * 1024 * 1024, 8 * 1024 * 1024),
  ];
  private readonly armed = new Map<string, unknown>();
  private readonly dispatching = new Set<string>();
  private timer?: NodeJS.Immediate;
  private closed = false;
  private readonly interval: NodeJS.Timeout;
  private readonly detach: (() => void)[];

  constructor(readonly store: AgentGraph, private init: Init, private reserved: Reserved) {
    this.detach = [
      store.onChange(() => this.wake()),
      onAgentGraphChange((_state, event) => {
        if (!event || ['done', 'error', 'interaction_resolved', 'bgTasks', 'sessionAttached'].includes(String(event.type))) this.wake();
      }),
      onNativeTerminal((state, turn, outcome) => {
        if (!state.sessionId || outcome === 'success' && state.interaction?.async) return;
        try {
          this.ledger()?.idleTerminal(state.sessionId, turn, outcome);
        } catch { /* Without durable evidence the head stays held until expiry. */ }
        this.wake();
      }),
    ];
    this.interval = setInterval(() => this.wake(), 1000).unref();
    this.wake();
  }

  private ledger(): DetachedReceipts | undefined {
    const receipts = detachedReceipts(this.store.file);
    return receipts?.idleEnabled ? receipts : undefined;
  }

  arm(operation: string, token: unknown): void {
    this.armed.set(operation, token);
    this.wake();
  }

  private wake(): void {
    if (this.closed || this.timer) return;
    this.timer = setImmediate(() => { this.timer = undefined; this.drain(); });
  }

  private check(row: IdleRow, caller?: SessionState): Authority {
    const current = resolveAuthority(this.store, row.company, row.goal, row.key, row.session, row.owner, caller);
    if (current.identity !== row.binding || current.revision !== row.revision || current.stop !== row.stop || current.stopped) {
      throw Error('idle_assignment_changed');
    }
    return current;
  }

  /**
   * What a queued row may do now (SP-S7.3). A row enqueued under the ordinary proof dispatches only while a fresh proof equals
   * the one it stored: a freeze, an adoption or a release that ends in a look-alike state changes the mode generation or a
   * record version and the row is cancelled; it is never renewed. While the pilot is frozen, or its evidence cannot be read,
   * the row waits under its own expiry. A row with no recorded route is never armed into a Hub route.
   */

  private drain(): void {
    if (graphDraining()) return;
    try {
      const ledger = this.ledger();
      if (!ledger) return;
      let rows = ledger.pendingIdle();
      if (rows.some(row => row.expires <= Date.now())) {
        ledger.expireIdle();
        rows = ledger.pendingIdle();
      }
      const pending = new Set(rows.map(row => row.operation));
      for (const operation of this.armed.keys()) if (!pending.has(operation)) this.armed.delete(operation);
      const heads = new Set<string>();
      const scan: HubScan = { down: false };
      for (const row of rows) {
        let selected: Authority;
        try { selected = this.check(row); } catch (error) {
          if (error instanceof Error && ['agent_forbidden','idle_assignment_changed'].includes(error.message)) {
            ledger.cancelIdle(row.operation);
          }
          continue;
        }
        if (row.outcome && row.outcome !== 'success') { ledger.cancelIdle(row.operation); continue; }
        if (unreadRoute(row) === 'cancel' || provablyStale(row, scan)) { ledger.cancelIdle(row.operation); continue; }
        if (heads.has(row.session)) continue;
        heads.add(row.session);
        // The receipt snapshot saves a slot. Native admission still takes the transactional fence.
        if (row.hasUnresolvedDispatch || row.outcome !== 'success' || this.dispatching.has(row.session) || this.dispatching.size >= 4) continue;
        const token = this.armed.get(row.operation);
        const caller = findAgentState(token);
        if (!caller || caller.sessionId !== row.owner) continue;
        const authority = () => {
          if (this.closed || findAgentState(token) !== caller || caller.sessionId !== row.owner) throw Error('agent_forbidden');
          return this.check(row, caller);
        };
        try { authority(); } catch { continue; }
        const live = listAgentStates().find(state => state.sessionId === row.session && sameWorkspace(state.workspaceDir, selected.binding.workspace));
        if (this.reserved(row.session) || hasPendingWorkspaceInput(selected.binding.workspace)
          || live && (!workerReady(live, row.session, selected.binding, this.reserved)
            || live.runtime?.active || live.currentProc && !live.cliDone)) continue;
        // The proof is read for a dispatch candidate only. A held row stays queued and blocks its successors: no admission call.
        const route = rowRoute(row, scan);
        if (route === 'cancel') { ledger.cancelIdle(row.operation); continue; }
        if (route === 'hold') continue;
        this.dispatching.add(row.session);
        void duringGraphAdmission(() => dispatch(ledger, row.operation, row.session, row.text, selected.binding.mode ?? 'full-access',
          caller, this.init, this.reserved, selected, authority, this.store, undefined,
          typeof route === 'object' ? ordinaryOf(this.store, route) : undefined))
          .catch(() => { /* The ledger determines whether another pre-write attempt is safe. */ })
          .finally(() => { this.dispatching.delete(row.session); });
      }
    } catch { /* Ledger unavailable. Keep pending work intact and wait for the next wake. */ }
  }

  close(): void {
    this.closed = true;
    clearInterval(this.interval);
    if (this.timer) clearImmediate(this.timer);
    for (const off of this.detach) off();
    this.armed.clear();
  }
}

let idleQueue: IdleQueue | undefined;

export function startIdleQueue(store: AgentGraph, init: Init, reserved: Reserved): () => void {
  if (!detachedReceipts(store.file)?.idleEnabled) return () => {};
  const queue = idleQueue = new IdleQueue(store, init, reserved);
  return () => { queue.close(); if (idleQueue === queue) idleQueue = undefined; };
}
