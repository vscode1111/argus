import { detachedCommand, idleQueueStatus } from './detachedSend';
import { duringGraphAdmission, requireGraphAdmission } from './graphDrain';
import { hasApprovalHost, lookupManagedApproval } from './managedApproval';
import { liveRelay } from './liveRelay';
import { canonicalSessionId } from '../shared/sessionId';
import type { WebSocket } from 'ws';
import type { Channel } from './channel';
import { findAgentState, listAgentStates, acquireSessionEntry } from './channel';
import type { SessionState } from './sessionState';
import { ownsTaskScope, type AgentGraph, type GraphNode, type GraphScope, type StoredGraph } from './agentGraph';
import { findScopeCaller } from './agentIdentity';
import { hasAgentDeliveryFor, hasQueuedAgentPush, scheduledRetry } from './agentDelivery';
import { validProtectedGraphLease } from './graphRuntimeLease';
import { hasPendingWorkspaceInput } from './agentPendingInputs';
import type { TransferPreviewRequest } from './agentTransferPreview';
import type { TransferReceiptRequest } from './agentTransferReceipt';
import { TransferRefusal } from './agentTransferOperator';
import type { TargetObservation } from './agentTransferTargetProof';
import { name, bounded, scopeDocument, worker, workerLaunch, integer, type WorkerBinding } from './agentGraphValidation';
import { onAgentGraphChange } from './agentGraphLive';
import { sameWorkspace, sessionRecord } from './providers/store';
import { hubInterlock, hubInterlockActive, ordinaryRecord, pilotScope } from './hubInterlock';

const pilotScopeWrites = new Set(['updateAgentScope', 'enableReviewSlots', 'recordCorrection', 'registerAgentSuper',
  'archiveAgentScope', 'unarchiveAgentScope', 'sendWhenIdle']);
const relationshipWrites = new Set(['linkAgents', 'unlinkAgents', 'setAgentEdgePush']);
const PILOT_COMPANY = 'scub111g';

function pilotAuthority() {
  if (!hubInterlockActive()) return;
  const authority = hubInterlock().store;
  if (authority.lostState) throw Error('hub_identity_unavailable');
  if (authority.companyMode(PILOT_COMPANY).mode === 'legacy') return;
  return pilotScope(authority, PILOT_COMPANY);
}
/**
 * Only a coordinator disjoint from the pilot takes the ordinary slot (SP-S7.1a): no binding, no managed record and no
 * record in flight, so a pending import before its binding row exists is refused as well. Read inside the registration write.
 */
function disjointFromPilot(pilot: NonNullable<ReturnType<typeof pilotAuthority>>, id: string): boolean {
  if (pilot.session(id)) return false;
  return ordinaryRecord(readAuthority(() => hubInterlock().store.identity(id)));
}
/** A failed authority read refuses as `hub_identity_unavailable`; refusals keep their own codes. */
function readAuthority<T>(read: () => T): T {
  try { return read(); } catch { throw Error('hub_identity_unavailable'); }
}
/**
 * Q1 (b) for SP-S7.1a, until a staged-import check exists: a super takes the ordinary slot only in hub mode. In legacy a
 * new registration takes the company slot and retires that session's ordinary row in the same write. An ordinary-only super
 * launches task orchestrators only after a positive hub-mode read, so never in frozen or legacy. The launch check runs
 * from the link to the bind, and the bind repeats it in its own write. A launch that ends without a bind keeps its check
 * with its session for retries of the launch prompt. Company supers can still retry after an unbound close while their
 * company registration remains, and a refused bind blocks a resend of the launch prompt. Worker launches and scope archive or
 * unarchive by any coordinator stay as on e056092.
 */
const pilotNotHub = () => readAuthority(() => hubInterlock().store.companyMode(PILOT_COMPANY).mode !== 'hub');
/**
 * Read at the launch's own write and again at the first provider write: true refuses an ordinary-only caller. It
 * launches a task orchestrator only after a positive hub-mode read, and only into a goal that is not a pilot goal.
 */
const pilotGoal = (company: string, goal: string) => {
  const pilot = readAuthority(pilotAuthority);
  return !pilot || pilotNotHub() || pilot.goal(company, goal);
};

