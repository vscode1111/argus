import { canonicalSessionId } from '../shared/sessionId';
const SESSION_ID_MESSAGES = new Set(['resumeSession', 'refreshSession', 'loadEarlier', 'deleteSession', 'renameSession', 'getSessionActivity', 'getSubagentThread', 'getSessionStats', 'setSessionTaskKey']);
import { getCliLaunchCount, resetCliLaunchCount } from './providers/claudeExecution';
import { runtime, providerForSession, restoreSelection, selectionMessage, installRuntimeOwnership } from './providers/registry';
import { agentIdentity } from './agentIdentity';
import { beginPendingInput } from './agentPendingInputs';
import { handleAgentCommand, authorizeAgent, agentClaimAllowsConfiguration, cancelAgentClaim, agentCaller, disposeAgentCommands, borrowSessionEntry, reservedAgentTurnAdmission, isAgentTurnReserved, workerSlotInputGuard, reservedLaunchCheck } from './agentCommands';
import { hasApprovalHost, isProtectedApproval, managedApprovalAvailable, projectApprovalHistory, registerApprovalHost } from './managedApproval';
import { startIdleQueue } from './detachedSend';
import { watchSession } from './sessionWatch';
import { agentGraphService, handleAgentGraphRequest } from './agentGraphRequests';
import { agentRetryPending, notifyAgentGraph, observeAgentGraph, onAgentGraphChange } from './agentGraphLive';
import { AgentDelivery, installAgentDelivery, stopAgentDelivery, manualAgentInput, pendingOwnerStopId, resumeAgentDelivery } from './agentDelivery';
import { selectionFor, records, sameWorkspace } from './providers/store';
import { handleProviderRequest } from './providers/requests';
import { abortPendingStop } from './providers/claudeExecution';
import type { TurnInput, SendAdmission } from './providers/types';
import { trackReportRetry, unpublishedReportRetries } from './providers/nativeInput';
import * as fs from 'fs';
import * as path from 'path';
import type { WebSocket } from 'ws';

import { killProc, killAllCliProcesses, plural, classifyError, API_ERROR_RE } from './cli';
import { readConfig, writeConfig, DEFAULT_CONFIG, publicSettings, type ArgusConfig } from './config';
import { checkProviderVpn, isProviderVpnMode, listProviderVpnProfiles } from './providerVpn';
import { providerVpnSetting } from '../shared/providerVpn';
import { readFilePreview } from './filePreview';
import { grantMedia } from './media';
// No fetchUsage here on purpose: usagePoller.ts is the only caller of the usage API,
// so the per-process rate floor cannot be bypassed by a client-triggered handler.
import { collectUsageInsights } from './usageInsights';
import { getUsageSnapshot, noteUsageActivity, requestUsageRefresh } from './usagePoller';
import { createWatchdog } from './watchdog';
import { createErrorRetry, parseErrorRetryPatterns } from './errorRetry';
import { createLoginHandler } from './login';
import { type SessionState } from './sessionState';
import { type Channel, listActiveSessions, listOwnedProcs, listAgentStates, acquireSessionEntry } from './channel';
import { listCliProcesses, killCliProcess, cpuCoreCount, invalidateProcessSamples } from './processes';
import { type ClientInfo, type CloseClientResult, isAutomatedClient, isUiClient, clientUserAgent } from './clients';
import { withAutomaticMarker } from './automaticMarker';
import { readAuth, setPassword, clearPassword, dropAllSessions, sessionCount, MIN_PASSWORD_LENGTH } from './auth';
import { broadcastBgTasks } from './cliHandler';
import { type GlobalSessionSummary, listWorkspaces, listAllSessions, findClaudeGlobalSession, listDir, sessionFilePath, readToolImage, codexSessionMeta, createCodexSessionMetaReader, MAX_GLOBAL_SESSIONS } from './sessions';
import { readServerVersion } from './version';
import { buildWorkspaceInfo } from './workspaceInfo';
import { searchFiles, type FileSearchResult } from './fileSearch';
import { workspaceChanges } from './workspaceChanges';
import { listOrchestratorGoals } from './orchestratorGoals';
import { readWorkdaySummaries } from './workdayHub';
import type { WorkdayHubGoals } from './workdayHubGoals';
import type { HubObligationsReply } from '../shared/workdayObligations';
import { beginRequest, closeFailedRequest, discardRequest, pendingRequestId, readRequestStats, readSessionTaskKey, readSessionTaskKeys, setSessionTaskKey } from './sessionStats';
import { loadVapid, saveSubscription, removeSubscription } from './webPush';
import { sendInitialPage, sendEarlierPage, sendCachedEarlierPage, sendProviderEarlierPage } from './sessionPages';
import { loadSessionHistory } from './sessionHistory';
import {
  cancelHubStart, fenceHubStop, filterHubVisible, hubControlDecision, hubInterlockEnabled, isHubHidden, observeHubBroadcast, tagHubPrincipal,
  type HubPrincipal,
} from './hubInterlock';

export { getCliLaunchCount } from './providers/claudeExecution';

interface AskQuestionDef {
  question: string;
  options?: Array<{ label: string; description?: string }>;
}

// Builds the follow-up prompt that carries the user's AskUserQuestion answers back to the
// model, naming each selected option by index and description so it proceeds on the exact
// choices rather than on whatever it assumed while the dialog was open.
//
// Exported and pure because it is the only thing in this path that reads the model's own
// tool input, which is **not** schema-guaranteed: the CLI can deliver `questions` as a JSON
// string rather than the declared array, and not rarely - both AskUserQuestion calls
// recorded on this machine were strings, zero were arrays. The webview has parsed that
// since ask-dialog-string-input.spec.ts, the
// server never did, so `questions.find` threw straight out of the WS message handler - and
// with no uncaughtException net in the daemon that killed the shared server process and
// every client connected to it, from one Submit click.
// See !notes/tasks/ask-submit-kills-daemon/notes.md.
export function buildAskFollowUp(rawQuestions: unknown, answers: Record<string, string>): string {
  const parsed = typeof rawQuestions === 'string'
    ? (() => { try { return JSON.parse(rawQuestions); } catch { return []; } })()
    : rawQuestions;
  const questions: AskQuestionDef[] = Array.isArray(parsed) ? parsed : [];
  const answerLines = Object.entries(answers).map(([q, a]) => {
    const qDef = questions.find(qd => qd?.question === q);
    // `options` is the same untrusted shape one level down, so it gets the same treatment.
    const options = Array.isArray(qDef?.options) ? qDef!.options! : [];
    const optIdx = options.findIndex(o => o?.label === a);
    const optDesc = options[optIdx]?.description;
    let line = `Question: "${q}"\nSelected: "${a}"`;
    if (optIdx >= 0) line += ` (option ${optIdx + 1} of ${options.length})`;
    if (optDesc) line += `\nDescription: ${optDesc}`;
    return line;
  }).join('\n\n');
  return `The user has now answered your earlier questions. Disregard any assumptions or defaults you adopted while the questions were unanswered (do not act as if "no questionnaire" was the outcome), and proceed using exactly these choices:\n\n${answerLines}`;
}

export interface ConnectionHooks {
  workdayGoalRead?: WorkdayHubGoals['read'];
  strictTarget?: { sessionId: string; workspace: string; providerId: string };
  hostWorkerControl?: () => boolean;
  transferOperatorOrigin?: () => string | undefined;
  onSettingsChange?: () => void;
  getClientCount?: () => number;
  /** One row per connection the count above describes - see clients.ts. */
  getClients?: () => ClientInfo[];
  /** Disconnect one of those connections, this one included. */
  closeClient?: (id: number) => CloseClientResult;
  /** Credentials changed: drop remote sockets whose session no longer exists. */
  onAuthChange?: () => void;
  getServerPort?: () => number;
  onRestartRequest?: () => void;
  /** Shut the server down for good (daemon only); absent on a server that can't exit itself. */
  onStopRequest?: () => void;
  /** If true, create a fresh isolated session entry for this client (used for browser tabs). */
  fresh?: boolean;
  /** Deep link (?session=): attach to this session's live entry at connect, or replay it from disk. */
  sessionId?: string;
  /** Stable per-panel id (?panel=): binds this client to its own session entry across reconnects. */
  panelId?: string;
}

async function replayStoredSession(ws: WebSocket, channel: Channel, id: string, workspaceDir: string, current: () => boolean): Promise<void> {
  if (!current()) return;
  try {
    const { messages, source } = await loadSessionHistory(id, workspaceDir);
    if (!current()) return;
    if (!channel.replayHistory(ws, messages, source, undefined, id)) sendInitialPage(ws, id, messages, source);
  } catch (error) {
    // A live turn remains viewable if its provider cannot read the stored thread.
    if (current() && !channel.replayHistory(ws, undefined, undefined, undefined, id)) throw error;
  }
}

