import { ProviderInteraction } from './components/ProviderInteraction';
import React, { useEffect, useReducer, useRef, useCallback } from 'react';
import { MessageList, MessageListHandle } from './components/MessageList';
import { InputArea, type InputDraft } from './components/InputArea';
import { LogPanel } from './components/LogPanel';
import { SessionHistoryModal } from './components/SessionHistoryModal';
import { OrchestratorGoalsModal } from './components/OrchestratorGoalsModal';
import { AgentConnections } from './components/AgentConnections';
import { AgentDashboard } from './components/AgentDashboard';
import { GoalsIcon } from './components/shared/icons';
import { useAgentGraph } from './hooks/useAgentGraph';
import { TranscriptTarget } from './contexts/TranscriptTarget';
import { AccountUsageModal } from './components/AccountUsageModal';
import { WorkspaceMenu } from './components/WorkspaceMenu';
import { UsageIndicator } from './components/UsageIndicator';
import { SessionActivityModal } from './components/SessionActivityModal';
import { AutoFileViewer } from './components/AutoFileViewer';
import { LoginScreen } from './components/LoginScreen';
import { SettingsProvider, useSettings } from './contexts/SettingsContext';
import { PreviewProvider } from './contexts/PreviewContext';
import { MarkdownBreaksContext } from './contexts/MarkdownBreaksContext';
import { useProvider } from './hooks/useProvider';
import { postMessage, isVsCode } from './vscode';
import { reducer, initialState, type AppAction } from './reducer';
import { SessionSummary, ActiveSession } from './types';
import { basename } from './utils/path';
import { type RateLimitInfo } from './utils/usage';
import { fmtLineCount } from './utils/text';
import { sessionActivity } from './utils/sessionActivity';
import noticeStyles from './components/ProviderNotice.module.css';
import action from './components/shared/actionButton.module.css';
import { showWebNotification } from './utils/webNotification';
import { canonicalSessionId } from '../../src/shared/sessionId';
import { SessionPreviewCache, type SessionPreview } from './utils/sessionPreviewCache';
import { ensurePushSubscription, dropPushSubscription } from './utils/webPush';
import { NewConversationContext, type NewConversation } from './contexts/NewConversationContext';

type ResumeDelivery = { expectedSessionId: string; expectedWorkspace: string; stopAttemptId: string };
type ProviderNotice = { message: string; error: boolean; resumeDelivery?: ResumeDelivery;
  previousTurn?: { pid: number; startedAt: number } };

function playCompletionSound(): void {
  try {
    const ctx = new AudioContext();
    const play = () => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(1047, ctx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.2);
      osc.onended = () => ctx.close();
    };
    if (ctx.state === 'suspended') {
      ctx.resume().then(play);
    } else {
      play();
    }
  } catch {}
}

function notifTitle(workspacePath: string): string {
  const projectName = basename(workspacePath);
  return projectName ? `Argus/${projectName}` : 'Argus';
}

function fireNotification(title: string, body: string, tag?: string): void {
  // VS Code webviews can't surface web Notifications to the OS, so route to the
  // extension host, which shows a native VS Code notification instead. In the
  // browser dev/app window the Notification API works directly.
  if (isVsCode) {
    postMessage({ type: 'notify', title, body });
    return;
  }
  showWebNotification(title, body, () => {
    postMessage({ type: 'focusPanel' });
    window.focus();
  }, tag);
}