interface Reservation { ws: WebSocket; state: SessionState; releaseOwner?: () => void; caller?: SessionState; parentId?: string; token?: unknown; scopeToken?: unknown; company: string; goal: string; key: string; fresh: boolean; registered: boolean; binding?: WorkerBinding; slotClaimId?: string; checkSlot?: () => void; checkPilot(graph?: StoredGraph): void; checkLaunch(): void; isCompanySuper(): boolean; slotBinding?: WorkerBinding; inputRequested?: boolean; revision?: number; bound?: boolean; inputAdmitted?: boolean; turnStarted?: boolean; off?: () => void; close(): void }
function legacyScope(scope: GraphScope | null | undefined) {
  if (!scope?.data?.orchestratorConfiguration) return scope ?? null;
  return { ...scope, data: { ...scope.data, coordinatorConfiguration: scope.data.orchestratorConfiguration } };
}
const reservations = new Map<string, Reservation>();
const bySocket = new WeakMap<WebSocket, Reservation>();
function scopeSessions(data: unknown): unknown[] {
  const scope = data as (NonNullable<GraphScope['data']> & { coordinatorConfiguration?: { sessionId?: unknown } }) | null | undefined;
  return [scope?.orchestratorConfiguration?.sessionId, scope?.coordinatorConfiguration?.sessionId,
    ...Object.values(scope?.workers ?? {}).map(worker => worker?.sessionId)];
}
interface CommandOwner { lease: ReturnType<typeof acquireSessionEntry>; borrowers: Map<object, () => void> }
const commandOwners = new Map<SessionState, CommandOwner>();
let disposing = false;
export function borrowSessionEntry(state: SessionState, borrower: object): () => void {
  if (disposing || !state.sessionId || !listAgentStates().includes(state)) throw Error('graph_target_mismatch');
  let record = commandOwners.get(state);
  if (record?.borrowers.has(borrower)) return record.borrowers.get(borrower)!;
  if (!record?.lease.retain()) {
    const next: CommandOwner = { lease: acquireSessionEntry(state.workspaceDir, state.sessionId, state.daemonPort ?? 0, () => {
      if (commandOwners.get(state) === next && !next.borrowers.size) commandOwners.delete(state);
    }, state), borrowers: new Map() };
    record = next; commandOwners.set(state, record);
  }
  const owned = record; let released = false;
  const release = () => { if (released) return; released = true; owned.borrowers.delete(borrower); if (!owned.borrowers.size) owned.lease.release(); };
  owned.borrowers.set(borrower, release); return release;
}
function ownWorker(r: Reservation) {
  r.releaseOwner ??= borrowSessionEntry(r.state, r);
}
export function disposeAgentCommands() {
  disposing = true;
  try {
    for (const r of [...reservations.values()]) r.close();
    for (const owned of commandOwners.values()) { owned.borrowers.clear(); owned.lease.release(true); }
    commandOwners.clear();
  } finally { disposing = false; }
}
const keyOf = (company: string, goal: string, key: string) => JSON.stringify([company, goal, key]);
export function agentCaller(token: unknown): SessionState {
  const caller = findAgentState(token); if (!caller?.sessionId) throw Error('agent_forbidden'); return caller;
}
function callerIdentity(caller: SessionState) {
  const id = canonicalSessionId(caller.sessionId);
  if (!id) throw Error('agent_forbidden');
  return { id, providerId: caller.selection.providerId, workspace: caller.workspaceDir };
}
function taskCaller(caller: SessionState | undefined, scopeToken: unknown): SessionState {
  if (!caller?.sessionId || findScopeCaller(scopeToken) !== caller) throw Error('graph_task_scope_credential_required');
  return caller;
}
function requireTaskGoal(store: AgentGraph, caller: SessionState | undefined, company: string, goal: string) {
  store.identitySnapshot((graph, archived) => checkTaskGoal(graph, archived, caller, company, goal));
}
function checkTaskGoal(graph: StoredGraph, archived: ReadonlySet<string>, caller: SessionState | undefined, company: string, goal: string) {
  if (caller?.sessionId && archived.has(caller.sessionId) &&
    graph.nodes.some(node => node.id === caller.sessionId && node.role === 'orchestrator')) {
    throw Error('graph_task_goal_owner_required');
  }
  for (const scope of graph.scopes) {
    const task = Object.values(scope.data?.workers ?? {}).find(binding => binding.role === 'orchestrator');
    if (!task) continue;
    const sameGoal = scope.company === company && scope.goal === goal;
    if (caller && task.sessionId === caller.sessionId && !sameGoal) throw Error('graph_task_goal_owner_required');
    if (sameGoal && (!caller || !ownsTaskScope(scope, graph, callerIdentity(caller)))) throw Error('graph_task_goal_owner_required');
  }
}
export function authorizeAgent(store: AgentGraph, token: unknown, state: SessionState, target: string | undefined, self = false): void {
  if (token === undefined) return;
  const caller = agentCaller(token);
  if (self && target === caller.sessionId && state === caller) return;
  const graph = store.snapshot();
  if (target && target !== caller.sessionId && graph.nodes.some(n => n.id === target && sameWorkspace(n.workspace, state.workspaceDir) && n.providerId === state.selection.providerId)
    && graph.edges.some(e => e.from === caller.sessionId && e.to === target && e.kind !== 'peer')) return;
  const claim = [...reservations.values()].find(r => r.state === state && r.token === token && r.fresh && r.registered && !state.sessionId && r.caller === caller);
  if (!target && claim) {
    if (claim.binding?.role === 'orchestrator') {
      if (claim.binding.providerId !== state.selection.providerId || claim.binding.model !== state.selection.model ||
        claim.binding.effort !== state.selection.effort) throw Error('graph_worker_conflict');
      claim.checkLaunch();
    } else {
      requireTaskGoal(store, caller, claim.company, claim.goal);
    }
    return;
  }
  throw Error('agent_forbidden');
}
export function cancelAgentClaim(ws: WebSocket) { bySocket.get(ws)?.close(); }
/**
 * Task launches that ended without a bind. Retry and the automatic retries can still resend their prompt. A resend is
 * matched by its text, not by the `lastMessage` object: Codex replaces `lastMessage` with a copy on every send, retries
 * included, and the error retry keeps its own copy of the input. A later successful bind of the same session retires it.
 */
const endedLaunches = new WeakMap<SessionState, { launch: Reservation; prompt: string }>();
const refusedTaskBinds = new WeakSet<Reservation>();
/**
 * An open fresh task reservation without a native session asks its launch authority again right before the provider's first
 * frame. When the reservation closes unbound, only retries of its launch prompt keep the check.
 */
