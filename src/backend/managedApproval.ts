import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { WebSocket } from 'ws';
import type { ProviderInteraction } from '../shared/provider';
import type { AgentGraph, GraphNode, StoredGraph } from './agentGraph';
import { agentGraphService } from './agentGraphRequests';
import { graphNode, type EdgeKind } from './agentGraphValidation';
import { findAgentState, listAgentStates } from './channel';
import { ownsDetachedStore } from './detachedOwner';
import { sameWorkspace } from './providers/store';
import type { SessionState } from './sessionState';

const hostAuthority = new WeakMap<WebSocket, () => boolean>();
const protectedRequests = new WeakSet<ProviderInteraction>();
const proofKey = randomBytes(32);

function managedApprovalsEnabled(): boolean {
  return process.env.ARGUS_MANAGED_APPROVALS === '1';
}

export function managedApprovalAvailable(store: AgentGraph): boolean {
  return managedApprovalsEnabled() && ownsDetachedStore(store.file);
}

export function registerApprovalHost(ws: WebSocket, admits?: () => boolean): void {
  if (admits) hostAuthority.set(ws, admits);
}

export function isManagedCodexSession(sessionId: string | undefined): boolean {
  if (!managedApprovalsEnabled() || !sessionId?.startsWith('codex:')) return false;
  try {
    const { store } = agentGraphService();
    if (!store.sealedVersion) return false;
    return managedWorker(store.snapshot({ readOnly: true }), sessionId);
  } catch { return true; } // Unavailable classification cannot authorize disclosure.
}

function managedWorker(graph: StoredGraph, id: string): boolean {
  const node = graph.nodes.find(n => n.id === id);
  return node?.role === 'work' || node?.role === 'review' ||
    graph.scopes.some(scope => Object.values(scope.data?.workers ?? {}).some(w => w.sessionId === id && w.role !== 'orchestrator'));
}

function approvalSupervisor(graph: StoredGraph, archived: ReadonlySet<string>, caller: SessionState, child: GraphNode): GraphNode | undefined {
  const parent = graph.nodes.find(node => node.id === caller.sessionId);
  if (parent && parent.id !== child.id && parent.company === child.company &&
      parent.providerId === caller.selection.providerId && sameWorkspace(parent.workspace, caller.workspaceDir) &&
      !archived.has(parent.id) && !archived.has(child.id)) return parent;
}

export function checkApprovalRelationshipMutation(
  ws: WebSocket, store: AgentGraph, from: string, to: string, kind: EdgeKind, caller: SessionState | undefined, nodes: unknown[],
): void {
  if (!managedApprovalsEnabled() || !store.sealedVersion || kind === 'peer' || !to.startsWith('codex:') || hasApprovalHost(ws)) return;
  store.identitySnapshot((graph, archived) => {
    const proposed = nodes.map(graphNode).find(node => node.id === to);
    if (!managedWorker(graph, to) && proposed?.role !== 'work' && proposed?.role !== 'review') return;
    const child = graph.nodes.find(node => node.id === to);
    // A parent can manage an existing assignment. Minting or restoring an edge
    // through this generic request requires the enrolled operator.
    if (!caller || caller.sessionId !== from || !child || !approvalSupervisor(graph, archived, caller, child) ||
        !graph.edges.some(edge => edge.from === from && edge.to === to && edge.kind === kind && edge.grantId)) {
      throw Error('graph_forbidden');
    }
  });
}

export function isProtectedApproval(state: SessionState, request = state.interaction): boolean {
  if (request?.kind !== 'approval' || request.operation?.kind !== 'command') return false;
  if (protectedRequests.has(request)) return true;
  if (!isManagedCodexSession(state.sessionId)) return false;
  protectedRequests.add(request);
  return true;
}

