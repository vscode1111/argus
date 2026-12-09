import type { Writable } from 'node:stream';
import type { SessionState } from '../sessionState';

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