export function reservedLaunchCheck(state: SessionState, resent?: string): (() => boolean) | undefined {
  if (!hubInterlockActive()) return;
  const open = state.sessionId ? undefined
    : [...reservations.values()].find(r => r.state === state && r.fresh && !r.slotClaimId && r.binding?.role === 'orchestrator');
  const ended = endedLaunches.get(state);
  const pending = open ?? (ended?.prompt === resent ? ended?.launch : undefined);
  if (!pending) return;
  return () => {
    if (pending.bound) return true;
    if (refusedTaskBinds.has(pending)) return false;
    try {
      if (!open && pending.isCompanySuper()) return true;
      pending.checkPilot();
      pending.checkLaunch();
      return true;
    } catch { return false; }
  };
}
export function workerSlotInputGuard(ws: WebSocket, state: SessionState, token: unknown, mode: unknown): (() => void) | undefined {
  if (hubInterlockActive()) {
    const pending = [...reservations.values()].find(r => r.state === state && r.fresh);
    // `send` passes here; the other entries of a task launch are checked in `sendSession`.
    if (pending && !pending.slotClaimId) return () => { pending.checkPilot(); pending.checkLaunch(); };
  }
  const claim = [...reservations.values()].find(r => r.state === state && r.slotClaimId);
  if (!claim) return;
  return () => {
    if (bySocket.get(ws) !== claim || claim.token !== token || !claim.checkSlot ||
        claim.binding?.mode !== undefined && claim.binding.mode !== mode) throw Error('graph_assignment_required');
    claim.checkSlot();
    claim.inputRequested = true;
  };
}
// Capture the exact reservation before the provider can await admission. A turn
// started through another socket must not inherit an unused reservation.
export function reservedAgentTurnAdmission(ws: WebSocket, state: SessionState, token: unknown, input: 'send' | 'providerResponse') {
  const r = bySocket.get(ws);
  if (r && r.state === state && r.token === token) return () => {
    if (bySocket.get(ws) !== r) return;
    if (input === 'send') r.inputAdmitted = true;
    else r.turnStarted = true; // An accepted synchronous answer resumes without a new thinking_start.
  };
}
function recordTurnStart(r: Reservation, event?: Record<string, unknown>) {
  if (event?.type !== 'thinking_start') return;
  r.turnStarted = r.inputAdmitted === true;
  r.inputAdmitted = false;
}
function watchSettlement(r: Reservation, channel: Channel) {
  r.off = onAgentGraphChange((state, event) => {
    if (state === r.state) recordTurnStart(r, event);
    if (channel.getClientState(r.ws) !== r.state || state === r.state && (event?.type === 'done' || event?.type === 'error' || event?.type === 'interaction' && event.request)) r.close();
  });
}
export function agentClaimAllowsConfiguration(ws: WebSocket, state: SessionState, token: unknown) {
  const r = bySocket.get(ws); return !!r && r.fresh && r.state === state && r.token === token && !state.sessionId && (!r.caller || agentCaller(token) === r.caller);
}
function requireScopeCoordinator(scope: GraphScope, graph: StoredGraph, archived: ReadonlySet<string>, caller: SessionState) {
  const id = canonicalSessionId(caller.sessionId);
  const parent = graph.nodes.find(node => node.id === id);
  if (!parent || archived.has(parent.id) || parent.company !== scope.company ||
    parent.providerId !== caller.selection.providerId || !sameWorkspace(parent.workspace, caller.workspaceDir)) {
    throw Error('graph_scope_archive_forbidden');
  }
  const owner = scope.data?.orchestratorConfiguration?.sessionId;
  const bound = Object.values(scope.data?.workers ?? {}).filter(worker => worker.sessionId);
  const otherClaims = new Set(graph.scopes.filter(other => other.company !== scope.company || other.goal !== scope.goal)
    .flatMap(other => Object.values(other.data?.workers ?? {}).map(worker => worker.sessionId)));
  const competingClaim = (worker: WorkerBinding) => worker.sessionId !== null &&
    (archived.has(worker.sessionId) || otherClaims.has(worker.sessionId));
  if ((!owner || owner === id) && ownsTaskScope(scope, graph, callerIdentity(caller))) {
    if (bound.some(competingClaim)) throw Error('graph_scope_archive_forbidden');
    return;
  }
  if (bound.some(worker => worker.sessionId === parent.id)) throw Error('graph_scope_archive_forbidden');
  const children = new Set(graph.edges.filter(edge => edge.from === id && edge.kind !== 'peer').map(edge => edge.to));
  const provenChild = (worker: WorkerBinding) => worker.sessionId !== null && !competingClaim(worker) && children.has(worker.sessionId) &&
    graph.nodes.some(node => node.id === worker.sessionId && node.role === worker.role && node.company === scope.company &&
      node.goal === scope.goal && node.providerId === worker.providerId && sameWorkspace(node.workspace, worker.workspace));
  if (owner) {
    if (owner !== id || parent.role !== 'orchestrator' || bound.some(competingClaim) ||
      (parent.goal !== scope.goal && !(bound.length > 0 && bound.every(provenChild)))) throw Error('graph_scope_archive_forbidden');
    return;
  }
  // Coordinator configuration is editable metadata. Require graph provenance:
  // the goal's coordinator node with a matching child, or a parent of all bindings.
  const coordinator = parent.role === 'orchestrator' && parent.goal === scope.goal && bound.some(provenChild);
  const allWorkers = bound.length > 0 && bound.every(provenChild);
  if (!coordinator && !allWorkers) throw Error('graph_scope_archive_forbidden');
}

function archiveAdmission(scope: GraphScope, caller?: SessionState): void {
  const status = scope.data?.goal.status;
  if (status !== 'done' && status !== 'active' && status !== 'blocked') throw Error('graph_scope_archive_ineligible');
  const bindings = Object.entries(scope.data?.workers ?? {});
  const members = new Set(bindings.flatMap(([, binding]) => binding.sessionId ? [binding.sessionId] : []));
  const ownerKey = caller && bindings.find(([, binding]) =>
    binding.role === 'orchestrator' && binding.sessionId === caller.sessionId)?.[0];
  const finalizingOwner = ownerKey ? caller : undefined;
  const activeTurn = (state: SessionState) => !!(state.runtime?.active || state.currentProc && !state.cliDone);
  if (listAgentStates().some(state => state.sessionId && members.has(state.sessionId) &&
    (state.interaction || scheduledRetry(state) || state.pendingBgTasks.size ||
      state !== finalizingOwner && activeTurn(state)))) {
    throw Error('graph_scope_archive_worker_busy');
  }
  if ([...reservations.values()].some(r => r.company === scope.company && r.goal === scope.goal &&
    !(r.state === finalizingOwner && r.key === ownerKey && r.turnStarted && activeTurn(r.state)))) {
    throw Error('graph_scope_archive_worker_busy');
  }
  if (hasQueuedAgentPush(members)) throw Error('graph_scope_archive_push_pending');
}

