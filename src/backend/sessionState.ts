import type { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import type { WatchdogState } from './watchdog';
import type { RateLimitInfo } from './accountUsage';
import type { AgentSession } from './providers/types';
import type { ErrorRetryController } from './errorRetry';
import type { ProviderSelection, ProviderInteraction } from '../shared/provider';
import { defaultSelection } from './providers/store';

export interface SessionState {
  readonly agentToken: string;
  readonly agentScopeToken: string;
  daemonPort?: number;
  selection: ProviderSelection;
  runtime?: AgentSession;
  interaction?: ProviderInteraction | null;
  broadcast: (msg: string) => void;
  stagedBroadcast?: string[];
  workspaceDir: string;
  // Server fallback only. Provider/model/effort/thinking belong to this entry's
  // selection; global config seeds new conversations rather than changing live ones.
  serverDefaultModel: string;
  sessionId: string | undefined;
  currentProc: ReturnType<typeof spawn> | undefined;
  currentProcKey: string | undefined;
  pendingInputs: number;
  toolMap: Map<string, { name: string; input: unknown }>;
  answeredTools: Set<string>;
  pendingAskTools: Set<string>;
  // AskUserQuestion answered in-process (see !notes/tasks/claude-worker-control/notes.md):
  // the CLI runs with `--permission-prompt-tool stdio`, asks `can_use_tool` for the
  // question and waits; the answer goes back as a control_response instead of killing the
  // CLI and resuming. Without that flag `--print` drops AskUserQuestion from the tool list.
  askViaStdio: boolean;
  // tool_use_id -> request_id of the CLI's pending can_use_tool request.
  askRequests: Map<string, string>;
  // tool_use_id -> reply recorded before the CLI's request arrived.
  askReplies: Map<string, Record<string, unknown>>;
  cliDone: boolean;
  // True while the turn in flight is one the CLI started on its own (a background-task
  // notification), false while it is the one the user asked for. handleResult needs the
  // difference: both kinds of turn report `origin.kind === 'task-notification'`.
  autonomousTurn: boolean;
  // True between a user stop and the moment the interrupted turn reports its `result`.
  // Stop interrupts the CLI instead of killing it (see handleStop), so that turn keeps
  // emitting for a few more milliseconds: its trailing chunks and its is_error result
  // belong to a turn the user already ended and must reach neither the UI nor the state
  // of the turn that replaces it.
  stopping: boolean;
  // Fallback for an interrupt the CLI never acknowledges: kills the process so a stopped
  // turn cannot keep generating unseen.
  stopKillTimer: NodeJS.Timeout | null;
  suppressCliOutput: boolean;
  pendingFollowUp: { answers: Record<string, string>; toolId: string; mode?: string } | undefined;
  pendingFollowUpScheduled: number;
  // id -> the moment the task was launched. The timestamp is what lets a finished turn say
  // how long the work it left behind has been running; the ids alone could only say that it has.
  pendingBgTasks: Map<string, number>;
  turnInputTokens: number;
  turnOutputTokens: number;
  buffer: string;
  stderrOutput: string;
  textAccum: string;
  staleTimer: ReturnType<typeof setTimeout> | null;
  lastMessage: { text: string; images?: Array<{ data: string; mediaType: string; name?: string }>; mode?: string } | null;
  lastInputMode?: string;
  receivedDeltas: boolean;
  receivedThinkingDeltas: boolean;
  liveOutputChars: number;
  completedOutputTokens: number;
  liveInputTokens: number;
  rateLimits: Map<string, RateLimitInfo>;
  watchdog: { state: WatchdogState; interval: ReturnType<typeof setInterval> };
  errorRetry?: ErrorRetryController;
  sendLog: (level: 'debug' | 'info' | 'warn' | 'error', text: string) => void;
  resetStaleTimer: () => void;
  startStaleTimer: () => void;
  flushAskFollowUp: () => void;
  // Triggers a synthetic send event (for watchdog retry and AskUserQuestion follow-ups)
  // without going through a WebSocket - calls handleSend directly on the shared state.
  emitSyntheticSend: (msgStr: string) => void;
}

export function createSessionState(workspaceDir: string): SessionState {
  let sessionId: string | undefined;
  let scopeToken = randomBytes(32).toString('hex');
  const state: SessionState = {
    agentToken: randomBytes(32).toString('hex'),
    get agentScopeToken() { return scopeToken; },
    selection: defaultSelection(),
    broadcast: undefined!,
    workspaceDir,
    serverDefaultModel: '',
    get sessionId() { return sessionId; },
    set sessionId(next) {
      // A credential issued to a pending process can claim its first native ID.
      // Clearing or replacing that ID starts a new scope credential lifetime.
      if (next === undefined || (sessionId !== undefined && next !== sessionId)) {
        scopeToken = randomBytes(32).toString('hex');
      }
      sessionId = next;
    },
    currentProc: undefined,
    currentProcKey: undefined,
    pendingInputs: 0,
    toolMap: new Map(),
    answeredTools: new Set(),
    pendingAskTools: new Set(),
    askViaStdio: false,
    askRequests: new Map(),
    askReplies: new Map(),
    cliDone: false,
    autonomousTurn: false,
    stopping: false,
    stopKillTimer: null,
    suppressCliOutput: false,
    pendingFollowUp: undefined,
    pendingFollowUpScheduled: 0,
    pendingBgTasks: new Map(),
    turnInputTokens: 0,
    turnOutputTokens: 0,
    buffer: '',
    stderrOutput: '',
    textAccum: '',
    staleTimer: null,
    lastMessage: null,
    receivedDeltas: false,
    receivedThinkingDeltas: false,
    liveOutputChars: 0,
    completedOutputTokens: 0,
    liveInputTokens: 0,
    rateLimits: new Map(),
    watchdog: undefined!,
    sendLog: undefined!,
    resetStaleTimer: undefined!,
    startStaleTimer: undefined!,
    flushAskFollowUp: undefined!,
    emitSyntheticSend: undefined!,
  };
  return state;
}