// A legacy command record has the name but no kind. An MCP call's name is its server's own, so an MCP
// tool named commandExecution is not a command.
export function isCommandTool(call: object): boolean {
  const kind = 'kind' in call ? call.kind : undefined;
  return kind === 'command' || kind !== 'mcp' && 'name' in call && call.name === 'commandExecution';
}

export function summarizeCommandTool<T extends object>(call: T): T {
  const { id, kind, exitCode, outcome, error } = call as Record<string, unknown>;
  return { id, kind, exitCode, outcome, error, name: 'commandExecution', input: {} } as T;
}

export function projectApprovalHistory<T extends { blocks?: Array<{ type: string; call?: object }> }>(
  ws: WebSocket, sessionId: string | undefined, messages: T[],
): T[] {
  if (hasApprovalHost(ws) || !isManagedCodexSession(sessionId)) return messages;
  return messages.map(message => message.blocks?.some(block => block.call && isCommandTool(block.call)) ?
    { ...message, blocks: message.blocks.map(block => block.call && isCommandTool(block.call) ?
      { ...block, call: summarizeCommandTool(block.call) } : block) } : message);
}

export function hasApprovalHost(ws: WebSocket): boolean {
  return hostAuthority.get(ws)?.() === true;
}

export function projectApproval(ws: WebSocket | undefined, state: SessionState): ProviderInteraction | null | undefined {
  const request = state.interaction;
  if (!request || !isProtectedApproval(state, request) || ws && hasApprovalHost(ws)) return request;
  return { id: request.id, kind: 'approval', title: request.title, options: request.options, protectedApproval: 1 };
}

function pendingApproval(store: AgentGraph, state: SessionState, id: unknown) {
  const request = state.interaction;
  const operation = request?.operation;
  const turn = typeof id === 'string' && id === request?.id ? state.runtime?.pendingCommandTurn?.(id) : undefined;
  const sessionId = state.sessionId;
  if (!sessionId?.startsWith('codex:') || !turn || request?.kind !== 'approval' || operation?.kind !== 'command' ||
      !managedApprovalAvailable(store) ||
      typeof operation?.command !== 'string' || !operation.command || Buffer.byteLength(operation.command) > 32 * 1024 ||
      typeof operation.cwd !== 'string' || !operation.cwd || Buffer.byteLength(operation.cwd) > 4096) return;
  return { request, operation, turn, sessionId };
}

function approvalAssignment(graph: StoredGraph, archived: ReadonlySet<string>, state: SessionState, sessionId: string) {
  const child = graph.nodes.find(node => node.id === sessionId);
  const scope = graph.scopes.find(scope => scope.company === child?.company && scope.goal === child.goal);
  if (!child || !scope || (child.role !== 'work' && child.role !== 'review') || child.userStopped ||
      child.providerId !== 'codex' || archived.has(child.id) || !sameWorkspace(child.workspace, state.workspaceDir)) return;
  const bindings = Object.entries(scope.data?.workers ?? {}).filter(([, worker]) => worker.sessionId === sessionId);
  if (bindings.length !== 1) return;
  const [key, binding] = bindings[0];
  if (binding.providerId !== 'codex' || child.role !== binding.role || !sameWorkspace(child.workspace, binding.workspace)) return;
  return { child, scope, key };
}

function approvalGrants(graph: StoredGraph, from: string, to: string): string[] {
  return graph.edges.flatMap(edge => edge.from === from && edge.to === to && edge.kind !== 'peer' && edge.grantId ? [edge.grantId] : []).sort();
}

