import { selectionFor } from './providers/store';
import type { WebSocket } from 'ws';
import { createSessionState, type SessionState } from './sessionState';
import { killProc } from './cli';
import type { ReplayMessage } from './sessions';
import { notifyPush } from './webPush';
import { displaySegments, latestIndexedPageBefore, latestPage, rememberSessionReplay, replayPageBefore, type HistoryPageSource } from './sessionPages';
import { noteRequestEvent } from './sessionStats';
import { sessionJournal } from './sessionJournal';
import { hasApprovalHost, isCommandTool, isManagedCodexSession, projectApproval, projectApprovalHistory, summarizeCommandTool } from './managedApproval';
import { observeAgentGraph, notifyAgentGraph, onAgentGraphChange, relayObservation } from './agentGraphLive';
import { deliveryMetadata, scheduledRetry } from './agentDelivery';
import { hubInterlockEnabled, isHubHidden, isHubHiddenState } from './hubInterlock';
import { retirementSettled } from './superRetirementState';

const MAX_HISTORY = 200;

interface ChannelTool {
  id: string;
  name: string;
  input: unknown;
  result?: string;
  error?: boolean;
}

interface ChannelBlock {
  type: 'text' | 'tool' | 'user_inject' | 'bg_notice';
  text?: string;
  images?: ChannelMessage['images'];
  call?: ChannelTool;
  notice?: Record<string, unknown>;
}

export interface ChannelMessage {
  id: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
  images?: Array<{ data: string; mediaType: string; name?: string }>;
  thinking?: string;
  blocks?: ChannelBlock[];
  outcome?: string;
  errorKind?: string;
  // Carried so a client that joins mid-watch replays the same footnote, elapsed time and all,
  // instead of a bare "1 background task still running" with the count and clock guessed.
  bgTasksPending?: number;
  bgTasksSince?: number;
}

// Session-streaming events: browsing clients (those that navigated away to a different
// session via resumeSession) do not receive these. Control events (clear, modelChanged,
// log, etc.) are NOT in this set and reach all clients regardless of browsing state.
const SESSION_STREAM_EVENTS = new Set([
  'providerSelection', 'interaction', 'interaction_resolved',
  'thinking_start', 'thinking_chunk', 'text_chunk', 'tool_start', 'tool_end',
  'done', 'error', 'message', 'user_inject', 'token_update',
  // 'sessionId' belongs to the live turn: a browsing client is viewing a different
  // transcript, so it must not have its address bar rewritten to this one.
  // 'bgTasks' likewise counts this entry's tasks, not the ones of the session on screen.
  // 'bg_notice' opens a turn in this entry, so it travels with that turn's own events.
  'retry_status', 'retry_clean', 'contextUsage', 'sessionId', 'bgTasks', 'bg_notice',
]);

// One SessionEntry per running (or recently-ran) session within a workspace.
// Clients connect to the most recently active entry; newSession creates a fresh one.
interface SessionEntry {
  dispatchOwners?: number;
  waitingDispatch?: Set<() => void>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  clientlessSince?: number;
  readonly key: string;
  // Panel that owns this entry (extension clients pass a stable per-panel id). A
  // reconnecting panel rejoins its own entry instead of the channel default, so two
  // panels in one workspace stay isolated while a reload keeps its conversation.
  owners: Set<string>;
  state: SessionState;
  clients: Set<WebSocket>;
  browsingClients: Set<WebSocket>; // within this entry: clients viewing a different transcript
  history: ChannelMessage[];
  snapshot: { thinking: string; blocks: ChannelBlock[]; firstToolBlocks: Map<string, ChannelBlock> } | null;
  // Mirrors the webview reducer's own pendingNotice: a background task reports in before
  // the turn it starts exists, so the marker waits here for the thinking_start that opens
  // the snapshot. Without it a client joining mid-turn replays the answer with no cause.
  pendingNotice?: Record<string, unknown>;
  snapshotStartedAt: number | null;
  lastContextUsage: { sessionId?: string; frame: string } | null;
  lastActivityAt: number;
}

// Internal per-workspace-dir channel data.
interface ChannelData {
  daemonPort?: number;
  readonly dir: string;
  entries: Map<string, SessionEntry>;
  clientEntry: Map<WebSocket, SessionEntry>;
  clientPanelId: Map<WebSocket, string>;
  // Session a browsing client actually has on screen. Its entry keeps pointing at the
  // session being streamed (so the live turn's --resume arg stays correct), which makes
  // this the only record of what the user is looking at - and the only way a send from
  // that client can be routed to the session it belongs to instead of injected into
  // the turn it walked away from.
  clientViewing: Map<WebSocket, string>;
  // The last sessionId a given panel viewed, kept across full entry eviction or
  // disconnection while browsing away from a running entry.
  // A panel-owned entry is normally the ONLY reconnect target for that panel (addClient
  // rejoins by owner), so once it is evicted (idle-closed connection, or a manual
  // disconnect nobody clicked Reconnect on within the 30s grace window) a later
  // reconnect would otherwise create a brand-new entry with an empty sessionId - the
  // user's next message would silently start a fresh CLI conversation instead of
  // resuming, even though their old transcript is still sitting on screen (the webview
  // never clears it on disconnect). This is what reapIdleCliProcs already guarantees
  // one layer down (killing the process but keeping sessionId); here it has to survive
  // the whole entry going away, not just the process.
  ownerLastSession: Map<string, string>;
}

// Public interface used by session.ts and index.ts.
export interface Channel {
  /** Add a client: joins the most recently active entry and receives a history replay.
   *  Pass fresh=true to create an isolated new entry instead (used for browser clients).
   *  When sessionId names a session live in an entry right now, the client attaches to
   *  that entry (deep link) - overriding fresh; returns true only for such an attach.
   *  panelId binds the client to its own entry (see SessionEntry.owners): an unknown id
   *  creates one, a known id rejoins it. Returns true for such a rejoin as well, since
   *  like a deep-link attach it defers the replay to webviewReady. */
  addClient(ws: WebSocket, fresh?: boolean, sessionId?: string, panelId?: string): boolean;
  /** Remove a client on disconnect; handles per-entry cleanup without killing the proc. */
  removeClient(ws: WebSocket): void;
  /** Get the session state for this client's current entry. */
  getClientState(ws: WebSocket): SessionState;
  /** Create a fresh isolated session entry for this client; the old entry keeps running. */
  moveToNewSession(ws: WebSocket): SessionState;
  /** Mark a client as browsing (will not receive SESSION_STREAM_EVENTS) or live.
   *  When browsing, pass the session the client navigated to: the entry still points at
   *  the streaming one, so this is what makes the client's own view recoverable. */
  setBrowsing(ws: WebSocket, browsing: boolean, sessionId?: string): void;
  /** The session this client is browsing, if any. The entry's own sessionId still points
   *  at the streaming session, so this is the only record of what is on the client's
   *  screen - and therefore which transcript a tool-image request must be read from. */
  getViewingSessionId(ws: WebSocket): string | undefined;
  /** Move a browsing client into its own entry, bound to the session it is viewing, and
   *  return that entry's state. Undefined when the client is not browsing. Lets a send
   *  start a turn on the session that is on screen instead of being injected into the
   *  stdin of the turn still running in the entry the client left. */
  detachToBrowsedSession(ws: WebSocket): SessionState | undefined;
  /** Join another entry bound to this session, reusing its runtime even between turns.
   *  The caller can skip replay when it already has the displayed history.
   *  Undefined when no other entry owns the session, including when already joined. */
  attachToLiveSession(ws: WebSocket, sessionId: string, skipReplay?: boolean): SessionState | undefined;
  /** Replay the in-progress streaming snapshot to this client (from its current entry). */
  replaySnapshot(ws: WebSocket): void;
  /** Replay this client's entry (history + streaming snapshot). Returns false when the
   *  entry has nothing to replay, so the caller can fall back to loading from disk. */
  replayHistory(ws: WebSocket, stored?: ReplayMessage[], source?: HistoryPageSource, selectionRequestId?: string, sourceSessionId?: string): boolean;
}

