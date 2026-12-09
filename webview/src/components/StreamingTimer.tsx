import React, { useState, useEffect } from 'react';
import { formatDuration } from '../utils/time';
import { TokenCounts } from './shared/TokenCounts';
import msg from './shared/message.module.css';

interface Props {
  startTime: number;
  lastEventTime: number;
  hideIdle?: boolean;
  liveTokens?: { input: number; output: number };
}

export function StreamingTimer({ startTime, lastEventTime, hideIdle, liveTokens }: Props) {
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);

  const total = formatDuration(now - startTime);
  const idle = Math.floor((now - lastEventTime) / 1000);
  return (
    <div className={msg.responseTime}>
      <TokenCounts tokens={liveTokens} />
      {total}{!hideIdle && idle > 0 ? ` (${idle}s)` : ''}
    </div>
  );
}
