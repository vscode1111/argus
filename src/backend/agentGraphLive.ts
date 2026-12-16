import type { NativeOutcome } from './detachedReceipt';
import type { SessionState } from './sessionState';
interface Turn { startedAt: number; endedAt: number | null; inputTokens: number; outputTokens: number }
interface Facts { sessionId?: string; outcome?: 'error' | 'stopped'; retry: boolean; lastEventAt?: number; lastEventSummary?: string; turn?: Turn }
const facts = new WeakMap<SessionState, Facts>();
type Change = (state?: SessionState, event?: Record<string, unknown>) => void;
const listeners = new Set<Change>();
export function onAgentGraphChange(listener: Change): () => void { listeners.add(listener); return () => listeners.delete(listener); }
export function notifyAgentGraph(state?: SessionState, event?: Record<string, unknown>): void { for (const listener of listeners) listener(state, event); }
export function agentRetryPending(state: SessionState): boolean { const value = facts.get(state); return value?.sessionId === state.sessionId && value?.retry === true; }
const observed = new Set(['thinking_start', 'done', 'error', 'retry_status', 'interaction', 'interaction_resolved', 'sessionId', 'clear', 'providerSelection', 'sessionRenamed', 'tool_start', 'tool_end', 'text_chunk', 'user_inject', 'bgTasks']);
export function observeAgentGraph(state: SessionState, event: Record<string, unknown>): void {
  const old = facts.get(state);
  // A new conversation is named after its first turn starts; facts gathered before that belong to it.
  const previous: Facts = old && (old.sessionId === state.sessionId || old.sessionId === undefined) ? old : { sessionId: state.sessionId, retry: false };
  previous.sessionId = state.sessionId;
  if (event.type === 'token_update') {
    // Recorded silently: token updates arrive many times a second, and the next observed event
    // (or the turn's done) publishes the latest counts anyway.
    if (previous.turn) {
      if (typeof event.inputTokens === 'number') previous.turn.inputTokens = event.inputTokens;
      if (typeof event.outputTokens === 'number') previous.turn.outputTokens = event.outputTokens;
      facts.set(state, previous);
    }
    return;
  }
  if (!observed.has(String(event.type))) return;
  // A retry raises thinking_start again inside the same turn; only a finished turn starts a new clock.
  if (event.type === 'thinking_start' && (!previous.turn || previous.turn.endedAt !== null)) previous.turn = { startedAt: Date.now(), endedAt: null, inputTokens: 0, outputTokens: 0 };
  if (event.type === 'clear') previous.turn = undefined;
  if ((event.type === 'done' || event.type === 'error') && previous.turn && previous.turn.endedAt === null) previous.turn.endedAt = Date.now();
  if (event.type === 'thinking_start' || event.type === 'clear') { previous.outcome = undefined; previous.retry = false; }
  if (event.type === 'retry_status') {
    previous.retry = event.timedOut !== true && (event.errorRetry === true || typeof event.autoRetry === 'number');
    if (event.timedOut === true) previous.outcome = 'error';
  }
  if (event.type === 'error') previous.outcome = 'error';
  if (event.type === 'done') { previous.retry = false; if (event.interrupted) previous.outcome = 'stopped'; }
  previous.lastEventAt = Date.now(); previous.lastEventSummary = String(event.type).slice(0, 80); facts.set(state, previous); notifyAgentGraph(state, event);
}
export function relayObservation(event: Record<string, unknown>): Record<string, unknown> {
  if (event.type === 'error') return { type: 'error', text: 'Relayed turn failed' };
  if (event.type === 'interaction' && event.request && typeof event.request === 'object') {
    const { id, kind, async } = event.request as Record<string, unknown>;
    return { type: 'interaction', request: { id, kind, async, title: 'Relayed turn requires input' } };
  }
  if (['thinking_start', 'done', 'sessionId', 'clear', 'interaction_resolved', 'token_update'].includes(String(event.type))) return event;
  return { type: 'relayPrivate' };
}

export function projectAgentState(state: SessionState | undefined) {
  if (!state) return { live: false, status: null, pendingInteraction: null, selected: null, activeSelection: null, lastEventAt: null, lastEventSummary: null, turn: null };
  const stored = facts.get(state); const fact = stored?.sessionId === state.sessionId ? stored : undefined;
  const active = !!(state.runtime?.active || state.currentProc && !state.cliDone || fact?.retry);
  const activeSelection = active ? state.runtime?.getSessionControl?.().activeSelection : undefined;
  const request = state.interaction;
  const pendingInteraction = request && state.runtime?.privateRelayObservation ? {
    id: request.id.slice(0, 160), kind: request.kind, title: 'Relayed turn requires input', async: request.async === true,
  } : request ? { id: request.id.slice(0, 160), kind: request.kind, title: request.title.slice(0, 200),
    ...(request.sourceToolId ? { sourceToolId: request.sourceToolId.slice(0, 160) } : {}), async: request.async === true,
    questions: request.questions?.slice(0, 8).map(q => ({ id: q.id.slice(0, 160), question: q.question.slice(0, 1024), options: q.options.slice(0, 32).map(o => o.slice(0, 200)), multiSelect: q.multiSelect === true })) } : null;
  return { live: true, status: request ? 'needs-input' : active ? 'running' : fact?.outcome ?? 'idle', pendingInteraction,
    selected: { ...state.selection }, activeSelection: activeSelection ? { ...activeSelection } : null,
    lastEventAt: fact?.lastEventAt ?? null, lastEventSummary: fact?.lastEventSummary ?? null, turn: fact?.turn ? { ...fact.turn } : null };
}

type NativeTerminal = (state: SessionState, turn: string, outcome: NativeOutcome) => void;
const nativeListeners = new Set<NativeTerminal>();
export function onNativeTerminal(listener: NativeTerminal): () => void {
  nativeListeners.add(listener);
  return () => nativeListeners.delete(listener);
}
export function notifyNativeTerminal(state: SessionState, turn: string, outcome: NativeOutcome): void {
  for (const listener of nativeListeners) listener(state, turn, outcome);
}
