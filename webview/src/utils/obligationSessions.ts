import type { HubObligationCard } from '../../../src/shared/workdayObligations';
import type { GraphSnapshot } from '../hooks/useAgentGraph';

export function obligationSessions(card: HubObligationCard, graph: GraphSnapshot) {
  const keys = new Set(card.goalKeys);
  const workers = new Set(graph.scopes
    .filter(scope => scope.company === card.company && keys.has(scope.goal))
    .flatMap(scope => Object.values(scope.data?.workers ?? {}).map(worker => worker.sessionId)));
  return graph.nodes.filter(node => node.company === card.company &&
    (node.role === 'work' || node.role === 'review') && (keys.has(node.goal) || workers.has(node.id)));
}