export function managedApprovalWakeups(store: AgentGraph, state: SessionState, id: string) {
  const pending = pendingApproval(store, state, id);
  if (!pending) return [];
  const { sessionId, turn } = pending;
  return store.identitySnapshot((graph, archived) => {
    const assignment = approvalAssignment(graph, archived, state, sessionId);
    if (!assignment || !ownsDetachedStore(store.file)) return [];
    const { child, scope, key } = assignment;
    const parents = new Set(graph.edges.filter(edge => edge.to === sessionId && edge.kind !== 'peer' && edge.grantId).map(edge => edge.from));
    return graph.nodes.flatMap(node => {
      // Only these adapters implement approval admission at both native write paths.
      if (!parents.has(node.id) || node.company !== child.company || node.userStopped || archived.has(node.id) ||
          (node.providerId !== 'claude' && node.providerId !== 'codex')) return [];
      const identity = JSON.stringify([graph.storeId, scope.company, scope.goal, scope.revision, key,
        node.id, node.createdAt, node.stopGeneration, node.providerId, node.workspace,
        child.id, child.createdAt, child.stopGeneration, approvalGrants(graph, node.id, child.id), turn, id]);
      return [{ node, identity, company: scope.company, goal: scope.goal, key, sessionId }];
    });
  });
}

function currentApproval(store: AgentGraph, state: SessionState, token: unknown, id: unknown) {
  const pending = pendingApproval(store, state, id);
  const caller = findAgentState(token);
  if (!pending || !caller?.sessionId) throw Error('approval_unavailable');
  const { request, operation, turn, sessionId } = pending;
  return store.identitySnapshot((graph, archived) => {
    const assignment = approvalAssignment(graph, archived, state, sessionId);
    if (!assignment) throw Error('approval_unavailable');
    const { child, scope, key } = assignment;
    const parent = approvalSupervisor(graph, archived, caller, child);
    const grants = parent && approvalGrants(graph, parent.id, sessionId);
    if (!parent || !grants?.length || !ownsDetachedStore(store.file)) throw Error('approval_unavailable');
    const proof = createHmac('sha256', proofKey).update(JSON.stringify([graph.storeId, scope.company, scope.goal, key, scope.revision,
      parent.id, parent.createdAt, child.id, child.createdAt, child.stopGeneration, grants,
      turn, request.id, operation.command, operation.cwd, request.options])).digest('hex');
    return { company: scope.company, goal: scope.goal, key, approval: { id: request.id, options: request.options, operation, proof } };
  });
}

export function lookupManagedApproval(store: AgentGraph, message: Record<string, unknown>) {
  const states = listAgentStates().filter(state => state.sessionId === message.sessionId);
  if (message.version !== 1 || states.length !== 1) throw Error('approval_unavailable');
  const current = currentApproval(store, states[0], message.agentToken, message.interactionId);
  if (current.company !== message.company || current.goal !== message.goal || current.key !== message.key) throw Error('approval_unavailable');
  return current.approval;
}

/** A-GRANT: the holder-grant check of an offline answer. None until a grant module installs one, so nothing changes by default. */
let grantAnswerCheck: ((state: SessionState, message: Record<string, unknown>) => string | undefined) | undefined;
export function setGrantAnswerCheck(check: typeof grantAnswerCheck): void { grantAnswerCheck = check; }

export function checkManagedApprovalAnswer(ws: WebSocket, state: SessionState, message: Record<string, unknown>): void {
  if (message.grantProof !== undefined) {
    // A grant proof is the only credential of this path: it never rides along with the edge proof.
    if (message.approvalProof !== undefined) throw Error('approval_proof_ambiguous');
    const code = grantAnswerCheck ? grantAnswerCheck(state, message) : 'approval_unavailable';
    if (code) throw Error(code);
    return;
  }
  if (!isProtectedApproval(state)) {
    if (message.approvalProof !== undefined) throw Error('approval_unavailable');
    return;
  }
  if (message.agentToken === undefined && hasApprovalHost(ws)) return;
  const supplied = message.approvalProof;
  if (typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied)) throw Error('approval_proof_required');
  const { approval } = currentApproval(agentGraphService().store, state, message.agentToken, message.id);
  const decision = (message.response as { decision?: unknown } | undefined)?.decision;
  if (!timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(approval.proof, 'hex')) ||
      (decision !== 'accept' && decision !== 'decline') || !approval.options?.includes(decision)) throw Error('approval_unavailable');
}
