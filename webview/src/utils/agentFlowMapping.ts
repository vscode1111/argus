import type { GraphNode, GraphSnapshot } from '../hooks/useAgentGraph';

type Agent = Pick<GraphNode, 'id' | 'company' | 'goal' | 'role' | 'title'>;
type Link = Pick<GraphSnapshot['edges'][number], 'id' | 'from' | 'to' | 'kind'>;
const id = (...parts: string[]) => JSON.stringify(parts);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// Visual containment is independent of the authoritative relationships.
export function mapAgentFlow<T extends Agent, E extends Link>(agents: T[], links: E[]) {
  const sorted = [...agents].sort((a, b) => compare(a.company, b.company) || compare(a.goal, b.goal) || compare(a.id, b.id));
  const nodes: Array<{ id: string; type: 'company' | 'goal' | 'agent'; parentId?: string; data: T | { company: string; goal?: string } }> = [];
  const companies = new Set<string>(), goals = new Set<string>(), visible = new Set<string>();
  for (const agent of sorted) {
    const companyId = id('company', agent.company), goalId = id('goal', agent.company, agent.goal);
    if (!companies.has(companyId)) { companies.add(companyId); nodes.push({ id: companyId, type: 'company', data: { company: agent.company } }); }
    if (agent.role !== 'super' && !goals.has(goalId)) { goals.add(goalId); nodes.push({ id: goalId, type: 'goal', parentId: companyId, data: { company: agent.company, goal: agent.goal } }); }
    visible.add(agent.id);
    nodes.push({ id: id('agent', agent.id), type: 'agent', parentId: agent.role === 'super' ? companyId : goalId, data: agent });
  }
  const edges: Array<{ id: string; source: string; target: string; data: E }> = [], hiddenEdges: E[] = [];
  for (const link of [...links].sort((a, b) => compare(a.id, b.id))) {
    if (visible.has(link.from) && visible.has(link.to)) edges.push({ id: id('edge', link.id), source: id('agent', link.from), target: id('agent', link.to), data: link });
    else hiddenEdges.push(link);
  }
  return { nodes, edges, hiddenEdges };
}