function AppInner() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const graph = useAgentGraph(state.wsConnected);
  const composerDraft = useRef<InputDraft>({ text: '', images: [] });
  const [agentsView, setAgentsView] = React.useState(() => ((window as Window & { argusInitialView?: string }).argusInitialView ?? new URLSearchParams(window.location.search).get('view')) === 'agents');
  const [dashboardSession, setDashboardSession] = React.useState<string | null>(null);
  useEffect(() => {
    const changed = () => setAgentsView(new URLSearchParams(window.location.search).get('view') === 'agents');
    window.addEventListener('popstate', changed);
    return () => window.removeEventListener('popstate', changed);
  }, []);
  function showAgents(visible: boolean) {
    setDashboardSession(visible && !pendingSessionId.current ? sessionId : null);
    const url = new URL(window.location.href);
    if (visible) url.searchParams.set('view', 'agents'); else url.searchParams.delete('view');
    window.history.pushState(null, '', url.toString()); setAgentsView(visible);
  }
  const [initialSessionId] = React.useState(() => {
    const id = new URLSearchParams(window.location.search).get('session');
    // A bare UUID from an older link is the same Claude session as claude:<uuid>.
    return id && /^(?:codex:[A-Za-z0-9_-]{1,128}|(?:claude:)?[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12})$/.test(id) ? canonicalSessionId(id) : null;
  });
  const { showLogs, setShowLogs, soundOnComplete, notifyOnComplete } = useSettings();
  const messageListRef = useRef<MessageListHandle>(null);
  const prevTurnCompletions = React.useRef(0);
  const hadPendingAsk = React.useRef(false);
  const [isNarrow, setIsNarrow] = React.useState(window.innerWidth < 650);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [goalsOpen, setGoalsOpen] = React.useState(false);
  const [activityOpen, setActivityOpen] = React.useState(false);
  const activity = React.useMemo(() => sessionActivity(state.messages, state.streaming), [state.messages, state.streaming]);
  const [providerNotice, setProviderNotice] = React.useState<ProviderNotice | null>(null);
  const providerRef = React.useRef(state.providerId);
  providerRef.current = state.providerId;
  // The fallback covers the moment before the descriptor list arrives and an older daemon.
  const hardLineBreaks = useProvider(state.providerId)?.hardLineBreaks ?? state.providerId === 'codex';
  const [accountUsageTab, setAccountUsageTab] = React.useState<'usage' | 'models' | null>(null);
  const [initialFile, setInitialFile] = React.useState<string | null>(null);
  // Spinner overlay shown while an initial load, session resume or workspace switch is in flight
  // (a big transcript replay or a WS reconnect can take a few seconds).
  const [loadingSession, setLoadingSession] = React.useState(!!initialSessionId);
  const previewCache = useRef(new SessionPreviewCache());
  const [sessionPreview, setSessionPreview] = React.useState<SessionPreview | null>(null);
  // Known content size (line count) of the session being resumed, shown beside the
  // spinner (e.g. "Loading… 17k lines"); 0 when unknown (a plain workspace switch).
  const [loadSize, setLoadSize] = React.useState(0);
  const [loadTimedOut, setLoadTimedOut] = React.useState(false);
  const loadTimer = React.useRef<number | null>(null);
  const focusAfterLoad = React.useRef(false);
  const [inputFocusRequest, setInputFocusRequest] = React.useState(0);
  const [sessionTitle, setSessionTitle] = React.useState('');
  const [sessionId, setSessionId] = React.useState<string | null>(null);
  const transcriptTarget = React.useMemo(() => ({ sessionId, workspace: state.workspacePath }), [sessionId, state.workspacePath]);
  const sessionIdRef = React.useRef(sessionId);
  sessionIdRef.current = sessionId;
  const isStreamingRef = React.useRef(state.isStreaming);
  isStreamingRef.current = state.isStreaming;
  const routeRecoveryId = React.useRef<string | null>(null);
  const pendingSessionId = React.useRef<string | null>(initialSessionId);
  const pendingSelectionRequest = React.useRef<string | null>(null);
  const selectionInstance = React.useRef(crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);
  // Every selection intent advances the sequence, so work started for an earlier selection (a parent
  // lookup) can tell that another began since, even when it ended on the same session.
  const selectionSequence = React.useRef(0);
  const nextSelection = () => `${selectionInstance.current}:${++selectionSequence.current}`;
  const newSessionPending = React.useRef(false);
  // The header's New chat, an error's New session and a provider switch (review round 3, finding 1).
  const startNewConversation = React.useCallback((message: NewConversation) => {
    nextSelection(); newSessionPending.current = true; postMessage(message);
  }, []);
  const previousActivitySessionId = React.useRef(sessionId);
  useEffect(() => {
    if (previousActivitySessionId.current && previousActivitySessionId.current !== sessionId) setActivityOpen(false);
    previousActivitySessionId.current = sessionId;
  }, [sessionId]);
  // When the user browses a past session while another is streaming, s.sessionId on
  // the server is not updated (to protect the live --resume arg). We cache the
  // loaded id here so the header and modal still reflect the session being viewed.
  const loadedSessionId = React.useRef<string | null>(null);
  // Line count of the current session, kept in sync from sessionList replies so the
  // header "Refresh current session" button can label its loading spinner.
  const [sessionLines, setSessionLines] = React.useState(0);
  // Sessions with a turn running right now, anywhere on this server (any workspace,
  // any panel). Server-pushed, never cached, so the history list marks them live.
  const [activeIds, setActiveIds] = React.useState<Set<string>>(() => new Set());
  // Current rate-limit windows for the header indicator. Pushed by the daemon's
  // central poller (one API call per minute for the whole machine, not per panel).
  const [usageWindows, setUsageWindows] = React.useState<RateLimitInfo[]>([]);
  // Why usage is missing, when the server said so - shown in the indicator's tooltip
  // so an empty widget is never mistaken for a missing feature.
  const [usageError, setUsageError] = React.useState<string | undefined>(undefined);
  const [editingName, setEditingName] = React.useState(false);
  const [nameDraft, setNameDraft] = React.useState('');
  const [showSessionBar, setShowSessionBar] = React.useState(() => {
    try { return localStorage.getItem('argus.showSessionBar') !== 'false'; } catch { return true; }
  });
  const [logWidth, setLogWidth] = React.useState(320);
  const [logHeight, setLogHeight] = React.useState(180);
  const dragging = React.useRef(false);
  const dragStartX = React.useRef(0);
  const dragStartY = React.useRef(0);
  const dragStartW = React.useRef(0);
  const dragStartH = React.useRef(0);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const dir = params.get('dir');
    // With a ?session= deep link the server resolves the workspace from the session
    // id (it wins over a possibly stale ?dir=), so skip the optimistic paint - it
    // could flash the wrong project name; the server pushes the verified path.
    if (dir && !params.get('session')) {
      console.log('[Argus] Invoked from directory:', dir);
      dispatch({ type: 'workspaceInfo', path: dir });
    }
    const file = params.get('file');
    if (file) {
      console.log('[Argus] Invoked to open file:', file);
      setInitialFile(file);
    }
  }, []);

  useEffect(() => {
    const VALID_TYPES = new Set<AppAction['type']>([
      'providerSelection', 'interaction', 'message', 'thinking_start', 'thinking_chunk', 'text_chunk',
      'tool_start', 'tool_end', 'done', 'error', 'clear', 'user_inject', 'sessionLoaded', 'historyPage',
      'prefill', 'workspaceInfo', 'log', 'clearLogs',
      'loginStart', 'loginUrl', 'loginSubmitting', 'loginResult', 'contextUsage', 'token_update', 'retry_status', 'retry_clean', 'ws_status', 'modelChanged', 'effortChanged', 'thinkingChanged',
      'bgTasks', 'bg_notice', 'auth_required',
    ]);
    let replay: AppAction[] | null = null;
    let discardReplay = false;
    let replayRequestId: string | undefined;
    let replayPage: { id?: string; selectionRequestId?: string } | null = null;
    const matchesSelection = (page: { id?: string; selectionRequestId?: string }) => !pendingSessionId.current ||
      page.id === pendingSessionId.current && (pendingSelectionRequest.current === null || page.selectionRequestId === pendingSelectionRequest.current);
    const confirmPage = (page: { id?: string; selectionRequestId?: string }) =>
      window.dispatchEvent(new MessageEvent('message', { data: {
        ...page, type: 'sessionReplayApplied', changedConversation: !!page.id && page.id !== sessionIdRef.current,
      } }));
    function handleMessage(event: MessageEvent) {
      const data = event.data;
      if (data?.type === 'replay_start') {
        replay = []; replayPage = null;
        replayRequestId = typeof data.selectionRequestId === 'string' ? data.selectionRequestId : undefined;
        discardReplay = !!pendingSelectionRequest.current && replayRequestId !== undefined && replayRequestId !== pendingSelectionRequest.current;
        return;
      }
      if (data?.type === 'replay_end') {
        if (!replay || replayRequestId !== undefined && data.selectionRequestId !== replayRequestId) return;
        if (replayPage && !matchesSelection(replayPage)) discardReplay = true;
        if (!discardReplay) { dispatch({ type: 'replay', actions: replay }); if (replayPage) confirmPage(replayPage); }
        replay = null;
        discardReplay = false;
        replayRequestId = undefined;
        replayPage = null;
        return;
      }
      if (data?.type === 'ws_status' && !data.connected) { replay = null; discardReplay = false; replayRequestId = undefined; replayPage = null; }
      if (data?.type === 'providerNotice') {
        const { expectedSessionId, expectedWorkspace, stopAttemptId } = data.resumeDelivery ?? {};
        const resumeDelivery = typeof expectedSessionId === 'string' && typeof expectedWorkspace === 'string' &&
          typeof stopAttemptId === 'string' ? { expectedSessionId, expectedWorkspace, stopAttemptId } : undefined;
        const { pid, startedAt } = data.previousTurn ?? {};
        const previousTurn = typeof pid === 'number' && typeof startedAt === 'number' ? { pid, startedAt } : undefined;
        setProviderNotice({ message: String(data.message || ''), error: data.error === true, resumeDelivery, previousTurn });
      }
      if (data?.type === 'cliProcessKilled') {
        setProviderNotice(notice => {
          if (!notice?.previousTurn || notice.previousTurn.pid !== data.pid) return notice;
          return data.killed || data.error === 'the process has already ended'
            ? { message: 'The previous turn was stopped. Send your message again.', error: false }
            : { ...notice, message: `Could not stop the previous turn: ${data.error ?? 'unknown error'}` };
        });
      }
      if (data?.type === 'providerSelection') setProviderNotice(null);
      if (data?.type === 'sessionLoaded') {
        if (!matchesSelection(data) || replayRequestId !== undefined && data.selectionRequestId !== replayRequestId) { if (replay) discardReplay = true; return; }
        if (discardReplay) return;
        if (replay) { replay.push(data as AppAction); replayPage = data; }
        else { dispatch(data as AppAction); confirmPage(data); }
        return;
      }
      if (discardReplay) return;
      if (data?.type === 'historyPage' && data.prefetch === true) return;
      if (data && typeof data.type === 'string' && VALID_TYPES.has(data.type)) {
        if (replay) replay.push(data as AppAction);
        else dispatch(data as AppAction);
      }
    }
    window.addEventListener('message', handleMessage);
    const connection = window.argusConnectionState?.();
    if (connection) dispatch({ type: 'ws_status', ...connection });
    // The shim's first connect attempt happens while this bundle is still evaluating, so
    // an `auth_required` raised then was dispatched to nobody. Read the state directly
    // once, now that the listener above is in place.
    if (window.argusAuthRequired?.()) dispatch({ type: 'auth_required', required: true });
    if (initialSessionId) beginSessionLoad();
    postMessage({ type: 'webviewReady' });
    postMessage({ type: 'getInfo' });
    postMessage({ type: 'getProviders' });
    return () => {
      window.removeEventListener('message', handleMessage);
      if (loadTimer.current) { window.clearTimeout(loadTimer.current); loadTimer.current = null; }
    };
  }, []);

  useEffect(() => {
    if (state.turnCompletions > prevTurnCompletions.current) {
      prevTurnCompletions.current = state.turnCompletions;
      const lastAssistant = [...state.messages].reverse().find(m => m.role === 'assistant');
      // Don't fire on manual stop, nor on a link in a chain of turns the user did not
      // start. The CLI wakes itself to report each finished background task, and a watch
      // session is nothing but those: 156 in one reported session, a sound and an OS toast
      // every four minutes, each announcing the completion of work the user was sitting
      // there waiting for. The turn still completes (see the `done` case in reducer.ts);
      // only the alert is withheld, an alert being a claim that something needs attention.
      //
      // But an autonomous turn that leaves *nothing* pending is the end of the chain, and
      // it is the one alert worth having: no task remains to wake the CLI again, so this is
      // the last output the user will get - the finished build, or the watch reporting that
      // CI is green. Silencing that one too would suppress exactly the ping they were
      // waiting for. So the test is "another turn is coming", not "the user started this".
      const midChain = lastAssistant?.autonomous === true && (lastAssistant.bgTasksPending ?? 0) > 0;
      const graphPending = lastAssistant?.notificationOrigin === 'graph' && ((lastAssistant.pendingAgentChildren ?? 0) > 0
        || (lastAssistant.unknownAgentChildren ?? 0) > 0 || lastAssistant.notificationBlocked === true);
      if (lastAssistant && lastAssistant.outcome !== 'stopped' && !midChain && !graphPending) {
        if (soundOnComplete) playCompletionSound();
        if (notifyOnComplete) {
          const lastUserMsg = [...state.messages].reverse().find(m => m.role === 'user');
          const body = state.completedRelayedTurn ? 'Relayed turn complete'
            : state.completionNotificationBody === null ? 'Task complete'
            : (state.completionNotificationBody ?? lastUserMsg?.content)?.slice(0, 120) ?? 'Task complete';
          fireNotification(notifTitle(state.workspacePath), body, sessionIdRef.current ? 'argus:' + sessionIdRef.current : undefined);
        }
      }
    }
  }, [state.turnCompletions, soundOnComplete, notifyOnComplete]);

  // Web Push: a phone freezes the tab it leaves, so a turn that ends while the user is in
  // another app can only reach them through the push service (src/backend/webPush.ts).
  // Resubscribing on each session change tells the server which sessions this device
  // watches; the permission event covers the moment the user grants it.
  useEffect(() => {
    if (!state.wsConnected) return;
    if (!notifyOnComplete) { void dropPushSubscription(); return; }
    void ensurePushSubscription(sessionId);
    const granted = () => void ensurePushSubscription(sessionIdRef.current);
    window.addEventListener('argus:notify-permission', granted);
    return () => window.removeEventListener('argus:notify-permission', granted);
  }, [notifyOnComplete, sessionId, state.wsConnected]);

  useEffect(() => {
    setUsageWindows([]); setUsageError(undefined);
    postMessage({ type: 'getUsageLimits' });
  }, [state.providerId]);

  useEffect(() => {
    if (state.providerId !== 'codex' || !state.wsConnected) return;
    const timer = window.setInterval(() => postMessage({ type: 'getUsageLimits' }), 60_000);
    return () => window.clearInterval(timer);
  }, [state.providerId, state.wsConnected]);

  const hasPendingAsk = !!state.streaming?.askPausedAt;
  useEffect(() => {
    if (hasPendingAsk && !hadPendingAsk.current && state.streaming?.notificationOrigin !== 'graph') {
      if (soundOnComplete) playCompletionSound();
      if (notifyOnComplete) {
        fireNotification(notifTitle(state.workspacePath), 'Waiting for your answer', sessionIdRef.current ? 'argus:' + sessionIdRef.current : undefined);
      }
    }
    hadPendingAsk.current = hasPendingAsk;
  }, [hasPendingAsk, soundOnComplete, notifyOnComplete]);

  // Dev harness hooks: fire the completion sound / notification directly so they
  // can be tested without running a full turn (bypasses the toggle gating).
  useEffect(() => {
    const onTestSound = () => playCompletionSound();
    const onTestNotify = () => {
      const title = notifTitle(state.workspacePath);
      if (isVsCode) { fireNotification(title, 'Test notification'); return; }
      if (typeof Notification === 'undefined') return;
      if (Notification.permission === 'granted') fireNotification(title, 'Test notification');
      else Notification.requestPermission().then(p => { if (p === 'granted') fireNotification(title, 'Test notification'); });
    };
    window.addEventListener('argus:test-sound', onTestSound);
    window.addEventListener('argus:test-notify', onTestNotify);
    return () => {
      window.removeEventListener('argus:test-sound', onTestSound);
      window.removeEventListener('argus:test-notify', onTestNotify);
    };
  }, [state.workspacePath]);

  useEffect(() => {
    if (state.isStreaming) {
      postMessage({ type: 'streamingState', active: true });
    } else {
      const last = [...state.messages].reverse().find(m => m.role === 'assistant');
      postMessage({ type: 'streamingState', active: false, outcome: last?.outcome });
    }
  }, [state.isStreaming]);

  useEffect(() => {
    function onResize() { setIsNarrow(window.innerWidth < 650); }
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Header session name: derive from sessionList replies (which carry currentId +
  // titles). The same machinery as the history modal, so no backend change needed.
  // Re-fetch when a session is resumed (sessionLoaded) and reset on a fresh chat
  // (clear), since neither is a streaming transition.
  useEffect(() => {
    function onSessionMsg(e: MessageEvent) {
      const t = e.data?.type;
      if (t === 'sessionList' && Array.isArray(e.data.sessions)) {
        if (pendingSessionId.current) {
          if (pendingSessionId.current === initialSessionId && !loadedSessionId.current) {
            const selected = (e.data.sessions as SessionSummary[]).find(session => session.id === initialSessionId);
            if (selected) {
              setSessionTitle(selected.title);
              setSessionLines(selected.lines ?? 0);
              setLoadSize(selected.lines ?? 0);
            }
          }
          return;
        }
        const listedId = e.data.currentId as string | undefined;
        if (isStreamingRef.current && sessionIdRef.current && listedId && listedId !== sessionIdRef.current) {
          if (routeRecoveryId.current !== sessionIdRef.current) {
            routeRecoveryId.current = sessionIdRef.current;
            postMessage({ type: 'resumeSession', id: sessionIdRef.current });
          }
          return;
        }
        routeRecoveryId.current = null;
        // While browsing a past session during a live stream, loadedSessionId holds
        // the viewed session id (the server's currentId still points to the live one).
        const effectiveId = loadedSessionId.current ?? (e.data.currentId as string | undefined);
        const cur = (e.data.sessions as SessionSummary[]).find(s => s.id === effectiveId);
        setSessionTitle(cur?.title ?? '');
        sessionIdRef.current = effectiveId ?? null;
        setSessionId(effectiveId ?? null);
        setSessionLines(cur?.lines ?? 0);
        endSessionLoad(); // a fresh list means a workspace reconnect finished
      } else if (t === 'sessionReplayApplied') {
        if (pendingSessionId.current && (e.data.id !== pendingSessionId.current || pendingSelectionRequest.current !== null && e.data.selectionRequestId !== pendingSelectionRequest.current)) return;
        pendingSessionId.current = null;
        pendingSelectionRequest.current = null;
        if (typeof e.data.id === 'string') {
          loadedSessionId.current = e.data.id;
          sessionIdRef.current = e.data.id;
          setSessionId(e.data.id); // update immediately; title set when sessionList arrives
        }
        postMessage({ type: 'listSessions' });
        endSessionLoad(); // the resumed transcript has been replayed
      } else if (t === 'sessionRefreshRejected' && e.data.requestedId === pendingSessionId.current && (pendingSelectionRequest.current === null || e.data.selectionRequestId === pendingSelectionRequest.current)) {
        setProviderNotice({ message: 'The open conversation changed. Select the one you want in Session History.', error: true });
        setLoadTimedOut(true);
      } else if (t === 'sessionId' && typeof e.data.id === 'string') {
        routeRecoveryId.current = null;
        loadedSessionId.current = null;
        sessionIdRef.current = e.data.id;
        setSessionId(e.data.id);
      } else if (t === 'sessionRenamed' && e.data.id === sessionIdRef.current && typeof e.data.title === 'string') {
        setSessionTitle(e.data.title);
      } else if (t === 'newSession') {
        nextSelection(); // the VS Code host's New session (ChatPanel.newSession), forwarded to the server by chat.html
      } else if (t === 'clear') {
        nextSelection(); // also a clear sent by another client: drop lookups made for the old session
        if (newSessionPending.current) {
          newSessionPending.current = false;
          pendingSessionId.current = null;
          pendingSelectionRequest.current = null;
          endSessionLoad();
        }
        routeRecoveryId.current = null;
        loadedSessionId.current = null;
        sessionIdRef.current = null;
        setSessionTitle('');
        setSessionId(null);
        setSessionLines(0);
        setEditingName(false);
      } else if (t === 'activeSessions' && Array.isArray(e.data.sessions)) {
        setActiveIds(new Set((e.data.sessions as ActiveSession[]).map(a => a.id)));
      } else if (t === 'usageLimits' && Array.isArray(e.data.windows)) {
        if ((e.data.providerId || 'claude') !== providerRef.current) return;
        // Empty means the fetch behind it failed (a reconnect landing on a 429, say).
        // Keep whatever we are already showing and only record the reason - same rule the
        // server applies to its own snapshot; blanking good bars on a transient failure is
        // strictly worse than showing numbers a minute old.
        const windows = e.data.windows as RateLimitInfo[];
        if (windows.length > 0) setUsageWindows(windows);
        setUsageError(windows.length > 0 ? undefined : (typeof e.data.error === 'string' ? e.data.error : undefined));
      } else if (t === 'accountUsage' && Array.isArray(e.data.rateLimits) && e.data.rateLimits.length > 0) {
        // The Account & Usage modal fetched usage; keep the header indicator in step with
        // what it is showing. The server also adopts those windows and broadcasts them, so
        // this is belt and braces - but it is instant, and it still works against an older
        // daemon that predates that broadcast (panel/daemon version skew is routine here).
        setUsageWindows(e.data.rateLimits as RateLimitInfo[]);
        setUsageError(undefined);
      } else if (t === 'ws_status' && e.data.connected) {
        // A reconnect (daemon restart, workspace switch) means missed pushes; the
        // server only sends these on change, so ask for the current ones.
        postMessage({ type: 'getActiveSessions' });
        postMessage({ type: 'getUsageLimits' });
        postMessage({ type: 'getBgTasks' });
      }
    }
    window.addEventListener('message', onSessionMsg);
    postMessage({ type: 'getActiveSessions' });
    postMessage({ type: 'getUsageLimits' });
    postMessage({ type: 'getBgTasks' });
    return () => window.removeEventListener('message', onSessionMsg);
  }, []);

  // Refresh the header title on mount and whenever a turn finishes (the CLI may
  // have just generated or updated the session's ai-title). When a new stream
  // starts the user is back in live mode, so clear the browsing session override.
  useEffect(() => {
    if (state.isStreaming) {
      loadedSessionId.current = null;
    } else {
      postMessage({ type: 'listSessions' });
    }
  }, [state.isStreaming]);

  useEffect(() => {
    try { localStorage.setItem('argus.showSessionBar', String(showSessionBar)); } catch {}
  }, [showSessionBar]);

  useEffect(() => {
    if (!state.workspacePath) return;
    const name = basename(state.workspacePath);
    document.title = name ? `${name}` : 'Argus';
  }, [state.workspacePath]);

  function onDividerMouseDown(e: React.MouseEvent) {
    e.preventDefault();
    dragging.current = true;
    dragStartX.current = e.clientX;
    dragStartW.current = logWidth;
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';

    function onMouseMove(ev: MouseEvent) {
      if (!dragging.current) return;
      const delta = dragStartX.current - ev.clientX;
      setLogWidth(Math.max(160, Math.min(dragStartW.current + delta, window.innerWidth * 0.7)));
    }
    function onMouseUp() {
      dragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    }
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }

  function onTopDividerMouseDown(e: React.MouseEvent) {
    e.preventDefault();
    dragging.current = true;
    dragStartY.current = e.clientY;
    dragStartH.current = logHeight;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';

    function onMouseMove(ev: MouseEvent) {
      if (!dragging.current) return;
      const delta = ev.clientY - dragStartY.current;
      setLogHeight(Math.max(60, Math.min(dragStartH.current + delta, window.innerHeight * 0.7)));
    }
    function onMouseUp() {
      dragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    }
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }

  const scrollToBottom = useCallback(() => messageListRef.current?.scrollToBottom(), []);

  function startNameEdit() {
    if (!sessionId) return;
    setNameDraft(sessionTitle);
    setEditingName(true);
  }
  function commitNameEdit() {
    const title = nameDraft.trim();
    if (title && sessionId && title !== sessionTitle) {
      postMessage({ type: 'renameSession', id: sessionId, title });
      setSessionTitle(title); // optimistic; server also replies with a fresh sessionList
    }
    setEditingName(false);
  }

  // Show the overlay until the selected transcript or new workspace lands.
  // A slow transcript keeps the old conversation covered and offers a retry.
  function beginSessionLoad(size = 0) {
    focusAfterLoad.current = true;
    setLoadingSession(true);
    setLoadTimedOut(false);
    setLoadSize(size);
    if (loadTimer.current) window.clearTimeout(loadTimer.current);
    loadTimer.current = window.setTimeout(() => {
      if (pendingSessionId.current) setLoadTimedOut(true);
      else setLoadingSession(false);
    }, 30_000);
  }
  function endSessionLoad() {
    setLoadingSession(false);
    setSessionPreview(null);
    if (focusAfterLoad.current) {
      focusAfterLoad.current = false;
      setInputFocusRequest(value => value + 1);
    }
    if (loadTimer.current) { window.clearTimeout(loadTimer.current); loadTimer.current = null; }
  }

  // Reconnect the panel to a different workspace in place: reset the UI to a clean
  // slate, point the header at the new path, then have the WS bridge tear down the
  // socket and reopen it with the new ?dir= (a fresh server-side session).
  function switchWorkspace(path: string) {
    nextSelection();
    setSessionPreview(null);
    pendingSessionId.current = null;
    pendingSelectionRequest.current = null;
    beginSessionLoad();
    dispatch({ type: 'clear' });
    dispatch({ type: 'workspaceInfo', path });
    setSessionTitle('');
    sessionIdRef.current = null;
    setSessionId(null);
    setEditingName(false);
    postMessage({ type: 'switchWorkspace', dir: path });
    postMessage({ type: 'listSessions' }); // queued, flushed after reconnect for the new ws
  }

  // Resume a session that may live in another workspace (from the Session History
  // "All workspaces" tab). When it belongs to the current workspace, resume in place;
  // otherwise switch the panel to that workspace first - the reconnect queue
  // flushes `resumeSession` to the new connection, whose workspaceDir matches the
  // session, so the transcript replays and the next send spawns with `--resume`.
  function resumeWorkspaceSession(path: string, id: string, lines = 0) {
    if (!pendingSessionId.current && sessionId && state.historySessionId === sessionId && state.workspacePath) {
      previewCache.current.put(state.workspacePath, sessionId, { messages: state.messages, streaming: state.streaming });
    }
    setSessionPreview(previewCache.current.get(path, id) ?? null);
    pendingSessionId.current = id;
    newSessionPending.current = false;
    const selectionRequestId = nextSelection();
    pendingSelectionRequest.current = selectionRequestId;
    beginSessionLoad(lines);
    if (path === state.workspacePath) {
      postMessage({ type: 'resumeSession', id, selectionRequestId });
      return;
    }
    dispatch({ type: 'clear' });
    dispatch({ type: 'workspaceInfo', path });
    setSessionTitle('');
    sessionIdRef.current = null;
    setSessionId(null);
    setEditingName(false);
    postMessage({ type: 'switchWorkspace', dir: path });
    postMessage({ type: 'resumeSession', id, selectionRequestId }); // queued, flushed after reconnect for the new ws
  }

  const logPanel = <LogPanel logs={state.logs} onClear={() => dispatch({ type: 'clearLogs' })} onClose={() => setShowLogs(false)} />;

  const workspaceName = basename(state.workspacePath);
  const [agentToggleHost, setAgentToggleHost] = React.useState<HTMLDivElement | null>(null);

  const topRightActions = (
    <div className={showSessionBar ? 'topRightActions topRightActionsFull' : 'topRightActions'}>
      {showSessionBar && (
        <>
          <div className="headerLeft">
            <div ref={setAgentToggleHost} className="agentHeaderHost" />
            {editingName ? (
            <input
              className="sessionName sessionNameInput"
              value={nameDraft}
              autoFocus
              maxLength={200}
              onChange={e => setNameDraft(e.target.value)}
              onBlur={commitNameEdit}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); commitNameEdit(); }
                else if (e.key === 'Escape') { e.preventDefault(); setEditingName(false); }
              }}
            />
          ) : sessionId ? (
            <button
              className="sessionName sessionNameBtn"
              title="Rename session"
              onClick={startNameEdit}
            >
              {sessionTitle || 'Untitled'}
            </button>
          ) : sessionTitle ? (
            <span className="sessionName" title={sessionTitle}>{sessionTitle}</span>
          ) : null}
          </div>
        </>
      )}
      <div className="headerControls">
      {showSessionBar && (
        <>
      <button className="btn-icon" title="Agent dashboard" aria-label="Agent dashboard" onClick={() => showAgents(true)}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="12" cy="5" r="3" /><rect x="2" y="16" width="6" height="6" /><rect x="16" y="16" width="6" height="6" /><path d="M12 8v4H5v4m7-4h7v4" /></svg>
      </button>
          <button
            className="btn-icon"
            title="New chat"
            aria-label="New chat"
            onClick={() => startNewConversation({ type: 'newSession' })}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
              <line x1="12" y1="8" x2="12" y2="14" />
              <line x1="9" y1="11" x2="15" y2="11" />
            </svg>
          </button>
          <button
            className="btn-icon"
            title="Refresh current session"
            aria-label="Refresh current session"
            disabled={!sessionId}
            onClick={() => { if (sessionId) { pendingSessionId.current = sessionId; const selectionRequestId = nextSelection(); pendingSelectionRequest.current = selectionRequestId; beginSessionLoad(sessionLines); postMessage({ type: 'refreshSession', id: sessionId, selectionRequestId }); } }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 3v5h5" />
              <path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" />
              <path d="M12 7v5l4 2" />
            </svg>
          </button>
          <button
            className="btn-icon"
            title="Session history"
            aria-label="Session history"
            onClick={() => setHistoryOpen(true)}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="8" y1="6" x2="21" y2="6" />
              <line x1="8" y1="12" x2="21" y2="12" />
              <line x1="8" y1="18" x2="21" y2="18" />
              <line x1="3" y1="6" x2="3.01" y2="6" />
              <line x1="3" y1="12" x2="3.01" y2="12" />
              <line x1="3" y1="18" x2="3.01" y2="18" />
            </svg>
          </button>
          {workspaceName && (
            <WorkspaceMenu currentPath={state.workspacePath} name={workspaceName} onSelect={switchWorkspace} />
          )}
          {/* Doubles as the Account & usage button: it opens the modal, and falls
              back to that button's icon when there are no windows to draw. */}
          <UsageIndicator windows={usageWindows} error={usageError} onClick={() => setAccountUsageTab('usage')} />
          <button
            type="button"
            className="headerModelButton"
            aria-label="Choose provider and model"
            title={state.currentModel || 'Default'}
            onClick={() => setAccountUsageTab('models')}
          >
            {state.currentModel || 'Default'}
          </button>
          {state.providerId === 'codex' && <button
            className="btn-icon"
            title="Session activity"
            aria-label="Session activity"
            onClick={() => setActivityOpen(true)}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="8" height="8" rx="1" /><rect x="13" y="3" width="8" height="8" rx="1" /><rect x="3" y="13" width="8" height="8" rx="1" /><rect x="13" y="13" width="8" height="8" rx="1" />
            </svg>
          </button>}
          <button className="btn-icon" title="Company goals" aria-label="Company goals" onClick={() => setGoalsOpen(true)}>
            <GoalsIcon />
          </button>
        </>
      )}
      <button
        className="btn-icon sessionBarToggle"
        title={showSessionBar ? 'Hide session bar' : 'Show session bar'}
        aria-label={showSessionBar ? 'Hide session bar' : 'Show session bar'}
        onClick={() => setShowSessionBar(v => !v)}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {showSessionBar ? <polyline points="13 17 18 12 13 7" /> : <polyline points="11 17 6 12 11 7" />}
          {showSessionBar ? <polyline points="6 17 11 12 6 7" /> : <polyline points="18 17 13 12 18 7" />}
        </svg>
      </button>
      </div>
    </div>
  );

  // Nothing behind this screen is usable - there is no connection at all - so it
  // replaces the app rather than covering it.
  if (state.authRequired) return <LoginScreen />;

  if (agentsView) {
    const open = (workspace: string, id: string) => {
      if (id !== sessionId) composerDraft.current = { ...composerDraft.current, text: '', images: [] };
      showAgents(false); resumeWorkspaceSession(workspace, id);
    };
    return <div className="app"><AgentDashboard graph={graph} connected={state.wsConnected} workspace={state.workspacePath} initialSessionId={dashboardSession} onBack={() => showAgents(false)} onGoals={() => setGoalsOpen(true)} onOpenSession={open} />
      {goalsOpen && <OrchestratorGoalsModal graph={graph} onOpenSession={open} onClose={() => setGoalsOpen(false)} />}
    </div>;
  }

  const resumeDelivery = providerNotice?.resumeDelivery;
  return (
    <NewConversationContext.Provider value={startNewConversation}><div className="app">
      {providerNotice?.message && <div className={[noticeStyles.notice, providerNotice.error ? noticeStyles.error : ''].filter(Boolean).join(' ')} role="status">
        <span className={noticeStyles.message}>{providerNotice.message}</span>
        {resumeDelivery && !loadingSession && state.wsConnected &&
          resumeDelivery.expectedSessionId === canonicalSessionId(sessionId) &&
          <button className={`${action.button} ${action.secondary}`} type="button"
            onClick={() => postMessage({ type: 'resumeAgentDelivery', ...resumeDelivery })}>Resume automatic delivery</button>}
        {providerNotice.previousTurn && state.wsConnected &&
          <button className={`${action.button} ${action.secondary}`} type="button"
            onClick={() => postMessage({ type: 'killCliProcess', ...providerNotice.previousTurn })}>Stop previous turn</button>}
        <button className={noticeStyles.dismiss} type="button" aria-label="Dismiss provider notice" title="Dismiss notice" onClick={() => setProviderNotice(null)}>&times;</button>
      </div>}
      {historyOpen && <SessionHistoryModal currentPath={state.workspacePath} currentId={sessionId ?? undefined} activeIds={activeIds} onResumeWorkspaceSession={resumeWorkspaceSession} onDeleteSession={(workspace, id) => previewCache.current.delete(workspace, id)} onClose={() => setHistoryOpen(false)} />}
      {goalsOpen && <OrchestratorGoalsModal graph={graph} onOpenSession={resumeWorkspaceSession} onClose={() => setGoalsOpen(false)} />}
      {activityOpen && <SessionActivityModal parentId={sessionId} activity={activity} onClose={() => setActivityOpen(false)} />}
      {accountUsageTab && <AccountUsageModal key={state.providerId} initialTab={accountUsageTab} providerId={state.providerId} currentModel={state.currentModel} currentEffort={state.currentEffort} thinkingEnabled={state.thinkingEnabled} onClose={() => setAccountUsageTab(null)} />}
      {initialFile && <AutoFileViewer path={initialFile} onClose={() => setInitialFile(null)} />}
      <div className="content">
        {showLogs && isNarrow && (
          <>
            <div className="logPaneTop" style={{ height: logHeight }}>{logPanel}</div>
            <div className="logDividerH" onMouseDown={onTopDividerMouseDown} />
          </>
        )}
        <div className={showSessionBar ? 'chatPane sessionBarExpanded' : 'chatPane'}>
          {topRightActions}
          <AgentConnections graph={graph} sessionId={loadingSession ? null : sessionId} visible={showSessionBar} toggleHost={agentToggleHost} onOpenSession={resumeWorkspaceSession} selection={() => selectionSequence.current} />
          <div className="transcriptRegion" ref={element => { if (element) element.inert = loadingSession; }}><TranscriptTarget.Provider value={transcriptTarget}><MarkdownBreaksContext.Provider value={hardLineBreaks}>
            <MessageList ref={messageListRef} messages={state.messages} streaming={state.streaming} login={state.login} logCount={state.logs.length} historySessionId={state.historySessionId} historyBefore={state.historyBefore} historyRevision={state.historyRevision} onLoadEarlier={(id, before, revision, prefetch) => postMessage({ type: 'loadEarlier', id, before, revision, prefetch })} />
          </MarkdownBreaksContext.Provider>{state.interaction && !state.interaction.sourceToolId && !loadingSession && <div className="transcriptPrompt"><ProviderInteraction key={`${sessionId}:${state.interaction.id}`} request={state.interaction} sessionId={sessionId} workspace={state.workspacePath} /></div>}</TranscriptTarget.Provider></div>
          <div ref={element => { if (element) element.inert = loadingSession; }}><InputArea draft={composerDraft} providerId={state.providerId} isStreaming={state.isStreaming} prefill={state.prefill} workspacePath={state.workspacePath} version={state.version} contextUsage={state.contextUsage} bgTasks={state.bgTasks} wsConnected={state.wsConnected} wsCloseReason={state.wsCloseReason} currentModel={state.currentModel} currentEffort={state.currentEffort} thinkingEnabled={state.thinkingEnabled} onSend={text => { if (text === '/clear') nextSelection(); scrollToBottom(); }} onStop={() => dispatch({ type: 'stop' })} focusRequest={inputFocusRequest} /></div>
          {loadingSession && (
            <div className={`sessionLoader${sessionPreview ? ' sessionLoaderCached' : ''}`} role="status" aria-live="polite" aria-busy={!loadTimedOut} aria-label="Loading session">
              <button className={`${action.button} ${action.secondary}`} type="button" onClick={() => setHistoryOpen(true)}>Choose another session</button>
              {sessionPreview && <div className="sessionPreview" ref={element => { if (element) element.inert = true; }}><MessageList messages={sessionPreview.messages} streaming={sessionPreview.streaming} login={state.login} logCount={0} historySessionId={null} historyBefore={0} historyRevision={0} onLoadEarlier={() => {}} /></div>}
              {loadTimedOut ? (
                <>
                  <div className="sessionLoaderText">The selected conversation has not loaded.</div>
                  <button className={`${action.button} ${action.secondary}`} type="button" onClick={() => {
                    if (!pendingSessionId.current) return;
                    const id = pendingSessionId.current;
                    const selectionRequestId = nextSelection();
                    pendingSelectionRequest.current = selectionRequestId;
                    beginSessionLoad(loadSize);
                    postMessage({ type: 'resumeSession', id, selectionRequestId });
                  }}>Retry loading</button>
                </>
              ) : sessionPreview ? <div className="sessionLoaderText">Showing saved view while loading</div> : <div className="sessionSpinner" />}
              {!loadTimedOut && loadSize > 0 && (
                <div className="sessionLoaderText">Loading recent messages… {fmtLineCount(loadSize)} lines in full transcript</div>
              )}
            </div>
          )}
        </div>
        {showLogs && !isNarrow && (
          <>
            <div className="logDivider" onMouseDown={onDividerMouseDown} />
            <div className="logPane" style={{ width: logWidth }}>
              {logPanel}
            </div>
          </>
        )}
      </div>
    </div></NewConversationContext.Provider>
  );
}

export default function App() {
  return (
    <SettingsProvider>
      {/* Above AppInner so an open file/diff/image preview survives the message
          list rebuilding itself when a turn commits (see PreviewProvider). */}
      <PreviewProvider>
        <AppInner />
      </PreviewProvider>
    </SettingsProvider>
  );
}
