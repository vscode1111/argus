import type { StoredGraph } from './agentGraph';

interface SessionIdentity { id: string; providerId: string; workspace: string }
interface Enrollment { company: string; sessionId: string; active: boolean }
export interface SuperTaskRequest { purpose: 'super-task-direct'; actor: object; company: string; goal: string; storeId: string; revision: number; super: SessionIdentity; task: SessionIdentity }
export interface SuperTaskTrustedObservation { actor: object; actorSessionId: string; superEnrollment: Enrollment; taskEnrollment: Enrollment; registration: { company: string; sessionId: string }; graph: StoredGraph }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 1024; }

/** Internal validation of a trusted current observation; it is neither enrollment nor a transferable authority. */
export function validateSuperTaskGrant(request: SuperTaskRequest, trusted: SuperTaskTrustedObservation): true {
  if (!request || !trusted || request.purpose !== 'super-task-direct' || !request.actor || typeof request.actor !== 'object' || request.actor !== trusted.actor || ![request.company, request.goal, request.storeId].every(text) || !Number.isSafeInteger(request.revision) || request.revision < 0) throw Error('super_task_invalid_request');
  const graph = trusted.graph;
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || !Array.isArray(graph.scopes) || graph.nodes.length > 1000 || graph.edges.length > 4000 || graph.storeId !== request.storeId || graph.storeRevision !== request.revision) throw Error('super_task_stale_graph');
  const identity = (value: SessionIdentity) => {
    if (!value || ![value.id, value.providerId, value.workspace].every(text)) throw Error('super_task_invalid_identity');
    const found = graph.nodes.filter(node => node.id === value.id);
    if (found.length !== 1 || found[0].providerId !== value.providerId || found[0].workspace !== value.workspace || found[0].company !== request.company) throw Error('super_task_identity_mismatch');
    return found[0];
  };
  const root = identity(request.super), task = identity(request.task);
  if (root.id === task.id || !['super', 'orchestrator'].includes(root.role) || task.role !== 'orchestrator' || task.goal !== request.goal || trusted.actorSessionId !== root.id) throw Error('super_task_role_mismatch');
  const enrolled = (value: Enrollment, id: string) => value && value.active === true && value.company === request.company && value.sessionId === id;
  if (!enrolled(trusted.superEnrollment, root.id) || !enrolled(trusted.taskEnrollment, task.id) || !trusted.registration || trusted.registration.company !== request.company || trusted.registration.sessionId !== root.id) throw Error('super_task_enrollment_mismatch');
  if (graph.scopes.some(scope => Object.values(scope.data?.workers ?? {}).some(worker => worker.sessionId === root.id || worker.sessionId === task.id))) throw Error('super_task_worker_conflict');
  if (!graph.edges.some(edge => edge.from === root.id && edge.to === task.id && edge.kind === 'delegates')) throw Error('super_task_missing_link');
  return true;
}