const registry = new Map<string, ChannelData>();
const workspaceKey = (dir: string): string => process.platform === 'win32' ? dir.toLowerCase() : dir;

// Send a message to every connected client across ALL workspace channels. Used for
// global settings changes (model/effort/thinking), which live in the shared config:
// a per-channel broadcast left other workspaces' panels showing the old value.
export function broadcastToAllChannels(msg: string): void {
  const sent = new Set<WebSocket>();
  for (const cd of registry.values()) {
    for (const entry of cd.entries.values()) {
      for (const ws of entry.clients) {
        if (ws.readyState === 1 && !sent.has(ws)) {
          try { ws.send(msg); } catch { /* closing */ }
          sent.add(ws);
        }
      }
    }
  }
}

export function broadcastToWorkspace(workspaceDir: string, msg: string): void {
  const channel = registry.get(workspaceKey(workspaceDir));
  if (!channel) return;
  for (const entry of channel.entries.values()) {
    for (const ws of entry.clients) {
      if (ws.readyState === 1) {
        try { ws.send(msg); } catch { /* closing */ }
      }
    }
  }
}
// A session is "in progress" while its entry holds a live CLI process that has not
// reported the end of the turn. `currentProc` alone is not enough: a finished turn
// keeps its process alive so the next send can reuse it, and `!cliDone` alone is not
// enough either (a fresh entry starts with cliDone false and no process at all).
export interface ActiveSession {
  id: string;
  workspacePath: string;
  startedAt: number;
}

// Every session running anywhere in this server process, across all workspaces: a
// turn started in one panel shows as busy in every other panel's history list.
// Sessions the CLI has not yet named (sessionId arrives with its first event) are
// skipped - there is no history row to mark until then.
export function listActiveSessions(): ActiveSession[] {
  const out: ActiveSession[] = [];
  for (const cd of registry.values()) {
    for (const entry of cd.entries.values()) {
      const st = entry.state;
      if (st.sessionId && (st.runtime?.active || st.currentProc && !st.cliDone)) {
        out.push({ id: st.sessionId, workspacePath: cd.dir, startedAt: entry.snapshotStartedAt ?? entry.lastActivityAt });
      }
    }
  }
  return out;
}

export interface OwnedProc {
  /** Empty until the CLI names the session. */
  sessionId: string;
  /** The entry is mid-turn right now - same test listActiveSessions uses. */
  running: boolean;
  /** Last event from this session, the clock used by the idle CLI reaper. */
  lastActivityAt: number;
}

// Every CLI process this server currently holds, across all workspaces, mapped to the
// session it is serving and whether that session is mid-turn. On Windows these are the
// cmd.exe shells the CLI is spawned through (`shell: IS_WIN`), not the claude.exe
// itself - a caller matching them against a process listing has to accept a child of
// one of these too. The session comes from here rather than from the process's own
// --resume argument because a brand-new session has no such argument at all, and
// `running` can ONLY come from here: a process listing cannot tell a CLI waiting for
// input from one working, and the transcript's mtime cannot either (it is written at
// message boundaries, not continuously).
export function listOwnedProcs(): Map<number, OwnedProc> {
  const owned = new Map<number, OwnedProc>();
  for (const cd of registry.values()) {
    for (const entry of cd.entries.values()) {
      const st = entry.state;
      const pid = st.runtime?.pid ?? st.currentProc?.pid;
      if (pid) owned.set(pid, { sessionId: st.sessionId ?? '', running: !!(st.runtime?.active || st.currentProc && !st.cliDone), lastActivityAt: entry.lastActivityAt });
    }
  }
  return owned;
}

export interface ClientChannelInfo {
  workspacePath: string;
  /** Empty until the CLI names the session. */
  sessionId?: string;
  /** A different transcript this client navigated to (Session History browse). */
  viewingSessionId?: string;
  /** The entry this client sits in is mid-turn - same test listOwnedProcs uses. */
  running: boolean;
  /** Unix ms this entry last did anything - the same clock reapIdleClients reads. */
  lastActivityAt: number;
}

// Where one connection sits: which workspace channel and session entry it joined, what
// it has on screen if it navigated away, and whether that entry is working right now.
// The registry is keyed by workspace, so this is a scan over a handful of channels.
export function clientChannelInfo(ws: WebSocket): ClientChannelInfo | undefined {
  for (const cd of registry.values()) {
    const entry = cd.clientEntry.get(ws);
    if (!entry) continue;
    const st = entry.state;
    return {
      workspacePath: cd.dir,
      sessionId: st.sessionId || undefined,
      viewingSessionId: cd.clientViewing.get(ws),
      running: !!(st.runtime?.active || st.currentProc && !st.cliDone),
      lastActivityAt: entry.lastActivityAt,
    };
  }
  return undefined;
}

export interface ReapedProc {
  pid: number;
  sessionId: string;
  workspacePath: string;
  /** How long it had been idle when it was reaped, in ms. */
  idleMs: number;
}

