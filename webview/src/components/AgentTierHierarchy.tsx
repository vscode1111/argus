import { useMemo } from 'react';
import { projectAgentTiers } from '../../../src/backend/agentTierProjection';
import type { GraphSnapshot } from '../hooks/useAgentGraph';
import styles from './AgentTierHierarchy.module.css';

/** Uses only the dashboard's already-visible graph; it makes no authority or liveness claim. */
export function AgentTierHierarchy({ snapshot, visibleIds, company }: { snapshot: GraphSnapshot; visibleIds: ReadonlySet<string>; company: string }) {
  const { roots, names } = useMemo(() => {
    const nodes = snapshot.nodes.filter(node => visibleIds.has(node.id) && (!company || node.company === company));
    const ids = new Set(nodes.map(node => node.id));
    const edges = snapshot.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to));
    const names = new Map(nodes.map(node => [node.id, [node.title || 'Untitled session',
      node.workerSlot?.key, node.workerSlot?.focus].filter(Boolean).join(' · ')]));
    return { ...projectAgentTiers({ ...snapshot, nodes, edges }), names };
  }, [snapshot, visibleIds, company]);
  const name = (id: string) => names.get(id) ?? 'Untitled session';
  return <details><summary>Three-tier hierarchy</summary><section aria-label="Three-tier hierarchy" className={styles.hierarchy}>
    {!roots.length ? <p>No linked super sessions in this view.</p> : <ul>{roots.map(root => <li key={root.sessionId}>
      <strong>{name(root.sessionId)}</strong> · {root.company}
      {(root.orchestrators.length > 0 || root.directWorkers.length > 0) && <ul>
        {root.orchestrators.map(task => <li key={task.edgeId}><span>{name(task.sessionId)} · Orchestrator</span>
          {task.workers.length > 0 && <ul>{task.workers.map(worker => <li key={worker.edgeId}>{name(worker.sessionId)} · {worker.role === 'work' ? 'Work' : 'Review'}</li>)}</ul>}
        </li>)}
        {root.directWorkers.map(worker => <li key={worker.edgeId}>{name(worker.sessionId)} · {worker.role === 'work' ? 'Work' : 'Review'}</li>)}
      </ul>}
    </li>)}</ul>}
  </section></details>;
}
