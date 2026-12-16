import type { GraphNode } from '../hooks/useAgentGraph';
import styles from './AgentDashboard.module.css';

interface Props { nodes: GraphNode[]; onFocus(id: string): void }

export function AgentOverview({ nodes, onFocus }: Props) {
  const companies = [...new Set(nodes.map(node => node.company))].sort();
  const counts = (items: GraphNode[]) => `${items.length} sessions · ${items.filter(node => node.status === 'running').length} active · ${items.filter(node => node.status === 'needs-input').length} need input`;
  return <section aria-label="Grouped overview" className={styles.overview}>
    {companies.map(company => {
      const companyNodes = nodes.filter(node => node.company === company);
      return <details key={company} className={styles.group}>
        <summary><strong>{company || 'No company'}</strong><span>{counts(companyNodes)}</span></summary>
        {[...new Set(companyNodes.map(node => node.goal))].sort().map(goal => {
          const goalNodes = companyNodes.filter(node => node.goal === goal);
          return <details key={goal} className={styles.goal}>
            <summary><strong>{goal || 'No goal'}</strong><span>{counts(goalNodes)}</span></summary>
            <div className={styles.groupList}>{goalNodes.map(node => <button type="button" key={node.id} onClick={() => onFocus(node.id)}>{node.title || 'Untitled session'} · {node.role}{node.workerSlot && ` · ${node.workerSlot.key}${node.workerSlot.focus ? ` · ${node.workerSlot.focus}` : ''}`} · {node.status ?? 'Unknown'}</button>)}</div>
          </details>;
        })}
      </details>;
    })}
  </section>;
}