// Terminates CLI processes THIS server is holding that have sat idle past `idleMs`.
// A finished turn deliberately keeps its process so the next send can reuse it, which
// costs ~250MB of resident memory per abandoned panel for as long as the server lives;
// this reclaims it. The session id is kept, so the next send simply respawns with
// `--resume` and the conversation continues - the only cost is a slower first turn.
//
// It never touches a process that is mid-turn (`!cliDone`), and that is not merely
// politeness: killing a CLI whose transcript ends on an unanswered user message makes
// the next `--resume` splice a synthetic "No response requested." assistant turn into
// the conversation, which the model then sees forever (see
// !notes/tasks/no-response-requested/notes.md). An idle process has already answered,
// so its transcript ends on an assistant record and no repair is triggered.
export function reapIdleCliProcs(idleMs: number, now: number = Date.now()): ReapedProc[] {
  const reaped: ReapedProc[] = [];
  if (!(idleMs > 0)) return reaped;

  for (const cd of registry.values()) {
    for (const entry of cd.entries.values()) {
      const st = entry.state;
      // No process to reclaim, or one that is still working.
      if (entry.dispatchOwners) continue;
      if (st.runtime && !st.currentProc) {
        const idle = now - entry.lastActivityAt;
        if (!st.runtime.active && idle >= idleMs) {
          const pid = st.runtime.pid ?? 0;
          const runtime = st.runtime;
          runtime.dispose();
          if (!runtime.ownedRetirement || runtime.reconnectNeeded) st.runtime = undefined;
          st.sendLog?.('info', `Reaped idle CLI (pid ${pid}, idle ${Math.round(idle / 1000)}s) - the next message starts a fresh one`);
          reaped.push({ pid, sessionId: st.sessionId ?? '', workspacePath: cd.dir, idleMs: idle });
        }
        continue;
      }
      if (!st.currentProc || !st.cliDone) continue;
      const idle = now - entry.lastActivityAt;
      if (idle < idleMs) continue;

      if (st.runtime?.ownedRetirement) {
        const pid = st.currentProc.pid ?? 0;
        const runtime = st.runtime;
        runtime.dispose();
        if (runtime.reconnectNeeded) st.runtime = undefined;
        reaped.push({ pid, sessionId: st.sessionId ?? '', workspacePath: cd.dir, idleMs: idle });
        continue;
      }

      const proc = st.currentProc;
      // Detach before kill, as everywhere else here: the close event lands a beat later
      // and must not mutate an entry that no longer owns this process.
      st.currentProc = undefined;
      st.currentProcKey = undefined;
      killProc(proc);
      st.sendLog?.('info', `Reaped idle CLI (pid ${proc.pid}, idle ${Math.round(idle / 1000)}s) - the next message starts a fresh one`);
      reaped.push({ pid: proc.pid ?? 0, sessionId: st.sessionId ?? '', workspacePath: cd.dir, idleMs: idle });
    }
  }
  return reaped;
}

// Close code for a connection this server closed on its own because it sat idle too
// long - distinct from CLOSE_CODE_DISCONNECTED (clients.ts, 4001), which is a deliberate
// "another panel logged you out" action. Both are terminal (the bridge must not silently
// reconnect a socket the server just closed on purpose), but only this one is meant to
// come back on its own once the panel is looked at again; a peer disconnect stays down
// until a manual click. Kept as its own code (not reused) so server logs and tests can
// tell the two reasons apart even though the client treats them similarly.
export const CLOSE_CODE_IDLE = 4002;

export interface ReapedClient {
  workspacePath: string;
  sessionId: string;
  clientsClosed: number;
  /** How long the entry had been idle when it was reaped, in ms. */
  idleMs: number;
}

// Closes every client of a session entry THIS server holds that has sat idle past
// `idleMs` - the same clock and the same "never touch a mid-turn entry" rule as
// reapIdleCliProcs above, one layer up: that one reclaims a finished process's memory,
// this one reclaims the connection (and, once the existing 30s grace timer runs out with
// no reconnect, the entry itself - history, snapshot, any lingering process).
//
// Hidden clients stay disconnected; visible clients recover automatically. Rejoining
// refreshes the idle clock so the next sweep does not immediately close them again.
// The ownerLastSession map (below, in scheduleEntryCleanup and addClient) keeps the conversation
// resumable even if the entry itself already evicted by then.
export function reapIdleClients(idleMs: number, now: number = Date.now()): ReapedClient[] {
  const reaped: ReapedClient[] = [];
  if (!(idleMs > 0)) return reaped;

  for (const cd of registry.values()) {
    for (const entry of cd.entries.values()) {
      // No clients to close - already on its way out via the ordinary grace timer.
      if (entry.clients.size === 0) continue;
      const st = entry.state;
      if ((st.runtime?.active || st.currentProc && !st.cliDone)) continue; // mid-turn, never touch
      const idle = now - entry.lastActivityAt;
      if (idle < idleMs) continue;

      let closed = 0;
      for (const ws of entry.clients) {
        if (ws.readyState !== 1) continue;
        try {
          ws.close(CLOSE_CODE_IDLE, 'Idle connection closed to save resources');
          closed++;
        } catch { /* already closing */ }
      }
      if (closed > 0) {
        st.sendLog?.('info', `Closed ${closed} idle connection(s) (idle ${Math.round(idle / 1000)}s)`);
        reaped.push({ workspacePath: cd.dir, sessionId: st.sessionId ?? '', clientsClosed: closed, idleMs: idle });
      }
    }
  }
  return reaped;
}

// Broadcast types that can flip a session between running and idle.
const ACTIVITY_EVENTS = new Set(['thinking_start', 'done', 'error', 'sessionId', 'clear']);

let activeNotifyTimer: ReturnType<typeof setTimeout> | null = null;
let lastActivePayload = '';

// Push the running set to every client. Deferred onto a timer so it reads the state
// flags after the handler that triggered it has finished mutating them, coalescing
// the burst of events at a turn boundary into one message; a set that did not
// actually change sends nothing.
export function notifyActiveSessions(): void {
  if (activeNotifyTimer) return;
  activeNotifyTimer = setTimeout(() => {
    activeNotifyTimer = null;
    const active = listActiveSessions();
    const sessions = hubInterlockEnabled() ? active.filter(session => !isHubHidden(session.id)) : active;
    const payload = JSON.stringify({ type: 'activeSessions', sessions });
    if (payload === lastActivePayload) return;
    lastActivePayload = payload;
    broadcastToAllChannels(payload);
  }, 0);
  if (typeof (activeNotifyTimer as unknown as { unref?(): void }).unref === 'function') {
    (activeNotifyTimer as unknown as { unref(): void }).unref();
  }
}

let _entrySeq = 0;
let _msgSeq = 0;
function nextEntryKey(): string { return `e${++_entrySeq}`; }
function nextMsgId(): string { return `ch-${++_msgSeq}-${Date.now()}`; }

