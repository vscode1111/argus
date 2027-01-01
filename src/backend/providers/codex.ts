import { randomUUID } from 'crypto';
import { duringGraphAdmission } from '../graphDrain';
import { checkAdmission, admitLocalWrite, AdmissionCancelled, StoppedBeforeTurnWrite, type SendAdmission } from './types';
import type { AgentProvider, AgentSession, AgentEvent, TurnInput, DeferredConfigurationRequest, DeferredConfigurationStatus, SessionControl } from './types';
import type { SessionState } from '../sessionState';
import { createCodexSessionMetaReader, type ReplayMessage } from '../sessions';
import type { RateLimitInfo } from '../accountUsage';
import { AppServerRpc, ProviderRequestError, object, array, string, type JsonObject } from './rpc';
import { reportRetryMessage, stageInputEvents, unpublishedReportRetries } from './nativeInput';
import { records, sessionRecord, saveSession, forgetSession, sameWorkspace, physicalWorkspaceIdentity } from './store';
import type { ProviderInteraction, ProviderModel, ProviderSelection } from '../../shared/provider';
import { readConfig, readWatchdogConfig } from '../config';
import { noteCodexUsage } from '../sessionStats';
import { readHistoryItems } from './codexHistory';
import { vpnMode } from '../providerVpn';
import { notifyAgentGraph, notifyNativeTerminal } from '../agentGraphLive';
import { retirementSettled } from '../superRetirementState';
import { readLongBuildRequest } from './codexLongBuild';
import { LONG_BUILD_TIMEOUT_KIND, STOP_FAILURE_KIND } from '../errorRetry';
import { commitHubWrite, hubInterlockEnabled, HubStartRefused, HubWriteRefused, routeHubSend, type HubWriteGate } from '../hubInterlock';


// Correction 5: reports whose original start had its native write accepted, whether or not its reply has come yet.
const writtenReports = new WeakSet<object>();

// The frame refusal still publishes the report's staged start for an owner Retry.
class ReportFrameCancelled extends AdmissionCancelled {}

