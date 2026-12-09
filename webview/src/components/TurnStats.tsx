import { useEffect, useState } from 'react';
import { formatDuration } from '../utils/time';
import { TokenCounts } from './shared/TokenCounts';
import styles from './AgentConnections.module.css';

export interface TurnInfo { startedAt: number; endedAt: number | null; inputTokens: number; outputTokens: number }

// The current (or last) turn of a linked session, in the same shape as the timer under a
// streaming reply: "442,730 ↓ 191 ↑ 13s (4s)". The parenthesised idle time and the
// one-second tick only exist while the turn is running.
export function TurnStats({ turn, lastEventAt }: { turn: TurnInfo; lastEventAt: number | null }) {
  const running = turn.endedAt === null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const end = turn.endedAt ?? now;
  const total = formatDuration(Math.max(0, end - turn.startedAt));
  const idle = running && lastEventAt ? Math.floor((now - lastEventAt) / 1000) : 0;
  return <span className={styles.turnStats} data-testid="turn-stats" data-running={running || undefined}
    title={running ? 'Current turn: tokens and elapsed time (idle since last event)' : 'Last turn: tokens and duration'}>
    <TokenCounts tokens={{ input: turn.inputTokens, output: turn.outputTokens }} />
    {total}{idle > 0 ? ` (${idle}s)` : ''}
  </span>;
}