// Mirror the webview reducer's state transitions to maintain history and the streaming
// snapshot so that late-joining clients (or clients returning from browsing) can replay.
function applyMsg(entry: SessionEntry, p: Record<string, unknown>): void {
  switch (p.type as string) {
    case 'message': {
      const m = p.message as ChannelMessage | undefined;
      if (m) {
        if (m.role === 'user') entry.pendingNotice = undefined;
        entry.history.push(m);
        if (entry.history.length > MAX_HISTORY) entry.history = entry.history.slice(-MAX_HISTORY);
      }
      break;
    }
    case 'thinking_start':
      entry.snapshot = {
        thinking: '',
        blocks: entry.pendingNotice ? [{ type: 'bg_notice', notice: entry.pendingNotice }] : [],
        firstToolBlocks: new Map(),
      };
      entry.pendingNotice = undefined;
      entry.snapshotStartedAt = Date.now();
      break;
    case 'bg_notice': {
      const notice = p.notice as Record<string, unknown> | undefined;
      if (!notice) break;
      if (entry.snapshot) entry.snapshot.blocks.push({ type: 'bg_notice', notice });
      else entry.pendingNotice = notice;
      break;
    }
    case 'thinking_chunk':
      if (entry.snapshot) entry.snapshot.thinking += String(p.text ?? '');
      break;
    case 'text_chunk':
      if (entry.snapshot) {
        const last = entry.snapshot.blocks[entry.snapshot.blocks.length - 1];
        if (last?.type === 'text') (last as { type: 'text'; text: string }).text += String(p.text ?? '');
        else entry.snapshot.blocks.push({ type: 'text', text: String(p.text ?? '') });
      }
      break;
    case 'tool_start': {
      if (!entry.snapshot) break;
      const call = p.call as ChannelTool | undefined;
      const block: ChannelBlock = { type: 'tool', call };
      entry.snapshot.blocks.push(block);
      // The old scan always updated the first start, even after its result was set.
      if (call?.id && !entry.snapshot.firstToolBlocks.has(call.id)) entry.snapshot.firstToolBlocks.set(call.id, block);
      break;
    }
    case 'tool_end': {
      if (!entry.snapshot) break;
      const callId = (p.call as ChannelTool | undefined)?.id;
      const b = callId ? entry.snapshot.firstToolBlocks.get(callId) : undefined;
      if (b) b.call = p.call as ChannelTool;
      break;
    }
    case 'user_inject':
      if (entry.snapshot) entry.snapshot.blocks.push({ type: 'user_inject', text: String(p.text ?? ''), images: p.images as ChannelMessage['images'] });
      break;
    case 'retry_status': {
      if (!entry.snapshot || (typeof p.autoRetry !== 'number' && p.errorRetry !== true) || p.timedOut === true) break;
      const blocks = [...entry.snapshot.blocks];
      const content = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('');
      if (p.errorRetry !== true || blocks.length > 0 || entry.snapshot.thinking) entry.history.push({
        id: nextMsgId(), role: 'assistant', content,
        thinking: entry.snapshot.thinking || undefined,
        blocks: blocks.length > 0 ? blocks : undefined, outcome: 'retried',
      });
      if (entry.history.length > MAX_HISTORY) entry.history = entry.history.slice(-MAX_HISTORY);
      entry.snapshot = { thinking: '', blocks: [], firstToolBlocks: new Map() };
      entry.snapshotStartedAt = Date.now();
      break;
    }
    case 'done': {
      for (let i = 0; i < entry.history.length; i++) {
        if (entry.history[i].outcome === 'background_waiting') {
          entry.history[i] = { ...entry.history[i], outcome: 'background_done' };
        }
      }
      if (entry.snapshot) {
        const blocks = [...entry.snapshot.blocks];
        const content = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('');
        const hasBg = typeof p.pendingBackgroundTasks === 'number' && (p.pendingBackgroundTasks as number) > 0;
        const wasUnwrittenStop = p.unwritten === true && p.interrupted === true;
        entry.history.push({
          id: nextMsgId(), role: 'assistant', content,
          thinking: entry.snapshot.thinking || undefined,
          blocks: blocks.length > 0 ? blocks : undefined,
          outcome: hasBg ? 'background_waiting' : wasUnwrittenStop ? 'stopped' : 'success',
          bgTasksPending: hasBg ? p.pendingBackgroundTasks as number : undefined,
          bgTasksSince: hasBg ? p.backgroundTasksSince as number | undefined : undefined,
        });
        if (entry.history.length > MAX_HISTORY) entry.history = entry.history.slice(-MAX_HISTORY);
        entry.snapshot = null;
        entry.snapshotStartedAt = null;
      }
      break;
    }
    case 'error':
      entry.snapshot = null;
      entry.snapshotStartedAt = null;
      entry.history.push({
        id: nextMsgId(), role: 'error',
        content: String(p.text ?? ''),
        errorKind: p.errorKind as string | undefined,
      });
      if (entry.history.length > MAX_HISTORY) entry.history = entry.history.slice(-MAX_HISTORY);
      break;
    case 'clear':
      entry.history = [];
      entry.snapshot = null;
      entry.snapshotStartedAt = null;
      entry.browsingClients.clear(); // fresh state: all clients re-enter live mode
      break;
    case 'retry_clean': {
      let i = entry.history.length - 1;
      while (i >= 0) {
        const m = entry.history[i];
        if (m.role === 'error') { entry.history.splice(i, 1); i--; }
        else if (m.role === 'assistant' && m.outcome === 'error') {
          entry.history[i] = { ...m, outcome: 'retried' }; break;
        } else break;
      }
      break;
    }
  }
  entry.lastActivityAt = Date.now();
}

function createBroadcastForEntry(entry: SessionEntry): (msg: string) => void {
  return function broadcast(msg: string): void {
    if (entry.state.stagedBroadcast) { entry.state.stagedBroadcast.push(msg); return; }
    let parsed: Record<string, unknown> | undefined;
    let publicEvent: Record<string, unknown> | undefined;
    try { parsed = JSON.parse(msg) as Record<string, unknown>; } catch {}
    if (parsed) {
      parsed = deliveryMetadata(entry.state, parsed); msg = JSON.stringify(parsed);
      const call = parsed.call;
      if ((parsed.type === 'tool_start' || parsed.type === 'tool_end') && call && typeof call === 'object' &&
          isCommandTool(call) && isManagedCodexSession(entry.state.sessionId)) publicEvent = { ...parsed, call: summarizeCommandTool(call) };
      if (parsed.type === 'interaction') {
        const summary = projectApproval(undefined, entry.state);
        if (summary?.protectedApproval) publicEvent = { ...parsed, request: summary };
      }
      const observation = entry.state.runtime?.privateRelayObservation ? relayObservation(publicEvent ?? parsed) : publicEvent ?? parsed;
      sessionJournal.observe(entry.state, entry.state.sessionId, observation, entry.state.agentToken);
      noteRequestEvent(entry.state, parsed);
      applyMsg(entry, parsed);
      observeAgentGraph(entry.state, observation);
      notifyPush(entry.state, observation);
    }
    if (parsed?.type === 'contextUsage') entry.lastContextUsage = { sessionId: entry.state.sessionId, frame: msg };
    if (parsed?.type === 'clear') entry.lastContextUsage = null;
    if (parsed && ACTIVITY_EVENTS.has(parsed.type as string)) notifyActiveSessions();
    const gated = parsed ? SESSION_STREAM_EVENTS.has(parsed.type as string) : false;
    for (const ws of entry.clients) {
      if (ws.readyState === 1 && (!gated || !entry.browsingClients.has(ws))) {
        try {
          ws.send(publicEvent && !hasApprovalHost(ws) ? JSON.stringify(publicEvent) : msg);
        } catch { /* closing */ }
      }
    }
  };
}

