import { memo, useId } from 'react';
import type { GraphSnapshot } from '../hooks/useAgentGraph';
import type { HubObligationsReply } from '../../../src/shared/workdayObligations';
import { ObligationCards } from './ObligationCards';
import styles from './ObligationsOverlay.module.css';

interface Props {
  company: string;
  connected: boolean;
  snapshot: GraphSnapshot | null;
  reply: HubObligationsReply | null;
  refresh(): void;
  onOpenSession(workspace: string, id: string): void;
}

function companyRoot(snapshot: GraphSnapshot | null, company: string) {
  // The graph currently projects roles and relationships but no enrolled company root ID.
  const candidates = snapshot?.nodes.filter(node => node.company === company && node.role === 'super' && node.live);
  if (candidates?.length !== 1) return;
  const [candidate] = candidates;
  if (!snapshot?.edges.some(edge => edge.to === candidate.id && edge.kind !== 'peer')) return candidate;
}

export const ObligationsOverlay = memo(function ObligationsOverlay({ company, connected, snapshot, reply, refresh, onOpenSession }: Props) {
  const headingId = useId();
  const summaries = reply?.ok ? reply.summaries.filter(summary => !company || summary.company === company) : [];
  const hasFailure = reply?.ok === false || summaries.some(summary => summary.status !== 'ready');
  return <section className={styles.overlay} aria-labelledby={headingId}>
    <header className={styles.header}>
      <h2 id={headingId}>Obligations</h2>
      {connected && reply && <button type="button" onClick={refresh}>{hasFailure ? 'Retry obligations' : 'Refresh obligations'}</button>}
    </header>
    {!connected && <p role="status">Waiting for Argus connection…</p>}
    {connected && !reply && <p role="status">Loading obligations…</p>}
    {connected && reply?.ok === false && <p role="status">Obligations unavailable.</p>}
    {connected && reply?.ok && !summaries.length && <p role="status">
      {company ? 'No hub summary for this company.' : 'No companies configured for obligations.'}
    </p>}
    {connected && summaries.map(summary => {
      const root = companyRoot(snapshot, summary.company);
      return <section key={summary.company} aria-label={summary.company} className={styles.company}>
        <header className={styles.header}>
          <h3>{summary.company}</h3>
          {root && <button type="button" title="Unverified supervisory root. Operator enrollment is pending."
            onClick={() => onOpenSession(root.workspace, root.id)}>
            {root.title || 'Company super-orchestrator'} (provisional, untrusted)
          </button>}
        </header>
        {summary.status === 'ready' ? <>
          <ObligationCards title="In progress" group={`${summary.company}:inProgress`} cards={summary.groups.inProgress} snapshot={snapshot} onOpenSession={onOpenSession} />
          <ObligationCards title="Upcoming" group={`${summary.company}:upcoming`} cards={summary.groups.upcoming} snapshot={snapshot} onOpenSession={onOpenSession} />
          {summary.groups.truncated && <p>More obligations are available in the hub.</p>}
        </> : <p role="status">{summary.status === 'offline' ? 'Hub offline' : 'Hub summary unavailable.'}</p>}
      </section>;
    })}
  </section>;
});
