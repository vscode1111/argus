import type { ProviderDescriptor, ProviderModel, ProviderSelection, ProviderInteraction } from '../../shared/provider';
import type { ReplayMessage, SessionSummary } from '../sessions';
import type { AccountInfo, RateLimitInfo } from '../accountUsage';
import type { SessionState } from '../sessionState';
import type { OrdinaryDelegation } from '../hubInterlock';

export interface TurnInput {
  expectedInteractionId?: string;
  type?: string;
  text?: string;
  images?: Array<{ data: string; mediaType: string; name?: string }>;
  mode?: string;
  _silent?: boolean;
  _askResume?: boolean;
}

export interface DetachedAdmission {
  accepted(turnId: string): void;
  terminal(turnId: string, outcome: 'success' | 'error' | 'interrupted'): void;
}
export interface SendAdmission {
  yieldToNewInput?: () => void; detached?: DetachedAdmission;
  automatic?: boolean; nextTurnOnly?: boolean; inboxOnly?: boolean; approvalNotice?: true;
  relaySessionId?: string; resumeRelayWorkspace?: string;
  valid(): boolean; admitted(): void;
  admitWithVeto?(veto: () => void): void;
  /** An ordinary local report must leave the scheduler before it can become the provider's Retry input. */
  consumeLocalReport?(): void;
  /** Interlock only: the producer's stable ID for this request; every retry of it names the same operation. */
  operationKey?: string;
  /** Interlock only (SP-S7.3): a detached send that its entry proved ordinary; the route re-reads this proof, never widens it. */
  ordinaryDelegation?: OrdinaryDelegation;
}
export class AdmissionCancelled extends Error { constructor() { super('Automatic input is no longer current'); } }
/** A runtime Stop ended the start before its write (SP-A6 A6-2); a validator's AdmissionCancelled is not one. */
export class StoppedBeforeTurnWrite extends AdmissionCancelled {}
export function checkAdmission(admission?: SendAdmission, commit = false) {
  if (!admission) return;
  if (!admission.valid()) throw new AdmissionCancelled();
  if (commit) admission.admitted();
}

/** Validate first, then check local authority before consuming the admission. */
export function admitLocalWrite(admission: SendAdmission | undefined, veto: () => void): void {
  checkAdmission(admission);
  veto();
  if (admission?.admitWithVeto) admission.admitWithVeto(veto);
  else admission?.admitted();
}

export interface DeferredConfigurationRequest {
  operationId: string;
  expectedTurnId: string;
  selection: ProviderSelection;
  continuation: string;
}

export interface DeferredConfigurationStatus {
  operationId: string;
  sourceTurnId: string;
  status: 'queued' | 'applied' | 'started' | 'cancelled' | 'failed';
  selection: ProviderSelection;
  reason?: string;
}

export interface SessionControl {
  activeTurnId?: string;
  activeSelection?: ProviderSelection;
  configuration?: DeferredConfigurationStatus;
}

export type AgentEvent =
  | { type: 'thinking_start' }
  | { type: 'text_chunk' | 'thinking_chunk'; text: string }
  | { type: 'tool_start' | 'tool_end'; call: { id: string; name: string; input: Record<string, unknown>; result?: string; error?: boolean; kind?: string; exitCode?: number | null; outcome?: string } }
  | { type: 'sessionId'; id: string }
  | { type: 'done'; interrupted?: boolean; unwritten?: boolean; notificationBody?: string | null }
  | { type: 'error'; text: string; errorKind?: string; notificationBody?: string | null }
  | { type: 'token_update'; inputTokens: number; outputTokens: number }
  | { type: 'contextUsage'; percent: number; inputTokens: number; outputTokens: number; contextWindow: number }
  | { type: 'interaction'; request: ProviderInteraction | null }
  | { type: 'interaction_resolved'; id: string; reason: 'answered' | 'cancelled' | 'superseded' | 'provider-resolved' }
  | { type: 'user_inject'; text: string; images?: TurnInput['images'] };

export interface AgentSession {
  readonly ownedRetirement?: boolean;
  readonly active: boolean;
  readonly activeTurnId?: string;
  readonly provenTurnId?: string;
  hasDetachedInteraction?(turnId: string, interactionId: string): boolean;
  pendingCommandTurn?(interactionId: string): string | undefined;
  readonly detachedTerminalStorage?: 'terminal-persistence-pending' | 'terminal-persistence-failed';
  readonly detachedTerminalGap?: boolean;
  readonly pid?: number;
  readonly reconnectNeeded?: boolean;
  readonly liveRelayThread?: string;
  readonly privateRelayObservation?: boolean;
  readonly relayRetrySuppressed?: boolean;
  getSessionControl?(): SessionControl;
  queueConfiguration?(request: DeferredConfigurationRequest, isCurrent: () => boolean): Promise<DeferredConfigurationStatus>;
  cancelConfiguration?(reason: string): void;
  send(input: TurnInput, admission?: SendAdmission): Promise<void>;
  stop(): Promise<void>;
  cancelPreparation?(): void;
  respond(id: string, response: unknown): void;
  dispose(): void;
}

export interface ProviderHistoryPage {
  messages: ReplayMessage[];
  cursor?: unknown;
  turnId?: string;
  previousTurnCursor?: unknown;
}

export interface AgentProvider {
  readonly descriptor: ProviderDescriptor;
  createSession(state: SessionState): AgentSession;
  models(): Promise<{ models: ProviderModel[]; error?: string; runtimeDefaultModel?: string }>;
  account(): Promise<{ account: AccountInfo; rateLimits: RateLimitInfo[]; usageError?: string }>;
  skills(cwd: string): Promise<Array<{ name: string; scope: string; kind?: string; description?: string; path?: string }>>;
  list(cwd: string): Promise<SessionSummary[]>;
  listTitles(cwd: string, ids: readonly string[]): Promise<(Pick<SessionSummary, 'id' | 'title'> & { updatedAt?: number })[]>;
  load(id: string, cwd: string): Promise<ReplayMessage[]>;
  loadPage?(id: string, cwd: string, cursor?: unknown): Promise<ProviderHistoryPage>;
  withHistoryReader?<T>(id: string, cwd: string, action: (read: (cursor?: unknown) => Promise<ProviderHistoryPage>) => Promise<T>): Promise<T>;
  loadSubagents?(id: string, cwd: string): Promise<Array<{ id: string; path: string; active: boolean }>>;
  loadSubagent?(parentId: string, childId: string, cwd: string): Promise<ReplayMessage[]>;
  rename(id: string, cwd: string, title: string): Promise<void>;
  remove(id: string, cwd: string): Promise<void>;
  validate(selection: ProviderSelection): Promise<void>;
}
