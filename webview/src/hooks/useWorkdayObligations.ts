import { useEffect, useState } from 'react';
import type { HubObligationsReply } from '../../../src/shared/workdayObligations';
import { postMessage } from '../vscode';

const REPLY_TIMEOUT_MS = 5000;
let sequence = 0;

export function useWorkdayObligations(enabled: boolean, connected: boolean) {
  const [reply, setReply] = useState<HubObligationsReply | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);

  useEffect(() => {
    setReply(null);
    if (!enabled || !connected) return;
    let pending = '', timeout: number | undefined, online = true;
    const request = () => {
      pending = `workday-${++sequence}`;
      const requestId = pending;
      timeout = window.setTimeout(() => {
        pending = '';
        setReply({ type: 'workdayObligations', requestId, ok: false });
      }, REPLY_TIMEOUT_MS);
      postMessage({ type: 'getWorkdayObligations', requestId });
    };
    const receive = ({ data }: MessageEvent) => {
      if (data?.type === 'ws_status') {
        if (!data.connected) {
          online = false;
          pending = '';
          window.clearTimeout(timeout);
          setReply(null);
        } else if (!online) {
          online = true;
          request();
        }
      }
      if (data?.type !== 'workdayObligations' || !pending || data.requestId !== pending) return;
      pending = '';
      window.clearTimeout(timeout);
      setReply(data.ok === true && Array.isArray(data.summaries) ? data : { type: 'workdayObligations', requestId: data.requestId, ok: false });
    };
    window.addEventListener('message', receive);
    request();
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener('message', receive);
    };
  }, [enabled, connected, refreshCount]);

  return { reply: enabled && connected ? reply : null, refresh: () => setRefreshCount(current => current + 1) };
}
