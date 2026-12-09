import { createHash } from 'crypto';
import type { GraphEdge, StoredGraph } from './agentGraph';
import { canonicalSessionId } from '../shared/sessionId';
import { integer, name, sessionId, workspace, workspaceIdentity, record, fields } from './agentGraphValidation';

interface Identity { id: string; providerId: string; workspace: string }
export interface TransferSnapshot { graph: StoredGraph; archivedIds: string[]; registrations: { company: string; sessionId: string }[] }
export interface TransferPreviewRequest { company: string; goal: string; source: Identity; target: Identity; selection: string | { key: string }; storeId: string; storeRevision: number; scopeRevision: number }

/** Internal structural preview only. It does not establish operator authority or native target existence. */
export function previewTransfer(snapshot: TransferSnapshot, input: TransferPreviewRequest, enrollment?: { fingerprint: string }) {
  const company = name(input.company), goal = name(input.goal), graph = snapshot.graph;
  if (typeof input.storeId !== 'string' || !input.storeId || input.storeId !== graph.storeId || integer(input.storeRevision) !== graph.storeRevision) throw Error('graph_transfer_revision_conflict');
  const scopes = graph.scopes.filter(value => value.company === company && value.goal === goal);
  if (scopes.length !== 1) throw Error('graph_transfer_scope_conflict');
  const scope = scopes[0];
  if (!scope?.data || scope.revision !== integer(input.scopeRevision) || scope.data.goal.status === 'done') throw Error('graph_transfer_scope_conflict');
  const identity = (value: Identity) => ({ id: sessionId(value.id), providerId: value.providerId, workspace: workspaceIdentity(workspace(value.workspace)) });
  const source = identity(input.source), target = identity(input.target);
  if (source.id === target.id || scope.data.orchestratorConfiguration?.sessionId !== source.id) throw Error('graph_transfer_owner_conflict');
  const archived = new Set(snapshot.archivedIds.map(canonicalSessionId));
  let targetEnrollment: { id: string; providerId: string; workspace: string; fingerprint: string } | undefined;
  for (const item of [source, target]) {
    const matches = graph.nodes.filter(candidate => candidate.id === item.id), node = matches[0];
    if (item === target && matches.length === 0 && enrollment && /^[a-f0-9]{64}$/.test(enrollment.fingerprint)) {
      if (archived.has(item.id) || snapshot.registrations.some(registration => registration.sessionId === item.id)
        || graph.scopes.some(other => other.data?.orchestratorConfiguration?.sessionId === item.id || Object.values(other.data?.workers ?? {}).some(worker => worker.sessionId === item.id))) throw Error('graph_transfer_identity_conflict');
      targetEnrollment = { ...item, fingerprint: enrollment.fingerprint };
      continue;
    }
    if (matches.length !== 1 || node.role !== 'orchestrator' || node.company !== company || node.goal !== goal || node.providerId !== item.providerId || workspaceIdentity(node.workspace) !== item.workspace || archived.has(item.id) || snapshot.registrations.some(registration => registration.sessionId === item.id)) throw Error('graph_transfer_identity_conflict');
    if (graph.scopes.some(other => (other !== scope && other.data?.orchestratorConfiguration?.sessionId === item.id) || Object.values(other.data?.workers ?? {}).some(worker => worker.sessionId === item.id))) throw Error('graph_transfer_identity_conflict');
  }
  const entries = Object.entries(scope.data.workers).filter(([, worker]) => worker.role === 'work' || worker.role === 'review');
  const batch = input.selection === 'all';
  const selectedKey = input.selection && typeof input.selection === 'object' ? record(input.selection) : undefined;
  if (selectedKey) fields(selectedKey, ['key']);
  const selection = batch ? undefined : name(selectedKey ? selectedKey.key : input.selection);
  const selected = batch ? entries : entries.filter(([key]) => key === selection);
  if (!selected.length || selected.some(([, worker]) => !worker.sessionId)) throw Error('graph_transfer_binding_conflict');
  const workers = selected.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, worker]) => {
    const id = worker.sessionId!;
    const matches = graph.nodes.filter(candidate => candidate.id === id), node = matches[0];
    if (matches.length !== 1 || archived.has(id) || snapshot.registrations.some(registration => registration.sessionId === id) || node.company !== company || node.goal !== goal || node.role !== worker.role || node.providerId !== worker.providerId || workspaceIdentity(node.workspace) !== workspaceIdentity(worker.workspace) || graph.scopes.some(other => other !== scope && Object.values(other.data?.workers ?? {}).some(binding => binding.sessionId === id))) throw Error('graph_transfer_binding_conflict');
    const edges = graph.edges.filter(edge => edge.from === source.id && edge.to === id && edge.kind !== 'peer').sort((a, b) => a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
    if (!edges.length || new Set(edges.map(edge => edge.kind)).size !== edges.length || graph.edges.some(edge => edge.from === target.id && edge.to === id && edge.kind !== 'peer')) throw Error('graph_transfer_edge_conflict');
    const supervisorsBefore = [...new Set(graph.edges.filter(edge => edge.to === id && edge.kind !== 'peer').map(edge => edge.from))].sort();
    const supervisorsAfter = [...new Set([...supervisorsBefore.filter(id => id !== source.id), target.id])].sort();
    return { key, binding: { ...worker, workspace: workspaceIdentity(worker.workspace) }, edges: edges.map(edge => ({ ...edge, forward: edge.forward && { ...edge.forward }, reverse: edge.reverse && { ...edge.reverse }, push: edge.push && { ...edge.push, milestones: [...edge.push.milestones] } })), supervisorsBefore, supervisorsAfter };
  });
  if (input.selection === 'all') {
    const ids = new Set(workers.map(worker => worker.binding.sessionId));
    if (graph.edges.some(edge => edge.from === source.id && edge.kind !== 'peer' && graph.nodes.some(node => node.id === edge.to && node.company === company && node.goal === goal) && !ids.has(edge.to))) throw Error('graph_transfer_binding_conflict');
  }
  const moved = new Set(workers.flatMap(worker => worker.edges.map(edge => edge.id)));
  const proposed: Pick<GraphEdge, 'from' | 'to' | 'kind'>[] = graph.edges.filter(edge => !moved.has(edge.id));
  for (const worker of workers) for (const edge of worker.edges) {
    const pending = [edge.to], seen = new Set<string>();
    while (pending.length) { const id = pending.pop()!; if (id === target.id) throw Error('graph_transfer_cycle'); if (seen.has(id)) continue; seen.add(id); for (const next of proposed) if (next.kind !== 'peer' && next.from === id) pending.push(next.to); }
    proposed.push({ from: target.id, to: edge.to, kind: edge.kind });
  }
  const remainingSourceEdges = graph.edges.filter(edge => edge.from === source.id && edge.kind !== 'peer' && !moved.has(edge.id)).map(edge => edge.id).sort();
  const result = { version: 1 as const, company, goal, storeId: graph.storeId, storeRevision: graph.storeRevision, scopeRevision: scope.revision, source, target, selection: input.selection, workers, remainingSourceEdges, primaryOwnerBefore: source.id, primaryOwnerAfter: input.selection === 'all' ? target.id : source.id, nativeTargetProof: 'unverified' as const, ...(targetEnrollment && { targetEnrollment }) };
  return { ...result, digest: createHash('sha256').update(JSON.stringify(result)).digest('hex') };
}