function nativeId(id: string): string {
  if (!/^codex:[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid conversation id');
  return id.slice(6);
}

async function withRpc<T>(action: (rpc: AppServerRpc) => Promise<T>, nonBlockingCleanup = false): Promise<T> {
  const rpc = new AppServerRpc();
  rpc.onMessage = (_method, _params, id) => { if (id !== undefined) rpc.reject(id); };
  try { await rpc.start(); return await action(rpc); }
  finally { rpc.dispose(nonBlockingCleanup); }
}

let catalog: { models: ProviderModel[]; runtimeDefaultModel?: string } | undefined;
let catalogAt = 0;
let catalogPending: Promise<NonNullable<typeof catalog>> | undefined;
async function models(): Promise<NonNullable<typeof catalog>> {
  if (catalog && Date.now() - catalogAt < 60_000) return catalog;
  if (catalogPending) return catalogPending;
  catalogPending = withRpc(async rpc => {
    const list: ProviderModel[] = [];
    let cursor: string | undefined;
    do {
      const result = await rpc.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      for (const value of array(result.data)) {
        const m = object(value);
        if (!string(m.model || m.id)) continue;
        list.push({ id: string(m.model || m.id), displayName: string(m.displayName || m.id), description: string(m.description),
          efforts: array(m.supportedReasoningEfforts).map(e => string(object(e).reasoningEffort)).filter(Boolean),
          inputKinds: array(m.inputModalities).map(string), isDefault: m.isDefault === true });
      }
      cursor = string(result.nextCursor) || undefined;
    } while (cursor && list.length < 1000);
    catalog = { models: list, runtimeDefaultModel: list.find(m => m.isDefault)?.id };
    catalogAt = Date.now();
    return catalog;
  }).finally(() => { catalogPending = undefined; });
  return catalogPending;
}

function windowDurationLabel(minutes: number): string {
  const hours = minutes / 60;
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours - days * 24;
  return `${days}d${remainingHours ? ` ${remainingHours}h` : ''}`;
}

export function rateLimits(result: JsonObject): RateLimitInfo[] {
  const buckets = Object.values(object(result.rateLimitsByLimitId));
  if (!buckets.length && result.rateLimits) buckets.push(result.rateLimits);
  return buckets.flatMap(value => {
    const bucket = object(value);
    return ['primary', 'secondary'].flatMap(key => {
      const w = object(bucket[key]);
      if (typeof w.usedPercent !== 'number') return [];
      return [{ rateLimitType: `${string(bucket.limitId) || 'codex'}_${key}`,
        utilization: Math.max(0, Math.min(1, w.usedPercent / 100)),
        resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt : undefined,
        label: `${string(bucket.limitName) || 'Codex'} ${typeof w.windowDurationMins === 'number' ? windowDurationLabel(w.windowDurationMins) : key}` }];
    });
  });
}

let accountPending: ReturnType<AgentProvider['account']> | undefined;
let accountCache: Awaited<ReturnType<AgentProvider['account']>> | undefined;
let accountAt = 0;
async function account(): ReturnType<AgentProvider['account']> {
  if (accountCache && Date.now() - accountAt < 60_000) return accountCache;
  if (accountPending) return accountPending;
  accountPending = withRpc(async rpc => {
    const result = await rpc.request('account/read', { refreshToken: false });
    const a = object(result.account);
    const snapshot = { account: { loggedIn: !!result.account, authMethod: string(a.type), email: string(a.email), subscriptionType: string(a.planType) },
      rateLimits: [] as RateLimitInfo[], usageError: undefined as string | undefined };
    if (result.account) {
      try { snapshot.rateLimits = rateLimits(await rpc.request('account/rateLimits/read')); }
      catch (error) { snapshot.usageError = (error as Error).message; }
    }
    accountCache = snapshot; accountAt = Date.now();
    return snapshot;
  }).finally(() => { accountPending = undefined; });
  return accountPending;
}

function toolResult(value: unknown): string {
  return JSON.stringify(value, (_key, part) => {
    if (part && typeof part === 'object' && part.type === 'image' && typeof part.data === 'string')
      return { type: 'image', mimeType: part.mimeType, content: '[image omitted]' };
    return part;
  });
}

// A running MCP call has no response yet (item/started carries `result: null`). A tool's own
// error result arrives as status `failed` with the text in `result`; a transport failure as
// `error.message` with no result.
function mcpResult(item: JsonObject): string | undefined {
  if (item.status !== 'completed' && item.status !== 'failed') return undefined;
  const parts = [string(object(item.error).message), item.result == null ? '' : toolResult(item.result)].filter(Boolean);
  return parts.length ? parts.join('\n\n') : item.status === 'failed' ? '' : undefined;
}

function tool(item: JsonObject, terminal = false) {
  const type = string(item.type);
  const kind = type === 'commandExecution' ? 'command' : type === 'fileChange' ? 'fileChange' : type === 'subAgentActivity' ? 'subAgentActivity' : type === 'mcpToolCall' ? 'mcp' : 'generic';
  const input: JsonObject = type === 'commandExecution' ? { command: item.command, cwd: item.cwd }
    : type === 'fileChange' ? { changes: item.changes }
    : type === 'subAgentActivity' ? { agentThreadId: item.agentThreadId, agentPath: item.agentPath, activity: item.kind }
    : { ...object(item.arguments), detail: item.query || item.name || type };
  const exitCode = typeof item.exitCode === 'number' && Number.isInteger(item.exitCode) ? item.exitCode : null;
  const outcome = item.status === 'declined' ? 'cancelled' : item.status === 'failed' || exitCode !== null && exitCode !== 0 ? 'failure'
    : item.status === 'completed' ? 'success' : 'unknown';
  return { id: string(item.id), name: string(item.tool) || type, kind, input, exitCode, outcome,
    result: kind === 'mcp' ? mcpResult(item) : typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput
      : item.result !== undefined ? toolResult(item.result) : type === 'fileChange' ? JSON.stringify(item.changes, null, 2) : type === 'subAgentActivity' ? string(item.kind) : string(item.status),
    error: item.status === 'failed' || item.status === 'declined' || terminal && kind === 'mcp' && outcome === 'unknown' };
}

// Async questions are agent messages, not server requests with an RPC id. The
// user's choice returns as a normal message, possibly after this turn has ended.
function asyncQuestion(item: JsonObject): ProviderInteraction | undefined {
  if (item.delivery !== 'async' || !array(item.questions).length) return undefined;
  return { id: string(item.id), kind: 'question', async: true, title: 'Your input is needed',
    questions: array(item.questions).map((value, index) => { const question = object(value);
      return { id: String(index), question: string(question.title), options: array(question.options).map(string).filter(Boolean) };
    }) };
}

export function replayThread(thread: JsonObject): ReplayMessage[] {
  const messages: ReplayMessage[] = [];
  for (const rawTurn of array(thread.turns)) {
    const turn = object(rawTurn);
    let assistant: ReplayMessage | undefined;
    const replies: ReplayMessage[] = [];
    // An MCP call a finished turn never completed is settled on the call itself: a reply over
    // 128 KiB is split into segments and only the last one keeps the turn's outcome.
    const terminal = turn.status === 'completed' || turn.status === 'failed' || turn.status === 'interrupted';
    for (const rawItem of array(turn.items)) {
      const item = object(rawItem);
      if (item.type === 'userMessage') {
        assistant = undefined;
        const content = array(item.content).map(c => string(object(c).text)).filter(Boolean).join('\n');
        const images = array(item.content).flatMap(value => {
          const c = object(value);
          const match = c.type === 'image' ? /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(string(c.url)) : null;
          return match ? [{ mediaType: match[1], data: match[2] }] : [];
        });
        messages.push({ id: string(item.id), role: 'user', content, ...(images.length ? { images } : {}) });
      } else {
        if (!assistant) {
          assistant = { id: `reply-${string(turn.id)}-${messages.length}`, role: 'assistant', content: '', blocks: [] };
          messages.push(assistant);
          replies.push(assistant);
        }
        if (item.type === 'agentMessage') {
          // Live streaming separates agent messages of one turn with a blank line (emitAgentText);
          // the replay must produce the same text or the stored-plus-live merge sees no overlap.
          const text = string(item.text);
          const separator = text && assistant.blocks!.some(block => block.type === 'text' && block.text) ? '\n\n' : '';
          assistant.content += separator + text;
          assistant.blocks!.push({ type: 'text', text: separator + text });
          assistant.interaction = asyncQuestion(item) ?? assistant.interaction;
        } else if (item.type === 'reasoning') {
          assistant.thinking = array(item.summary).map(v => typeof v === 'string' ? v : string(object(v).text)).join('\n');
        } else if (item.type !== 'contextCompaction') assistant.blocks!.push({ type: 'tool', call: tool(item, terminal) });
      }
    }
    // Every reply of a finished turn carries an outcome: tools with no result of their
    // own (webSearch) otherwise replay as pending and pulse after the turn is over. A
    // reply cut short by a mid-turn message is settled; only the last one is stopped.
    if (terminal) {
      for (const reply of replies) reply.outcome = 'success';
      if (assistant) assistant.outcome = turn.status === 'completed' ? 'success' : turn.status === 'failed' ? 'error' : 'stopped';
    }
  }
  return messages;
}

export function linksSubagent(thread: JsonObject, childId: string): boolean {
  return array(thread.turns).some(rawTurn => array(object(rawTurn).items).some(rawItem => {
    const item = object(rawItem);
    return item.type === 'subAgentActivity' && item.kind === 'started' && item.agentThreadId === childId;
  }));
}

export function subagentsInThread(thread: JsonObject): Array<{ id: string; path: string; active: boolean }> {
  const agents = new Map<string, { id: string; path: string; active: boolean }>();
  for (const rawTurn of array(thread.turns)) for (const rawItem of array(object(rawTurn).items)) {
    const item = object(rawItem);
    if (item.type !== 'subAgentActivity') continue;
    const id = string(item.agentThreadId); const agentPath = string(item.agentPath);
    if (!id || !agentPath) continue;
    if (item.kind === 'started') agents.set(id, { id, path: agentPath, active: true });
    else if (item.kind === 'completed' || item.kind === 'interrupted') {
      const prior = agents.get(id);
      if (prior) agents.set(id, { ...prior, active: false });
    }
  }
  return [...agents.values()];
}

interface ConfigurationOperation {
  request: DeferredConfigurationRequest;
  status: DeferredConfigurationStatus;
  sourceSelection: ProviderSelection;
  sessionId: string;
  inputRevision: number;
  mode?: string;
  isCurrent?: () => boolean;
  validation?: Promise<DeferredConfigurationStatus>;
  validated: boolean;
  submitted: boolean;
}

function sameSelection(a: ProviderSelection, b: ProviderSelection): boolean {
  return a.providerId === b.providerId && a.model === b.model && a.effort === b.effort && a.thinking === b.thinking;
}

const CONFIGURATION_HISTORY_LIMIT = 64;
/** Sessions under an idle read, with the code a send meeting the read is refused with. */
const settlementReads = new Map<string, string>();

export class CodexSession implements AgentSession {
  private threadId?: string;
  private turnId?: string;
  private closed = false;
  private busy = false;
  private stopping?: Promise<void>;
  private startPending?: Promise<void>;
  // Correction 6: the report the pending start itself writes (null for a start that carries none, such as a relay).
  private startCarries: object | null = null;
  private threadActivityRevision = 0;
  private observedThreadBusy = false;
  private detached?: {
    hooks: NonNullable<SendAdmission['detached']>;
    turnId?: string;
    earlyInteractions: { method: string; params: JsonObject; requestId?: string | number }[];
    earlyEnds: Map<string, JsonObject>;
    overflowed: boolean;
  };
  private preparingDetached = false;
  private terminalStorage?: 'terminal-persistence-pending' | 'terminal-persistence-failed';
  private terminalSettlement?: Promise<void>;
  private providerLostAfterTerminal = false;
  get detachedTerminalStorage() { return this.terminalStorage; }
  private interruptSettled?: () => void;
  private deltas = new Set<string>();
  private lastAgentMessageId = '';
  private interactions = new Map<string, { rpcId: string | number; method: string; params: JsonObject }>();
  private pendingInteractionIds: string[] = [];
  private pendingAsyncTurn?: string;
  private pendingAsyncQuestion?: ProviderInteraction;
  private outputTokenBaseline?: number;
  private inputTokenBaseline?: number;
  private measuredInputTokens = 0;
  private lastUsageOutputTotal?: number;
  private idleTimer?: NodeJS.Timeout;
  private longBuild?: NonNullable<ReturnType<typeof readLongBuildRequest>>['allowance'];
  private activeSelection?: ProviderSelection;
  private activeMode?: string;
  private completionNotificationBody: string | null = null;
  private relayObservation = false;
  private relayResumeStatus?: { thread: string; blocked: boolean };
  private lastRelayTurnId?: string;
  private relayTransition?: {
    frames: Array<{ method: string; params: JsonObject; requestId?: string | number; hadLongBuildProof: boolean }>;
    bytes: number;
    terminals: Map<string, JsonObject>;
    terminalOverflow: boolean;
  };
  get privateRelayObservation(): boolean { return this.relayObservation; }
  get relayRetrySuppressed(): boolean { return this.relayObservation && !this.relayTransition; }
  private inputRevision = 0;
  private configurations = new Map<string, ConfigurationOperation>();
  private configuration?: ConfigurationOperation;
  private pendingConfiguration?: ConfigurationOperation;
  private configurationDispatch?: ConfigurationOperation;
  private startingConfiguration?: ConfigurationOperation;
  get active(): boolean { return this.busy; }
  private pendingIdleStart?: () => void;
  private confirmedTurnId?: string;
  get provenTurnId(): string | undefined { return this.busy ? this.confirmedTurnId : undefined; }
  get activeTurnId(): string | undefined { return this.turnId; }
  pendingCommandTurn(id: string): string | undefined {
    const turn = this.provenTurnId;
    const pending = this.interactions.get(id);
    if (turn && this.turnId === turn && !this.closed && !this.stopping && !this.terminalStorage &&
        this.pendingInteractionIds[0] === id && pending?.method === 'item/commandExecution/requestApproval' &&
        pending.params.threadId === this.threadId && pending.params.turnId === turn) return turn;
  }
  hasDetachedInteraction(turnId: string, interactionId: string): boolean {
    return this.detached?.turnId === turnId && (this.interactions.get(interactionId)?.params.turnId === turnId ||
      (this.pendingAsyncQuestion?.id === interactionId && this.pendingAsyncTurn === turnId));
  }
  get detachedTerminalGap(): boolean { return this.detached?.overflowed === true; }
  get pid(): number | undefined { return this.rpc.pid; }
  get reconnectNeeded(): boolean { return this.closed; }
  get liveRelayThread(): string | undefined {
    if (!this.closed && this.rpc.pid && this.threadId && this.rpc.launchMode === vpnMode('codex')) return `codex:${this.threadId}`;
  }
  get ownedRetirement(): boolean { return !!this.ownership; }

  private rpc: AppServerRpc;
  constructor(private readonly state: SessionState, rpc?: AppServerRpc, private readonly validate = codexProvider.validate,
    private readonly ownership?: import('./rpc').CodexOwnershipBinding) {
    if (rpc && ownership) throw new Error('Owned Codex session requires its own RPC launch');
    this.rpc = rpc ?? new AppServerRpc(undefined, undefined, state, ownership);
    this.pendingAsyncQuestion = state.interaction?.async ? state.interaction : undefined;
    this.bindRpc();
  }

  private bindRpc(): void {
    this.rpc.onMessage = (method, params, id) => this.receive(method, params, id);
    this.rpc.onFailure = error => {
      if (this.closed) return;
      if (this.terminalStorage) { this.providerLostAfterTerminal = true; return; }
      if (this.busy) this.fail(error);
      else this.dispose();
    };
  }

  async withSettlementIdleProof<T>(session: string, settle: (verify: () => void) => T): Promise<T> {
    return this.withIdleProof(session, settle, { busy: 'detached_settle_target_busy', unproven: 'detached_settle_target_unproven' });
  }

  /**
   * Runs `act` only after an exact-thread `idle` read of this attached runtime. `act` must call
   * `verify` again at its compare-and-set; a busy or changed runtime throws `codes.busy` and any
   * unprovable state throws `codes.unproven`.
   */
  async withIdleProof<T>(session: string, act: (verify: () => void) => T, codes: { busy: string; unproven: string }): Promise<T> {
    if (settlementReads.has(session)) throw Error(codes.busy);
    settlementReads.set(session, codes.busy);
    const revision = this.threadActivityRevision;
    const workspace = physicalWorkspaceIdentity(this.state.workspaceDir);
    const deadline = performance.now() + 5000;
    const verify = () => {
      if (this.busy || this.startPending || this.stopping || this.observedThreadBusy) throw Error(codes.busy);
      if (!workspace || physicalWorkspaceIdentity(this.state.workspaceDir) !== workspace || this.state.sessionId !== session
        || this.state.runtime !== this || this.liveRelayThread !== session || this.threadActivityRevision !== revision
        || performance.now() >= deadline) throw Error(codes.unproven);
    };
    try {
      verify();
      const id = nativeId(session);
      let result: JsonObject;
      // Bounded by the proof deadline, not the 30-second request timeout: the fence and the caller are released on time.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(codes.unproven)), Math.max(0, deadline - performance.now()));
      });
      try { result = await Promise.race([this.rpc.request('thread/read', { threadId: id, includeTurns: false }), expired]); }
      catch { throw Error(codes.unproven); }
      finally { clearTimeout(timer); }
      verify();
      const thread = object(result.thread);
      if (thread.id !== id || typeof thread.cwd !== 'string' || physicalWorkspaceIdentity(thread.cwd) !== workspace) {
        throw Error(codes.unproven);
      }
      const status = object(thread.status).type;
      if (status === 'active') throw Error(codes.busy);
      if (status !== 'idle') throw Error(codes.unproven);
      return act(verify);
    } finally { settlementReads.delete(session); }
  }

  getSessionControl(): SessionControl {
    return { activeTurnId: this.turnId, activeSelection: this.activeSelection && { ...this.activeSelection },
      configuration: this.configuration && this.configurationStatus(this.configuration) };
  }

  private configurationStatus(operation: ConfigurationOperation): DeferredConfigurationStatus {
    return { ...operation.status, selection: { ...operation.status.selection } };
  }

  private updateConfiguration(operation: ConfigurationOperation, status: DeferredConfigurationStatus['status'], reason?: string): void {
    operation.status = { ...operation.status, status, ...(reason ? { reason } : {}) };
    if (status !== 'queued' && status !== 'applied' && this.pendingConfiguration === operation) this.pendingConfiguration = undefined;
    if (!this.closed) this.state.broadcast(JSON.stringify({ type: 'sessionConfiguration', configuration: this.configurationStatus(operation) }));
  }

  cancelConfiguration(reason: string): void {
    const operation = this.pendingConfiguration;
    if (operation?.submitted) return;
    if (operation) this.updateConfiguration(operation, 'cancelled', reason);
    this.configurationDispatch = undefined;
    this.startingConfiguration = undefined;
  }

  async queueConfiguration(request: DeferredConfigurationRequest, isCurrent: () => boolean): Promise<DeferredConfigurationStatus> {
    const previous = this.configurations.get(request.operationId);
    if (previous) {
      if (previous.request.expectedTurnId !== request.expectedTurnId || previous.request.continuation !== request.continuation
        || !sameSelection(previous.request.selection, request.selection)) throw new Error('Operation id already belongs to a different configuration');
      return previous.validation ? await previous.validation : this.configurationStatus(previous);
    }
    if (this.pendingConfiguration) throw new Error('A configuration is already queued');
    if (this.closed || this.state.runtime !== this || !this.busy || !this.turnId || this.turnId !== request.expectedTurnId
      || !this.state.sessionId || this.stopping || this.interactions.size || this.state.interaction || !this.activeSelection
      || !sameSelection(this.activeSelection, this.state.selection) || !isCurrent()) throw new Error('The source turn is no longer available for configuration');
    if (!request.operationId || !request.continuation.trim() || request.selection.providerId !== 'codex') throw new Error('Invalid deferred configuration');
    if (this.configurations.size >= CONFIGURATION_HISTORY_LIMIT) {
      const oldest = this.configurations.values().next().value as ConfigurationOperation;
      if (oldest.request.expectedTurnId === this.turnId) throw new Error('Too many configuration operations for this turn');
      this.configurations.delete(oldest.request.operationId);
    }
    const operation: ConfigurationOperation = {
      request: { ...request, selection: { ...request.selection } },
      status: { operationId: request.operationId, sourceTurnId: request.expectedTurnId, status: 'queued', selection: { ...request.selection } },
      sourceSelection: { ...this.state.selection }, sessionId: this.state.sessionId, inputRevision: this.inputRevision,
      mode: this.activeMode, isCurrent, validated: false, submitted: false,
    };
    this.configurations.set(request.operationId, operation);
    this.configuration = this.pendingConfiguration = operation;
    operation.validation = this.validateConfiguration(operation);
    try { return await operation.validation; }
    finally { operation.validation = undefined; operation.isCurrent = undefined; }
  }

  private configurationCurrent(operation: ConfigurationOperation, active: boolean): boolean {
    return this.pendingConfiguration === operation && !this.closed && !this.stopping && this.state.runtime === this
      && this.state.sessionId === operation.sessionId && this.inputRevision === operation.inputRevision
      && !this.interactions.size && !this.state.interaction && sameSelection(this.state.selection, operation.sourceSelection)
      && (active ? this.busy && this.turnId === operation.request.expectedTurnId : !this.busy && !this.turnId && !this.startPending)
      && (!active || operation.isCurrent?.() === true);
  }

  private async validateConfiguration(operation: ConfigurationOperation): Promise<DeferredConfigurationStatus> {
    try {
      await this.validate({ ...operation.request.selection });
      if (!this.configurationCurrent(operation, true)) {
        if (this.pendingConfiguration === operation) this.cancelConfiguration('The source turn changed during validation');
      } else {
        operation.validated = true;
        this.updateConfiguration(operation, 'queued');
      }
      return this.configurationStatus(operation);
    } catch (error) {
      if (this.pendingConfiguration === operation) this.updateConfiguration(operation, 'failed', (error as Error).message);
      throw error;
    }
  }

  private continueConfiguration(operation: ConfigurationOperation): void {
    try {
      if (!operation.validated || !this.configurationCurrent(operation, false)) {
        if (this.pendingConfiguration === operation) this.cancelConfiguration('The conversation changed before continuation');
        return;
      }
      const selection = { ...operation.request.selection };
      const old = sessionRecord(operation.sessionId, this.state.workspaceDir);
      if (!old) throw new Error('The source conversation is no longer available');
      saveSession({ ...old, selection, updatedAt: Date.now() });
      this.state.selection = selection;
      this.state.broadcast(JSON.stringify({ type: 'providerSelection', ...selection }));
      this.updateConfiguration(operation, 'applied');
      this.configurationDispatch = operation;
      this.state.emitSyntheticSend(JSON.stringify({ type: 'send', text: operation.request.continuation, mode: operation.mode }));
      if (this.configurationDispatch) throw new Error('The continuation was not accepted by the session');
    } catch (error) {
      if (this.pendingConfiguration === operation) this.updateConfiguration(operation, 'failed', (error as Error).message);
    } finally { this.configurationDispatch = undefined; }
  }

  private configurationStarted(): void {
    const operation = this.startingConfiguration;
    if (!operation || !this.turnId || this.pendingConfiguration !== operation) return;
    this.startingConfiguration = undefined;
    this.updateConfiguration(operation, 'started');
  }

  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const config = readWatchdogConfig();
    const longBuild = this.longBuild;
    if (!this.busy || this.terminalStorage || this.interactions.size || this.stopping || !config.watchdogEnabled) return;
    this.idleTimer = setTimeout(() => {
      const remaining = longBuild?.remaining() ?? 0;
      if (!remaining) return this.failIdleTurn(!!longBuild);
      this.state.sendLog?.('info', `Long-build watchdog: current native command still open, allowance ends in ${Math.ceil(remaining / 1000)}s`);
      this.idleTimer = setTimeout(() => this.failIdleTurn(true), remaining);
      this.idleTimer.unref();
    }, Math.max(30, config.watchdogTimeout) * 1000);
    this.idleTimer.unref();
  }

  private failIdleTurn(longBuild: boolean): void {
    if (longBuild) {
      this.fail(new Error('Provider stopped reporting progress. Shutdown was requested; descendant cleanup is unverified. Inspect the workspace before retrying.'), LONG_BUILD_TIMEOUT_KIND);
    } else {
      this.fail(new Error('Provider stopped reporting progress. Its process was terminated; inspect the workspace before retrying.'));
    }
  }

  private emit(event: AgentEvent): void {
    if (event.type === 'interaction') {
      this.state.interaction = event.request;
      if (event.request) this.cancelConfiguration('The turn requires user input');
    }
    if (!this.closed) this.state.broadcast(JSON.stringify(event));
  }

  send(input: TurnInput, admission?: SendAdmission, hubGate?: HubWriteGate, handoff?: ConfigurationOperation): Promise<void> {
    return duringGraphAdmission(() => this.sendTurn(input, admission, hubGate, handoff));
  }

  private async sendTurn(input: TurnInput, admission?: SendAdmission, hubGate?: HubWriteGate, handoff?: ConfigurationOperation): Promise<void> {
    this.checkSettlementFence();
    // Off, the body below runs exactly as before. On, a plain, legacy or fresh conversation runs it
    // too, with one identity veto at the native frame; managed work runs it once admitted.
    let localVeto: (() => void) | undefined;
    let automaticUnbound = false;
    if (hubInterlockEnabled() && !hubGate) {
      const route = this.routeThroughInterlock(input, admission);
      if (!route.local) return this.sendThroughInterlock(route.input, admission, route.admit);
      localVeto = route.veto;
      automaticUnbound = !!(route.unbound && admission?.automatic);
      // A plain automatic report must pass the entry check before touching provider or Retry state.
      if (!route.unbound && admission?.automatic && admission.consumeLocalReport) localVeto();
    }
    hubGate?.check(hubGate.kind);
    if (!admission?.detached) this.pendingIdleStart?.();
    if (this.terminalStorage) throw Error('Detached terminal receipt is awaiting storage');
    const continuation = hubGate ? handoff : this.configurationDispatch;
    this.configurationDispatch = undefined;
    if (continuation && continuation === this.pendingConfiguration && input.text === continuation.request.continuation
      && input.mode === continuation.mode && !input.images?.length) this.startingConfiguration = continuation;
    else {
      if (admission?.detached && (this.pendingConfiguration || this.stopping || this.startPending || this.busy || this.state.interaction)) {
        throw new AdmissionCancelled();
      }
      this.cancelConfiguration('New input was received'); this.inputRevision++;
    }
    const selection = { ...this.state.selection };
    const previousMessage = this.state.lastMessage;
    if (this.closed) throw new Error('Reopen the conversation to reconnect the provider');
    // Correction 4: a Retry of a report nobody has seen yet. If the report is shown or taken back while this waits, it is obsolete.
    const unseenRetry = this.unseenRetry(input);
    // Match the Retry slot before waiting: another input can clear it while the provider reply is pending.
    const inFlight = input._silent && this.startPending && !this.stopping && this.startCarries === previousMessage
      ? this.startCarries : null;
    if (this.stopping) await this.stopping;
    if (this.startPending) {
      const yielding = this.pendingIdleStart;
      try { await this.startPending; } catch (error) {
        if (!yielding || !(error instanceof AdmissionCancelled)) throw error;
      }
    }
    if (this.closed) throw new Error('Reopen the conversation to reconnect the provider');
    if (unseenRetry && !this.unseenRetry(input) || inFlight && writtenReports.has(inFlight)) throw new AdmissionCancelled();
    checkAdmission(admission);
    if (!this.busy && automaticUnbound) admission?.consumeLocalReport?.();
    if (admission?.relaySessionId &&
        (admission.resumeRelayWorkspace ? this.threadId || this.state.sessionId !== admission.relaySessionId
          : this.liveRelayThread !== admission.relaySessionId)) throw new AdmissionCancelled();
    const longBuild = !this.busy && (input.type === undefined || input.type === 'send') && input.expectedInteractionId === undefined &&
      !continuation && !input._silent && !input._askResume && !admission?.automatic &&
      !admission?.inboxOnly && !admission?.approvalNotice && !admission?.relaySessionId && !admission?.detached
      ? readLongBuildRequest(input.text) : undefined;
    const longBuildEnabled = longBuild && readConfig().watchdogEnabled;
    if (longBuildEnabled) input = { ...input, text: longBuild.prompt };
    const content: JsonObject[] = [];
    if (input.text) content.push({ type: 'text', text: input.text });
    for (const image of input.images ?? []) {
      if (image.mediaType.startsWith('text/')) content.push({ type: 'text', text: `[${image.name || 'attachment'}]\n${Buffer.from(image.data, 'base64').toString('utf8')}` });
      else if (/^image\/(png|jpeg|gif|webp)$/.test(image.mediaType)) content.push({ type: 'image', url: `data:${image.mediaType};base64,${image.data}` });
      else throw new Error('This provider accepts text and images. Convert this attachment to text before sending.');
    }
    if (this.busy) {
      if (admission?.nextTurnOnly) throw new AdmissionCancelled();
      if (this.rpc.launchMode !== undefined && this.rpc.launchMode !== vpnMode('codex')) {
        throw new Error('Codex VPN mode changed. Wait for the current turn to finish, then send again.');
      }
      if (!this.turnId || this.interactions.size) throw new Error('Answer the pending question or wait for the turn to start');
      const previousQuestion = this.state.interaction;
      const turn = this.turnId, rpc = this.rpc, thread = this.threadId;
      const announce = () => this.emit({ type: 'user_inject', text: input.text || '', ...(input.images?.length ? { images: input.images } : {}) });
      if (admission?.approvalNotice) {
        await rpc.request('turn/steer', { threadId: thread, expectedTurnId: turn, input: content }, () => {
          if (this.rpc !== rpc || this.threadId !== thread || this.turnId !== turn || !this.busy || this.closed ||
              this.stopping || this.interactions.size || this.state.runtime !== this) throw new AdmissionCancelled();
          localVeto?.();
          if (automaticUnbound && localVeto) admitLocalWrite(admission, localVeto);
          else commitHubWrite(hubGate, 'inject', () => checkAdmission(admission, true));
          this.state.lastMessage = null;
        });
        announce();
        return;
      }
      if (!hubGate) checkAdmission(admission, !automaticUnbound);
      await rpc.request('turn/steer', { threadId: thread, expectedTurnId: turn, input: content },
        hubGate ? () => hubGate.commit('inject', () => checkAdmission(admission, true))
          : automaticUnbound && localVeto ? () => admitLocalWrite(admission, localVeto) : localVeto);
      if (previousQuestion?.async && this.state.interaction === previousQuestion) { this.clearAsyncQuestion('superseded'); this.showInteraction(); }
      this.markSeen(input);
      announce();
      return;
    }
    if (this.rpc.launchMode !== undefined && this.rpc.launchMode !== vpnMode('codex')) {
      this.rpc.dispose(true);
      this.rpc = new AppServerRpc(undefined, undefined, this.state, this.ownership);
      this.bindRpc();
      this.threadId = undefined;
    }
    // A managed start removes the question and shows the input only once its write is committed:
    // a refusal at the frame must leave both as they were.
    const supersede = () => {
      if (this.state.interaction?.async && input.expectedInteractionId === undefined) { this.clearAsyncQuestion('superseded'); this.showInteraction(); }
    };
    if (!hubGate) supersede();
    this.confirmedTurnId = undefined;
    this.busy = true; this.state.cliDone = false; this.deltas.clear(); this.lastAgentMessageId = '';
    this.longBuild = longBuildEnabled ? longBuild.allowance : undefined;
    this.activeSelection = { ...selection }; this.activeMode = input.mode;
    // Silent Retry still submits the saved ordinary input. Retain that exact source
    // for this turn, independently of the transcript and the retry slot in SessionState.
    this.completionNotificationBody = admission?.inboxOnly || admission?.approvalNotice || admission?.relaySessionId || input._askResume
      ? null : input.text?.trim().slice(0, 120) || null;
    // Provider frames can arrive before turn/start identifies the new ordinary turn.
    if (!admission?.relaySessionId && (this.relayObservation || this.lastRelayTurnId)) {
      this.relayTransition = { frames: [], bytes: 0, terminals: new Map(), terminalOverflow: false };
    }
    this.outputTokenBaseline = undefined;
    this.inputTokenBaseline = undefined;
    this.measuredInputTokens = 0;
    this.lastUsageOutputTotal = undefined;
    this.state.liveInputTokens = 0; this.state.completedOutputTokens = 0; this.state.liveOutputChars = 0;
    if (!admission?.relaySessionId) {
      this.state.lastMessage = admission?.inboxOnly || admission?.approvalNotice ? null
        : reportRetryMessage(input, { text: input.text || '', images: input.images, mode: input.mode });
      // SP-A6 A6-2 correction 3: a consumed report is unseen until its input is shown; a Retry that writes it unseen shows it.
      if (automaticUnbound && this.state.lastMessage) unpublishedReportRetries.add(this.state.lastMessage);
      this.state.lastInputMode = input.mode;
    }
    // An unseen report's Retry shows it once its write is accepted, not at announce (correction 4); startTurn stages it.
    if (!admission && !hubGate) {
      // The click starts the turn on the panel; only the report's text waits for the write (correction 5).
      if (this.unseenRetry(input)) this.emit({ type: 'thinking_start' }); else this.announceInput(input);
    }
    const afterCommit = hubGate && (() => { supersede(); if (!admission) this.announceInput(input); });
    this.armIdleTimer();
    this.preparingDetached = !!admission?.detached;
    this.pendingIdleStart = admission?.yieldToNewInput;
    this.startCarries = automaticUnbound || input._silent && this.unseenRetry(input) ? this.state.lastMessage : null;
    this.startPending = this.startTurn(input, content, selection, this.startingConfiguration, admission,
      hubGate && { gate: hubGate, afterCommit: afterCommit! }, localVeto, automaticUnbound);
    try { await this.startPending; }
    catch (error) {
      // SP-A6 A6-2: an unbound report (inbox and approval notices keep their own handling) was consumed locally.
      const unboundReport = automaticUnbound && !admission?.inboxOnly && !admission?.approvalNotice;
      if (error instanceof StoppedBeforeTurnWrite && !admission?.detached && !admission?.inboxOnly && !admission?.approvalNotice) {
        if (!this.closed) this.finish(true);
        // Its scheduler restores it unless an owner Stop has already settled delivery.
        if (unboundReport) throw error;
        return;
      }
      // A managed write vetoed at the frame wrote nothing either: the session and its question stay as they were.
      // A plain conversation's identity veto fails the runtime as before, so its continuation and next sends recover.
      // SP-A6 A6-2: so is an unbound report's local veto; the scheduler keeps or drops the report (no error card).
      if (error instanceof AdmissionCancelled || (hubGate || unboundReport) && error instanceof HubWriteRefused || admission?.detached && !this.detached) {
        this.busy = false;
        this.state.cliDone = true;
        this.activeSelection = undefined;
        this.activeMode = undefined;
        this.longBuild = undefined;
        if (admission?.detached || admission?.approvalNotice) this.state.lastMessage = previousMessage;
        this.relayTransition = undefined;
        if (this.idleTimer) clearTimeout(this.idleTimer);
        if (error instanceof ReportFrameCancelled) {
          this.completionNotificationBody = null;
          this.emit({ type: 'done', interrupted: true, unwritten: true });
        }
        throw error;
      }
      this.fail(error as Error);
    }
    finally { this.startPending = undefined; this.startCarries = null; this.preparingDetached = false; this.pendingIdleStart = undefined; this.relayResumeStatus = undefined; }
  }

  // Synchronous, so a local conversation reads the continuation handoff at the same moment as
  // before. A refusal reports a pending continuation as failed.
  private routeThroughInterlock(input: TurnInput, admission?: SendAdmission) {
    try {
      const ordinaryCodexStart = !this.busy && !this.stopping && !this.startPending &&
        (input.type === undefined || input.type === 'send') && !input._silent && !input._askResume &&
        !admission?.automatic && !admission?.detached && !admission?.relaySessionId && !admission?.approvalNotice && !admission?.inboxOnly;
      return routeHubSend(this.state, input, { admission, active: this.busy, activeTurn: () => this.turnId,
        ordinaryCodexStart });
    }
    catch (error) { this.failHandoff(this.takeHandoff(), error); throw error; }
  }
  private takeHandoff(): ConfigurationOperation | undefined {
    const handoff = this.configurationDispatch;
    this.configurationDispatch = undefined;
    return handoff;
  }
  private failHandoff(handoff: ConfigurationOperation | undefined, error: unknown): void {
    if (handoff && this.pendingConfiguration === handoff && error instanceof HubStartRefused) {
      this.updateConfiguration(handoff, 'failed', error.message);
    }
  }
  // The handoff is read before the asynchronous admission, as the producer requires.
  private async sendThroughInterlock(input: TurnInput, admission: SendAdmission | undefined, admit: () => Promise<HubWriteGate>): Promise<void> {
    const handoff = this.takeHandoff();
    let gate: HubWriteGate;
    try { gate = await admit(); } catch (error) { this.failHandoff(handoff, error); throw error; }
    try { await this.send(input, admission, gate, handoff); } finally { gate.close(); }
  }

  // Correlated evidence for a journaled start: the turn/start reply names the turn, and only
  // that turn's turn/completed ends it. An end seen before the reply is kept, bounded.
  private hubTurn?: { gate: HubWriteGate; turnId?: string; endReceived?: boolean; early: Map<string, string> };
  private trackHubTurn(gate: HubWriteGate, next?: (result: JsonObject) => void): (result: JsonObject) => void {
    return result => {
      const tracked = this.hubTurn;
      const turnId = string(object(result.turn).id) || undefined;
      // A reply without a usable ID cannot prove completion. Retire the process.
      if (tracked?.gate === gate && (!turnId || turnId.length > 160)) throw Error('receipt_native_proof_missing');
      else if (tracked?.gate === gate && turnId) {
        tracked.turnId = turnId;
        gate.admitted(turnId);
        const early = turnId && tracked.early.get(turnId);
        if (early) this.noteHubTurnEnd(turnId, early);
      }
      next?.(result);
    };
  }
  private noteHubTurnEnd(turnId: string, outcome: string): void {
    const tracked = this.hubTurn;
    if (!tracked || !turnId) return;
    if (tracked.turnId === undefined) {
      if (tracked.early.size < 4) tracked.early.set(turnId, outcome);
      return;
    }
    if (tracked.turnId !== turnId || tracked.endReceived) return;
    tracked.endReceived = true;
    tracked.gate.ended(outcome, turnId, () => {
      if (this.hubTurn === tracked) this.hubTurn = undefined;
    });
  }

  private checkTurnStart(): void {
    this.checkSettlementFence();
    if (this.closed) throw new AdmissionCancelled();
    if (this.stopping) throw new StoppedBeforeTurnWrite();
  }

  private checkSettlementFence(): void {
    const code = this.state.sessionId ? settlementReads.get(this.state.sessionId) : undefined;
    if (code) throw Error(code);
  }

  private announceInput(input: TurnInput) {
    this.announceMessage(input);
    this.emit({ type: 'thinking_start' });
  }
  // The saved message of a silent Retry while its report is still unseen (SP-A6 A6-2 corrections 3 and 4).
  private unseenRetry(input: TurnInput): object | undefined {
    const retry = input._silent ? reportRetryMessage(input, { text: '' }) : null;
    return retry && unpublishedReportRetries.has(retry) ? retry : undefined;
  }
  private markSeen(input: TurnInput) {
    const retry = input._silent ? reportRetryMessage(input, { text: '' }) : null;
    if (retry) unpublishedReportRetries.delete(retry);
  }
  private announceMessage(input: TurnInput) {
    if (!input._silent || this.unseenRetry(input)) {
      this.state.broadcast(JSON.stringify({ type: 'message', message: { id: randomUUID(), role: 'user', content: input.text || '', images: input.images } }));
    }
  }
  private async startTurn(input: TurnInput, content: JsonObject[], selection: ProviderSelection,
    configuration?: ConfigurationOperation, admission?: SendAdmission,
    hub?: { gate: HubWriteGate; afterCommit: () => void }, localVeto?: () => void, automaticUnbound = false): Promise<void> {
    const hubGate = hub?.gate;
    const inputRevision = this.inputRevision;
    await this.rpc.start();
    this.checkTurnStart();
    await this.validate(selection);
    this.checkTurnStart();
    checkAdmission(admission);
    const fullAccess = input.mode === 'full-access';
    const resumeWorkspace = admission?.resumeRelayWorkspace;
    let resumedCwds: [string, string] | undefined;
    const approvalPolicy = fullAccess ? 'never' : 'on-request';
    const sandbox = fullAccess ? 'danger-full-access' : input.mode === 'plan' ? 'read-only' : 'workspace-write';
    const sandboxPolicy = fullAccess ? { type: 'dangerFullAccess' } : input.mode === 'plan'
      ? { type: 'readOnly' } : { type: 'workspaceWrite', writableRoots: [this.state.workspaceDir], networkAccess: false };
    const skillMatch = /^\/([^\s]+)(?:\s|$)/.exec(input.text || '');
    if (skillMatch) {
      const result = await this.rpc.request('skills/list', { cwds: [this.state.workspaceDir] });
      const skill = array(result.data).flatMap(d => array(object(d).skills)).map(object)
        .find(s => s.name === skillMatch[1] && s.enabled !== false && typeof s.path === 'string');
      if (skill) {
        const text = content.find(c => c.type === 'text');
        if (text) text.text = '$' + (input.text || '').slice(1);
        content.push({ type: 'skill', name: skill.name, path: skill.path });
      }
    }
    if (!this.threadId) {
      this.checkTurnStart();
      checkAdmission(admission);
      const existing = this.state.sessionId;
      if (existing && !sessionRecord(existing, this.state.workspaceDir)) throw new Error('Conversation does not belong to this workspace');
      const checkRelayResume = resumeWorkspace ? () => {
        if (!existing || existing !== admission.relaySessionId || this.state.sessionId !== existing ||
            this.state.runtime !== this || this.closed || this.stopping || this.inputRevision !== inputRevision ||
            this.relayResumeStatus?.blocked) throw new AdmissionCancelled();
        checkAdmission(admission);
      } : undefined;
      checkRelayResume?.();
      if (checkRelayResume) this.relayResumeStatus = { thread: nativeId(existing!), blocked: false };
      const result = await this.rpc.request(existing ? 'thread/resume' : 'thread/start', {
        ...(existing ? { threadId: nativeId(existing) } : {}),
        // Do not override the workspace we expect the provider to prove from disk.
        ...(checkRelayResume ? { excludeTurns: true } : { cwd: this.state.workspaceDir }),
        approvalPolicy, sandbox,
        ...(selection.model ? { model: selection.model } : {}),
      }, () => { this.checkTurnStart(); checkRelayResume?.(); });
      const thread = object(result.thread);
      if (resumeWorkspace) {
        checkRelayResume?.();
        if (thread.id !== nativeId(existing!) || typeof thread.cwd !== 'string' ||
            typeof result.cwd !== 'string' || physicalWorkspaceIdentity(result.cwd) !== resumeWorkspace ||
            physicalWorkspaceIdentity(thread.cwd) !== resumeWorkspace || object(thread.status).type !== 'idle' ||
            object(result.sandbox).type !== 'readOnly') throw new AdmissionCancelled();
        resumedCwds = [thread.cwd, result.cwd];
      }
      this.threadId = string(thread.id);
      if (!this.threadId) throw new Error('Provider returned no conversation id');
      this.state.sessionId = `codex:${this.threadId}`;
      this.emit({ type: 'sessionId', id: this.state.sessionId });
    }
    this.checkTurnStart();
    if (configuration && (this.pendingConfiguration !== configuration || this.closed || this.state.runtime !== this
      || this.state.sessionId !== configuration.sessionId || this.inputRevision !== configuration.inputRevision
      || this.state.interaction || !sameSelection(this.state.selection, configuration.request.selection))) {
      this.cancelConfiguration('The conversation changed before the continuation started');
      if (!this.closed && this.state.runtime === this) this.finish(true);
      return;
    }
    const old = sessionRecord(this.state.sessionId!);
    const title = admission?.approvalNotice || admission?.relaySessionId ? old?.title ?? ''
      : admission?.yieldToNewInput ? old?.title ?? 'New conversation'
      : old?.title || (input.text || 'New conversation').slice(0, 100);
    if (!resumeWorkspace) saveSession({ id: this.state.sessionId!, cwd: this.state.workspaceDir, selection: { ...this.state.selection },
      title, updatedAt: Date.now() });
    if (configuration) configuration.submitted = true;
    if (this.rpc.launchMode !== undefined && this.rpc.launchMode !== vpnMode('codex')) {
      throw new Error('Codex VPN mode changed while starting the turn. Retry with the new mode.');
    }
    const fencedWrite = admission?.inboxOnly || admission?.approvalNotice;
    if (!fencedWrite && !hubGate) checkAdmission(admission, !automaticUnbound);
    const answerQuestion = () => {
      if (input.expectedInteractionId !== undefined && this.state.interaction?.id === input.expectedInteractionId) {
        this.clearAsyncQuestion('superseded'); this.showInteraction();
      }
    };
    if (!hubGate) answerQuestion();
    // An unbound report shows its input only once written (SP-A6 A6-2): a veto at the frame publishes nothing.
    const deferredRetry = !hubGate && !!this.unseenRetry(input);
    const staged = fencedWrite || automaticUnbound || deferredRetry;
    const publish = staged ? stageInputEvents(this.state, () => deferredRetry ? this.announceMessage(input) : this.announceInput(input)) : undefined;
    if (admission && !staged && !hubGate) this.announceInput(input);
    // An admitted Retry has not announced at entry: it starts the turn on the panel here, its text waits for the write.
    if (admission && deferredRetry) this.emit({ type: 'thinking_start' });
    const detached = admission?.detached;
    // The interlock's last veto, then the admission's own effects. A Stop that won the race ends
    // the turn like any stop before the write.
    const commitStart = (consume: () => void) => {
      if (!hubGate) return consume();
      // The admission reads the question it answers while it still exists; it is removed after.
      try { hubGate.commit('start', consume, { selection: { ...selection } }); } catch (error) {
        if (error instanceof HubWriteRefused && error.cancelled) throw new StoppedBeforeTurnWrite();
        throw error;
      }
      this.hubTurn = { gate: hubGate, early: new Map() };
      answerQuestion();
      hub!.afterCommit();
      if (admission && !fencedWrite) this.announceInput(input);
    };
    const consume = () => {
      if (automaticUnbound && localVeto) admitLocalWrite(admission, localVeto);
      else checkAdmission(admission, true);
    };
    const beforeWrite = () => {
      this.checkTurnStart();
      if (!fencedWrite) {
        if (hubGate) {
          commitStart(consume);
          this.rpc.observeProviderEnd?.(hubGate);
        }
        // Revalidate the captured report at the frame, check its authority, then admit it.
        if (automaticUnbound) {
          try { consume(); } catch (error) {
            if (error instanceof AdmissionCancelled && !(error instanceof StoppedBeforeTurnWrite)) throw new ReportFrameCancelled();
            throw error;
          }
        } else localVeto?.();
        this.longBuild?.begin();
        return;
      }
      // Preserve the early authority refusal before an approval can be cancelled by newer input.
      localVeto?.();
      if (admission?.relaySessionId && (this.liveRelayThread !== admission.relaySessionId || this.inputRevision !== inputRevision ||
          this.relayResumeStatus?.blocked)) throw new AdmissionCancelled();
      if (resumeWorkspace && !resumedCwds?.every(cwd => physicalWorkspaceIdentity(cwd) === resumeWorkspace)) throw new AdmissionCancelled();
      if (admission?.yieldToNewInput && inputRevision !== this.inputRevision) throw new AdmissionCancelled();
      if (admission?.approvalNotice && (this.closed || !this.busy || this.stopping ||
          this.state.runtime !== this || this.inputRevision !== inputRevision)) throw new AdmissionCancelled();
      if (detached && (this.closed || !this.busy || this.stopping || this.turnId || this.detached ||
        this.state.runtime !== this || this.state.interaction || this.pendingConfiguration)) throw new AdmissionCancelled();
      commitStart(consume);
      if (admission?.relaySessionId) this.relayObservation = true;
      if (detached) this.detached = { hooks: detached, earlyEnds: new Map(), earlyInteractions: [], overflowed: false };
      try {
        hubGate?.beforeNativeWrite?.();
        if (hubGate) this.rpc.observeProviderEnd?.(hubGate);
      }
      catch (error) {
        this.hubTurn = undefined;
        this.detached = undefined;
        throw error;
      }
    };
    const longBuild = this.longBuild;
    const onResult = detached ? (result: JsonObject) => {
      const tracking = this.detached, id = string(object(result.turn).id);
      if (!tracking || tracking.hooks !== detached || !id) throw Error('receipt_native_proof_missing');
      detached.accepted(id);
      this.confirmedTurnId = tracking.turnId = this.turnId = id;
      if (admission?.relaySessionId) this.lastRelayTurnId = id;
      this.finishRelayTransition(id);
      for (const event of tracking.earlyInteractions.splice(0)) {
        if (event.params.turnId === id) this.receive(event.method, event.params, event.requestId);
        else if (event.requestId !== undefined) this.rpc.reject(event.requestId);
      }
      const early = tracking.earlyEnds.get(id);
      tracking.earlyEnds.clear();
      if (early) this.receive('turn/completed', early);
    } : longBuild ? (result: JsonObject) => longBuild.prove(result) : undefined;
    // Once shown, a report is seen, so a later Retry of it stays silent (correction 3).
    const report = automaticUnbound || deferredRetry ? this.state.lastMessage : null;
    let shown = false;
    const show = publish && (() => { if (!shown) { shown = true; if (report) unpublishedReportRetries.delete(report); publish(); } });
    const response = await this.rpc.request('turn/start', { threadId: this.threadId, input: content,
      ...(selection.model ? { model: selection.model } : {}), ...(selection.effort ? { effort: selection.effort } : {}),
      approvalPolicy, sandboxPolicy,
    }, beforeWrite, show && (() => { if (report) writtenReports.add(report); show(); }), hubGate ? this.trackHubTurn(hubGate, onResult) : onResult).catch(error => {
      // Any other failure shows the input as before the slice; a veto shows nothing. A Stop before the write that reaches
      // the scheduler leaves it to the scheduler (correction 2): a restored report is shown once, when it is written.
      const restorable = error instanceof StoppedBeforeTurnWrite && !admission?.detached && !admission?.inboxOnly && !admission?.approvalNotice;
      if (automaticUnbound && !fencedWrite && !(error instanceof HubWriteRefused)) {
        // A restorable Stop shows nothing: the report is shown once when written, by the scheduler's write or the owner's Retry.
        if (!restorable) show?.();
      }
      throw error;
    });
    if (this.busy) {
      this.confirmedTurnId = string(object(response.turn).id) || undefined;
      this.turnId = this.confirmedTurnId || this.turnId;
      if (this.relayTransition) {
        if (!this.confirmedTurnId) throw Error('Provider returned no turn identity after relay');
        this.finishRelayTransition(this.confirmedTurnId);
      }
      const request = this.state.interaction;
      if (request && this.pendingCommandTurn(request.id)) notifyAgentGraph(this.state, { type: 'approvalTurnProven' });
      this.configurationStarted();
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.terminalSettlement) return this.terminalSettlement;
    if (this.terminalStorage) return;
    this.cancelConfiguration('The turn was stopped');
    if (!this.busy) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.stopping = Promise.resolve().then(async () => {
      const completed = new Promise<void>(resolve => { this.interruptSettled = resolve; });
      const settled = Symbol();
      const terminal = completed.then(() => settled);
      const timer = setTimeout(() => {
        if (!this.terminalStorage && this.busy) this.failStop('Stop was not acknowledged.');
      }, 5000);
      try {
        if (this.startPending) await Promise.race([this.startPending.catch(() => {}), completed]);
        if (this.terminalSettlement) { await this.terminalSettlement; return; }
        if (!this.busy || this.closed || this.terminalStorage) return;
        if (!this.turnId) { this.failStop('Stop could not identify the native turn.'); return; }
        while (this.busy && !this.closed) {
          try {
            if (await Promise.race([this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }), terminal]) === settled) return;
            break;
          } catch (error) {
            if (this.terminalStorage) { await completed; return; }
            if (!this.busy || this.closed) break;
            // turn/start can reply before the native turn becomes interruptible.
            if (!/no active turn to interrupt/i.test((error as Error).message)) throw error;
            await new Promise(resolve => setTimeout(resolve, 50));
            if (this.terminalStorage) { await completed; return; }
          }
        }
        await completed;
      } catch (error) {
        this.failStop((error as Error).message);
      } finally { clearTimeout(timer); this.interruptSettled = undefined; }
    }).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private failStop(reason: string): void {
    this.fail(new Error(reason), STOP_FAILURE_KIND);
  }

  respond(id: string, response: unknown): void {
    const pending = this.interactions.get(id);
    if (!pending || this.terminalStorage || (this.detached && (!this.detached.turnId || pending.params.turnId !== this.detached.turnId)) || id !== this.pendingInteractionIds[0]) throw new Error('This request is no longer pending');
    const answer = object(response);
    let result: JsonObject;
    if (pending.method === 'item/tool/requestUserInput') {
      const answers: JsonObject = {};
      for (const value of array(pending.params.questions)) {
        const question = object(value); const key = string(question.id);
        const text = string(object(answer.answers)[key]);
        if (!text.trim()) throw new Error('Answer every question');
        answers[key] = { answers: [text] };
      }
      result = { answers };
    } else {
      const decision = answer.decision === 'accept' ? 'accept' : 'decline';
      const offered = array(pending.params.availableDecisions);
      if (offered.length && !offered.includes(decision)) throw new Error('This decision is not offered by the provider');
      result = { decision };
    }
    this.rpc.respond(pending.rpcId, result);
    this.resolveInteraction(id, 'answered');
  }

  private clearAsyncQuestion(reason: 'superseded' | 'cancelled'): void {
    if (this.pendingAsyncQuestion) this.emit({ type: 'interaction_resolved', id: this.pendingAsyncQuestion.id, reason });
    this.pendingAsyncQuestion = undefined;
    this.pendingAsyncTurn = undefined;
  }

  private resolveInteraction(id: string, reason: 'answered' | 'provider-resolved' = 'provider-resolved'): void {
    this.emit({ type: 'interaction_resolved', id, reason });
    this.interactions.delete(id);
    this.pendingInteractionIds = this.pendingInteractionIds.filter(key => key !== id);
    this.showInteraction();
  }

  private showInteraction(): void {
    this.armIdleTimer();
    const id = this.pendingInteractionIds[0]; const entry = this.interactions.get(id);
    if (!entry) { this.emit({ type: 'interaction', request: this.pendingAsyncQuestion ?? null }); return; }
    const { params, method } = entry;
    this.emit({ type: 'interaction', request: { id,
      kind: method === 'item/tool/requestUserInput' ? 'question' : 'approval',
      title: method === 'item/tool/requestUserInput' ? 'Your input is needed' : 'Approve this operation?',
      detail: [string(params.reason), string(params.command), string(params.cwd)].filter(Boolean).join('\n'),
      ...(method === 'item/commandExecution/requestApproval' ? { operation: {
        kind: 'command' as const,
        ...(typeof params.command === 'string' ? { command: params.command } : {}),
        ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
      } } : method === 'item/fileChange/requestApproval' ? { operation: { kind: 'fileChange' as const } } : {}),
      options: array(params.availableDecisions).length ? array(params.availableDecisions).filter(v => v === 'accept' || v === 'decline').map(string) : ['accept', 'decline'],
      questions: method === 'item/tool/requestUserInput' ? array(params.questions).map(v => {
        const q = object(v); return { id: string(q.id), question: string(q.question), options: array(q.options).map(o => string(object(o).label)) };
      }) : [],
    } });
  }

  private emitAgentText(itemId: string, text: string): void {
    if (!text) return;
    const separator = this.lastAgentMessageId && this.lastAgentMessageId !== itemId ? '\n\n' : '';
    this.lastAgentMessageId = itemId;
    this.emit({ type: 'text_chunk', text: separator + text });
  }

  private finishRelayTransition(turnId: string) {
    const transition = this.relayTransition;
    if (!transition) return;
    this.relayTransition = undefined;
    this.relayObservation = false;
    for (const { method, params, requestId, hadLongBuildProof } of transition.frames) {
      if ((string(params.turnId) || string(object(params.turn).id)) === turnId) this.receive(method, params, requestId, hadLongBuildProof);
      else if (requestId !== undefined) this.rpc.reject(requestId);
    }
    const terminal = transition.terminals.get(turnId);
    if (terminal) this.receive('turn/completed', terminal);
    else if (transition.terminalOverflow) throw Error('Provider sent too many unconfirmed turn completions');
  }

  private receive(method: string, params: JsonObject, requestId?: string | number, allowLongBuildEvidence = true): void {
    if (this.closed) return;
    if (this.threadId && params.threadId === this.threadId) {
      if (method === 'thread/status/changed') {
        this.threadActivityRevision++;
        const status = object(params.status).type;
        if (status === 'idle') this.observedThreadBusy = false;
        else if (!this.busy) this.observedThreadBusy = true;
      } else if (method === 'turn/started' || method === 'turn/completed') {
        this.threadActivityRevision++;
        if (method === 'turn/started' && !this.busy) this.observedThreadBusy = true;
      }
    }
    const resume = this.relayResumeStatus;
    if (resume && params.threadId === resume.thread &&
        (method === 'turn/started' || method === 'thread/status/changed' && object(params.status).type !== 'idle')) {
      resume.blocked = true;
    }
    const transition = this.relayTransition;
    const eventTurn = string(params.turnId) || string(object(params.turn).id);
    if (eventTurn && eventTurn === this.lastRelayTurnId && (transition || eventTurn !== this.turnId)) {
      if (requestId !== undefined) this.rpc.reject(requestId);
      return;
    }
    if (transition && params.threadId === this.threadId && method !== 'serverRequest/resolved') {
      if (method === 'turn/completed' && requestId === undefined) {
        const turn = object(params.turn), id = string(turn.id), status = string(turn.status);
        if (!id || id.length > 160 || id !== eventTurn || !['completed', 'failed', 'interrupted'].includes(status)) return;
        // Native completion must survive a full text buffer. Keep only bounded evidence and match it at acknowledgment.
        if (!transition.terminals.has(id)) {
          if (transition.terminals.size < 8) transition.terminals.set(id, {
            threadId: params.threadId, turn: { id, status, ...(turn.error ? {
              error: { message: string(object(turn.error).message).slice(0, 2048) || 'Provider turn failed' },
            } : {}) },
          });
          else transition.terminalOverflow = true;
        }
        return;
      }
      const bytes = eventTurn ? Buffer.byteLength(JSON.stringify(params)) : 0;
      if (eventTurn && transition.frames.length < 32 && transition.bytes + bytes <= 256 * 1024) {
        // Replaying a frame must not retroactively give it acknowledgment proof.
        transition.frames.push({ method, params, requestId, hadLongBuildProof: this.longBuild?.proves(eventTurn) === true });
        transition.bytes += bytes;
      } else if (requestId !== undefined) this.rpc.reject(requestId);
      return;
    }
    this.state.sendLog?.('debug', `Provider event: ${method}`);
    const detached = this.detached;
    const asyncItem = method === 'item/completed' && object(params.item).delivery === 'async';
    if (this.terminalStorage || (this.preparingDetached && !detached && (requestId !== undefined || asyncItem))) {
      if (requestId !== undefined) this.rpc.reject(requestId);
      return;
    }
    if (detached && (requestId !== undefined || asyncItem)) {
      if (params.threadId !== this.threadId || !string(params.turnId) ||
        (detached.turnId && params.turnId !== detached.turnId)) {
        if (requestId !== undefined) this.rpc.reject(requestId);
        return;
      }
      if (!detached.turnId) {
        if (detached.earlyInteractions.length < 8) detached.earlyInteractions.push({ method, params, requestId });
        else if (requestId !== undefined) this.rpc.reject(requestId);
        return;
      }
    }
    if (requestId !== undefined) {
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput'].includes(method)
        && params.threadId === this.threadId && this.busy && (!params.turnId || !this.turnId || params.turnId === this.turnId)) {
        const id = randomUUID(); this.interactions.set(id, { rpcId: requestId, method, params });
        this.pendingInteractionIds.push(id); this.showInteraction();
      } else this.rpc.reject(requestId);
      return;
    }
    if (params.threadId !== this.threadId) return;
    if (method === 'serverRequest/resolved') {
      if (detached) detached.earlyInteractions = detached.earlyInteractions.filter(e => e.requestId !== params.requestId);
      for (const [id, entry] of this.interactions) if (entry.rpcId === params.requestId) this.resolveInteraction(id);
      return;
    }
    if (!this.busy) return;
    if (this.startingConfiguration && params.turnId === this.startingConfiguration.request.expectedTurnId) return;
    if (method === 'turn/started') {
      const startedTurnId = string(object(params.turn).id);
      if (startedTurnId === this.startingConfiguration?.request.expectedTurnId) return;
      if (!startedTurnId || (this.turnId && startedTurnId !== this.turnId)) return;
      this.turnId = startedTurnId; this.configurationStarted(); this.armIdleTimer(); return;
    }
    if (params.turnId && this.turnId && params.turnId !== this.turnId) return;
    if (allowLongBuildEvidence) this.longBuild?.observe(method, params);
    if ((method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta'
      || method === 'item/commandExecution/outputDelta') && string(params.delta)) this.armIdleTimer();
    else if (method === 'item/started' || method === 'item/completed') this.armIdleTimer();
    if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
      this.deltas.add(`${method}:${string(params.itemId)}`);
      if (method === 'item/agentMessage/delta') this.emitAgentText(string(params.itemId), string(params.delta));
      else this.emit({ type: 'thinking_chunk', text: string(params.delta) });
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = object(params.item); const done = method === 'item/completed';
      if (item.type === 'agentMessage') {
        if (done && !this.deltas.has(`item/agentMessage/delta:${string(item.id)}`)) this.emitAgentText(string(item.id), string(item.text));
        if (done) { const question = asyncQuestion(item); if (question) {
          if (this.pendingAsyncQuestion && this.pendingAsyncQuestion.id !== question.id) this.clearAsyncQuestion('superseded');
          if (this.detached) question.id = randomUUID();
          this.pendingAsyncTurn = this.detached?.turnId;
          this.pendingAsyncQuestion = question; this.showInteraction();
        } }
      } else if (item.type === 'subAgentActivity') {
        if (done) { const call = tool(item); this.emit({ type: 'tool_start', call }); this.emit({ type: 'tool_end', call }); }
      } else if (!['userMessage', 'reasoning', 'contextCompaction'].includes(string(item.type))) {
        this.emit({ type: done ? 'tool_end' : 'tool_start', call: tool(item) });
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const previousInputTokens = this.state.liveInputTokens;
      const previousOutputTokens = this.state.completedOutputTokens;
      const usage = object(params.tokenUsage); const last = object(usage.last);
      const inputTokens = Number(last.inputTokens) || 0;
      const lastOutputTokens = Number(last.outputTokens) || 0;
      const totalOutputTokens = object(usage.total).outputTokens;
      const totalInputTokens = object(usage.total).inputTokens;
      if (typeof totalOutputTokens === 'number') {
        const outputDelta = this.lastUsageOutputTotal === undefined ? lastOutputTokens : totalOutputTokens - this.lastUsageOutputTotal;
        if (outputDelta === lastOutputTokens && outputDelta > 0) this.measuredInputTokens += inputTokens;
        this.lastUsageOutputTotal = totalOutputTokens;
      } else this.measuredInputTokens = Math.max(this.measuredInputTokens, inputTokens);
      let requestInputTokens = this.measuredInputTokens;
      if (typeof totalInputTokens === 'number' && totalInputTokens >= inputTokens) {
        this.inputTokenBaseline ??= totalInputTokens - inputTokens;
        requestInputTokens = totalInputTokens - this.inputTokenBaseline;
      }
      if (typeof totalOutputTokens === 'number' && totalOutputTokens >= lastOutputTokens) {
        this.outputTokenBaseline ??= totalOutputTokens - lastOutputTokens;
        this.state.completedOutputTokens = totalOutputTokens - this.outputTokenBaseline;
      } else this.state.completedOutputTokens += lastOutputTokens;
      const outputTokens = this.state.completedOutputTokens;
      this.state.liveInputTokens = inputTokens;
      if (inputTokens > previousInputTokens || outputTokens > previousOutputTokens) this.armIdleTimer();
      noteCodexUsage(this.state, requestInputTokens, outputTokens);
      this.emit({ type: 'token_update', inputTokens, outputTokens });
      if (typeof usage.modelContextWindow === 'number' && usage.modelContextWindow > 0)
        this.emit({ type: 'contextUsage', percent: Math.min(100, inputTokens / usage.modelContextWindow * 100), inputTokens, outputTokens: lastOutputTokens, contextWindow: usage.modelContextWindow });
    } else if (method === 'turn/completed') {
      const turn = object(params.turn);
      const duringStop = !!this.stopping;
      const outcome = turn.status === 'interrupted' ? 'interrupted'
        : turn.status === 'completed' && !turn.error ? 'success' : 'error';
      // Only a recognized terminal status settles a journaled start; anything else stays held.
      if (this.hubTurn && ['completed', 'failed', 'interrupted'].includes(string(turn.status))) this.noteHubTurnEnd(string(turn.id), outcome);
      const tracking = this.detached;
      if (tracking) {
        const id = string(turn.id);
        if (!id || id.length > 160 || !['completed','failed','interrupted'].includes(string(turn.status))) return;
        if (!tracking.turnId) {
          if (!tracking.earlyEnds.has(id) && tracking.earlyEnds.size === 4) {
            const oldest = tracking.earlyEnds.keys().next();
            if (!oldest.done) tracking.earlyEnds.delete(oldest.value);
            tracking.overflowed = true;
          }
          tracking.earlyEnds.set(id, { threadId: params.threadId,
            turn: { id, status: turn.status, ...(turn.error ? { error: { message: 'Provider turn failed' } } : {}) } });
          return;
        }
        if (id !== tracking.turnId) return;
        // A local store error must never enter the provider's protocol parser.
        // Retain just this correlated completion. Duplicate frames cannot replace it.
        let settled!: () => void;
        this.terminalSettlement = new Promise<void>(resolve => { settled = resolve; });
        const settle = () => {
          this.terminalSettlement = undefined;
          settled();
          this.interruptSettled?.();
        };
        let attempts = 0;
        const persist = (): void => {
          try { tracking.hooks.terminal(id, outcome); }
          catch {
            if (this.idleTimer) clearTimeout(this.idleTimer);
            this.terminalStorage = ++attempts < 7 ? 'terminal-persistence-pending' : 'terminal-persistence-failed';
            if (attempts < 7) {
              setTimeout(persist, Math.min(1000, 100 * 2 ** (attempts - 1)));
            } else settle();
            return;
          }
          this.terminalStorage = undefined;
          this.detached = undefined;
          try {
            // Retain the native outcome even if the provider exits during the write retry.
            if (!attempts || (!this.closed && this.state.runtime === this)) {
              this.completeTurn(turn, outcome, duringStop, true);
              if (this.providerLostAfterTerminal) this.finishDispose(true);
            }
          } finally { settle(); }
        };
        persist();
        return;
      }
      this.completeTurn(turn, outcome, duringStop);
    }
  }

  private completeTurn(turn: JsonObject, outcome: 'success' | 'error' | 'interrupted', duringStop: boolean, durable = false): void {
    if (this.startingConfiguration && turn.id === this.startingConfiguration.request.expectedTurnId) return;
    if (this.turnId && turn.id !== this.turnId) return;
    if (this.startingConfiguration && string(turn.id)) { this.turnId = string(turn.id); this.configurationStarted(); }
    const error = turn.error || outcome === 'error' ? string(object(turn.error).message) || 'Provider turn failed' : '';
    const configuration = this.pendingConfiguration?.status.status === 'queued'
      && this.pendingConfiguration.request.expectedTurnId === turn.id ? this.pendingConfiguration : undefined;
    const completed = outcome === 'success';
    if (typeof turn.id === 'string' && turn.id === this.confirmedTurnId) {
      notifyNativeTerminal(this.state, turn.id, outcome);
    }
    if (!completed) this.cancelConfiguration(error || 'The source turn did not complete normally');
    // The terminal frame may precede the interrupt's RPC response. It must
    // never route a failed Stop through ordinary command retry.
    if (error && duringStop && !durable) { this.failStop(error); return; }
    if (error) this.emit({ type: 'error', text: error, ...(duringStop && { errorKind: STOP_FAILURE_KIND }),
      notificationBody: this.completionNotificationBody, ...(this.relayRetrySuppressed && { relayedTurn: true }) });
    this.finish(outcome === 'interrupted' || (duringStop && !durable && !completed));
    if (completed && configuration && this.pendingConfiguration === configuration)
      setImmediate(() => this.continueConfiguration(configuration));
  }

  private finish(interrupted = false): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.longBuild = undefined;
    this.busy = false; this.state.cliDone = true; this.turnId = undefined;
    this.activeSelection = undefined; this.activeMode = undefined;
    for (const id of this.interactions.keys()) this.emit({ type: 'interaction_resolved', id, reason: interrupted ? 'cancelled' : 'provider-resolved' });
    if (interrupted) this.clearAsyncQuestion('cancelled');
    this.interactions.clear(); this.pendingInteractionIds = [];
    this.showInteraction();
    const notificationBody = this.completionNotificationBody;
    this.completionNotificationBody = null;
    this.emit({ type: 'done', interrupted, notificationBody, ...(this.relayRetrySuppressed && { relayedTurn: true }) });
    this.relayTransition = undefined;
    this.interruptSettled?.();
  }

  private fail(error: Error, errorKind = this.stopping ? STOP_FAILURE_KIND : undefined): void {
    if (this.closed) return;
    if (this.pendingConfiguration) this.updateConfiguration(this.pendingConfiguration, 'failed', error.message);
    const text = errorKind === STOP_FAILURE_KIND
      ? `${error.message} Shutdown was requested; descendant cleanup is unverified. Inspect the workspace before retrying.` : error.message;
    this.emit({ type: 'error', text, ...(errorKind && { errorKind }), notificationBody: this.busy ? this.completionNotificationBody : null, ...(this.relayRetrySuppressed && { relayedTurn: true }) });
    if (this.busy) this.finish(errorKind === LONG_BUILD_TIMEOUT_KIND || errorKind === STOP_FAILURE_KIND);
    this.finishDispose(true);
  }

  dispose(): void {
    if (this.closed) return;
    if (this.ownership?.deferDispose?.(this.state, this, () => this.finishDispose(false))) return;
    this.finishDispose(false);
  }

  private finishDispose(force: boolean): void {
    if (this.closed) return;
    const graceful = !force && !!this.ownership && retirementSettled(this.state) && !this.pendingConfiguration;
    for (const id of this.interactions.keys()) this.emit({ type: 'interaction_resolved', id, reason: 'superseded' });
    this.clearAsyncQuestion('superseded');
    this.interactions.clear(); this.pendingInteractionIds = []; this.showInteraction();
    if (this.pendingConfiguration?.submitted) this.updateConfiguration(this.pendingConfiguration, 'cancelled', 'The provider session was closed');
    this.cancelConfiguration('The provider session was closed');
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.longBuild = undefined;
    this.detached = undefined;
    this.closed = true; this.busy = false; this.state.cliDone = true;
    this.turnId = undefined; this.activeSelection = undefined; this.activeMode = undefined;
    this.interruptSettled?.(); this.rpc.dispose(false, graceful);
    this.ownership?.onDispose?.(this.state, this);
  }
}