function createEntry(cd: ChannelData): SessionEntry {
  const now = Date.now();
  const entry: SessionEntry = {
    key: nextEntryKey(),
    owners: new Set(),
    state: createSessionState(cd.dir),
    clients: new Set(),
    browsingClients: new Set(),
    history: [],
    snapshot: null,
    snapshotStartedAt: null,
    lastContextUsage: null,
    lastActivityAt: now,
    clientlessSince: now,
  };
  entry.state.broadcast = createBroadcastForEntry(entry);
  entry.state.daemonPort = cd.daemonPort;
  cd.entries.set(entry.key, entry);
  return entry;
}

function hasActiveTurn(entry: SessionEntry): boolean {
  return !!(entry.state.runtime?.active || entry.state.currentProc && !entry.state.cliDone);
}

function entryHasWork(entry: SessionEntry, keepBackgroundTasks = true): boolean {
  const { state } = entry;
  return hasActiveTurn(entry) || !!state.interaction || (keepBackgroundTasks && state.pendingBgTasks.size > 0) || scheduledRetry(state);
}

function replaySnapshotToClient(entry: SessionEntry, ws: WebSocket, blocks = entry.snapshot?.blocks, thinking = entry.snapshot?.thinking): void {
  if (!entry.snapshot || !hasActiveTurn(entry)) return;
  try { ws.send(JSON.stringify(deliveryMetadata(entry.state, { type: 'thinking_start', reused: true, startedAt: entry.snapshotStartedAt ?? undefined }))); } catch { return; }
  if (thinking) { try { ws.send(JSON.stringify({ type: 'thinking_chunk', text: thinking })); } catch { return; } }
  const hideCommandDetails = !hasApprovalHost(ws) && isManagedCodexSession(entry.state.sessionId);
  for (const block of blocks ?? []) {
    try {
      if (block.type === 'text') {
        ws.send(JSON.stringify({ type: 'text_chunk', text: block.text ?? '' }));
      } else if (block.type === 'tool') {
        const call = hideCommandDetails && block.call && isCommandTool(block.call) ? summarizeCommandTool(block.call) : block.call;
        ws.send(JSON.stringify({ type: 'tool_start', call }));
        if (block.call?.result !== undefined || block.call?.error) {
          ws.send(JSON.stringify({ type: 'tool_end', call }));
        }
      } else if (block.type === 'user_inject') {
        ws.send(JSON.stringify({ type: 'user_inject', text: block.text ?? '', images: block.images }));
      }
    } catch { return; }
  }
  if (entry.state.sessionId && entry.lastContextUsage?.sessionId === entry.state.sessionId) {
    try { ws.send(entry.lastContextUsage.frame); } catch { /* closing */ }
  }
}

function displaySnapshotBlock(block: ChannelBlock, index: number, turnId: string, thinking: string): ChannelMessage {
  return displaySegments<ChannelMessage>([{
    id: `live-${turnId}:block:${index}`,
    role: 'assistant', content: block.type === 'text' ? block.text ?? '' : '', blocks: [block],
    ...(index === 0 && thinking ? { thinking } : {}),
  }])[0];
}

// Pin the offered range. Completions still update each block in place, but
// segmentation and its message IDs use the tool result as it was at join.
function earlierSnapshotPage(earlierBlocks: ChannelBlock[], turnId: string, thinking: string) {
  const calls = earlierBlocks.map(block => block.call);
  return {
    length: earlierBlocks.length,
    read(index: number): ChannelMessage {
      const block = earlierBlocks[index];
      const call = calls[index];
      const message = displaySnapshotBlock(call === block.call ? block : { ...block, call }, index, turnId, thinking);
      message.blocks![0] = block;
      return message;
    },
  };
}

function snapshotPage(entry: SessionEntry) {
  if (!entry.snapshot || !hasActiveTurn(entry)) return;
  const { blocks, thinking } = entry.snapshot;
  const turnId = entry.state.runtime?.activeTurnId ?? entry.key;
  const before = latestIndexedPageBefore(blocks.length, index => displaySnapshotBlock(blocks[index], index, turnId, thinking));
  return { earlier: before ? earlierSnapshotPage(blocks.slice(0, before), turnId, thinking) : undefined, blocks: blocks.slice(before) };
}

