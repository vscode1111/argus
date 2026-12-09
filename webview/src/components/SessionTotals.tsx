import { useEffect, useRef, useState } from 'react';
import { formatDuration } from '../utils/time';
import type { GraphNode } from '../hooks/useAgentGraph';
import styles from './AgentConnections.module.css';

export function SessionTotals({ totals }: { totals: GraphNode['sessionTotals'] }) {
  const [, setTick] = useState(0);
  const anchor = useRef<{ key: string; received: number } | null>(null);
  const key = totals ? `${totals.sampledAt}:${totals.durationMs}:${totals.requests}:${totals.running}` : '';
  if (!anchor.current || anchor.current.key !== key) anchor.current = { key, received: performance.now() };
  useEffect(() => {
    if (!totals?.running) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [totals?.running, totals?.sampledAt]);
  if (!totals) return <span className={styles.sessionTotals} title="Earlier session statistics may be unavailable">Totals unavailable</span>;
  const elapsed = totals.durationMs + (totals.running ? Math.max(0, performance.now() - anchor.current.received) : 0);
  return <span className={styles.sessionTotals} title="Recorded requests and active time; earlier session statistics may be unavailable">
    Recorded {totals.requests} {totals.requests === 1 ? 'request' : 'requests'} · {formatDuration(elapsed)}
  </span>;
}