async function readHistoryPage(rpc: AppServerRpc, id: string, cursor?: unknown) {
  try {
    const page = await readHistoryItems(rpc, nativeId(id), cursor);
    const messages = replayThread({ turns: [page.turn] });
    return { messages: messages.map(message => message.role === 'assistant'
      ? { ...message, id: `${message.id}:page-${page.anchor}` } : message), cursor: page.cursor,
      turnId: string(page.turn.id), previousTurnCursor: page.previousTurnCursor };
  } catch (error) {
    const unsupported = error instanceof ProviderRequestError && (error.code === -32601
      || error.code === -32600 && /unknown variant.*thread\/(?:turns|items)\/list/i.test(error.message));
    if (cursor !== undefined || !unsupported) throw error;
    return { messages: replayThread(object((await rpc.request('thread/read', { threadId: nativeId(id), includeTurns: true })).thread)) };
  }
}

export const codexProvider: AgentProvider = {
  descriptor: { id: 'codex', label: 'Codex', thinkingToggle: false, hardLineBreaks: true, efforts: [], inputKinds: ['text', 'image'] },
  createSession: state => new CodexSession(state), models, account,
  async validate(selection) {
    const list = (await models()).models;
    const model = selection.model ? list.find(m => m.id === selection.model) : list.find(m => m.isDefault);
    if (!model) throw new Error('The selected model is unavailable for this account');
    if (selection.effort && !model.efforts?.includes(selection.effort)) throw new Error('This reasoning effort is not supported by the selected model');
  },
  async skills(cwd) {
    return withRpc(async rpc => {
      const result = await rpc.request('skills/list', { cwds: [cwd] });
      const seen = new Set<string>();
      return array(result.data).flatMap(d => array(object(d).skills)).map(object).filter(s => {
        const name = string(s.name);
        if (!name || s.enabled === false || typeof s.path !== 'string' || seen.has(name)) return false;
        seen.add(name);
        return true;
      }).map(s => ({ name: string(s.name), description: string(s.description), path: string(s.path), kind: 'skill', scope: 'provider' }));
    });
  },
  async list(cwd) {
    const codexSessionMeta = createCodexSessionMetaReader();
    return records().filter(r => r.selection.providerId === 'codex' && sameWorkspace(r.cwd, cwd))
      .map(r => ({ id: r.id, title: r.title, lastPrompt: '', updatedAt: r.updatedAt, ...codexSessionMeta(r.id), providerId: 'codex' }));
  },
  async listTitles(cwd, ids) {
    return ids.flatMap(id => {
      const record = sessionRecord(id, cwd);
      return record?.selection.providerId === 'codex' ? [{ id, title: record.title, updatedAt: record.updatedAt }] : [];
    });
  },
  async load(id, cwd) {
    if (!sessionRecord(id, cwd)) throw new Error('Conversation does not belong to this workspace');
    return withRpc(async rpc => replayThread(object((await rpc.request('thread/read', { threadId: nativeId(id), includeTurns: true })).thread)));
  },
  async loadPage(id, cwd, cursor) {
    if (!sessionRecord(id, cwd)) throw new Error('Conversation does not belong to this workspace');
    return withRpc(rpc => readHistoryPage(rpc, id, cursor), true);
  },
  async withHistoryReader(id, cwd, action) {
    if (!sessionRecord(id, cwd)) throw new Error('Conversation does not belong to this workspace');
    return withRpc(rpc => action(cursor => readHistoryPage(rpc, id, cursor)), true);
  },
  async loadSubagents(id, cwd) {
    if (!sessionRecord(id, cwd)) throw new Error('Conversation does not belong to this workspace');
    return withRpc(async rpc => subagentsInThread(object((await rpc.request('thread/read', { threadId: nativeId(id), includeTurns: true })).thread)));
  },
  async loadSubagent(parentId, childId, cwd) {
    if (!sessionRecord(parentId, cwd)) throw new Error('Conversation does not belong to this workspace');
    const childNativeId = nativeId(`codex:${childId}`);
    return withRpc(async rpc => {
      const parent = object((await rpc.request('thread/read', { threadId: nativeId(parentId), includeTurns: true })).thread);
      if (!linksSubagent(parent, childNativeId)) throw new Error('Subagent is not part of this conversation');
      const child = object((await rpc.request('thread/read', { threadId: childNativeId, includeTurns: true })).thread);
      if (child.parentThreadId !== nativeId(parentId)) throw new Error('Subagent parent does not match');
      return replayThread(child);
    });
  },
  async rename(id, cwd, title) {
    const record = sessionRecord(id, cwd); if (!record) throw new Error('Conversation not found');
    const name = title.trim().slice(0, 200); if (!name) throw new Error('Title is required');
    await withRpc(rpc => rpc.request('thread/name/set', { threadId: nativeId(id), name }));
    saveSession({ ...record, title: name });
  },
  async remove(id, cwd) {
    if (!sessionRecord(id, cwd)) throw new Error('Conversation not found');
    await withRpc(rpc => rpc.request('thread/archive', { threadId: nativeId(id) }));
    forgetSession(id);
  },
};
