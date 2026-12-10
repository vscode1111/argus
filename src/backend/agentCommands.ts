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
import { name, bounded, scopeDocument, worker, integer, type WorkerBinding } from './agentGraphValidation';
import { onAgentGraphChange } from './agentGraphLive';
import { sameWorkspace } from './providers/store';

interface Reservation { ws: WebSocket; state: SessionState; releaseOwner?: () => void; caller?: SessionState; token?: unknown; scopeToken?: unknown; company: string; goal: string; key: string; fresh: boolean; registered: boolean; binding?: WorkerBinding; revision?: number; inputAdmitted?: boolean; turnStarted?: boolean; off?: () => void; close(): void }
function legacyScope(scope: GraphScope | null | undefined) {
  if (!scope?.data?.orchestratorConfiguration) return scope ?? null;
  return { ...scope, data: { ...scope.data, coordinatorConfiguration: scope.data.orchestratorConfiguration } };
}
const reservations = new Map<string, Reservation>();
const bySocket = new WeakMap<WebSocket, Reservation>();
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
      store.requireTaskLaunch(claim.company, claim.goal, callerIdentity(taskCaller(caller, claim.scopeToken)), claim.revision);
    } else {
      requireTaskGoal(store, caller, claim.company, claim.goal);
    }
    return;
  }
  throw Error('agent_forbidden');
}
export function cancelAgentClaim(ws: WebSocket) { bySocket.get(ws)?.close(); }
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