/** Internal only. No operator route calls this until identity and deployment proof exist. */
export function assertTransferTargetIdentity(target: TransferPreviewRequest['target']): void {
  const matches = listAgentStates().filter(state => state.sessionId === canonicalSessionId(target.id));
  if (matches.length > 1 || matches.some(state => state.selection.providerId !== target.providerId || !sameWorkspace(state.workspaceDir, target.workspace))) throw Error('graph_transfer_identity_conflict');
}
export function assertTransferWorkerIdle(store: AgentGraph, lease: object, target: TransferPreviewRequest['target'], binding: WorkerBinding): void {
  if (!validProtectedGraphLease(lease, store.file) || !hasAgentDeliveryFor(store)) throw Error('graph_transfer_authority_unavailable');
  assertTransferTargetIdentity(target);
  const id = binding.sessionId;
  if (!id) throw Error('graph_transfer_worker_unknown');
  const states = listAgentStates().filter(state => state.sessionId === id);
  if (states.length !== 1) throw Error('graph_transfer_worker_unknown');
  const state = states[0];
  const configuration = state.runtime?.getSessionControl?.().configuration;
  if (state.selection.providerId !== binding.providerId || !sameWorkspace(state.workspaceDir, binding.workspace)
    || state.pendingInputs !== 0 || hasPendingWorkspaceInput(state.workspaceDir)
    || configuration?.status === 'queued' || configuration?.status === 'applied'
    || state.runtime?.active || state.currentProc && !state.cliDone || state.stopping
    || state.interaction || state.pendingFollowUp || state.pendingFollowUpScheduled || state.pendingBgTasks.size || scheduledRetry(state)
    || [...reservations.values()].some(reservation => reservation.state.sessionId === id)
    || hasQueuedAgentPush(new Set([id]))) throw Error('graph_transfer_worker_busy');
}

export function transferIdleSelected(store: AgentGraph, lease: object, input: TransferPreviewRequest, digest: string, receipt: TransferReceiptRequest, enrollment?: TargetObservation) {
  if (!validProtectedGraphLease(lease, store.file) || !hasAgentDeliveryFor(store) || input.selection === 'all') {
    throw new TransferRefusal(Error('graph_transfer_authority_unavailable'));
  }
  return store.transferIdleTransaction(input, digest, receipt,
    binding => assertTransferWorkerIdle(store, lease, input.target, binding), enrollment);
}

export function isAgentTurnReserved(id: string): boolean {
  return [...reservations.values()].some(r => r.state.sessionId === id);
}

