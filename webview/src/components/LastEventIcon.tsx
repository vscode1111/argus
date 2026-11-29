import styles from './AgentConnections.module.css';

// Last event of a linked session, as an icon. The wording stays available as the tooltip and the
// accessible name, so a card fits on one line without losing what the text used to say.
export const eventLabels: Record<string, string> = {
  thinking_start: 'Turn started', done: 'Turn finished', error: 'Error', retry_status: 'Retrying',
  interaction: 'Waiting for input', interaction_resolved: 'Input resolved', sessionId: 'Session started', clear: 'Session cleared',
  providerSelection: 'Settings changed', sessionRenamed: 'Session renamed', tool_start: 'Tool started', tool_end: 'Tool finished',
  text_chunk: 'Response updated', user_inject: 'Input received', bgTasks: 'Background work updated',
};

// 24x24 stroke paths in the Feather/Lucide style the rest of the UI uses.
const paths: Record<string, string> = {
  thinking_start: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM10 8l6 4-6 4z',
  done: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM8 12l3 3 5-6',
  error: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM15 9l-6 6M9 9l6 6',
  retry_status: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  interaction: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM9.5 8.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5M12 14.5h.01',
  interaction_resolved: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM8.5 10l2.5 2.5 4.5-4.5',
  sessionId: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 8v8M8 12h8',
  clear: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM4.9 4.9l14.2 14.2',
  providerSelection: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  sessionRenamed: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  tool_start: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z',
  tool_end: 'M4 17l6-6-6-6M12 19h8',
  text_chunk: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM7 8h10M7 12h6',
  user_inject: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  bgTasks: 'M12 2l10 5-10 5L2 7zM2 17l10 5 10-5M2 12l10 5 10-5',
};
const fallback = 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01';

export function lastEventLabel(summary: string): string {
  return `Last: ${eventLabels[summary] || summary}`;
}

export function LastEventIcon({ summary }: { summary: string }) {
  const label = lastEventLabel(summary);
  return <span className={styles.lastEvent} role="img" aria-label={label} title={label} data-event={summary}>
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[summary] ?? fallback} />
    </svg>
  </span>;
}
