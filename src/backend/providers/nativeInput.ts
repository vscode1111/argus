import type { Writable } from 'node:stream';
import type { SessionState } from '../sessionState';

const reportRetries = new WeakMap<object, { message: SessionState['lastMessage'] }>();
export const unpublishedReportRetries = new WeakSet<object>();

export function trackReportRetry(input: object, state: SessionState, message: NonNullable<SessionState['lastMessage']>) {
  const retry: { message: SessionState['lastMessage'] } = { message };
  reportRetries.set(input, retry);
  return () => {
    if (state.lastMessage === message) state.lastMessage = null;
    unpublishedReportRetries.delete(message);
    retry.message = null;
  };
}

export function reportRetryMessage(input: object, fallback: NonNullable<SessionState['lastMessage']>) {
  const retry = reportRetries.get(input);
  return retry ? retry.message : fallback;
}

export function requireWritableInput(input: Writable | null | undefined): Writable {
  if (!input?.writable || input.writableEnded || input.destroyed) throw new Error('Provider input pipe is closed');
  return input;
}

export function stageInputEvents(state: SessionState, announce: () => void): () => void {
  const events: string[] = [];
  state.stagedBroadcast = events;
  try { announce(); } finally { state.stagedBroadcast = undefined; }
  return () => { for (const event of events) state.broadcast(event); };
}