export async function handleAgentCommand(ws: WebSocket, channel: Channel, msg: Record<string, unknown>, store: AgentGraph, init: (state: SessionState) => void, strictTarget = false): Promise<boolean> {
  const type = String(msg.type);
  const freshLink = type === 'linkAgents' && msg.child === null;
  const lifecycle = ['archiveAgentScope', 'unarchiveAgentScope', 'listArchivedAgentScopes'].includes(type);
  if (!freshLink && !lifecycle && !['registerAgentSuper', 'getAgentScope', 'filterLegacyAgentGoals', 'updateAgentScope', 'reserveAgentTurn', 'releaseAgentTurn'].includes(type)) return false;
  const reply = (value: object) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentGraph', requestId: msg.requestId, ...value })); };
  try {
    if (typeof msg.requestId !== 'string' || !msg.requestId || msg.requestId.length > 128) throw Error('graph_invalid_request');
    if (type === 'registerAgentSuper') {
      if (strictTarget) throw Error('graph_super_registration_forbidden');
      const caller = findScopeCaller(msg.agentToken);
      if (!caller?.sessionId) throw Error('agent_forbidden');
      const sessionId = canonicalSessionId(caller.sessionId);
      store.registerSuper(name(msg.company), sessionId, caller.selection.providerId, caller.workspaceDir);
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
          if (caller) requireScopeCoordinator(scope, graph, archived(), caller);
          archiveAdmission(scope, caller);
          if (msg.expectedStatus === 'done' && scope.data?.goal.status !== 'done') throw Error('graph_scope_archive_status_changed');
          return caller?.sessionId ?? null;
        }) });
      } else if (type === 'unarchiveAgentScope') {
        reply({ ok: true, scope: legacyScope(store.unarchiveScope(name(company), name(msg.goal), caller
          ? (scope, graph, archived) => requireScopeCoordinator(scope, graph, archived, caller)
          : undefined)) });
      } else {
        reply({ ok: true, archived: store.listArchivedScopes(company) });
      }
      return true;
    }
    const company = name(msg.company);
    if (type === 'filterLegacyAgentGoals') {
      if (!Array.isArray(msg.goals) || msg.goals.length > 1000) throw Error('graph_invalid_request');
      reply({ ok: true, goals: store.filterLegacyGoals(company, [...new Set(msg.goals.map(goal => bounded(goal, 80)))]) });
      return true;
    }
    const goal = name(msg.goal);
    if (type === 'getAgentScope') { reply({ ok: true, scope: legacyScope(store.readScope(company, goal)) }); return true; }
    const caller = msg.agentToken === undefined ? undefined : agentCaller(msg.agentToken);
    if (type === 'updateAgentScope') {
      const data = msg.data === null ? null : scopeDocument(msg.data);
      const admit = caller ? (graph: StoredGraph, archived: () => ReadonlySet<string>) => {
        if (agentCaller(msg.agentToken) !== caller) throw Error('agent_forbidden');
        checkTaskGoal(graph, archived(), caller, company, goal);
        const current = graph.scopes.find(scope => scope.company === company && scope.goal === goal)?.data;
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
        if (owner && owner !== caller.sessionId) {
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
      } : undefined;
      reply({ ok: true, scope: legacyScope(store.updateScope(company, goal, data, integer(msg.expectedRevision), admit)) }); return true;
    }
    const key = name(msg.key), id = keyOf(company, goal, key);
    if (type === 'reserveAgentTurn') {
      if (bySocket.has(ws) || reservations.has(id) || reservations.size >= 256) throw Error('graph_command_busy');
      const scope = store.readScope(company, goal); if (!scope?.data) throw Error('graph_scope_missing');
      let state = channel.getClientState(ws); const fresh = msg.fresh === true;
      const binding = fresh ? worker(msg.worker) : undefined;
      if (binding) {
        if (caller?.sessionId && store.isTransferEnrolled(caller.sessionId)) throw Error('agent_forbidden');
        if (caller && scope.data.orchestratorConfiguration?.sessionId && scope.data.orchestratorConfiguration.sessionId !== caller.sessionId) throw Error('agent_forbidden');
        if (binding.role === 'orchestrator') {
          if (strictTarget) throw Error('agent_forbidden');
          store.requireTaskLaunch(company, goal, callerIdentity(taskCaller(caller, msg.scopeToken)));
          if ([...reservations.values()].some(r => r.company === company && r.goal === goal && r.binding?.role === 'orchestrator')) {
            throw Error('graph_task_orchestrator_exists');
          }
        } else if (caller || Object.values(scope.data.workers).some(worker => worker.role === 'orchestrator')) {
          requireTaskGoal(store, caller, company, goal);
        }
        if (scope.data.workers[key]) throw Error('graph_worker_exists');
        if (!['work', 'review', 'orchestrator'].includes(binding.role) || binding.sessionId !== null ||
          Object.values(scope.data.workers).filter(w => w.role !== 'orchestrator').length >= 2 ||
          Object.values(scope.data.workers).some(w => w.role === binding.role)
          || [...reservations.values()].some(r => r.company === company && r.goal === goal && r.fresh && r.binding?.role === binding.role)) throw Error('graph_worker_conflict');
        state = channel.moveToNewSession(ws); init(state);
        if (!sameWorkspace(state.workspaceDir, binding.workspace)) throw Error('graph_worker_conflict');
      } else {
        const binding = scope.data.workers[key];
        if (!binding?.sessionId || binding.sessionId !== state.sessionId || channel.getViewingSessionId(ws)) throw Error('graph_target_mismatch');
        authorizeAgent(store, msg.agentToken, state, state.sessionId);
      }
      const r: Reservation = { ws, state, caller, token: msg.agentToken, scopeToken: binding?.role === 'orchestrator' ? msg.scopeToken : undefined, company, goal, key, fresh, binding, registered: false, close() {
        if (reservations.get(id) !== r) return; reservations.delete(id); bySocket.delete(ws); r.off?.(); ws.removeListener('close', r.close);
        r.releaseOwner?.();
      } };
      reservations.set(id, r); bySocket.set(ws, r); ws.once('close', r.close);
      if (!fresh) { ownWorker(r); watchSettlement(r, channel); }
      reply({ ok: true, sessionId: state.sessionId ?? null }); return true;
    }
    const r = bySocket.get(ws);
    if (!r || !r.fresh || r.registered || r.company !== company || r.goal !== goal || r.key !== key || r.token !== msg.agentToken || r.state !== channel.getClientState(ws)
      || r.state.sessionId || r.state.runtime || r.state.currentProc || channel.getViewingSessionId(ws)) throw Error('graph_assignment_required');
    if (caller?.sessionId && store.isTransferEnrolled(caller.sessionId)) throw Error('agent_forbidden');
    if (caller ? caller.sessionId !== canonicalSessionId(msg.parent) : typeof msg.parent !== 'string') throw Error('agent_forbidden');
    const binding = worker(msg.worker); const scope = store.readScope(company, goal);
    if (caller && scope?.data?.orchestratorConfiguration?.sessionId && scope.data.orchestratorConfiguration.sessionId !== caller.sessionId) throw Error('agent_forbidden');
    if (!scope?.data || JSON.stringify(binding) !== JSON.stringify(r.binding) || binding.sessionId !== null || binding.providerId !== r.state.selection.providerId || binding.model !== r.state.selection.model || binding.effort !== r.state.selection.effort
      || !sameWorkspace(binding.workspace, r.state.workspaceDir)) throw Error('graph_worker_conflict');
    if (scope.data.workers[key] || Object.values(scope.data.workers).some(w => w.role === binding.role)) throw Error('graph_worker_conflict');
    const expected = integer(msg.expectedRevision);
    const task = binding.role === 'orchestrator';
    if (task) {
      store.requireTaskLaunch(company, goal, callerIdentity(taskCaller(caller, r.scopeToken)), expected);
    } else if (caller || Object.values(scope.data.workers).some(worker => worker.role === 'orchestrator')) {
      requireTaskGoal(store, caller, company, goal);
    }
    const saved = task ? scope : store.updateScope(company, goal, { ...scope.data, workers: { ...scope.data.workers, [key]: binding } }, expected);
    r.registered = true; r.binding = binding; r.revision = saved.revision;
    const parentId = canonicalSessionId(String(msg.parent));
    r.off = onAgentGraphChange((state, event) => {
      if (state !== r.state) return;
      if (r.state !== channel.getClientState(ws) || event?.type === 'clear') { r.close(); return; }
      recordTurnStart(r, event);
      if (event?.type !== 'sessionId' || !state.sessionId) return;
      try {
        if (r.caller && agentCaller(r.token) !== r.caller) throw Error('agent_forbidden');
        if (r.caller?.sessionId && store.isTransferEnrolled(r.caller.sessionId)) throw Error('agent_forbidden');
        const currentScope = store.readScope(company, goal);
        if (r.caller && currentScope?.data?.orchestratorConfiguration?.sessionId && currentScope.data.orchestratorConfiguration.sessionId !== r.caller.sessionId) throw Error('agent_forbidden');
        const previous = store.snapshot().nodes.find(n => n.id === parentId);
        const now = Date.now();
        const parent: GraphNode = previous ?? { id: parentId, providerId: r.caller?.selection.providerId ?? String(msg.parentProviderId), role: 'orchestrator', title: '', company, goal, workspace: r.caller?.workspaceDir ?? state.workspaceDir, createdAt: now, updatedAt: now };
        const child: GraphNode = { id: state.sessionId, providerId: binding.providerId, role: binding.role, title: binding.title, company, goal, workspace: binding.workspace, createdAt: now, updatedAt: now };
        const bound = task
          ? store.bindTaskOrchestrator(company, goal, key, callerIdentity(taskCaller(r.caller, r.scopeToken)), child, binding, r.revision!)
          : store.bindWorker(company, goal, key, parent, child, r.revision!);
        ownWorker(r);
        store.recordForward(parent.id, child.id, 'Parent input');
        r.off?.(); watchSettlement(r, channel);
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentRegistration', ok: true, key, sessionId: state.sessionId, scope: legacyScope(bound) }));
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const reason = /^(?:graph_|invalid_graph_)[a-z_]{1,64}$/.test(message) || message === 'agent_forbidden'
          ? message : 'unexpected_error';
        console.warn('[argus] Worker registration failed (%s/%s/%s): %s', company, goal, key, reason);
        r.close();
        state.runtime?.dispose();
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentRegistration', ok: false, error: {
          code: task && reason.startsWith('graph_task_') ? reason : 'graph_assignment_failed', message: 'Cannot register worker',
        } }));
      }
    });
    reply({ ok: true, pending: true, scope: legacyScope(saved) });
  } catch (error) { reply({ ok: false, error: { code: error instanceof Error ? error.message : 'graph_command_failed', message: 'Cannot apply controller command' } }); }
  return true;
}
