import type { StoredGraph } from './agentGraph';

type IdentityObject = object;
export interface EscalationObservation {
  company: string; origin: string; worker: string; orchestrator: string; super: string;
  workerEdge: string; superEdge: string;
  graph: Pick<StoredGraph, 'storeId' | 'storeRevision' | 'nodes' | 'edges'>;
  registration: { company: string; sessionId: string };
  authority: { worker: IdentityObject; super: IdentityObject };
  interaction: { session: IdentityObject; incarnation: IdentityObject; id: string; kind: string; pending: boolean };
}
interface Correlation { facts: string; workerAuthority: object; superAuthority: object; session: object; interaction: object }
function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 512; }
function identity(value: unknown): value is object { return !!value && typeof value === 'object'; }

// This validates a caller's trusted, current observation; it does not establish one.
function facts(o: EscalationObservation): string {
  if (!o || ![o.company, o.origin, o.worker, o.orchestrator, o.super, o.workerEdge, o.superEdge].every(text) || o.origin !== o.worker || new Set([o.worker, o.orchestrator, o.super]).size !== 3) throw Error('escalation_invalid_identity');
  const g = o.graph;
  if (!g || !text(g.storeId) || !Number.isSafeInteger(g.storeRevision) || g.storeRevision < 0 || !Array.isArray(g.nodes) || !Array.isArray(g.edges) || g.nodes.length > 1000 || g.edges.length > 4000) throw Error('escalation_invalid_graph');
  const node = (id: string) => {
    const matches = g.nodes.filter(value => value.id === id);
    if (matches.length !== 1) throw Error('escalation_invalid_node');
    const n = matches[0];
    if (n.company !== o.company || !text(n.providerId) || !text(n.workspace) || !text(n.goal)) throw Error('escalation_invalid_node');
    return n;
  };
  const worker = node(o.worker), task = node(o.orchestrator), superNode = node(o.super);
  if (!['work', 'review'].includes(worker.role) || task.role !== 'orchestrator' || !['orchestrator', 'super'].includes(superNode.role) || worker.goal !== task.goal) throw Error('escalation_invalid_role');
  const edge = (id: string, from: string, to: string) => {
    const matches = g.edges.filter(value => value.id === id);
    if (matches.length !== 1 || matches[0].from !== from || matches[0].to !== to || !['delegates', 'reviews'].includes(matches[0].kind)) throw Error('escalation_invalid_edge');
    return matches[0];
  };
  const childEdge = edge(o.workerEdge, o.orchestrator, o.worker), parentEdge = edge(o.superEdge, o.super, o.orchestrator);
  if (!o.registration || o.registration.company !== o.company || o.registration.sessionId !== o.super) throw Error('escalation_invalid_registration');
  if (!o.authority || !identity(o.authority.worker) || !identity(o.authority.super) || !o.interaction || !identity(o.interaction.session) || !identity(o.interaction.incarnation) || !text(o.interaction.id) || o.interaction.kind !== 'question' || o.interaction.pending !== true) throw Error('escalation_invalid_observation');
  const tuple = (n: typeof worker) => [n.id, n.company, n.goal, n.role, n.providerId, n.workspace];
  return JSON.stringify([o.company, o.origin, g.storeId, g.storeRevision, tuple(worker), tuple(task), tuple(superNode), [childEdge.id, childEdge.kind], [parentEdge.id, parentEdge.kind], o.interaction.id]);
}

/** Opaque in-process correlation only. Never use as authority or as a provider admission fence. */
export class EscalationCorrelations {
  private readonly handles = new WeakMap<object, Correlation>();
  capture(observation: EscalationObservation): object {
    const value = facts(observation), handle = Object.freeze({});
    this.handles.set(handle, { facts: value, workerAuthority: observation.authority.worker, superAuthority: observation.authority.super, session: observation.interaction.session, interaction: observation.interaction.incarnation });
    return handle;
  }
  verify(handle: object, observation: EscalationObservation): true {
    const saved = identity(handle) && this.handles.get(handle);
    if (!saved) throw Error('escalation_invalid_handle');
    if (facts(observation) !== saved.facts || observation.authority.worker !== saved.workerAuthority || observation.authority.super !== saved.superAuthority || observation.interaction.session !== saved.session || observation.interaction.incarnation !== saved.interaction) throw Error('escalation_stale_observation');
    return true;
  }
}
