import type { IncomingMessage, ServerResponse } from 'http';
import { canonicalSessionId } from '../shared/sessionId';
import { agentGraphService } from './agentGraphRequests';
import { workspaceIdentity, type GraphNode, type WorkerBinding } from './agentGraphValidation';
import type { GraphScope, StoredGraph } from './agentGraph';
import { ownsTaskScope } from './agentGraph';
import { findAgentState, listAgentStates } from './channel';
import { isLocalServiceRequest } from './localServiceRequest';
import { provider } from './providers/registry';
import type { SessionState } from './sessionState';

const IDENTITY_ERROR = 'Agent identity unavailable';

export async function agentIdentity(token: unknown) {
  const state = findAgentState(token);
  if (!state) return { error: IDENTITY_ERROR };
  const sessionId = state.sessionId ?? null;
  const providerId = state.selection.providerId;
  const workspace = state.workspaceDir;
  let title = '';
  if (sessionId) {
    try { title = (await provider(providerId).list(workspace)).find(session => session.id === sessionId)?.title ?? ''; }
    catch { /* Unavailable metadata does not invalidate a live entry. */ }
  }
  if (findAgentState(token) !== state || (state.sessionId ?? null) !== sessionId
    || state.selection.providerId !== providerId || state.workspaceDir !== workspace) return { error: IDENTITY_ERROR };
  return { sessionId, providerId, workspace, title };
}

type AgentScope =
  | { status: 'unknown' }
  | { status: 'verified'; sessionId: string; company: string; role: 'work' | 'review' | 'orchestrator'; goal: string };
const unknownScope: AgentScope = { status: 'unknown' };

function resolveAgentScope(state: SessionState, graph: StoredGraph, archived: ReadonlySet<string>): AgentScope {
  const id = canonicalSessionId(state.sessionId);
  if (!id || archived.has(id)) return unknownScope;
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const node = nodes.get(id);
  if (!node || node.providerId !== state.selection.providerId ||
    workspaceIdentity(node.workspace) !== workspaceIdentity(state.workspaceDir)) return unknownScope;

  const bindings = new Map<string, { scope: GraphScope; worker: WorkerBinding } | null>();
  for (const scope of graph.scopes) {
    if (!scope.data) continue;
    for (const worker of Object.values(scope.data.workers)) {
      if (worker.sessionId) bindings.set(worker.sessionId, bindings.has(worker.sessionId) ? null : { scope, worker });
    }
  }
  function eligibleWorker(workerNode: GraphNode | undefined) {
    if (!workerNode) return;
    const binding = bindings.get(workerNode.id);
    if (!binding) return;
    const { scope, worker } = binding;
    const { role } = worker;
    if ((role === 'work' || role === 'review') && workerNode.role === role &&
      workerNode.company === scope.company && workerNode.goal === scope.goal &&
      workerNode.providerId === worker.providerId && workspaceIdentity(workerNode.workspace) === workspaceIdentity(worker.workspace) &&
      !archived.has(workerNode.id)) {
      return { scope, role };
    }
  }
  const own = eligibleWorker(node);
  if (own) return { status: 'verified', sessionId: id, company: own.scope.company, role: own.role, goal: own.scope.goal };
  const task = bindings.get(id);
  if (task && ownsTaskScope(task.scope, graph, { id, providerId: state.selection.providerId, workspace: state.workspaceDir })) {
    return { status: 'verified', sessionId: id, company: task.scope.company, role: 'orchestrator', goal: task.scope.goal };
  }
  if (bindings.has(id) || node.role !== 'orchestrator') return unknownScope;

  const supported = new Set<GraphScope>();
  for (const edge of graph.edges) {
    if (edge.from !== id || edge.kind === 'peer') continue;
    const child = eligibleWorker(nodes.get(edge.to));
    if (child) supported.add(child.scope);
  }
  let match: AgentScope = unknownScope;
  for (const { company, goal, data } of supported) {
    const coordinator = data?.orchestratorConfiguration?.sessionId;
    if (node.company !== company || (coordinator === undefined ? node.goal !== goal : coordinator !== id)) continue;
    if (match.status === 'verified') return unknownScope;
    match = { status: 'verified', sessionId: id, company, role: 'orchestrator', goal };
  }
  return match;
}

export function findScopeCaller(token: unknown): SessionState | undefined {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) return;
  return listAgentStates().find(item => item.agentScopeToken === token);
}

export function serveAgentScope(req: IncomingMessage, res: ServerResponse): void {
  const reply = (status: number, value: AgentScope | { error: string }) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  // A loopback Host also blocks browser requests arriving through DNS rebinding.
  if (!isLocalServiceRequest(req)) {
    return reply(403, { error: 'Local agent scope access only' });
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return reply(405, { error: 'Use GET for agent scope' });
  }
  const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  const state = findScopeCaller(token);
  if (!state) return reply(401, { error: 'Agent scope authentication required' });
  if (new URL(req.url ?? '/', 'http://localhost').searchParams.has('sessionId')) {
    return reply(400, { error: 'Omit sessionId when using an agent token' });
  }
  try {
    const store = agentGraphService().store;
    reply(200, store.identitySnapshot((graph, archived) => resolveAgentScope(state, graph, archived)));
  }
  catch { reply(503, { error: 'Agent scope unavailable' }); }
}