// Live text and its replay from disk can differ only in whitespace (separators between
// provider message items); a byte-exact comparison then appended the whole turn twice.
function sameText(a: string | undefined, b: string | undefined): boolean {
  const norm = (value: string | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}

function mergeHistory(stored: ReplayMessage[], recent: ChannelMessage[], activeTurnId?: string, pagedActiveTurn = false, previousTurns: ReplayMessage[] = []): Array<ReplayMessage | ChannelMessage> {
  if (pagedActiveTurn) {
    let currentUser = recent.length - 1;
    while (currentUser > 0 && recent[currentUser].role !== 'user') currentUser--;
    return [...previousTurns, ...recent.slice(Math.max(0, currentUser))];
  }
  let savedMessages = stored;
  if (activeTurnId) {
    const currentUser = [...recent].reverse().find(message => message.role === 'user');
    let userIndex = -1;
    if (currentUser) for (let i = stored.length - 1; i >= 0; i--) {
      if (stored[i].role === 'user' && stored[i].content === currentUser.content) { userIndex = i; break; }
    }
    const last = stored[stored.length - 1];
    const replyPrefix = `reply-${activeTurnId}-`;
    if (userIndex >= 0 && last?.role === 'assistant' && last.id.startsWith(replyPrefix)
      && /^\d+(?::page-.+)?$/.test(last.id.slice(replyPrefix.length))) {
      savedMessages = stored.slice(0, userIndex + 1);
    } else if (last?.role === 'assistant' && last.id.startsWith(replyPrefix) && last.id.includes(':page-')) {
      savedMessages = stored.filter(message => message.role !== 'assistant' || !message.id.startsWith(replyPrefix));
    }
  }
  let overlap = Math.min(savedMessages.length, recent.length);
  while (overlap > 0 && !recent.slice(0, overlap).every((message, index) => {
    const saved = savedMessages[savedMessages.length - overlap + index];
    return saved.role === message.role && sameText(saved.content, message.content);
  })) overlap--;
  if (!overlap && recent.some(message => message.role === 'error')) {
    const native = recent.filter(message => message.role !== 'error');
    let count = Math.min(savedMessages.length, native.length);
    while (count > 0 && !native.slice(0, count).every((message, index) => {
      const saved = savedMessages[savedMessages.length - count + index];
      return saved.role === message.role && sameText(saved.content, message.content);
    })) count--;
    if (count) {
      const merged: Array<ReplayMessage | ChannelMessage> = savedMessages.slice(0, savedMessages.length - count);
      let index = savedMessages.length - count, consumed = 0, end = 0;
      while (end < recent.length && consumed < count) {
        const message = recent[end++];
        if (message.role === 'error') merged.push(message);
        else { merged.push(savedMessages[index++]); consumed++; }
      }
      return [...merged, ...recent.slice(end)];
    }
  }
  return [...savedMessages, ...recent.slice(overlap)];
}

function replayToClient(entry: SessionEntry, ws: WebSocket, stored?: ReplayMessage[], source?: HistoryPageSource, selectionRequestId?: string): void {
  const replaying = !!entry.snapshot && hasActiveTurn(entry);
  if (replaying) { try { ws.send(JSON.stringify({ type: 'replay_start', ...(selectionRequestId === undefined ? {} : { selectionRequestId }) })); } catch { return; } }
  try { ws.send(JSON.stringify({ type: 'providerSelection', ...entry.state.selection })); } catch { return; }
  if (entry.snapshot && hasActiveTurn(entry) && source?.cursor !== undefined && source.turnId && (source.cursorTurnId ?? source.turnId) === entry.state.runtime?.activeTurnId) {
    source = { ...source, cursor: source.previousTurnCursor };
  }
  const activeTurnId = entry.snapshot ? entry.state.runtime?.activeTurnId : undefined;
  const pagedActiveTurn = !!activeTurnId && source?.turnId === activeTurnId;
  const merged = stored ? mergeHistory(stored, entry.history, activeTurnId, pagedActiveTurn, source?.previousTurnMessages) : undefined;
  const snapshot = snapshotPage(entry);
  const trimmed = !!snapshot?.earlier;
  const page = trimmed ? { messages: [], before: 0 } : merged ? latestPage(merged) : undefined;
  const cached = pagedActiveTurn ? source?.previousTurnMessages ?? [] : stored ?? [];
  const history = trimmed ? merged ?? entry.history : cached;
  const remembered = rememberSessionReplay(ws, entry.state.sessionId, history, source, snapshot?.earlier);
  const before = replayPageBefore(ws, trimmed ? remembered : stored && page ? Math.min(page.before, remembered) : 0);
  const messages = projectApprovalHistory(ws, entry.state.sessionId, page?.messages ?? entry.history);
  try { ws.send(JSON.stringify({ type: 'sessionLoaded', id: entry.state.sessionId, messages, before, hasMore: before > 0, ...(selectionRequestId === undefined ? {} : { selectionRequestId }) })); } catch { return; }
  replaySnapshotToClient(entry, ws, snapshot?.blocks, trimmed ? '' : entry.snapshot?.thinking);
  if (entry.snapshot && hasActiveTurn(entry)) {
    const outputTokens = entry.state.completedOutputTokens + Math.ceil(entry.state.liveOutputChars / 4);
    try { ws.send(JSON.stringify({ type: 'token_update', inputTokens: entry.state.liveInputTokens, outputTokens })); } catch { /* closing */ }
  }
  if (entry.state.interaction) ws.send(JSON.stringify({ type: 'interaction', request: projectApproval(ws, entry.state) }));
  if (replaying) ws.send(JSON.stringify({ type: 'replay_end', ...(selectionRequestId === undefined ? {} : { selectionRequestId }) }));
}

// Pick the most recently active entry, or create a new one if none exist. A client that named
// no session never lands on one the Hub has not committed.
function defaultEntry(cd: ChannelData): SessionEntry {
  if (cd.entries.size === 0) return createEntry(cd);
  let best: SessionEntry | undefined;
  for (const entry of cd.entries.values()) {
    if (hubInterlockEnabled() && isHubHiddenState(entry.state)) continue;
    if (!best || entry.lastActivityAt > best.lastActivityAt) best = entry;
  }
  return best ?? createEntry(cd);
}

// Move a client from its previous entry (if any) to a new target entry.
// Replays history to the client if the target entry already has state, unless
// skipReplay is true (used for deep-link live-attaches: webviewReady does the replay
// after React has mounted, so anything sent here would be dispatched before the App
// registers its message listener and would be lost).
function joinEntry(cd: ChannelData, ws: WebSocket, target: SessionEntry, skipReplay = false): void {
  const prev = cd.clientEntry.get(ws);
  const panelId = cd.clientPanelId.get(ws);
  if (panelId) {
    for (const entry of cd.entries.values()) entry.owners.delete(panelId);
    target.owners.add(panelId);
  }
  if (prev && prev !== target) {
    prev.clients.delete(ws);
    prev.browsingClients.delete(ws);
    if (prev.clients.size === 0) scheduleEntryCleanup(cd, prev);
  }
  const needsReplay = !skipReplay && (target.clients.size > 0 || target.history.length > 0 || target.snapshot !== null);
  clearTimeout(target.cleanupTimer);
  target.cleanupTimer = undefined;
  target.clientlessSince = undefined;
  target.clients.add(ws);
  target.lastActivityAt = Date.now();
  cd.clientEntry.set(ws, target);
  if (needsReplay) replayToClient(target, ws);
}

function hasActiveDispatch(entry: SessionEntry): boolean {
  return (entry.dispatchOwners ?? 0) > (entry.waitingDispatch?.size ?? 0);
}

function pauseEntryTimers(entry: SessionEntry): void {
  if (!scheduledRetry(entry.state)) entry.state.errorRetry?.cancel(true);
  if (entry.state.watchdog?.state) {
    entry.state.watchdog.state.active = false;
    clearInterval(entry.state.watchdog.interval);
  }
  entry.state.resetStaleTimer?.();
}

function backgroundTimeLeft(clientlessSince: number): number {
  const cap = Number(process.env.ARGUS_BG_KEEPALIVE_MS) || 4 * 60 * 60 * 1000;
  return cap - (Date.now() - clientlessSince);
}

// Give a headless entry time to reconnect and let work already in progress finish.
function scheduleEntryCleanup(cd: ChannelData, entry: SessionEntry, recheck?: { graceLeft?: number }): void {
  const clientlessSince = entry.clientlessSince ??= Date.now();
  if (hasActiveDispatch(entry)) return;
  if (!entry.dispatchOwners) pauseEntryTimers(entry);
  if (entry.cleanupTimer) return;
  const grace = recheck?.graceLeft ?? (Number(process.env.ARGUS_ENTRY_GRACE_MS) || 30_000);
  const graceDeadline = Date.now() + grace;
  const timeLeft = backgroundTimeLeft(clientlessSince);
  let delay = grace;
  if (timeLeft > 0 && entryHasWork(entry)) delay = Math.min(grace, timeLeft);
  else if (!recheck && timeLeft <= 0 && entry.state.pendingBgTasks.size && !entryHasWork(entry, false)) delay = 0;
  entry.cleanupTimer = setTimeout(() => {
    entry.cleanupTimer = undefined;
    if (registry.get(workspaceKey(cd.dir)) !== cd) return;
    if (entry.clients.size === 0 && !hasActiveDispatch(entry)) {
      // Remember what this panel was last on before the entry (and its sessionId)
      // disappears, so a reconnect long after the grace window still resumes instead of
      // silently starting a blank conversation. Synced rather than only-set-if-present:
      // an entry with no sessionId (e.g. "New chat" clicked, then abandoned before
      // anything was sent) must clear a stale mapping too, or a much-later reconnect
      // would resurrect a conversation the user explicitly moved on from.
      for (const owner of entry.owners) {
        if (entry.state.sessionId) cd.ownerLastSession.set(owner, entry.state.sessionId);
        else cd.ownerLastSession.delete(owner);
      }
      const remaining = backgroundTimeLeft(clientlessSince);
      if (entryHasWork(entry, remaining > 0)) {
        scheduleEntryCleanup(cd, entry, {});
        return;
      }
      const graceLeft = graceDeadline - Date.now();
      if (delay < grace && graceLeft > 0 && !entry.state.pendingBgTasks.size) {
        scheduleEntryCleanup(cd, entry, { graceLeft });
        return;
      }
      const waiting = [...entry.waitingDispatch ?? []];
      for (const settle of waiting) {
        if (entry.clients.size || hasActiveDispatch(entry) || entryHasWork(entry, remaining > 0)) break;
        settle();
      }
      if (entry.clients.size || hasActiveDispatch(entry)) return;
      if (entry.dispatchOwners) { scheduleEntryCleanup(cd, entry, {}); return; }
      if (waiting.length) pauseEntryTimers(entry);
      if (entryHasWork(entry, remaining > 0)) { scheduleEntryCleanup(cd, entry, {}); return; }
      if (entry.state.runtime?.ownedRetirement) {
        const runtime = entry.state.runtime;
        if (remaining <= 0 && entry.state.selection.providerId === 'claude' && entry.state.pendingBgTasks.size) {
          if (!retirementSettled(entry.state, true)) { scheduleEntryCleanup(cd, entry, {}); return; }
          // Expiring abandoned tasks lets the supervisor retire through its usual ownership checks.
          entry.state.pendingBgTasks.clear();
        }
        runtime.dispose();
        if (!runtime.reconnectNeeded) { scheduleEntryCleanup(cd, entry, {}); return; }
      }
      cd.entries.delete(entry.key);
      notifyAgentGraph();
      entry.state.runtime?.dispose(); entry.state.runtime = undefined;
      // Once evicted the entry is unreachable - no client can rejoin it - so its CLI
      // process would linger with nobody to receive its output. Reclaim it here, or
      // every abandoned session leaks a `claude` process for the life of the server.
      if (entry.state.currentProc) {
        killProc(entry.state.currentProc);
        entry.state.currentProc = undefined;
        entry.state.currentProcKey = undefined;
        // An evicted entry can be mid-turn, so its row must stop showing as running.
        notifyActiveSessions();
      }
      if (cd.entries.size === 0 && cd.ownerLastSession.size === 0) registry.delete(workspaceKey(cd.dir));
    }
  }, delay);
  entry.cleanupTimer.unref?.();
}

export function findAgentState(token: unknown): SessionState | undefined {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return;
  for (const cd of registry.values()) {
    for (const entry of cd.entries.values()) if (entry.state.agentToken === token) return entry.state;
  }
}

export function listAgentStates(): SessionState[] {
  return [...registry.values()].flatMap(channel => [...channel.entries.values()].map(entry => entry.state));
}

const dispatchListeners = new Set<() => void>();
export function onDispatchOwnership(listener: () => void) { dispatchListeners.add(listener); return () => dispatchListeners.delete(listener); }
export function hasDispatchOwnership() { return [...registry.values()].some(cd => [...cd.entries.values()].some(e => !!e.dispatchOwners)); }
export function acquireSessionEntry(workspace: string, id: string, port: number, settled?: () => void, expected?: SessionState) {
  if (expected && ![...(registry.get(workspaceKey(workspace))?.entries.values() ?? [])].some(e => e.state === expected && e.state.sessionId === id)) throw Error('graph_target_mismatch');
  getOrCreateChannel(workspace, port);
  const cd = registry.get(workspaceKey(workspace))!;
  const existing = [...cd.entries.values()].find(e => e.state.sessionId === id);
  const entry = existing ?? createEntry(cd);
  if (!entry.state.sessionId) entry.state.sessionId = id;
  entry.dispatchOwners = (entry.dispatchOwners ?? 0) + 1;
  for (const listener of dispatchListeners) listener();
  let released = false, generation = 0, waiting: (() => void) | undefined;
  let settleExpired: (() => void) | undefined;
  function stopWaiting() {
    generation++; waiting?.(); waiting = undefined;
    if (settleExpired) entry.waitingDispatch?.delete(settleExpired);
    settleExpired = undefined;
  }
  return { state: entry.state, created: !existing, retain: () => {
    if (released) return false;
    stopWaiting(); return true;
  }, release: (force = false) => {
    if (released) return true;
    if (force) { finish(); return true; }
    if (entryHasWork(entry)) {
      if (!waiting) {
        const current = generation;
        waiting = onAgentGraphChange(() => { if (current === generation && !entryHasWork(entry)) finish(); });
        settleExpired = () => { if (current === generation) finish(false); };
        (entry.waitingDispatch ??= new Set()).add(settleExpired);
        if (!entry.clients.size) scheduleEntryCleanup(cd, entry);
      }
      return false;
    }
    finish(); return true;
  } };
  function finish(schedule = true) {
    if (released) return; released = true; stopWaiting(); entry.dispatchOwners!--; settled?.();
    if (schedule && !entry.clients.size) scheduleEntryCleanup(cd, entry);
    for (const listener of dispatchListeners) listener();
  }
}

export function getOrCreateChannel(dir: string, daemonPort?: number): Channel {
  const key = workspaceKey(dir);
  let cd = registry.get(key);
  if (!cd) {
    cd = { dir, entries: new Map(), clientEntry: new Map(), clientPanelId: new Map(), clientViewing: new Map(), ownerLastSession: new Map() };
    registry.set(key, cd);
  }
  const _cd = cd;
  if (daemonPort !== undefined) {
    cd.daemonPort = daemonPort;
    for (const entry of cd.entries.values()) entry.state.daemonPort = daemonPort;
  }

  return {
    addClient(ws, fresh, sessionId, panelId) {
      if (panelId) _cd.clientPanelId.set(ws, panelId);
      if (sessionId) {
        for (const entry of _cd.entries.values()) {
          if (entry.state.sessionId === sessionId) {
            // Deep-link live-attach: skip the replay here. webviewReady sends it
            // after React mounts so the App's message listener is already registered.
            joinEntry(_cd, ws, entry, /* skipReplay */ true);
            return true;
          }
        }
      }
      if (panelId) {
        for (const entry of _cd.entries.values()) {
          if (entry.owners.has(panelId)) {
            // A conversation the Hub has not committed is not rejoined, even by its own panel:
            // the panel starts a fresh entry, and selects the conversation once it is committed.
            if (hubInterlockEnabled() && isHubHiddenState(entry.state)) continue;
            if (sessionId && entry.state.sessionId !== sessionId) {
              // An explicit deep link takes precedence over this panel's last session.
              entry.owners.delete(panelId);
              break;
            }
            // Reconnect of a known panel (reload, daemon restart): rejoin its own entry.
            // Replay is deferred to webviewReady - the socket opens while the React
            // bundle is still evaluating, so an immediate replay would be dispatched
            // before App registers its message listener and would be lost.
            joinEntry(_cd, ws, entry, /* skipReplay */ true);
            return true;
          }
        }
        // First connect of this panel, or a reconnect that arrived after its old entry
        // was already evicted (idle-closed, or a disconnect nobody clicked Reconnect on
        // within the grace window): either way there is no live entry to rejoin, so a
        // fresh one is created - but if this panel had a real session before, seed it
        // here rather than leaving it blank, so the next send still resumes with
        // --resume instead of silently starting over. No history to replay (a fresh
        // entry has none), which is fine: the client's own view of the old transcript
        // is still on screen from before the disconnect.
        const fresh = createEntry(_cd);
        let lastSession = sessionId ? undefined : _cd.ownerLastSession.get(panelId);
        if (lastSession && hubInterlockEnabled() && isHubHidden(lastSession)) lastSession = undefined;
        if (lastSession) { fresh.state.sessionId = lastSession; fresh.state.selection = selectionFor(lastSession, dir); }
        joinEntry(_cd, ws, fresh);
        return false;
      }
      joinEntry(_cd, ws, fresh || sessionId ? createEntry(_cd) : defaultEntry(_cd));
      return false;
    },
    removeClient(ws) {
      const entry = _cd.clientEntry.get(ws);
      const viewed = _cd.clientViewing.get(ws);
      const panelId = _cd.clientPanelId.get(ws);
      if (entry && panelId && viewed) {
        // The entry still belongs to the running session, but this panel was
        // showing another one. Rejoining the old owner would route its next send
        // into the wrong conversation after a reload.
        _cd.ownerLastSession.set(panelId, viewed);
        entry.owners.delete(panelId);
      }
      _cd.clientEntry.delete(ws);
      _cd.clientPanelId.delete(ws);
      _cd.clientViewing.delete(ws);
      if (!entry) return;
      entry.clients.delete(ws);
      entry.browsingClients.delete(ws);
      if (entry.clients.size === 0) scheduleEntryCleanup(_cd, entry);
    },
    getClientState(ws) {
      return (_cd.clientEntry.get(ws) ?? defaultEntry(_cd)).state;
    },
    moveToNewSession(ws) {
      // Hand the panel's ownership to the new entry, so a later reconnect rejoins the
      // new session rather than the abandoned one. The old entry keeps running for any
      // other clients, but is no longer any panel's reconnect target.
      const owner = _cd.clientPanelId.get(ws);
      if (owner) _cd.ownerLastSession.delete(owner);
      const newEntry = createEntry(_cd);
      joinEntry(_cd, ws, newEntry);
      _cd.clientViewing.delete(ws);
      return newEntry.state;
    },
    setBrowsing(ws, browsing, sessionId) {
      const entry = _cd.clientEntry.get(ws);
      if (!entry) return;
      if (browsing) {
        entry.browsingClients.add(ws);
        if (sessionId) _cd.clientViewing.set(ws, sessionId);
      } else {
        entry.browsingClients.delete(ws);
        _cd.clientViewing.delete(ws);
      }
    },
    getViewingSessionId(ws) {
      return _cd.clientViewing.get(ws);
    },
    detachToBrowsedSession(ws) {
      const viewing = _cd.clientViewing.get(ws);
      if (!viewing) return undefined;
      const existing = this.attachToLiveSession(ws, viewing, true);
      if (existing) return existing;
      // Ownership follows the client, exactly as in moveToNewSession: a later reconnect
      // must rejoin the session the user is actually in, not the one it walked away from.
      const entry = createEntry(_cd);
      // joinEntry drops the client from the old entry's browsingClients, and the new
      // entry is empty, so it replays nothing - the client already has this transcript
      // on screen from the sessionLoaded that put it into browsing mode.
      joinEntry(_cd, ws, entry);
      entry.state.sessionId = viewing;
      entry.state.selection = selectionFor(viewing, dir);
      _cd.clientViewing.delete(ws);
      return entry.state;
    },
    attachToLiveSession(ws, sessionId, skipReplay = false) {
      const current = _cd.clientEntry.get(ws);
      for (const entry of _cd.entries.values()) {
        // The caller handles replay when this client already belongs to the entry.
        if (entry === current) continue;
        const st = entry.state;
        if (st.sessionId === sessionId) {
          // An idle provider still owns its transcript writer until disposal.
          // joinEntry can replay this entry's history and any active snapshot.
          joinEntry(_cd, ws, entry, skipReplay);
          _cd.clientViewing.delete(ws);
          return st;
        }
      }
      return undefined;
    },
    replaySnapshot(ws) {
      const entry = _cd.clientEntry.get(ws);
      if (entry) {
        ws.send(JSON.stringify({ type: 'replay_start' }));
        replaySnapshotToClient(entry, ws);
        if (entry.state.interaction) ws.send(JSON.stringify({ type: 'interaction', request: projectApproval(ws, entry.state) }));
        ws.send(JSON.stringify({ type: 'replay_end' }));
      }
    },
    replayHistory(ws, stored, source, selectionRequestId, sourceSessionId) {
      const entry = _cd.clientEntry.get(ws);
      if (!entry || _cd.clientViewing.has(ws) || sourceSessionId !== undefined && entry.state.sessionId !== sourceSessionId) return false;
      // An entry can be bound to a session without ever having streamed it: opening a
      // finished session by deep link loads it from disk, leaving the entry's in-memory
      // history empty. Replaying that empty history would clear the client's view, so
      // report "nothing to replay" and let the caller read the transcript instead.
      if (entry.history.length === 0 && !(entry.snapshot && hasActiveTurn(entry)) && !stored?.length) return false;
      replayToClient(entry, ws, stored, source, selectionRequestId);
      return true;
    },
  };
}

// Exposed for tests to force-evict a channel without waiting for the grace period.
export function destroyChannel(dir: string): void {
  registry.delete(workspaceKey(dir));
  notifyAgentGraph();
}
