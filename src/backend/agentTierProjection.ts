import type { StoredGraph } from './agentGraph';

interface TierChild { sessionId: string; role: 'work' | 'review'; edgeId: string }
interface TierOrchestrator { sessionId: string; edgeId: string; workers: TierChild[] }
interface TierSuper { sessionId: string; company: string; orchestrators: TierOrchestrator[]; directWorkers: TierChild[] }

/** Read-only structural projection. Roles and links here do not establish enrollment or authority. */
export function projectAgentTiers(graph: StoredGraph): { roots: TierSuper[]; crossCompanyLinksOmitted: number } {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.nodes.length > 1000 || graph.edges.length > 4000) throw Error('tier_projection_invalid_graph');
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  if (nodes.size !== graph.nodes.length || graph.nodes.some(node => typeof node.id !== 'string' || !node.id || typeof node.company !== 'string' || !node.company)) throw Error('tier_projection_invalid_node');
  const edgeIds = new Set<string>(), outgoing = new Map<string, typeof graph.edges>();
  let crossCompanyLinksOmitted = 0;
  for (const edge of graph.edges) {
    if (typeof edge.id !== 'string' || !edge.id || edgeIds.has(edge.id) || !['delegates', 'reviews', 'peer'].includes(edge.kind)) throw Error('tier_projection_invalid_edge');
    edgeIds.add(edge.id);
    const from = nodes.get(edge.from), to = nodes.get(edge.to);
    if (!from || !to) throw Error('tier_projection_invalid_edge');
    if (edge.kind === 'peer') continue;
    if (from.company !== to.company) { crossCompanyLinksOmitted++; continue; }
    const list = outgoing.get(from.id) ?? []; list.push(edge); outgoing.set(from.id, list);
  }
  const order = <T extends { sessionId: string; edgeId: string }>(a: T, b: T) => a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0;
  const workers = (parent: string): TierChild[] => (outgoing.get(parent) ?? []).flatMap(edge => {
    const child = nodes.get(edge.to)!;
    return child.role === 'work' || child.role === 'review' ? [{ sessionId: child.id, role: child.role, edgeId: edge.id }] : [];
  }).sort(order);
  const roots = graph.nodes.filter(node => node.role === 'super').map(node => ({
    sessionId: node.id, company: node.company, directWorkers: workers(node.id),
    orchestrators: (outgoing.get(node.id) ?? []).flatMap(edge => {
      const child = nodes.get(edge.to)!;
      return child.role === 'orchestrator' ? [{ sessionId: child.id, edgeId: edge.id, workers: workers(child.id) }] : [];
    }).sort(order),
  })).sort((a, b) => a.company < b.company ? -1 : a.company > b.company ? 1 : a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);
  return { roots, crossCompanyLinksOmitted };
}