// Initialises per-session state: logging, stale-timer, watchdog, synthetic-send
// mechanism (watchdog retry + AskUserQuestion follow-ups), and the follow-up flush.
// Called once per SessionEntry (on first client join or on moveToNewSession).
function initChannelSession(s: SessionState, model: string): void {
  s.serverDefaultModel = model;

  const broadcast = s.broadcast;
  const retry = (input: TurnInput, refused?: () => boolean) => {
    const sessionId = s.sessionId;
    const request = pendingRequestId(s);
    void sendSession(s, input).catch(error => {
      // Refused before its write: it may end only the failure it was retrying. Another operation of this session that
      // is running (often the reason for the refusal), a changed session or a different pending request owns the rest.
      // The released error ends the turn without a done, so the failed turn's request is closed by its own ID.
      if (refused && releasesHeldFailure(s) && s.sessionId === sessionId && !turnRunning(s) && pendingRequestId(s) === request
        && refused() && request) closeFailedRequest(s, request);
      if (s.sessionId === sessionId) settleRetryFact(s);
      s.broadcast(JSON.stringify({ type: 'providerNotice', error: true, message: error instanceof Error ? error.message : 'Provider failed' }));
    });
  };
  s.errorRetry = createErrorRetry({
    broadcast,
    getLastMessage: () => s.runtime?.relayRetrySuppressed ? null : s.lastMessage,
    retry,
    log: message => s.sendLog('warn', message),
    ownsHeldFailure: () => releasesHeldFailure(s),
  });
  s.broadcast = message => {
    if (s.stagedBroadcast) { s.stagedBroadcast.push(message); return; }
    if (hubInterlockEnabled()) observeHubBroadcast(s, message);
    s.errorRetry!.broadcast(message);
  };

  s.sendLog = (level, text) => {
    s.broadcast(JSON.stringify({ type: 'log', level, text, timestamp: new Date().toISOString() }));
  };

  s.resetStaleTimer = () => {
    if (s.staleTimer) clearTimeout(s.staleTimer);
    s.staleTimer = null;
  };

  s.startStaleTimer = () => {
    s.resetStaleTimer();
    s.staleTimer = setTimeout(() => {
      if (s.cliDone) return;
      if (s.textAccum && API_ERROR_RE.test(s.textAccum)) {
        s.cliDone = true;
        const errText = s.textAccum.trim();
        s.textAccum = '';
        const { errorKind } = classifyError(errText, 1);
        s.broadcast(JSON.stringify({ type: 'error', text: errText, errorKind }));
        s.broadcast(JSON.stringify({ type: 'done' }));
      }
    }, 3000);
  };

  s.emitSyntheticSend = (msgStr: string) => {
    try {
      const msg = JSON.parse(msgStr);
      if (msg.type === 'send') handleSend(s, msg);
    } catch {}
  };

  s.flushAskFollowUp = () => {
    if (!s.pendingFollowUp) return;
    const { answers, toolId, mode } = s.pendingFollowUp;
    s.pendingFollowUp = undefined;
    const tc = s.toolMap.get(toolId);
    const followUp = buildAskFollowUp((tc?.input as Record<string, unknown> | undefined)?.questions, answers);
    s.pendingFollowUpScheduled++;
    setTimeout(() => {
      s.pendingFollowUpScheduled--;
      s.suppressCliOutput = false;
      s.emitSyntheticSend(JSON.stringify({ type: 'send', text: followUp, mode, _silent: true, _askResume: true }));
    }, 200);
  };

  const watchdog = createWatchdog({
    broadcast: s.broadcast,
    getProc: () => s.currentProc,
    getCliDone: () => s.selection.providerId !== 'claude' || s.cliDone,
    setCliDone: (v) => { s.cliDone = v; s.resetStaleTimer(); },
    getPendingAskCount: () => s.pendingAskTools.size,
    getLastMessage: () => s.lastMessage,
    sendLog: s.sendLog,
    retry,
    checkApiError: () => {
      const errContent = s.textAccum.trim() || s.stderrOutput.trim();
      return errContent && API_ERROR_RE.test(errContent) ? errContent : undefined;
    },
  });
  s.watchdog = watchdog;
}

export function startGraphDelivery(model: string, port: number, dispatchSuper = false, ownership?: import('./superRuntimeOwnership').SuperRuntimeOwnership,
  intakeSuper = false) {
  const store = agentGraphService().store;
  if (ownership && !ownership.matchesGraph(store)) throw Error('super_runtime_graph_mismatch');
  if (ownership) installRuntimeOwnership(ownership);
  const delivery = new AgentDelivery(store, {
    states: listAgentStates,
    acquire: (node, settled) => {
      const owned = acquireSessionEntry(node.workspace, node.id, port, settled);
      if (owned.created) restoreSelection(owned.state, node.id);
      if (!owned.state.sendLog) initChannelSession(owned.state, model);
      return owned;
    },
    send: sendSession,
    superAdmission: ownership,
  }, {}, dispatchSuper, intakeSuper);
  installAgentDelivery(delivery);
  const closeIdleQueue = startIdleQueue(store, state => { if (!state.sendLog) initChannelSession(state, model); }, isAgentTurnReserved);
  const remove = onAgentGraphChange((state, event) => { if (state && event) delivery.observe(state, event); else void delivery.flush(); });
  return { delivery, stop: () => { closeIdleQueue(); remove(); disposeAgentCommands(); delivery.dispose(); installAgentDelivery(undefined); } };
}