export async function handleAgentCommand(ws: WebSocket, channel: Channel, msg: Record<string, unknown>, store: AgentGraph, init: (state: SessionState) => void, strictTarget = false): Promise<boolean> {
  const type = String(msg.type);
  const freshLink = type === 'linkAgents' && msg.child === null;
  const lifecycle = ['archiveAgentScope', 'unarchiveAgentScope', 'listArchivedAgentScopes'].includes(type);
  const detached = type === 'sendDetached' || type === 'getDetachedReceipt' || type === 'sendWhenIdle' || type === 'getIdleQueue';
  const relay = type === 'requestRelay' || type === 'cancelRelay';
  let pilot: ReturnType<typeof pilotAuthority>, localPilotResponse = false;
  const checkSessions = (...ids: unknown[]) => { if (pilot && !localPilotResponse && ids.some(pilot.session)) throw Error('hub_s3b_only'); };
  const checkScope = (scope: GraphScope | undefined) => checkSessions(...scopeSessions(scope?.data));
  const checkPilot = hubInterlockActive() && (relationshipWrites.has(type) || relay || pilotScopeWrites.has(type)
    || type === 'reserveAgentTurn' || type === 'getIdleQueue' || type === 'filterLegacyAgentGoals'
    || type === 'listArchivedAgentScopes');
  if (checkPilot) {
    try {
      pilot = pilotAuthority();
      if (pilot) {
        const boundGoal = pilot.goal(msg.company === undefined ? PILOT_COMPANY : msg.company, msg.goal);
        const caller = msg.agentToken === undefined ? channel.getClientState(ws)
          : findAgentState(msg.agentToken) ?? findScopeCaller(msg.agentToken);
        const reserveTarget = type === 'reserveAgentTurn' && msg.fresh !== true ? channel.getClientState(ws).sessionId : undefined;
        localPilotResponse = type === 'reserveAgentTurn' && msg.fresh === undefined && boundGoal && pilot.session(reserveTarget);
        const endpoints = [canonicalSessionId(msg.parent), canonicalSessionId(msg.child)];
        const nodes = relationshipWrites.has(type) ? store.snapshot({ readOnly: true }).nodes.filter(node => endpoints.includes(node.id)) : [];
        const proposed = type === 'linkAgents' && Array.isArray(msg.nodes) ? msg.nodes.slice(0, 2) as GraphNode[] : [];
        const sessions = [msg.parent, msg.child, msg.sessionId, caller?.sessionId, reserveTarget,
          ...scopeSessions(type === 'updateAgentScope' ? msg.data : undefined)];
        const pilotCommand = !localPilotResponse && (boundGoal || sessions.some(pilot.session) ||
          [...nodes, ...proposed].some(node => node && pilot?.goal(node.company, node.goal)));
        if (pilotCommand) {
          if (ws.readyState === 1) {
            const value = type === 'getIdleQueue' ? { ok: true, entries: [] }
              : type === 'filterLegacyAgentGoals' ? { ok: true, goals: [] }
              : type === 'listArchivedAgentScopes' ? { ok: true, archived: [] }
              : { ok: false, error: { code: 'hub_s3b_only', message: 'This pilot command requires S3b' } };
            ws.send(JSON.stringify({ type: 'agentGraph', requestId: msg.requestId, ...value }));
          }
          return true;
        }
      }
    } catch {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentGraph', requestId: msg.requestId,
        ok: false, error: { code: 'hub_identity_unavailable', message: 'Cannot determine pilot authority' } }));
      return true;
    }
  }
  if (!freshLink && !lifecycle && !detached && !relay && !['getPendingApproval', 'registerAgentSuper', 'getAgentScope', 'filterLegacyAgentGoals', 'updateAgentScope', 'reserveAgentTurn', 'releaseAgentTurn', 'enableReviewSlots', 'recordCorrection'].includes(type)) return false;
  const reply = (value: object) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentGraph', requestId: msg.requestId, ...value })); };
  try {
    if (typeof msg.requestId !== 'string' || !msg.requestId || msg.requestId.length > 128) throw Error('graph_invalid_request');
    if (relay) {
      if (type !== 'cancelRelay') requireGraphAdmission();
      const service = liveRelay(store);
      if (strictTarget || !service) throw Error('graph_relay_unavailable');
      reply({ ok: true, relay: service.request(
        Object.fromEntries(Object.entries(msg).filter(([, value]) => value !== undefined)), isAgentTurnReserved, init) });
      return true;
    }
    if (type === 'getPendingApproval') {
      if (strictTarget) throw Error('agent_forbidden');
      reply({ ok: true, approval: lookupManagedApproval(store, msg) });
      return true;
    }
    if (detached) {
      if (strictTarget) throw Error('agent_forbidden');
      if (type === 'getIdleQueue') {
        reply({ ok: true, entries: idleQueueStatus(store, msg)
          .filter(entry => !pilot?.goal(msg.company, entry.goal)) });
        return true;
      }
      const command = () => detachedCommand(store, msg, init, isAgentTurnReserved);
      const receipt = await (type === 'sendDetached' || type === 'sendWhenIdle' ? duringGraphAdmission(command) : command());
      reply({ ok: true, receipt });
      return true;
    }
    if (type === 'registerAgentSuper') {
      if (strictTarget) throw Error('graph_super_registration_forbidden');
      const caller = findScopeCaller(msg.agentToken);
      if (!caller?.sessionId) throw Error('agent_forbidden');
      const sessionId = canonicalSessionId(caller.sessionId);
      const company = name(msg.company);
      // While scub111g is not legacy, a session that does not hold the company slot never takes the company slot, also
      // when it is empty, since the pilot super is registered before the freeze. It takes the ordinary slot in hub mode
      // only (Q1 (b)), and only when it and its own goal are disjoint from the pilot. Each refusal throws: answering
      // false would write the company slot.
      store.registerSuper(company, sessionId, caller.selection.providerId, caller.workspaceDir, checkSessions, node => {
        const pilot = company === PILOT_COMPANY ? readAuthority(pilotAuthority) : undefined;
        if (!pilot) return false;
        if (pilotNotHub()) throw Error('hub_s3b_only');
        if (!disjointFromPilot(pilot, sessionId)) throw Error('hub_s3b_only');
        if (node && pilot.goal(node.company, node.goal)) throw Error('hub_s3b_only');
        return true;
      });
      reply({ ok: true, sessionId });
      return true;
    }
    if (type === 'releaseAgentTurn') { cancelAgentClaim(ws); reply({ ok: true }); return true; }
    if (lifecycle) {
      if (strictTarget) throw Error('graph_scope_archive_forbidden');
      const hasToken = msg.agentToken !== undefined;
      if (hasToken && (type === 'listArchivedAgentScopes' || msg.expectedStatus !== undefined)) throw Error('graph_scope_archive_operator_required');
      const caller = hasToken ? findScopeCaller(msg.agentToken) : undefined;
      if (hasToken && !caller?.sessionId) throw Error('agent_forbidden');
      if (caller?.sessionId && store.isTransferEnrolled(caller.sessionId)) throw Error('graph_scope_archive_forbidden');
      const company = type === 'listArchivedAgentScopes' && msg.company === undefined ? undefined : name(msg.company);
      if (type === 'archiveAgentScope') {
        if (msg.expectedStatus !== undefined && msg.expectedStatus !== 'done') throw Error('graph_invalid_request');
        reply({ ok: true, archived: store.archiveScope(name(company), name(msg.goal), (scope, graph, archived) => {
          checkScope(scope);
          if (caller) requireScopeCoordinator(scope, graph, archived(), caller);
          archiveAdmission(scope, caller);
          if (msg.expectedStatus === 'done' && scope.data?.goal.status !== 'done') throw Error('graph_scope_archive_status_changed');
          return caller?.sessionId ?? null;
        }) });
      } else if (type === 'unarchiveAgentScope') {
        reply({ ok: true, scope: legacyScope(store.unarchiveScope(name(company), name(msg.goal), (scope, graph, archived) => {
          checkScope(scope);
          if (caller) requireScopeCoordinator(scope, graph, archived, caller);
        })) });
      } else {
        reply({ ok: true, archived: store.listArchivedScopes(company)
          .filter(scope => !pilot?.goal(scope.company, scope.goal)) });
      }
      return true;
    }
    const company = name(msg.company);
    if (type === 'filterLegacyAgentGoals') {
      if (!Array.isArray(msg.goals) || msg.goals.length > 1000) throw Error('graph_invalid_request');
      reply({ ok: true, goals: store.filterLegacyGoals(company, [...new Set(msg.goals.map(goal => bounded(goal, 80)))]
        .filter(goal => !pilot?.goal(company, goal))) });
      return true;
    }
    const goal = name(msg.goal);
    if (type === 'getAgentScope') { reply({ ok: true, scope: legacyScope(store.readScope(company, goal)) }); return true; }
    const caller = msg.agentToken === undefined ? undefined : agentCaller(msg.agentToken);
    const admitSlots = (scope: GraphScope, graph: StoredGraph, archived: ReadonlySet<string>, pending?: Reservation) => {
      if (pending) pending.checkPilot(graph); else checkScope(scope);
      if (strictTarget) throw Error('agent_forbidden');
      if (caller && agentCaller(msg.agentToken) === caller) requireScopeCoordinator(scope, graph, archived, caller);
      else if (caller || !hasApprovalHost(ws)) throw Error('agent_forbidden');
    };
    if (type === 'enableReviewSlots') {
      if ([...reservations.values()].some(r => r.fresh && r.company === company && r.goal === goal)) throw Error('graph_command_busy');
      reply({ ok: true, scope: legacyScope(store.enableReviewSlots(company, goal, integer(msg.expectedRevision), admitSlots)) });
      return true;
    }
    if (type === 'recordCorrection') {
      const result = store.recordCorrection(company, goal, name(msg.deliverable), name(msg.correctionId), admitSlots);
      reply({ ok: true, count: result.count, maximum: result.maximum, scope: legacyScope(result.scope) });
      return true;
    }
    if (type === 'updateAgentScope') {
      const data = msg.data === null ? null : scopeDocument(msg.data);
      const admit = (graph: StoredGraph, archived: () => ReadonlySet<string>) => {
        const scope = graph.scopes.find(scope => scope.company === company && scope.goal === goal);
        checkScope(scope);
        const current = scope?.data;
        const expanded = current?.reviewSlots === 2;
        const scopeChanged = JSON.stringify(current?.goal) !== JSON.stringify(data?.goal) ||
          JSON.stringify(current?.orchestratorConfiguration) !== JSON.stringify(data?.orchestratorConfiguration);
        if (scope && expanded && (scopeChanged || !caller)) admitSlots(scope, graph, archived());
        if (!caller) return;
        if (agentCaller(msg.agentToken) !== caller) throw Error('agent_forbidden');
        if (!expanded) checkTaskGoal(graph, archived(), caller, company, goal);
        // Metadata updates cannot manufacture worker/control grants or remove bindings.
        const before = current?.workers ?? {}, after = data?.workers ?? {};
        if (Object.keys(before).join() !== Object.keys(after).join()) throw Error('agent_forbidden');
        const changed: string[] = [];
        for (const [key, next] of Object.entries(after)) {
          const old = before[key];
          if (!old || ['sessionId', 'role', 'providerId', 'workspace'].some(field => next[field as keyof WorkerBinding] !== old[field as keyof WorkerBinding])) throw Error('agent_forbidden');
          if (JSON.stringify(next) !== JSON.stringify(old)) {
            changed.push(key);
            if (!next.sessionId || !graph.nodes.some(node => node.id === next.sessionId && node.providerId === next.providerId && sameWorkspace(node.workspace, next.workspace)) || !graph.edges.some(e => e.from === caller.sessionId && e.to === next.sessionId && e.kind !== 'peer')) throw Error('agent_forbidden');
          }
        }
        const owner = current?.orchestratorConfiguration?.sessionId;
        if (expanded ? !scopeChanged : owner && owner !== caller.sessionId) {
          const reservation = bySocket.get(ws);
          const binding = reservation && before[reservation.key];
          if (ws.readyState !== 1 || !reservation || reservation.fresh || reservations.get(keyOf(company, goal, reservation.key)) !== reservation
            || reservation.company !== company || reservation.goal !== goal || reservation.caller !== caller || reservation.token !== msg.agentToken
            || channel.getClientState(ws) !== reservation.state || channel.getViewingSessionId(ws)
            || !binding?.sessionId || reservation.state.sessionId !== binding.sessionId
            || reservation.state.selection.providerId !== binding.providerId || !sameWorkspace(reservation.state.workspaceDir, binding.workspace)
            || !graph.nodes.some(node => node.id === binding.sessionId && node.providerId === binding.providerId && sameWorkspace(node.workspace, binding.workspace))
            || !graph.edges.some(edge => edge.from === caller.sessionId && edge.to === binding.sessionId && edge.kind !== 'peer')
            || changed.length > 1 || changed.length === 1 && changed[0] !== reservation.key
            || !current || !data || JSON.stringify(current.goal) !== JSON.stringify(data.goal)
            || JSON.stringify(current.reviewCycles) !== JSON.stringify(data.reviewCycles)
            || JSON.stringify(current.orchestratorConfiguration) !== JSON.stringify(data.orchestratorConfiguration)) throw Error('agent_forbidden');
          return changed.length === 0;
        } else if (data?.orchestratorConfiguration?.sessionId && data.orchestratorConfiguration.sessionId !== caller.sessionId) throw Error('agent_forbidden');
      };
      reply({ ok: true, scope: legacyScope(store.updateScope(company, goal, data, integer(msg.expectedRevision), admit, msg.workerSlotsVersion)) }); return true;
    }
    const key = name(msg.key), id = keyOf(company, goal, key);
    if (type === 'reserveAgentTurn') {
      const scope = store.readScope(company, goal); if (!scope?.data) throw Error('graph_scope_missing');
      checkScope(scope);
      let state = channel.getClientState(ws); const fresh = msg.fresh === true;
      const binding = fresh ? worker(msg.worker) : undefined;
      const expanded = scope.data.reviewSlots === 2;
      let slotClaimId: string | undefined;
      if (!expanded && (msg.slotClaimId !== undefined || binding?.focus || binding?.slotClaimId ||
          binding?.slotLaunch || binding?.thinking !== undefined)) throw Error('graph_worker_slots_incompatible');
      if (expanded && binding && binding.role !== 'orchestrator') {
        if (msg.workerSlotsVersion !== 1 || !caller || binding.slotClaimId || binding.slotLaunch || binding.sessionId || binding.role === 'review' && !binding.focus ||
            (binding.role !== 'work' && binding.role !== 'review')) throw Error('graph_worker_slots_incompatible');
        slotClaimId = name(msg.slotClaimId);
        store.identitySnapshot((graph, archived) => admitSlots(scope, graph, archived));
        const existing = Object.prototype.hasOwnProperty.call(scope.data.workers, key) ? scope.data.workers[key] : undefined;
        const prior = reservations.get(id);
        if (!existing?.sessionId && prior?.ws === ws && prior.slotClaimId === slotClaimId && prior.caller === caller &&
            JSON.stringify(prior.binding) === JSON.stringify(binding)) {
          reply({ ok: true, sessionId: null, slotClaimId });
          return true;
        }
        if (existing) {
          if (existing.slotClaimId !== slotClaimId) throw Error('graph_worker_exists');
          if (!existing.sessionId) throw Error('graph_worker_claim_needs_reconciliation');
          const launch = existing.slotLaunch;
          if (!launch) throw Error('graph_worker_claim_unverifiable');
          if (!sameWorkspace(launch.workspace, binding.workspace) ||
              JSON.stringify({ ...launch, workspace: binding.workspace }) !== JSON.stringify(workerLaunch(binding))) throw Error('graph_worker_conflict');
          reply({ ok: true, sessionId: existing.sessionId, slotClaimId, replayed: true });
          return true;
        }
        const live = [...reservations.values()].filter(r => r.fresh && r.company === company && r.goal === goal);
        if (live.some(r => r.slotClaimId === slotClaimId) ||
            Object.values(scope.data.workers).some(w => w.slotClaimId === slotClaimId)) throw Error('graph_worker_conflict');
        const occupied = new Set(Object.entries(scope.data.workers).filter(([, w]) => w.role === binding.role).map(([k]) => k));
        for (const r of live) if (r.binding?.role === binding.role) occupied.add(r.key);
        if (occupied.size >= (binding.role === 'review' ? 2 : 1)) throw Error('graph_worker_conflict');
      }
      if (bySocket.has(ws) || reservations.has(id) || reservations.size >= 256) throw Error('graph_command_busy');
      if (binding) {
        if (caller?.sessionId && store.isTransferEnrolled(caller.sessionId)) throw Error('agent_forbidden');
        if (caller && scope.data.orchestratorConfiguration?.sessionId && scope.data.orchestratorConfiguration.sessionId !== caller.sessionId) throw Error('agent_forbidden');
        if (binding.role === 'orchestrator') {
          if (strictTarget) throw Error('agent_forbidden');
          store.requireTaskLaunch(company, goal, callerIdentity(taskCaller(caller, msg.scopeToken)), undefined, pilotGoal);
          if ([...reservations.values()].some(r => r.company === company && r.goal === goal && r.binding?.role === 'orchestrator')) {
            throw Error('graph_task_orchestrator_exists');
          }
        } else if (caller || Object.values(scope.data.workers).some(worker => worker.role === 'orchestrator')) {
          requireTaskGoal(store, caller, company, goal);
        }
        if (scope.data.workers[key]) throw Error('graph_worker_exists');
        if (!['work', 'review', 'orchestrator'].includes(binding.role) || binding.sessionId !== null ||
          (!slotClaimId && (!expanded || binding.role !== 'orchestrator') && Object.values(scope.data.workers).filter(w => w.role !== 'orchestrator').length >= 2) ||
          !slotClaimId && (
          Object.values(scope.data.workers).some(w => w.role === binding.role)
          || [...reservations.values()].some(r => r.company === company && r.goal === goal && r.fresh && r.binding?.role === binding.role))) throw Error('graph_worker_conflict');
        state = channel.moveToNewSession(ws); init(state);
        if (!sameWorkspace(state.workspaceDir, binding.workspace)) throw Error('graph_worker_conflict');
      } else {
        const binding = scope.data.workers[key];
        if (!binding?.sessionId || binding.sessionId !== state.sessionId || channel.getViewingSessionId(ws)) throw Error('graph_target_mismatch');
        if (expanded && !caller && !hasApprovalHost(ws)) throw Error('agent_forbidden');
        authorizeAgent(store, msg.agentToken, state, state.sessionId);
      }
      const r: Reservation = { ws, state, caller, token: msg.agentToken, scopeToken: binding?.role === 'orchestrator' ? msg.scopeToken : undefined, company, goal, key, fresh, binding, slotClaimId, registered: false,
        checkPilot(graph?: StoredGraph) {
          const current = pilotAuthority();
          if (!current) return;
          graph ??= store.snapshot({ readOnly: true });
          const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
          if (current.goal(company, goal) || graph.nodes.some(n => n.id === r.parentId && current.goal(n.company, n.goal)) ||
              [state.sessionId, caller?.sessionId, r.parentId, ...scopeSessions(scope?.data)].some(current.session)) throw Error('hub_s3b_only');
        },
        /** A task launch's authority again at the first provider write: a mode change after the link refuses the input. It ends at the bind, which checks the same authority in its own write. */
        checkLaunch() {
          if (r.binding?.role !== 'orchestrator' || r.bound) return;
          store.requireTaskLaunch(company, goal, callerIdentity(taskCaller(caller, r.scopeToken)), r.revision, pilotGoal);
        },
        isCompanySuper() {
          return !!caller?.sessionId && store.isCompanySuperRegistered(company, caller.sessionId);
        }, close() {
        if (reservations.get(id) !== r) return; reservations.delete(id); bySocket.delete(ws);
        if (r.fresh && !r.bound && r.binding?.role === 'orchestrator' && state.lastMessage) {
          endedLaunches.set(state, { launch: r, prompt: state.lastMessage.text });
        }
        r.off?.(); ws.removeListener('close', r.close);
        r.releaseOwner?.();
        if (r.slotBinding && !r.inputRequested) {
          try { store.releaseUnusedWorkerSlot(company, goal, key, r.slotBinding, r.checkPilot); }
          catch { /* Uncertain cleanup leaves the persisted claim fenced. */ }
        }
      } };
      reservations.set(id, r); bySocket.set(ws, r); ws.once('close', r.close);
      if (!fresh) { ownWorker(r); watchSettlement(r, channel); }
      reply({ ok: true, sessionId: state.sessionId ?? null, ...(slotClaimId && { slotClaimId }) }); return true;
    }
    const r = bySocket.get(ws);
    if (r?.registered && msg.workerSlotsVersion === 1 && r.slotClaimId && r.slotClaimId === msg.slotClaimId && r.company === company && r.goal === goal &&
        caller === r.caller && r.state === channel.getClientState(ws) && !r.inputRequested &&
        r.key === key && r.token === msg.agentToken && r.caller?.sessionId === canonicalSessionId(msg.parent) &&
        JSON.stringify(r.binding) === JSON.stringify(worker(msg.worker)) && !r.state.sessionId && !r.turnStarted) {
      r.checkSlot?.();
      reply({ ok: true, pending: true, scope: legacyScope(store.readScope(company, goal)) });
      return true;
    }
    if (!r || !r.fresh || r.registered || r.company !== company || r.goal !== goal || r.key !== key || r.token !== msg.agentToken || r.state !== channel.getClientState(ws)
      || r.state.sessionId || r.state.runtime || r.state.currentProc || channel.getViewingSessionId(ws)) throw Error('graph_assignment_required');
    if (caller?.sessionId && store.isTransferEnrolled(caller.sessionId)) throw Error('agent_forbidden');
    if (caller && caller.sessionId !== canonicalSessionId(msg.parent)) throw Error('agent_forbidden');
    if (!caller && (typeof msg.parent !== 'string' || !msg.parent.trim())) throw Error('graph_worker_parent_required');
    const binding = worker(msg.worker); const scope = store.readScope(company, goal);
    checkScope(scope);
    if (caller && scope?.data?.orchestratorConfiguration?.sessionId && scope.data.orchestratorConfiguration.sessionId !== caller.sessionId) throw Error('agent_forbidden');
    if (!scope?.data || JSON.stringify(binding) !== JSON.stringify(r.binding) || binding.sessionId !== null || binding.providerId !== r.state.selection.providerId || binding.model !== r.state.selection.model || binding.effort !== r.state.selection.effort
      || !sameWorkspace(binding.workspace, r.state.workspaceDir)) throw Error('graph_worker_conflict');
    if (Object.prototype.hasOwnProperty.call(scope.data.workers, key) ||
        !r.slotClaimId && Object.values(scope.data.workers).some(w => w.role === binding.role)) throw Error('graph_worker_conflict');
    if (r.slotClaimId && (msg.workerSlotsVersion !== 1 || msg.slotClaimId !== r.slotClaimId)) throw Error('graph_assignment_required');
    const expected = integer(msg.expectedRevision);
    const task = binding.role === 'orchestrator';
    if (task) {
      store.requireTaskLaunch(company, goal, callerIdentity(taskCaller(caller, r.scopeToken)), expected, pilotGoal);
    } else if (caller || Object.values(scope.data.workers).some(worker => worker.role === 'orchestrator')) {
      requireTaskGoal(store, caller, company, goal);
    }
    const slotBinding = r.slotClaimId ? { ...binding, slotClaimId: r.slotClaimId, slotLaunch: workerLaunch(binding) } : undefined;
    const saved = slotBinding ? store.prepareWorkerSlot(company, goal, key, slotBinding, admitSlots)
      : task ? scope : store.updateScope(company, goal, { ...scope.data, workers: { ...scope.data.workers, [key]: binding } }, expected);
    r.registered = true; r.binding = binding; r.revision = saved.revision;
    r.slotBinding = slotBinding;
    const selectionMatches = () => binding.providerId === r.state.selection.providerId &&
      binding.model === r.state.selection.model && binding.effort === r.state.selection.effort &&
      (binding.thinking === undefined || binding.thinking === r.state.selection.thinking) &&
      sameWorkspace(binding.workspace, r.state.workspaceDir);
    if (slotBinding) r.checkSlot = () => store.identitySnapshot((graph, archived) => {
      const current = graph.scopes.find(scope => scope.company === company && scope.goal === goal);
      if (current?.data?.reviewSlots !== 2 || reservations.get(id) !== r || ws.readyState !== 1 ||
          !selectionMatches() || !Object.prototype.hasOwnProperty.call(current.data.workers, key)) throw Error('graph_assignment_required');
      const held = current.data.workers[key];
      if (held.slotClaimId !== r.slotClaimId || held.sessionId !== (r.state.sessionId ?? null) ||
          JSON.stringify({ ...held, sessionId: null }) !== JSON.stringify(slotBinding)) throw Error('graph_assignment_required');
      admitSlots(current, graph, archived, r);
    });
    const parentId = canonicalSessionId(String(msg.parent));
    r.parentId = parentId;
    r.off = onAgentGraphChange((state, event) => {
      if (state !== r.state) return;
      if (r.state !== channel.getClientState(ws) || event?.type === 'clear') { r.close(); return; }
      recordTurnStart(r, event);
      if (event?.type !== 'sessionId' || !state.sessionId) return;
      try {
        if (!slotBinding) r.checkPilot();
        if (slotBinding && (!r.inputRequested || !selectionMatches())) throw Error('graph_assignment_required');
        if (r.caller && agentCaller(r.token) !== r.caller) throw Error('agent_forbidden');
        if (r.caller?.sessionId && store.isTransferEnrolled(r.caller.sessionId)) throw Error('agent_forbidden');
        const currentScope = store.readScope(company, goal);
        if (r.caller && currentScope?.data?.orchestratorConfiguration?.sessionId && currentScope.data.orchestratorConfiguration.sessionId !== r.caller.sessionId) throw Error('agent_forbidden');
        const previous = store.snapshot().nodes.find(n => n.id === parentId);
        const now = Date.now();
        const parentProviderId = r.caller?.selection.providerId ?? String(msg.parentProviderId);
        // A tokenless controller names a Codex parent by id only; Codex opens it only in its recorded cwd.
        const recorded = !previous && !r.caller && parentProviderId === 'codex' ? sessionRecord(parentId)?.cwd : undefined;
        const parent: GraphNode = previous ?? { id: parentId, providerId: parentProviderId, role: 'orchestrator', title: '', company, goal, workspace: r.caller?.workspaceDir ?? recorded ?? state.workspaceDir, createdAt: now, updatedAt: now };
        const child: GraphNode = { id: state.sessionId, providerId: binding.providerId, role: binding.role, title: binding.title, company, goal, workspace: binding.workspace, createdAt: now, updatedAt: now };
        const bound = task
          ? store.bindTaskOrchestrator(company, goal, key, callerIdentity(taskCaller(r.caller, r.scopeToken)), child, binding, r.revision!, pilotGoal)
          : store.bindWorker(company, goal, key, parent, child, r.revision!, slotBinding
            ? { binding: slotBinding, admit: (scope, graph, archived) => admitSlots(scope, graph, archived, r) } : undefined);
        r.bound = true;
        endedLaunches.delete(state);
        ownWorker(r);
        store.recordForward(parent.id, child.id, 'Parent input');
        r.off?.(); watchSettlement(r, channel);
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentRegistration', ok: true, key, sessionId: state.sessionId, scope: legacyScope(bound) }));
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const reason = /^(?:graph_|invalid_graph_)[a-z_]{1,64}$/.test(message) || message === 'agent_forbidden'
          ? message : 'unexpected_error';
        console.warn('[argus] Worker registration failed (%s/%s/%s): %s', company, goal, key, reason);
        if (task && !r.bound) refusedTaskBinds.add(r);
        r.close();
        state.runtime?.dispose();
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentRegistration', ok: false, error: {
          code: task && reason.startsWith('graph_task_') ? reason : 'graph_assignment_failed', message: 'Cannot register worker',
        } }));
      }
    });
    reply({ ok: true, pending: true, scope: legacyScope(saved) });
  } catch (error) {
    const code = error instanceof Error ? error.message : 'graph_command_failed';
    const message = code === 'graph_worker_parent_required' ? 'Worker registration requires the current parent session identity'
      : code === 'hub_s3b_only' ? 'This pilot command requires S3b' : 'Cannot apply controller command';
    reply({ ok: false, error: { code, message } });
  }
  return true;
}
