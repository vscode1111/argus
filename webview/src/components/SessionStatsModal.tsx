import React, { useState } from 'react';
import { postMessage } from '../vscode';
import type { RequestStat } from '../types';
import { useWebviewMessage } from '../hooks/useWebviewMessage';
import { formatDuration } from '../utils/time';
import { Modal } from './shared/Modal';
import { RefreshButton } from './shared/RefreshButton';
import shell from './shared/centeredModal.module.css';
import styles from './SessionStatsModal.module.css';

interface Props {
  sessionId: string;
  title: string;
  onTaskKeyChange: (taskKey: string | null) => void;
  onClose: () => void;
}

function duration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : formatDuration(ms);
}

function tokens(value: number | null): string {
  return value === null ? '-' : value.toLocaleString();
}

export function SessionStatsModal({ sessionId, title, onTaskKeyChange, onClose }: Props) {
  const [requests, setRequests] = useState<RequestStat[]>([]);
  const [loading, setLoading] = useState(true);
  const [taskKey, setTaskKey] = useState('');
  const [taskError, setTaskError] = useState('');
  useWebviewMessage(e => {
    if (e.data?.id !== sessionId) return;
    if (e.data.type === 'sessionStats') {
      setRequests(Array.isArray(e.data.requests) ? e.data.requests : []);
      setTaskKey(typeof e.data.taskKey === 'string' ? e.data.taskKey : '');
      setLoading(false);
    } else if (e.data.type === 'sessionTaskKey') {
      if (e.data.error) setTaskError(String(e.data.error));
      else {
        const key = typeof e.data.taskKey === 'string' ? e.data.taskKey : null;
        setTaskKey(key ?? '');
        setTaskError('');
        onTaskKeyChange(key);
      }
    }
  }, () => postMessage({ type: 'getSessionStats', id: sessionId }));

  function refresh() {
    setLoading(true);
    postMessage({ type: 'getSessionStats', id: sessionId });
  }

  // Sum what was reported. A request stopped before the provider reported usage has no counts;
  // it is named, never estimated, and one such request no longer hides every other total.
  const tokenTotal = (pick: (request: RequestStat) => number | null) => {
    const known = requests.map(pick).filter((value): value is number => value !== null);
    return { total: known.length ? known.reduce((sum, value) => sum + value, 0) : null, missing: requests.length - known.length };
  };
  const input = tokenTotal(request => request.inputTokens);
  const output = tokenTotal(request => request.outputTokens);
  const missingNote = ({ total, missing }: { total: number | null; missing: number }) => missing > 0 && total !== null
    ? <small className={styles.partial} title="Stopped before the provider reported usage; not included in the total">
      {missing.toLocaleString()} of {requests.length.toLocaleString()} not reported</small> : null;
  const totalDuration = requests.reduce((sum, request) => sum + request.durationMs, 0);
  const latest = requests[requests.length - 1];

  return (
    <Modal title={`Statistics: ${title}`} ariaLabel="Session statistics" onClose={onClose} elevated width={600} fullHeight
      headerActions={<RefreshButton spinning={loading} onClick={refresh} label="Refresh statistics" title="Refresh statistics" />}>
      <form className={styles.taskRow} onSubmit={event => { event.preventDefault(); postMessage({ type: 'setSessionTaskKey', id: sessionId, taskKey }); }}>
        <label htmlFor="session-task-key">Issue key</label>
        <input id="session-task-key" aria-label="Issue key" value={taskKey} placeholder="SCSOL-29"
          onChange={event => { setTaskKey(event.target.value); setTaskError(''); }} />
        <button type="submit">Save</button>
        {taskError && <span role="alert">{taskError}</span>}
      </form>
      <div className={styles.summary}>
        <div><strong>{requests.length.toLocaleString()}</strong><span>Completed requests</span></div>
        <div><strong>{duration(totalDuration)}</strong><span>Total duration</span></div>
        <div><strong>{tokens(input.total)}</strong><span>Input tokens</span>{missingNote(input)}</div>
        <div><strong>{tokens(output.total)}</strong><span>Output tokens</span>{missingNote(output)}</div>
      </div>
      {latest && <div className={styles.meta}>
        <span>{latest.providerId}{latest.model ? ` · ${latest.model}` : ''}</span>
        <span title={latest.workspacePath}>{latest.workspacePath}</span>
      </div>}
      <div className={shell.body} aria-live="polite">
        {loading && !requests.length ? <div className={shell.placeholder}>Loading...</div>
          : !requests.length ? <div className={shell.placeholder}>No completed requests have been recorded for this session yet. Statistics start with new requests.</div>
            : <table className={styles.table}>
              <thead><tr><th scope="col">Started</th><th scope="col">Duration</th><th scope="col">Input</th><th scope="col">Output</th><th scope="col">Outcome</th></tr></thead>
              <tbody>{[...requests].reverse().map(request => <tr key={request.id}>
                <td title={new Date(request.startedAt).toLocaleString()}>{new Date(request.startedAt).toLocaleString()}</td>
                <td>{duration(request.durationMs)}</td>
                <td>{tokens(request.inputTokens)}</td>
                <td>{tokens(request.outputTokens)}</td>
                <td>{request.outcome}</td>
              </tr>)}</tbody>
            </table>}
      </div>
    </Modal>
  );
}