// Attaches per-client WebSocket handlers to a channel. The client is added to the
// most recently active session entry (or a new one if the channel is fresh). When
// the client sends newSession it moves to a brand-new isolated entry; the previous
// entry's CLI process keeps running for any remaining clients.
export function attachClientHandlers(
  ws: WebSocket,
  channel: Channel,
  model: string,
  hooks: ConnectionHooks = {},
): void {
  registerApprovalHost(ws, hooks.hostWorkerControl);
  const attached = channel.addClient(ws, hooks.fresh, hooks.sessionId, hooks.panelId);
  // A panel rejoin reports the same "attached, replay deferred" signal as a deep link,
  // but only the deep-link branch keys off hooks.sessionId - separate them here.
  const liveAttach = attached && !!hooks.sessionId;
  const panelRejoin = attached && !hooks.sessionId;
  const s0 = channel.getClientState(ws);
  if (!s0.sendLog) initChannelSession(s0, model);
  // Deep link to a session that is not live in memory: point this entry at it so
  // the next send spawns with --resume (the transcript replays on webviewReady).
  // Guarded on an idle entry so a mid-turn resume pointer is never clobbered.
  if (hooks.sessionId && !liveAttach && !s0.currentProc) restoreSelection(s0, hooks.sessionId);
  let releaseTarget: (() => void) | undefined;
  if (hooks.strictTarget) {
    const target = hooks.strictTarget;
    if (s0.sessionId !== target.sessionId || !sameWorkspace(s0.workspaceDir, target.workspace) || s0.selection.providerId !== target.providerId) {
      channel.removeClient(ws); ws.close(4404, 'Target unavailable'); return;
    }
    try { releaseTarget = borrowSessionEntry(s0, ws); } catch { channel.removeClient(ws); ws.close(4404, 'Target unavailable'); return; }
  }
  notifyAgentGraph(s0, { type: 'sessionAttached' });

  // login is per-client: loginUrl/loginResult only go to the requesting client's ws.
  const login = createLoginHandler(ws, s0.sendLog);

  ws.on('close', () => {
    login.kill();
    // channel.removeClient handles per-entry cleanup (watchdog stop, grace timer).
    // The entry's CLI proc is NOT killed here; it runs to natural completion so other
    // clients watching the same entry are unaffected.
    channel.removeClient(ws);
    releaseTarget?.();
  });

  let mutations = Promise.resolve();
  let selectionBlocked = false;
  const ordered = new Set(['send', 'steer', 'retry', 'stop', 'resumeAgentDelivery', 'forceError', 'newSession', 'resumeSession', 'refreshSession', 'reserveAgentTurn', 'releaseAgentTurn', 'linkAgents', 'updateAgentScope', 'switchProvider', 'configureSession', 'queueSessionConfiguration', 'switchModel', 'switchEffort', 'switchThinking', 'saveProviderDefault', 'providerResponse', 'toolAnswer']);
  const workerMutations = new Set([...ordered, 'deleteSession']);
  // With the interlock on, an owner Stop also fences on arrival every admission already waiting
  // on the Hub (row 11), so a mutation queued ahead of it cannot hold the Stop past the write.
  // Only when the target cannot change before the Stop is reached and every check the ordered
  // handler makes already passes here; otherwise the ordered handler alone fences.
  const retargeting = new Set(['newSession', 'resumeSession', 'refreshSession', 'switchProvider']);
  let retargetsQueued = 0;
  const hostDenied = (agentToken: unknown) => agentToken === undefined && !!hooks.hostWorkerControl && !hooks.hostWorkerControl();
  const deliveryOwner = (agentToken?: unknown) => ws.readyState === 1 && isUiClient(ws) && agentToken === undefined &&
    !hooks.strictTarget && !hostDenied(undefined) && !selectionBlocked && !retargetsQueued && !channel.getViewingSessionId(ws);
  const fenceStopOnArrival = (data: Buffer) => {
    let msg: { agentToken?: unknown; expectedSessionId?: unknown; expectedWorkspace?: unknown };
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (retargetsQueued || selectionBlocked || channel.getViewingSessionId(ws) || !isUiClient(ws) || hooks.strictTarget
      || msg.agentToken !== undefined || msg.expectedSessionId !== undefined || msg.expectedWorkspace !== undefined
      || hostDenied(msg.agentToken)) return;
    const s = channel.getClientState(ws);
    try { if (agentGraphService().isExpandedWorker(s.sessionId) && !hasApprovalHost(ws)) return; } catch { return; }
    s.runtime?.cancelPreparation?.();
    if (hubInterlockEnabled()) fenceHubStop(s);
  };
  ws.on('message', (data: Buffer) => {
    let type = '';
    try { type = JSON.parse(data.toString()).type; } catch {}
    const queuedState = workerMutations.has(type) ? channel.getClientState(ws) : undefined;
    const finishQueued = queuedState && beginPendingInput(queuedState);
    const tracksRetarget = retargeting.has(type);
    if (type === 'stop' && (hubInterlockEnabled() || queuedState?.runtime?.cancelPreparation)) fenceStopOnArrival(data);
    if (tracksRetarget) retargetsQueued++;
    const handle = async () => {
    // Resolve the session state fresh on every message so that after moveToNewSession
    // we automatically use the new entry's state without re-registering handlers.
    const s = channel.getClientState(ws);

    let msg: {
      type: string;
      agentToken?: unknown;
      expectedInteractionId?: string;
      expectedSessionId?: string;
      expectedWorkspace?: string;
      stopAttemptId?: string;
      requestId?: unknown;
      selectionRequestId?: unknown;
      text?: string;
      images?: Array<{ data: string; mediaType: string; name?: string }>;
      mode?: 'plan' | 'edit' | 'full-access';
      _silent?: boolean;
      _askResume?: boolean;
      path?: string;
      force?: boolean;
      id?: string;
      childId?: string;
      before?: number;
      revision?: number;
      prefetch?: boolean;
      toolUseId?: string;
      title?: string;
      taskKey?: string;
      query?: string;
    };
    try { msg = JSON.parse(data.toString()); } catch {
      s.sendLog('warn', 'Malformed WS message');
      return;
    }
    // Session IDs arrive bare from older pages, links and scripts; Argus works with
    // `claude:<uuid>` (src/shared/sessionId.ts). Only these messages carry a session in `id`:
    // elsewhere `id` is a request or interaction ID that may itself be a bare UUID.
    if (SESSION_ID_MESSAGES.has(msg.type)) msg.id = canonicalSessionId(msg.id);
    msg.expectedSessionId = canonicalSessionId(msg.expectedSessionId);
    const pushMsg = msg as { sessionId?: unknown };
    if (msg.type === 'pushSubscribe' || msg.type === 'watchSession') pushMsg.sessionId = canonicalSessionId(pushMsg.sessionId);

    if (msg.type === 'whoami') {
      const identity = await agentIdentity(msg.agentToken);
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'whoami', requestId: msg.requestId, ...identity }));
      return;
    }
    if (msg.type === 'watchSession') { await watchSession(ws, msg); return; }
    if (await handleAgentCommand(ws, channel, msg as unknown as Record<string, unknown>, agentGraphService().store, st => { if (!st.sendLog) initChannelSession(st, model); }, !!hooks.strictTarget)) return;
    const guarded = new Set(['send', 'steer', 'retry', 'stop', 'resumeAgentDelivery', 'clear', 'forceError', 'toolAnswer', 'providerResponse', 'queueSessionConfiguration', 'configureSession', 'renameSession', 'deleteSession', 'switchModel', 'switchEffort', 'switchThinking', 'switchProvider']);
    let controlledState = s;
    const expectedTarget = channel.getViewingSessionId(ws) ?? s.sessionId;
    const slotAdmission = msg.type === 'send' ? workerSlotInputGuard(ws, s, msg.agentToken, msg.mode) : undefined;
    const checkControl = () => {
      slotAdmission?.();
      const target = channel.getViewingSessionId(ws) ?? controlledState.sessionId;
      if (msg.agentToken === undefined && agentGraphService().isExpandedWorker(target) && !hasApprovalHost(ws)) throw Error('agent_forbidden');
      if (msg.type === 'toolAnswer' && isProtectedApproval(controlledState)) throw Error('agent_forbidden');
      if (msg.agentToken === undefined && hooks.hostWorkerControl
        && ['stop', 'toolAnswer', 'providerResponse'].includes(msg.type) && !hooks.hostWorkerControl()) {
        throw Error('agent_forbidden');
      }
      if (hooks.strictTarget || msg.expectedSessionId !== undefined || msg.expectedWorkspace !== undefined) {
        const target = hooks.strictTarget;
        if (ws.readyState !== 1 || channel.getClientState(ws) !== controlledState || channel.getViewingSessionId(ws)
          || typeof msg.expectedSessionId !== 'string' || !msg.expectedSessionId || typeof msg.expectedWorkspace !== 'string' || !msg.expectedWorkspace
          || controlledState.sessionId !== msg.expectedSessionId || !sameWorkspace(controlledState.workspaceDir, msg.expectedWorkspace)
          || target && (target.sessionId !== controlledState.sessionId || !sameWorkspace(target.workspace, controlledState.workspaceDir) || target.providerId !== controlledState.selection.providerId)) throw Error('graph_target_mismatch');
      }
      if (msg.agentToken === undefined) return;
      if (channel.getClientState(ws) !== controlledState) throw Error('agent_forbidden');
      if (channel.getViewingSessionId(ws)) throw Error('agent_forbidden');
      if (expectedTarget && target !== expectedTarget) throw Error('agent_forbidden');
      if (msg.type === 'configureSession' && agentClaimAllowsConfiguration(ws, channel.getClientState(ws), msg.agentToken)) return;
      if (msg.type === 'configureSession' && controlledState.interaction) throw Error('agent_forbidden');
      const self = ['queueSessionConfiguration', 'renameSession'].includes(msg.type) && target === agentCaller(msg.agentToken).sessionId;
      if (msg.type === 'queueSessionConfiguration' && !self) throw Error('agent_forbidden');
      if (self && agentGraphService().store.snapshot().scopes.some(scope => Object.values(scope.data?.workers ?? {}).some(w => w.role !== 'orchestrator' && w.sessionId === target))) throw Error('agent_forbidden');
      if (['renameSession', 'deleteSession'].includes(msg.type) && msg.id !== target) throw Error('agent_forbidden');
      authorizeAgent(agentGraphService().store, msg.agentToken, channel.getClientState(ws), target, self);
    };
    if (msg.agentToken !== undefined || hooks.strictTarget || msg.expectedSessionId !== undefined || msg.expectedWorkspace !== undefined || slotAdmission) {
      try {
        if (guarded.has(msg.type)) checkControl();
        if (['killAllCliProcesses', 'killCliProcess', 'restartDaemon', 'stopDaemon', 'updateSettings', 'saveProviderDefault'].includes(msg.type)) throw Error('agent_forbidden');
      } catch { ws.send(JSON.stringify({ type: 'providerNotice', requestId: msg.requestId, code: 'agent_forbidden', error: true, message: 'Agent control denied' })); return; }
    }
    if (['newSession', 'resumeSession', 'switchProvider', 'clear'].includes(msg.type) || msg.type === 'send' && msg.text?.trim() === '/clear') cancelAgentClaim(ws);
    const admitReservedTurn = msg.type === 'send' || (msg.type === 'providerResponse' && s.interaction && !s.interaction.async && s.interaction.id === msg.id)
      ? reservedAgentTurnAdmission(ws, s, msg.agentToken, msg.type) : undefined;
    const controlAdmission = !admitReservedTurn && !slotAdmission && msg.agentToken === undefined && !hooks.strictTarget && msg.expectedSessionId === undefined && msg.expectedWorkspace === undefined && msg.type !== 'steer' && msg.expectedInteractionId === undefined ? undefined : { valid: () => { try { checkControl();
      if (msg.expectedInteractionId !== undefined && (typeof msg.expectedInteractionId !== 'string' || !controlledState.interaction?.async || controlledState.interaction.id !== msg.expectedInteractionId)) return false;
      return msg.type !== 'steer' || !!(controlledState.runtime?.active || controlledState.currentProc && !controlledState.cliDone) && !controlledState.interaction && !controlledState.errorRetry?.pending && !controlledState.watchdog?.state.retrying; } catch { return false; } }, admitted: () => {
      admitReservedTurn?.();
      if (msg.agentToken === undefined) return;
      const caller = agentCaller(msg.agentToken); const target = channel.getClientState(ws).sessionId;
      if (target) agentGraphService().store.recordForward(caller.sessionId!, target, msg.type === 'send' ? 'Parent input' : 'Parent response');
    } };
    if (await handleAgentGraphRequest(ws, msg)) return;
    if (msg.type === 'getWorkdayObligations') {
      const { requestId } = msg;
      if (typeof requestId !== 'string' || !requestId || requestId.length > 128) return;
      let reply: HubObligationsReply = { type: 'workdayObligations', requestId, ok: false };
      if (isUiClient(ws) && !hooks.strictTarget && msg.agentToken === undefined) {
        try {
          const summaries = await readWorkdaySummaries(agentGraphService().store.snapshot());
          reply = { type: 'workdayObligations', requestId, ok: true, summaries };
          const goalObservations = await hooks.workdayGoalRead?.(() => agentGraphService().store.snapshot({ readOnly: true }),
            () => ws.readyState === 1);
          if (goalObservations?.length) reply.goalObservations = goalObservations;
        } catch { /* Graph availability must not affect the conversation. */ }
      }
      if (ws.readyState === 1) ws.send(JSON.stringify(reply));
      return;
    }
    if (selectionBlocked && ['send', 'steer', 'retry', 'stop', 'resumeAgentDelivery', 'clear', 'forceError', 'toolAnswer', 'providerResponse', 'configureSession', 'queueSessionConfiguration', 'switchProvider', 'switchModel', 'switchEffort', 'switchThinking'].includes(msg.type)) {
      ws.send(JSON.stringify({ type: 'providerNotice', requestId: msg.requestId, error: true, message: 'Select a conversation before continuing.' })); return;
    }
    if (await handleProviderRequest(ws, channel, msg, st => { if (!st.sendLog) initChannelSession(st, model); }, checkControl, () => controlAdmission?.admitted(), invalidateDeletedSessionLoads)) return;
    if (guarded.has(msg.type)) {
      try { checkControl(); }
      catch { ws.send(JSON.stringify({ type: 'providerNotice', requestId: msg.requestId, code: 'agent_forbidden', error: true, message: 'Agent control denied' })); return; }
    }

    if (msg.type === 'webviewReady') {
      ws.send(JSON.stringify(selectionMessage(s)));
      if (deliveryOwner() && pendingOwnerStopId(s) &&
          (hasApprovalHost(ws) || !agentGraphService().isExpandedWorker(s.sessionId))) {
        sendDeliveryResumeNotice(s, ws, 'Automatic delivery is paused after Stop.');
      }
      // Deep link (?session=): replay is deferred to here so it is sent after React
      // mounts and registers its message listener. addClient uses skipReplay=true for
      // live-attaches precisely so this handler owns the first replay.
      if (hooks.sessionId) {
        try { ws.send(JSON.stringify({ type: 'workspaceInfo', path: s.workspaceDir })); } catch { return; }
        // For a live-attach (liveAttach=true), joinEntry skipped its replay; we must
        // replay here. For a non-live attach, check whether the session is currently
        // running in this entry (e.g. CLI started between upgrade and webviewReady).
        // A live entry can still have nothing in memory - reloading the page of a
        // finished session re-attaches to the entry the first load created, whose
        // history was never streamed (it came from disk). replayHistory reports that,
        // and we read the transcript instead of leaving the page blank.
        const isLive = liveAttach || ((s.runtime?.active || !!s.currentProc && !s.cliDone) && s.sessionId === hooks.sessionId);
        const id = hooks.sessionId;
        const selected = captureHistorySelection(ws, channel, s, id);
        const current = () => !selectionBlocked && selected();
        if (isLive) {
          await replayStoredSession(ws, channel, id, s.workspaceDir, current);
        } else if (current()) {
          try {
            const { messages, source } = await loadSessionHistory(id, s.workspaceDir);
            if (!current()) return;
            s.sendLog('info', `Deep link replay of ${id} (${plural(messages.length, 'message')})`);
            sendInitialPage(ws, id, messages, source);
          } catch (error) {
            if (current()) throw error;
          }
        }
      } else if (panelRejoin) {
        // Reconnecting panel (?panel= matched an existing entry): addClient skipped the
        // replay for the same mount-timing reason, so restore its conversation here.
        // Same disk fallback as the deep link: the entry may be bound to a session it
        // never streamed itself (it was resumed from history before the reconnect).
        const id = s.sessionId;
        const current = captureHistorySelection(ws, channel, s, id);
        if (id) await replayStoredSession(ws, channel, id, s.workspaceDir, () => !selectionBlocked && current());
        else if (!selectionBlocked && current()) channel.replayHistory(ws);
      }
    } else if (msg.type === 'send' && msg.text?.trim() === '/clear') {
      if (hubInterlockEnabled() && !hubControlAllowed(ws, s, msg, hostDenied(msg.agentToken))) return;
      invalidateSessionLoad(ws);
      channel.setBrowsing(ws, false);
      s.errorRetry?.cancel(false);
      s.runtime?.dispose(); s.runtime = undefined;
      s.sessionId = undefined;
      abortPendingStop(s, '/clear during a pending stop: killing the CLI');
      if (s.currentProc) {
        const proc = s.currentProc;
        s.currentProc = undefined;
        s.currentProcKey = undefined;
        killProc(proc);
      }
      s.pendingBgTasks.clear();
      broadcastBgTasks(s);
      s.broadcast(JSON.stringify({ type: 'clear' }));
    } else if ((msg.type === 'send' || msg.type === 'steer') && (msg.text || msg.images?.length)) {
      // A script's request is automatic whether or not it marked itself, so the marker
      // is added here, at the one boundary every such send crosses, before the text is
      // stored, echoed or dispatched. Manual sends from an Argus UI stay unchanged.
      if (typeof msg.text === 'string' && msg.text.trim() && isAutomatedClient(ws)) msg = { ...msg, text: withAutomaticMarker(msg.text) };
      // A send from a client that navigated to another session belongs to THAT session.
      // handleSend only sees the entry state, so left in this entry the text would take
      // the mid-turn-inject branch and be written into the stdin of the turn the client
      // walked away from - visible to everyone watching that session, and not to the
      // sender. Detaching first gives the client its own entry bound to what it is
      // viewing, so the send spawns a normal turn with --resume on that session.
      const detached = channel.detachToBrowsedSession(ws);
      controlledState = detached ?? s;
      if (detached) {
        if (!detached.sendLog) initChannelSession(detached, model);
        if (hubInterlockEnabled()) tagHubPrincipal(msg, requestPrincipal(ws, msg.agentToken), msg.agentToken);
        handleSend(detached, msg, isUiClient(ws), controlAdmission);
      } else {
        channel.setBrowsing(ws, false);
        if (hubInterlockEnabled()) tagHubPrincipal(msg, requestPrincipal(ws, msg.agentToken), msg.agentToken);
        handleSend(s, msg, isUiClient(ws), controlAdmission);
      }
    } else if (msg.type === 'getWorkspaceChanges') {
      const workspace = s.workspaceDir;
      workspaceChanges(workspace).then(changes => {
        if (channel.getClientState(ws).workspaceDir === workspace)
          ws.send(JSON.stringify({ type: 'workspaceChanges', ...changes }));
      });
    } else if (msg.type === 'getSessionActivity') {
      const parentId = msg.id;
      const viewedId = channel.getViewingSessionId(ws) || channel.getClientState(ws).sessionId;
      if (!parentId || viewedId !== parentId) {
        ws.send(JSON.stringify({ type: 'sessionActivity', parentId, error: 'Conversation is not being viewed' }));
      } else {
        const provider = providerForSession(parentId);
        if (!provider.loadSubagents) {
          ws.send(JSON.stringify({ type: 'sessionActivity', parentId, error: 'This provider has no subagent activity' }));
        } else {
          provider.loadSubagents(parentId, s.workspaceDir).then(agents => {
            if ((channel.getViewingSessionId(ws) || channel.getClientState(ws).sessionId) === parentId)
              ws.send(JSON.stringify({ type: 'sessionActivity', parentId, agents }));
          }).catch(error => ws.send(JSON.stringify({ type: 'sessionActivity', parentId, error: (error as Error).message })));
        }
      }
    } else if (msg.type === 'getSubagentThread') {
      const parentId = msg.id;
      const childId = msg.childId;
      const selected = captureHistorySelection(ws, channel, s, parentId);
      const current = () => !selectionBlocked && selected();
      if (!parentId || typeof childId !== 'string' || !childId || !current()) {
        ws.send(JSON.stringify({ type: 'subagentThread', parentId, childId, error: 'Conversation is not being viewed' }));
      } else {
        const provider = providerForSession(parentId);
        if (!provider.loadSubagent) {
          ws.send(JSON.stringify({ type: 'subagentThread', parentId, childId, error: 'This provider has no subagent transcript' }));
        } else {
          // Native child IDs are bare. Qualify them using the provider that
          // verifies parentage, since a native child may also be a managed worker.
          const childSessionId = provider.descriptor.id + ':' + childId;
          try {
            const messages = await provider.loadSubagent(parentId, childId, s.workspaceDir);
            if (current()) ws.send(JSON.stringify({ type: 'subagentThread', parentId, childId,
              messages: projectApprovalHistory(ws, childSessionId, messages) }));
          } catch (error) {
            if (current()) ws.send(JSON.stringify({ type: 'subagentThread', parentId, childId, error: (error as Error).message }));
          }
        }
      }
    } else if (msg.type === 'getSettings') {
      ws.send(JSON.stringify({ type: 'settings', settings: publicSettings(readConfig(true)) }));
    } else if (msg.type === 'restartDaemon') {
      hooks.onRestartRequest?.();
    } else if (msg.type === 'stopDaemon') {
      // The daemon broadcasts daemonStopping to everyone on its way out. A server
      // that cannot stop itself (the dev server) answers only the requester, so the
      // UI reports "not a daemon" instead of waiting for a reply that never comes.
      if (hooks.onStopRequest) hooks.onStopRequest();
      else ws.send(JSON.stringify({ type: 'daemonStopping', stopped: false }));
    } else if (msg.type === 'killAllCliProcesses') {
      const result = killAllCliProcesses();
      if (result.count > 0) resetCliLaunchCount();
      await invalidateProcessSamples();
      ws.send(JSON.stringify({ type: 'killAllCliProcessesResult', ...result }));
    } else if (msg.type === 'listCliProcesses') {
      // Runs where the server runs, like killAllCliProcesses: the processes worth listing are
      // the ones on the machine the CLI is spawned on, which over a remote connection is
      // not the machine the panel is on.
      listCliProcesses({ owned: listOwnedProcs(), current: s.runtime?.pid ?? s.currentProc?.pid }).then(({ processes, error }) => {
        ws.send(JSON.stringify({ type: 'cliProcessList', processes, error, cores: cpuCoreCount() }));
      }).catch((err) => {
        ws.send(JSON.stringify({ type: 'cliProcessList', processes: [], error: (err as Error)?.message ?? String(err), cores: cpuCoreCount() }));
      });
    } else if (msg.type === 'killCliProcess') {
      // The pid is validated against the live listing inside killCliProcess - a client
      // must not be able to name an arbitrary process for the server to terminate.
      const { pid: raw, startedAt } = msg as { pid?: number; startedAt?: unknown };
      const pid = typeof raw === 'number' ? raw : -1;
      killCliProcess(pid, typeof startedAt === 'number' ? startedAt : undefined).then((result) => {
        ws.send(JSON.stringify({ type: 'cliProcessKilled', ...result }));
      }).catch((err) => {
        ws.send(JSON.stringify({ type: 'cliProcessKilled', pid, killed: false, error: (err as Error)?.message ?? String(err) }));
      });
    } else if (msg.type === 'getClientCount') {
      ws.send(JSON.stringify({ type: 'clientCount', count: hooks.getClientCount?.() ?? 0 }));
    } else if (msg.type === 'getAuthStatus') {
      const record = readAuth();
      ws.send(JSON.stringify({
        type: 'authStatus',
        configured: !!record,
        user: record?.user ?? '',
        sessions: sessionCount(),
        minLength: MIN_PASSWORD_LENGTH,
      }));
    } else if (msg.type === 'setAuthPassword') {
      // The current password is required whenever one exists (enforced inside
      // setPassword), so a hijacked session cannot lock the owner out.
      const m = msg as { user?: string; password?: string; currentPassword?: string };
      const result = setPassword(String(m.user ?? ''), String(m.password ?? ''), m.currentPassword);
      // Every issued token was minted against the old password; drop the sockets that
      // are still riding one, exactly as a settings change drops disallowed origins.
      if (result.ok) hooks.onAuthChange?.();
      ws.send(JSON.stringify({ type: 'authResult', action: 'set', ...result }));
    } else if (msg.type === 'clearAuthPassword') {
      const result = clearPassword(String((msg as { currentPassword?: string }).currentPassword ?? ''));
      if (result.ok) hooks.onAuthChange?.();
      ws.send(JSON.stringify({ type: 'authResult', action: 'clear', ...result }));
    } else if (msg.type === 'signOutAll') {
      const dropped = dropAllSessions();
      hooks.onAuthChange?.();
      ws.send(JSON.stringify({ type: 'authResult', action: 'signOut', ok: true, dropped }));
    } else if (msg.type === 'listClients') {
      // Answers even when the hook is absent, with the reason: an empty list would
      // claim zero connections while this very request proves there is at least one.
      ws.send(hooks.getClients
        ? JSON.stringify({ type: 'clientList', clients: hubInterlockEnabled() ? withoutHiddenSessions(hooks.getClients()) : hooks.getClients() })
        : JSON.stringify({ type: 'clientList', clients: [], error: 'this server cannot list its connections' }));
    } else if (msg.type === 'closeClient') {
      // The id is validated against the live socket set inside closeClient - a client
      // must not be able to name an arbitrary connection for the server to drop.
      const raw = (msg as { id?: number }).id;
      const id = typeof raw === 'number' ? raw : -1;
      const result = hooks.closeClient?.(id) ?? { id, closed: false, error: 'this server cannot close connections' };
      // Answered before the socket dies, so the requester learns the outcome even when
      // it just disconnected itself.
      ws.send(JSON.stringify({ type: 'clientClosed', ...result }));
    } else if (msg.type === 'getServerInfo') {
      // sessionId is undefined until the CLI reports one (a brand-new chat before its
      // first turn); sessionPath is null until the transcript exists on disk.
      const currentSessionId = channel.getViewingSessionId(ws) ?? s.sessionId;
      ws.send(JSON.stringify({
        type: 'serverInfo',
        capabilities: { agentGraph: { ...agentGraphService().capability(),
          ...(managedApprovalAvailable(agentGraphService().store) && { managedApproval: 1 }) },
          ...(hooks.transferOperatorOrigin?.() && { transferOperator: { origin: hooks.transferOperatorOrigin() } }) },
        port: hooks.getServerPort?.() ?? 0,
        cliLaunchCount: getCliLaunchCount(),
        sessionId: currentSessionId,
        sessionPath: currentSessionId ? sessionFilePath(currentSessionId, s.workspaceDir) : null,
        // Version of the build serving this connection. The extension and the daemon
        // are separate installs that find each other through one machine-global
        // discovery file, so a panel can be talking to an older daemon left running by
        // another install - which silently lacks whatever the panel expects.
        serverVersion: readServerVersion(),
      }));
    } else if (msg.type === 'getProviderVpnProfiles') {
      ws.send(JSON.stringify({ type: 'providerVpnProfiles', profiles: listProviderVpnProfiles() }));
    } else if (msg.type === 'checkProviderVpn') {
      if (!isUiClient(ws)) return;
      const { provider, requestId } = msg as { provider?: string; requestId?: string };
      if ((provider !== 'claude' && provider !== 'codex') || typeof requestId !== 'string' || requestId.length > 64) return;
      void checkProviderVpn(provider).then(result => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'providerVpnCheck', requestId, result }));
      });
    } else if (msg.type === 'updateSettings') {
      const patch = (msg as { settings?: Partial<ArgusConfig> }).settings;
      if (patch) {
        for (const key of Object.values(providerVpnSetting)) {
          if (key in patch && !isProviderVpnMode(patch[key])) {
            ws.send(JSON.stringify({ type: 'providerNotice', error: true, message: 'Invalid provider VPN mode.' }));
            return;
          }
        }
        if ('errorRetryPatterns' in patch) {
          const validation = parseErrorRetryPatterns(patch.errorRetryPatterns);
          if (validation.error) {
            ws.send(JSON.stringify({ type: 'providerNotice', error: true, message: validation.error }));
            return;
          }
        }
        const filtered: Partial<ArgusConfig> = {};
        for (const [k, v] of Object.entries(patch)) {
          if (k in DEFAULT_CONFIG && k !== 'providerDefaults' && k !== 'defaultProvider') (filtered as Record<string, unknown>)[k] = v;
        }
        const config = { ...readConfig(true), ...filtered };
        if (!writeConfig(config)) {
          ws.send(JSON.stringify({ type: 'settings', settings: publicSettings(readConfig(true)) }));
          ws.send(JSON.stringify({ type: 'providerNotice', error: true, message: 'Could not save settings.' }));
          return;
        }
        ws.send(JSON.stringify({ type: 'settings', settings: publicSettings(config) }));
        hooks.onSettingsChange?.();
      }
    } else if (msg.type === 'getInfo') {
      let version = '';
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8'));
        version = pkg.version ?? '';
      } catch {}
      ws.send(JSON.stringify(buildWorkspaceInfo(s.workspaceDir, version, s.serverDefaultModel, channel.getViewingSessionId(ws) ? selectionFor(channel.getViewingSessionId(ws)!, s.workspaceDir) : s.selection)));
    } else if (msg.type === 'retry') {
      if (s.lastMessage) {
        s.sendLog('info', 'Retrying last message');
        s.broadcast(JSON.stringify({ type: 'retry_clean' }));
        const sessionId = s.sessionId;
        const failed = pendingRequestId(s);
        const opened = beginRequest(s);
        // Antigravity only: written, the Retry replaces the scheduled one; until then the countdown stays armed. Its send
        // resolves at the prompt write and rejects before it. Codex and Claude leave the countdown untouched (SP-F5b).
        const manual = s.errorRetry?.manual();
        const retryInput: TurnInput = { type: 'send', text: s.lastMessage.text, images: s.lastMessage.images, mode: s.lastMessage.mode, _silent: true };
        if (unpublishedReportRetries.has(s.lastMessage)) trackReportRetry(retryInput, s, s.lastMessage);
        if (hubInterlockEnabled()) tagHubPrincipal(retryInput, requestPrincipal(ws, msg.agentToken), msg.agentToken);
        handleSend(s, retryInput, false, controlAdmission, () => {
          if (opened) discardRequest(s, opened);
          // Antigravity, only in the session it was clicked in: publish the held error, close the failed request and drop
          // the countdown and the graph's retry fact. Codex and Claude keep the countdown armed, as before.
          const current = s.sessionId === sessionId;
          if (releasesHeldFailure(s) && current && !turnRunning(s) && s.errorRetry?.release() && failed) {
            closeFailedRequest(s, failed);
          }
          manual?.refused();
          if (releasesHeldFailure(s) && current) settleRetryFact(s);
        }, () => manual?.written());
      }
    } else if (msg.type === 'forceError') {
      if (hubInterlockEnabled() && !hubControlAllowed(ws, s, msg, hostDenied(msg.agentToken))) return;
      if (s.currentProc) killProc(s.currentProc);
      s.broadcast(JSON.stringify({ type: 'error', text: 'Forced error (kill button)' }));
    } else if (msg.type === 'login') {
      login.start(s.workspaceDir);
    } else if (msg.type === 'loginCode' && msg.text) {
      login.submitCode(msg.text);
    } else if (msg.type === 'toolAnswer') {
      runtime(s).respond(msg.id || '', (msg as { answers?: unknown }).answers);
      controlAdmission?.admitted();
      if (isUiClient(ws)) manualAgentInput(s);
    } else if (msg.type === 'readFilePreview' && msg.path) {
      const result = readFilePreview(msg.path, s.workspaceDir);
      ws.send(JSON.stringify({ type: 'filePreview', ...result }));
    } else if (msg.type === 'mediaUrl' && msg.path) {
      // Exchange a path for a playback token. The path is validated by the very same
      // call a preview makes - same resolution, same containment rule - so /media can
      // never serve a file that could not already have been previewed. This is the only
      // place a media path is accepted, which is what keeps the HTTP route path-free.
      //
      // Unlike readFilePreview this is NOT routed to the extension host: the process
      // that mints the token has to be the one that serves it, and in the extension the
      // preview is read locally while the media endpoint lives on the daemon.
      const result = readFilePreview(String(msg.path), s.workspaceDir);
      const reply = result.media
        ? {
            path: result.path,
            ...result.media,
            token: grantMedia(result.path, result.media.kind, result.media.mediaType, result.media.size),
            // The client builds the origin (only it knows the host it reached us on -
            // `localhost` would be wrong for every remote viewer), so it needs the port.
            port: hooks.getServerPort?.() ?? 0,
          }
        : { path: result.path, error: result.content || 'not a playable media file' };
      ws.send(JSON.stringify({ type: 'mediaGrant', ...reply }));
    } else if (msg.type === 'readToolImage' && msg.toolUseId) {
      // The image a tool returned, on demand. Preferring the transcript over the file
      // is the point: it holds the bytes the model actually saw, so a preview still
      // opens after the file was renamed, packaged or deleted. The disk read is the
      // fallback for a transcript that has no image for this call - an old session, or
      // a tool whose result line the CLI has not flushed yet.
      const viewing = channel.getViewingSessionId(ws) ?? s.sessionId;
      const img = viewing ? readToolImage(viewing, s.workspaceDir, String(msg.toolUseId)) : null;
      const reply = img
        ? { path: String(msg.path ?? ''), content: `data:${img.mediaType};base64,${img.data}` }
        : msg.path
          ? readFilePreview(String(msg.path), s.workspaceDir)
          : { path: '', content: 'Error: no image recorded for this tool call' };
      ws.send(JSON.stringify({ type: 'toolImage', toolUseId: msg.toolUseId, ...reply }));
    } else if (msg.type === 'getSessionStats') {
      const id = typeof msg.id === 'string' && msg.id.length <= 128 ? msg.id : '';
      ws.send(JSON.stringify({ type: 'sessionStats', id, taskKey: id ? readSessionTaskKey(id) : null, requests: id ? readRequestStats(id) : [] }));
    } else if (msg.type === 'setSessionTaskKey') {
      const id = typeof msg.id === 'string' ? msg.id : '';
      try {
        if (typeof msg.taskKey !== 'string') throw new Error('Invalid issue key');
        const taskKey = setSessionTaskKey(id, msg.taskKey);
        ws.send(JSON.stringify({ type: 'sessionTaskKey', id, taskKey }));
      } catch (error) {
        ws.send(JSON.stringify({ type: 'sessionTaskKey', id, error: (error as Error).message }));
      }
    } else if (msg.type === 'getUsageInsights') {
      collectUsageInsights(msg.force).then((insights) => {
        ws.send(JSON.stringify({ type: 'usageInsights', day: insights.day, week: insights.week }));
      }).catch((err) => {
        ws.send(JSON.stringify({ type: 'usageInsights', error: (err as Error).message ?? String(err) }));
      });
    } else if (msg.type === 'stop') {
      const sessionId = s.sessionId;
      // A denied host's Stop never gets here: checkControl above refuses it for every target.
      if (hubInterlockEnabled() && !hubControlAllowed(ws, s, msg)) return;
      try {
        if (!hubInterlockEnabled()) stopAgentDelivery(s);
        else stopDeliveryForStop(s, deliveryOwner(msg.agentToken) ? ws : undefined);
        s.runtime?.cancelConfiguration?.('Conversation stopped');
        if (!s.errorRetry?.cancel(true)) await (s.runtime ?? runtime(s)).stop();
        if (msg.requestId && ws.readyState === 1) ws.send(JSON.stringify({ type: 'sessionStopAccepted', requestId: msg.requestId, sessionId }));
      } catch (error) {
        if (!msg.requestId) throw error;
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'providerNotice', requestId: msg.requestId, code: 'graph_stop_failed',
          error: true, message: 'Unable to stop the session' }));
      }
    } else if (msg.type === 'resumeAgentDelivery') {
      if (!hubInterlockEnabled() || !deliveryOwner(msg.agentToken) || !msg.expectedSessionId ||
          !msg.expectedWorkspace || typeof msg.stopAttemptId !== 'string') return;
      try {
        const resumed = resumeAgentDelivery(s, msg.stopAttemptId);
        ws.send(JSON.stringify({ type: 'providerNotice', requestId: msg.requestId, error: !resumed,
          message: resumed ? 'Automatic delivery resumed.' : 'This Stop is no longer current.' }));
      } catch {
        sendDeliveryResumeNotice(s, ws, 'Could not resume automatic delivery.', msg.stopAttemptId);
      }
    } else if (msg.type === 'newSession') {
      selectionBlocked = false;
      invalidateSessionLoad(ws);
      // Create a fresh isolated session entry for this client only.
      // The previous entry's CLI process keeps running for any other clients still in it.
      const previousSelection = { ...s.selection };
      const newState = channel.moveToNewSession(ws);
      newState.selection = previousSelection;
      if (!newState.sendLog) initChannelSession(newState, model);
      newState.sessionId = undefined;
      newState.lastMessage = null;
      newState.lastInputMode = undefined;
      newState.pendingBgTasks.clear();
      // broadcast() on the new entry goes only to this client (the entry is fresh).
      broadcastBgTasks(newState);
      newState.broadcast(JSON.stringify({ type: 'clear' }));
      newState.broadcast(JSON.stringify(selectionMessage(newState)));
    } else if (msg.type === 'refreshSession' && msg.id) {
      const currentId = channel.getViewingSessionId(ws) ?? s.sessionId;
      if (msg.id !== currentId || hubInterlockEnabled() && isHubHidden(msg.id)) {
        selectionBlocked = true;
        const shownId = hubInterlockEnabled() && isHubHidden(currentId) ? null : currentId ?? null;
        ws.send(JSON.stringify({ type: 'sessionRefreshRejected', requestedId: msg.id, currentId: shownId, ...(typeof msg.selectionRequestId === 'string' ? { selectionRequestId: msg.selectionRequestId } : {}) }));
      } else {
        selectionBlocked = true;
        selectionBlocked = !await handleResumeSession(s, ws, channel, msg.id, typeof msg.selectionRequestId === 'string' ? msg.selectionRequestId : undefined);
      }
    } else if (msg.type === 'resumeSession' && msg.id) {
      selectionBlocked = true;
      if (hubInterlockEnabled() && isHubHidden(msg.id)) {
        ws.send(JSON.stringify({ type: 'providerNotice', code: 'hub_session_hidden', error: true, message: 'This conversation is not available until the Hub binds it' }));
        return;
      }
      selectionBlocked = !await handleResumeSession(s, ws, channel, msg.id, typeof msg.selectionRequestId === 'string' ? msg.selectionRequestId : undefined);
    } else if (msg.type === 'loadEarlier' && typeof msg.id === 'string' && typeof msg.before === 'number' && Number.isSafeInteger(msg.before) && msg.before > 0 && typeof msg.revision === 'number' && Number.isSafeInteger(msg.revision) && msg.revision >= 0) {
      const { id, before, revision, prefetch } = msg;
      const selected = captureHistorySelection(ws, channel, s, id);
      const current = () => !selectionBlocked && selected();
      if (!current()) return;
      try {
        if (sendCachedEarlierPage(ws, id, before, revision, prefetch === true)) return;
        if (await sendProviderEarlierPage(ws, id, before, revision, prefetch === true, current) || !current()) return;
        const messages = await providerForSession(id).load(id, s.workspaceDir);
        if (current()) sendEarlierPage(ws, id, messages, before, revision, prefetch === true);
      } catch (error) {
        if (current()) ws.send(JSON.stringify({ type: 'historyPage', id, messages: [], before, revision, ...(prefetch === true ? { prefetch: true } : {}), error: error instanceof Error ? error.message : String(error) }));
      }
    } else if (msg.type === 'listWorkspaces') {
      const currentPath = s.workspaceDir;
      listWorkspaces().then(workspaces => {
        for (const r of records().filter(r => r.selection.providerId !== 'claude')) {
          const existing = workspaces.find(w => w.path === r.cwd);
          if (existing) { existing.sessions++; existing.updatedAt = Math.max(existing.updatedAt, r.updatedAt); }
          else workspaces.push({ path: r.cwd, name: path.basename(r.cwd), sessions: 1, updatedAt: r.updatedAt });
        }
        try { ws.send(JSON.stringify({ type: 'workspaceList', workspaces, currentPath })); } catch {}
      }).catch(() => {});
    } else if (msg.type === 'listAllSessions') {
      const taskKeys = readSessionTaskKeys();
      listAllSessions(new Set(Object.keys(taskKeys))).then(async sessions => {
        const codexSessionMeta = createCodexSessionMetaReader();
        const providerRecords = records().filter(r => r.selection.providerId !== 'claude').sort((a, b) => b.updatedAt - a.updatedAt);
        for (const r of providerRecords.filter((record, index) => index < MAX_GLOBAL_SESSIONS || taskKeys[record.id])) {
          await new Promise<void>(resolve => setImmediate(resolve));
          sessions.push({ id: r.id, title: r.title, lastPrompt: '', updatedAt: r.updatedAt, ...codexSessionMeta(r.id), workspacePath: r.cwd, workspaceName: path.basename(r.cwd) });
        }
        sessions.sort((a, b) => b.updatedAt - a.updatedAt);
        const currentId = channel.getViewingSessionId(ws) || channel.getClientState(ws).sessionId;
        if (hubInterlockEnabled()) {
          const visible = filterHubVisible(sessions);
          try { ws.send(JSON.stringify({ type: 'allSessionList', sessions: (visible ?? []).map(session => ({ ...session, taskKey: taskKeys[session.id] ?? null })),
            currentId: isHubHidden(currentId) ? null : currentId, ...(!visible && { error: 'Session visibility is unavailable' }) })); } catch {}
          return;
        }
        try { ws.send(JSON.stringify({ type: 'allSessionList', sessions: sessions.map(session => ({ ...session, taskKey: taskKeys[session.id] ?? null })), currentId })); } catch {}
      }).catch(() => {});
    } else if (msg.type === 'findSession' && typeof msg.id === 'string') {
      // Resolve one session by id for the "All workspaces" search, which otherwise
      // only sees the MAX_GLOBAL_SESSIONS most recent. Accepts a canonical
      // `<provider>:<id>` or a bare id, which may belong to any provider.
      const query = msg.id;
      const raw = query.trim();
      let session: (GlobalSessionSummary & { taskKey?: string | null }) | null = null;
      if (/^[\w.-]+:[\w.-]+$|^[\w.-]+$/.test(raw) && raw.length <= 200) {
        const record = records().find(r => r.selection.providerId !== 'claude' && (r.id === raw || (!raw.includes(':') && r.id.endsWith(':' + raw))));
        if (record) {
          session = { id: record.id, title: record.title, lastPrompt: '', updatedAt: record.updatedAt, ...codexSessionMeta(record.id), workspacePath: record.cwd, workspaceName: path.basename(record.cwd) };
        } else if (!raw.includes(':') || raw.startsWith('claude:')) {
          session = findClaudeGlobalSession(raw);
        }
        if (session) session.taskKey = readSessionTaskKeys()[session.id] ?? null;
        if (session && hubInterlockEnabled() && isHubHidden(session.id)) session = null;
      }
      // Parent navigation tells its successive lookups for one id apart by an echoed request id.
      ws.send(JSON.stringify({ type: 'sessionFound', query, session, ...(typeof msg.requestId === 'string' && { requestId: msg.requestId }) }));
    } else if (msg.type === 'getActiveSessions') {
      // Initial sync for a client that just connected; later changes arrive as
      // `activeSessions` pushes from notifyActiveSessions().
      ws.send(JSON.stringify({ type: 'activeSessions', sessions: visibleActiveSessions() }));
    } else if (msg.type === 'getOrchestratorGoals') {
      const goals = listOrchestratorGoals();
      ws.send(JSON.stringify({ type: 'orchestratorGoals', goals }));
    } else if (msg.type === 'getPushKey') {
      const { vapid, error } = loadVapid();
      ws.send(JSON.stringify(vapid ? { type: 'pushKey', key: vapid.publicKey } : { type: 'pushKey', error }));
    } else if (msg.type === 'pushSubscribe') {
      const push = msg as unknown as { subscription?: unknown; sessionId?: unknown };
      const result = saveSubscription(push.subscription, typeof push.sessionId === 'string' ? push.sessionId : undefined, clientUserAgent(ws));
      ws.send(JSON.stringify({ type: 'pushSubscribed', ...result }));
    } else if (msg.type === 'pushUnsubscribe') {
      removeSubscription((msg as unknown as { endpoint?: unknown }).endpoint);
    } else if (msg.type === 'getBgTasks') {
      // Same shape: the count is pushed only when it changes, so a client that joined
      // mid-watch (page reload, daemon restart) has to ask for the current one.
      ws.send(JSON.stringify({ type: 'bgTasks', count: s.pendingBgTasks.size }));
    } else if (msg.type === 'getUsageLimits') {
      // Initial sync for a client that just connected; later refreshes arrive as
      // `usageLimits` pushes from the daemon's poller.
      const snap = getUsageSnapshot();
      if (snap.windows.length > 0) {
        ws.send(JSON.stringify({ type: 'usageLimits', windows: snap.windows, fetchedAt: snap.fetchedAt }));
      } else {
        // Nothing cached yet (a fresh process, or every attempt so far has failed). Ask
        // the server to refresh, which is rate-floored and shared - a client connecting
        // cannot turn into an API call of its own. Always answer, empty windows included:
        // one request gets exactly one reply, so a client can tell "unavailable" from
        // "still loading".
        requestUsageRefresh().then((s2) => {
          try { ws.send(JSON.stringify({ type: 'usageLimits', windows: s2.windows, error: s2.error, fetchedAt: s2.fetchedAt || Date.now() })); } catch {}
        }).catch((err) => {
          try { ws.send(JSON.stringify({ type: 'usageLimits', windows: [], error: String(err), fetchedAt: Date.now() })); } catch {}
        });
      }
    } else if (msg.type === 'listDir') {
      // Async: listing the drive roots must not hold the event loop (see listDrives).
      listDir(typeof msg.path === 'string' ? msg.path : undefined)
        .catch(() => listDir())
        .then(listing => { try { ws.send(JSON.stringify({ type: 'dirList', ...listing })); } catch {} });
    } else if (msg.type === 'searchFiles') {
      // Per-client (ws.send, not broadcast): one person's "@" typing is not an event for
      // every panel on the channel. Scoped to this entry's workspace, so a relative
      // mention resolves against the same cwd the CLI is spawned with.
      const query = typeof msg.query === 'string' ? msg.query : '';
      let result: FileSearchResult;
      try {
        result = searchFiles(s.workspaceDir, query);
      } catch (e) {
        // Always answer: the picker cannot tell "still walking" from "no reply" and would
        // sit on a spinner forever - the invariant getAccountUsage had to learn the hard way.
        result = { query, hits: [], truncated: false, mode: 'browse', base: '', parent: null };
        s.sendLog('warn', `searchFiles failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      ws.send(JSON.stringify({ type: 'fileList', ...result }));
    }
    };
    const operation = ordered.has(type) ? mutations.then(handle) : handle();
    const settled = operation.catch(error => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'providerNotice', error: true, message: error instanceof Error ? error.message : 'Request failed' }));
    }).finally(() => { finishQueued?.(); if (tracksRetarget) retargetsQueued--; });
    if (ordered.has(type)) mutations = settled;
    if (ordered.has(type) || type === 'deleteSession') void settled.then(() => notifyAgentGraph());
  });
}

function requestPrincipal(ws: WebSocket, agentToken: unknown): HubPrincipal {
  return agentToken !== undefined ? 'agent' : isUiClient(ws) ? 'owner-ui' : 'tokenless';
}

// Decision 2 for every handler that ends or replaces work (Stop, /clear, the force-error kill),
// reached only after checkControl accepted the target. The owner's UI host always proceeds; a
// tokenless non-UI client cannot end managed work and a delegated one needs a holder grant. A
// host the worker authority does not admit gets no control of managed work through any of the
// three. An allowed request fences every admitted write that has not reached its native frame
// yet; a refused one changes nothing.
function hubControlAllowed(ws: WebSocket, s: SessionState, msg: { agentToken?: unknown; requestId?: unknown },
  hostDenied = false): boolean {
  const decision = hubControlDecision(s, { ui: isUiClient(ws), agentToken: msg.agentToken, hostDenied });
  if (!decision.allowed) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'providerNotice', requestId: msg.requestId, code: decision.code, error: true, message: 'Control of managed work denied' }));
    }
    return false;
  }
  cancelHubStart(s);
  return true;
}
// With the interlock on, a delivery bookkeeping failure must not keep the provider Stop from running.
function stopDeliveryForStop(s: SessionState, owner?: WebSocket): void {
  try { stopAgentDelivery(s); } catch (error) {
    s.sendLog('error', `Stop: agent delivery cleanup failed: ${(error as Error).message}`);
    if (owner && pendingOwnerStopId(s)) sendDeliveryResumeNotice(s, owner, 'Could not save Stop. Automatic delivery is paused.');
  }
}
function sendDeliveryResumeNotice(s: SessionState, ws: WebSocket, message: string, expectedAttempt?: string): void {
  const stopAttemptId = pendingOwnerStopId(s);
  const resumeDelivery = stopAttemptId && s.sessionId && (!expectedAttempt || expectedAttempt === stopAttemptId)
    ? { expectedSessionId: s.sessionId, expectedWorkspace: s.workspaceDir, stopAttemptId } : undefined;
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify({ type: 'providerNotice', error: true, message, resumeDelivery })); } catch { /* closing */ }
  }
}
// The connection list names the session behind every socket; a hidden one is left unnamed.
function withoutHiddenSessions(clients: ClientInfo[]): ClientInfo[] {
  return clients.map(client => ({ ...client,
    sessionId: isHubHidden(client.sessionId) ? undefined : client.sessionId,
    viewingSessionId: isHubHidden(client.viewingSessionId) ? undefined : client.viewingSessionId }));
}
function visibleActiveSessions() {
  const sessions = listActiveSessions();
  return hubInterlockEnabled() ? sessions.filter(session => !isHubHidden(session.id)) : sessions;
}

const turnRunning = (s: SessionState) => !!(s.runtime?.active || s.currentProc && !s.cliDone);
/** Antigravity publishes the held error of a retry refused before its write; Codex and Claude keep it held, as before. */
const releasesHeldFailure = (s: SessionState) => s.selection.providerId === 'antigravity';
/** No retry is coming any more: clear the graph's retry fact, which a released error (unlike a done) leaves set. */
function settleRetryFact(s: SessionState): void {
  if (!s.errorRetry?.pending && !s.watchdog?.state.retrying && agentRetryPending(s)) observeAgentGraph(s, { type: 'retry_status' });
}
function handleSend(s: SessionState, msg: TurnInput, manual = false, admission?: SendAdmission, refused?: () => void,
  written?: () => void): void {
  const inputAdmission = manual ? { ...admission, valid: () => admission?.valid() ?? true,
    admitted: () => { admission?.admitted(); manualAgentInput(s); } } : admission;
  void sendSession(s, msg, inputAdmission).then(() => written?.(), error => {
    refused?.();
    s.broadcast(JSON.stringify({ type: 'providerNotice', error: true, message: error instanceof Error ? error.message : 'Provider failed',
      previousTurn: (error as { previousTurn?: unknown })?.previousTurn }));
  });
}
async function sendSession(s: SessionState, msg: TurnInput, admission?: SendAdmission): Promise<void> {
  // Before the provider writes, check an open task launch or a retry of the prompt from an unbound launch.
  const launch = reservedLaunchCheck(s, msg._silent && !msg._askResume ? msg.text ?? '' : undefined);
  if (launch) { const inner = admission; admission = { ...inner, valid: () => launch() && (inner?.valid() ?? true), admitted: () => inner?.admitted() }; }
  const finish = beginPendingInput(s);
  try {
    if (admission && !admission.valid()) throw Error('Input is no longer eligible for this session');
    if (!msg._silent) s.errorRetry?.cancel(true, turnRunning(s));
    s.errorRetry?.beginTurn();
    await runtime(s).send(msg, admission);
  } finally { finish(); }
}

const sessionLoadGeneration = new WeakMap<WebSocket, number>();
function captureHistorySelection(ws: WebSocket, channel: Channel, state: SessionState, id: string | undefined): () => boolean {
  const generation = sessionLoadGeneration.get(ws);
  return () => ws.readyState === 1 && sessionLoadGeneration.get(ws) === generation &&
    channel.getClientState(ws) === state && (channel.getViewingSessionId(ws) ?? state.sessionId) === id;
}

const pendingSessionLoads = new Set<{ id: string; workspace: string; deleted: boolean }>();
function invalidateDeletedSessionLoads(id: string, workspace: string): void {
  for (const load of pendingSessionLoads) if (load.id === id && sameWorkspace(load.workspace, workspace)) load.deleted = true;
}
function invalidateSessionLoad(ws: WebSocket): number {
  const generation = (sessionLoadGeneration.get(ws) ?? 0) + 1;
  sessionLoadGeneration.set(ws, generation);
  return generation;
}

export async function handleResumeSession(s: SessionState, ws: WebSocket, channel: Channel, id: string, selectionRequestId?: string): Promise<boolean> {
  const generation = invalidateSessionLoad(ws);
  const pending = { id, workspace: s.workspaceDir, deleted: false };
  pendingSessionLoads.add(pending);
  // Read stored history before joining an existing entry. Its in-memory history
  // may contain only the latest turn of a resumed conversation.
  let messages: Awaited<ReturnType<ReturnType<typeof providerForSession>['load']>> | undefined;
  let source: Awaited<ReturnType<typeof loadSessionHistory>>['source'];
  let loadError: unknown;
  try { ({ messages, source } = await loadSessionHistory(id, s.workspaceDir)); }
  catch (error) { loadError = error; }
  finally { pendingSessionLoads.delete(pending); }
  if (pending.deleted || sessionLoadGeneration.get(ws) !== generation || ws.readyState !== 1) return false;
  if (!messages) throw loadError;
  const live = channel.attachToLiveSession(ws, id, messages !== undefined);
  if (live) {
    if (messages) channel.replayHistory(ws, messages, source, selectionRequestId, id);
    ws.send(JSON.stringify(selectionMessage(live)));
    live.sendLog('info', `Joined existing session ${id}`);
    return true;
  }
  // Don't kill currentProc - the active CLI turn belongs to the whole entry, not this client.
  const procRunning = s.runtime?.active || !!s.currentProc && !s.cliDone;
  // isBrowsing: proc is active AND the user is viewing a session other than the one being streamed.
  // If the proc is idle, any resumeSession is a direct switch (live mode) - no conflict possible.
  const isBrowsing = procRunning && id !== s.sessionId;
  // Only update the session pointer when the proc is idle or the user is returning to the live session.
  // Updating it while browsing a different session would corrupt the --resume arg for the next spawn.
  // An idle entry may still hold the previous session's in-memory history. Give a
  // different session its own entry so reconnect replay cannot merge both histories.
  const target = !isBrowsing && id !== s.sessionId ? channel.moveToNewSession(ws) : s;
  if (!target.sendLog) initChannelSession(target, s.serverDefaultModel);
  if (!isBrowsing) restoreSelection(target, id);
  // Record what this client now has on screen. The entry keeps pointing at the streaming
  // session, so without this a send from here has no way back to the session the user is
  // actually looking at, and lands in the running turn instead.
  channel.setBrowsing(ws, isBrowsing, isBrowsing ? id : undefined);
  if ((channel.getViewingSessionId(ws) || channel.getClientState(ws).sessionId) !== id) return false;
  ws.send(JSON.stringify({ type: 'providerSelection', ...selectionFor(id, s.workspaceDir) }));
  target.sendLog('info', `Resuming session ${id} (${plural(messages.length, 'message')})`);
  if ((source || selectionRequestId !== undefined) && !isBrowsing && procRunning && channel.replayHistory(ws, messages, source, selectionRequestId, id)) return true;
  sendInitialPage(ws, id, messages, source, selectionRequestId);
  if (!isBrowsing) {
    channel.replaySnapshot(ws);
    // Restore live token counts lost when sessionLoaded cleared the streaming state.
    // Always send the update when returning to a live session - the frontend needs to
    // know the current counts (even if zero) to correctly render the "in / out" timer.
    // This fixes a regression where browsing away and back would lose the input count.
    const outputTokens = target.completedOutputTokens + Math.ceil(target.liveOutputChars / 4);
    ws.send(JSON.stringify({ type: 'token_update', inputTokens: target.liveInputTokens, outputTokens }));
  }
  return true;
}
