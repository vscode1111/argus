import React, { useState, useRef, useEffect, useMemo } from 'react';
import { postMessage, isVsCode } from '../vscode';
import { DIALOG_LAYOUT_RESET_EVENT, getDialogState, patchDialogState } from '../utils/dialogState';
import { SessionSummary, GlobalSessionSummary } from '../types';
import { Modal } from './shared/Modal';
import { RefreshButton } from './shared/RefreshButton';
import { useWebviewMessage } from '../hooks/useWebviewMessage';
import { relativeTime } from '../utils/time';
import { fmtLineCount } from '../utils/text';
import { copyTextToClipboard } from '../utils/clipboard';
import { ProviderIcon } from './shared/ProviderIcon';
import { SessionStatsModal } from './SessionStatsModal';
import shell from './shared/centeredModal.module.css';
import styles from './SessionHistoryModal.module.css';

interface Props {
  currentPath: string;
  // Override the "current" session id from App state. When the user browses a past
  // session while another is streaming, the server's currentId still points to the
  // live session; this prop carries the id of the session actually being viewed.
  currentId?: string;
  // Sessions with a turn running right now (any workspace, any panel). Held by App
  // from server pushes rather than cached with the rows, which would go stale the
  // moment a turn starts or finishes behind a closed modal.
  activeIds: Set<string>;
  onResumeWorkspaceSession: (workspacePath: string, sessionId: string, lines?: number) => void;
  onDeleteSession: (workspacePath: string, sessionId: string) => void;
  onClose: () => void;
}

type Tab = 'workspace' | 'all';

// Both lists are cached at module scope so reopening the modal paints the rows
// it showed last time instead of flashing "Loading...", which on the global tab
// means waiting for the server to re-read up to 200 transcripts. The cache is
// never authoritative: closing invalidates it, so every open re-requests the
// workspace list (and the global one on its first visit) and the reply
// overwrites the cache; the cached rows are only what fills the screen while
// that reply is in flight. Page-scoped, never written to storage.
let wsCache: { path: string; sessions: SessionSummary[]; currentId?: string } | null = null;
let allCache: { sessions: GlobalSessionSummary[]; currentId?: string } | null = null;

// A query is compared with session ids only from this length on: shorter fragments
// are ordinary words that would hit random hex ids and flood the results.
const MIN_ID_QUERY = 8;
// What a pasted session id looks like: `codex:<thread>`, `claude:<uuid>`, or bare.
const SESSION_ID_QUERY = /^(?:[a-z][\w-]*:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function matchesId(id: string, q: string): boolean {
  return q.length >= MIN_ID_QUERY && id.toLowerCase().includes(q);
}

function sortWorkingFirst<T extends SessionSummary>(sessions: T[], activeIds: Set<string>): T[] {
  return [...sessions].sort((a, b) =>
    Number(activeIds.has(b.id)) - Number(activeIds.has(a.id)) || b.updatedAt - a.updatedAt);
}

export function SessionHistoryModal({ currentPath, currentId: currentIdOverride, activeIds, onResumeWorkspaceSession, onDeleteSession, onClose }: Props) {
  // Remember the selected tab in-memory (reset on page refresh).
  const [tab, setTabState] = useState<Tab>(() => (getDialogState('sessionHistory')?.tab as Tab) || 'workspace');
  const setTab = (t: Tab) => { setTabState(t); patchDialogState('sessionHistory', { tab: t }); };
  useEffect(() => {
    const resetTab = () => setTabState('workspace');
    window.addEventListener(DIALOG_LAYOUT_RESET_EVENT, resetTab);
    return () => window.removeEventListener(DIALOG_LAYOUT_RESET_EVENT, resetTab);
  }, []);

  // Cached rows only stand in for the workspace they were listed for.
  const cached = wsCache?.path === currentPath ? wsCache : null;

  // This-workspace tab state (seeded from the cache; the mount fetch refreshes it)
  const [sessions, setSessions] = useState<SessionSummary[]>(() => cached?.sessions ?? []);
  const [currentId, setCurrentId] = useState<string | undefined>(() => cached?.currentId);
  const [loading, setLoading] = useState(() => !cached);
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  // With rows already on screen the mount fetch is a background revalidate, so it
  // spins the refresh icon instead of blanking the list.
  const [refreshing, setRefreshing] = useState(() => !!cached);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const workspaceLoaded = useRef(false);
  const [statsSession, setStatsSession] = useState<{ id: string; title: string } | null>(null);

  // All-workspaces tab state (global, lazy-loaded on first visit)
  const [allSessions, setAllSessions] = useState<GlobalSessionSummary[]>(() => allCache?.sessions ?? []);
  const [allCurrentId, setAllCurrentId] = useState<string | undefined>(() => allCache?.currentId);
  const [allLoading, setAllLoading] = useState(() => !allCache);
  const [allQuery, setAllQuery] = useState('');
  const [allRefreshing, setAllRefreshing] = useState(false);
  const allLoaded = useRef(false);
  // A session the server resolved by id because it is older than the loaded list.
  const [foundById, setFoundById] = useState<{ query: string; session: GlobalSessionSummary | null } | null>(null);

  useWebviewMessage(
    (e: MessageEvent) => {
      if (e.data?.type === 'sessionList') {
        const list: SessionSummary[] = Array.isArray(e.data.sessions) ? e.data.sessions : [];
        const cid = typeof e.data.currentId === 'string' ? e.data.currentId : undefined;
        setSessions(list);
        setCurrentId(cid);
        setLoading(false);
        setRefreshing(false);
        wsCache = { path: currentPath, sessions: list, currentId: cid };
      } else if (e.data?.type === 'sessionRenamed' && typeof e.data.id === 'string' && typeof e.data.title === 'string') {
        const update = <T extends SessionSummary>(sessions: T[]) => sessions.map(session => session.id === e.data.id ? { ...session, title: e.data.title } : session);
        setSessions(update);
        setAllSessions(update);
        if (wsCache?.path === currentPath) wsCache = { ...wsCache, sessions: update(wsCache.sessions) };
        if (allCache) allCache = { ...allCache, sessions: update(allCache.sessions) };
      } else if (e.data?.type === 'allSessionList') {
        const list: GlobalSessionSummary[] = Array.isArray(e.data.sessions) ? e.data.sessions : [];
        const cid = typeof e.data.currentId === 'string' ? e.data.currentId : undefined;
        setAllSessions(list);
        setAllCurrentId(cid);
        setAllLoading(false);
        setAllRefreshing(false);
        allCache = { sessions: list, currentId: cid };
      } else if (e.data?.type === 'sessionFound' && typeof e.data.query === 'string') {
        const session = e.data.session && typeof e.data.session.id === 'string' ? e.data.session as GlobalSessionSummary : null;
        setFoundById({ query: e.data.query.trim().toLowerCase(), session });
      }
    },
    () => { if (tab === 'workspace') loadWorkspaceOnce(); },
  );

  // Only refresh the visible tab; cached rows remain visible during revalidation.
  useEffect(() => {
    if (tab === 'all') loadAllOnce(); else loadWorkspaceOnce();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  function loadWorkspaceOnce() {
    if (workspaceLoaded.current) return;
    workspaceLoaded.current = true;
    if (cached) setRefreshing(true);
    postMessage({ type: 'listSessions' });
  }

  // Fetch the global list once per open. Cached rows stay on screen while the
  // reply is in flight, so the wait shows on the refresh icon, not as a blank list.
  function loadAllOnce() {
    if (allLoaded.current) return;
    allLoaded.current = true;
    if (allCache) setAllRefreshing(true);
    postMessage({ type: 'listAllSessions' });
  }

  // Keep the cached rows in step with a local edit, so a reopen doesn't briefly
  // show the old title or a row that was just deleted.
  function applySessions(next: SessionSummary[]) {
    setSessions(next);
    wsCache = { path: currentPath, sessions: next, currentId };
  }

  // Re-fetch the list from disk; the spinner stops when the sessionList reply lands.
  function refresh() {
    setRefreshing(true);
    postMessage({ type: 'listSessions' });
  }

  // Open the global "All workspaces" tab; load lazily on first visit.
  function openAll() {
    setTab('all');
    loadAllOnce();
  }

  function searchAll() {
    setAllQuery(query);
    openAll();
  }

  function refreshAll() {
    setAllRefreshing(true);
    postMessage({ type: 'listAllSessions' });
  }

  function resume(id: string, lines: number) {
    // Route through the same App handler as the "All workspaces" tab so the
    // loading spinner is shown; for a same-workspace id it just posts resumeSession.
    markCurrent(id);
    onResumeWorkspaceSession(currentPath, id, lines);
    onClose();
  }

  // Resume a global session: switch to its workspace first when it differs.
  function resumeGlobal(s: GlobalSessionSummary) {
    markCurrent(s.id);
    onResumeWorkspaceSession(s.workspacePath, s.id, s.lines);
    onClose();
  }

  // The resumed session becomes the current one, so move the cached highlight
  // with it; otherwise a reopen greens the previously-current row until the
  // fresh list lands.
  function markCurrent(id: string) {
    if (wsCache) wsCache = { ...wsCache, currentId: id };
    if (allCache) allCache = { ...allCache, currentId: id };
  }

  function remove(e: React.MouseEvent, id: string) {
    e.stopPropagation();
    onDeleteSession(currentPath, id);
    postMessage({ type: 'deleteSession', id });
    // Optimistic removal; the server also replies with a fresh sessionList.
    applySessions(sessions.filter(s => s.id !== id));
  }

  // Copy a deep link to this session (?session=<id>). The workspace is resolved
  // server-side from the id, so the link works on machines with different paths.
  // Browser-hosted pages only: a vscode-webview: origin would make a useless URL.
  function copyLink(e: React.MouseEvent, id: string) {
    e.stopPropagation();
    void copyTextToClipboard(`${location.origin}${location.pathname}?session=${id}`).then(copiedSuccessfully => {
      if (!copiedSuccessfully) return;
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1500);
    });
  }

  function startEdit(e: React.MouseEvent, s: SessionSummary) {
    e.stopPropagation();
    setEditingId(s.id);
    setEditValue(s.title);
  }

  function commitEdit(id: string) {
    const title = editValue.trim();
    if (title) {
      postMessage({ type: 'renameSession', id, title });
      // Optimistic update; the server also replies with a fresh sessionList.
      applySessions(sessions.map(s => (s.id === id ? { ...s, title } : s)));
    }
    setEditingId(null);
  }

  function cancelEdit() {
    setEditingId(null);
  }

  function updateTaskKey(id: string, taskKey: string | null) {
    const update = <T extends SessionSummary>(items: T[]) => items.map(item => item.id === id ? { ...item, taskKey } : item);
    setSessions(update);
    setAllSessions(update);
    if (wsCache?.path === currentPath) wsCache = { ...wsCache, sessions: update(wsCache.sessions) };
    if (allCache) allCache = { ...allCache, sessions: update(allCache.sessions) };
  }

  // Use the override from App (which reflects the actually-viewed session during
  // browsing) if present; fall back to the id reported by the server.
  const effectiveCurrentId = currentIdOverride ?? currentId;

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => sortWorkingFirst(q
    ? sessions.filter(s => s.title.toLowerCase().includes(q) || s.lastPrompt.toLowerCase().includes(q) || s.taskKey?.toLowerCase().includes(q) || matchesId(s.id, q))
    : sessions, activeIds), [sessions, q, activeIds]);

  const aq = allQuery.trim().toLowerCase();
  const filteredAll = useMemo(() => {
    const matched = aq
      ? allSessions.filter(s =>
          s.title.toLowerCase().includes(aq) ||
          s.lastPrompt.toLowerCase().includes(aq) ||
          s.taskKey?.toLowerCase().includes(aq) ||
          s.workspaceName.toLowerCase().includes(aq) ||
          s.workspacePath.toLowerCase().includes(aq) ||
          matchesId(s.id, aq))
      : allSessions;
    const found = foundById?.query === aq ? foundById.session : null;
    const merged = found && !matched.some(s => s.id === found.id) ? [...matched, found] : matched;
    return sortWorkingFirst(merged, activeIds);
  }, [allSessions, aq, activeIds, foundById]);

  // The global list holds only the most recent sessions, so a pasted id that is not
  // among them is resolved by the server. Only full ids go out, once per query, and
  // only once the list has loaded: an id pasted while the list reply is in flight
  // would otherwise look missing. The list arrives as a plain message event, a
  // lower-priority update than typing, so React can render the query before the list.
  const idLookupPending = tab === 'all' && !allLoading && SESSION_ID_QUERY.test(aq) && foundById?.query !== aq
    && !allSessions.some(s => matchesId(s.id, aq));
  useEffect(() => {
    if (idLookupPending) postMessage({ type: 'findSession', id: aq });
  }, [idLookupPending, aq]);

  return (
    <>
    <Modal
      title="Session History"
      ariaLabel="Session History"
      onClose={onClose}
      width={440}
      fullHeight
      persistKey="sessionHistory"
      // Escape closes the modal, except while inline-renaming (handled per-input).
      onEscape={() => { if (!editingId) onClose(); }}
      headerActions={tab === 'workspace'
        ? <RefreshButton spinning={refreshing} onClick={refresh} label="Refresh sessions" title="Refresh session list" />
        : <RefreshButton spinning={allRefreshing} onClick={refreshAll} label="Refresh all sessions" title="Refresh global session list" />}
    >
      <div className={shell.tabs} role="tablist">
        <button
          role="tab"
          aria-selected={tab === 'workspace'}
          className={[shell.tab, tab === 'workspace' ? shell.tabActive : ''].filter(Boolean).join(' ')}
          onClick={() => setTab('workspace')}
        >
          This workspace
        </button>
        <button
          role="tab"
          aria-selected={tab === 'all'}
          className={[shell.tab, tab === 'all' ? shell.tabActive : ''].filter(Boolean).join(' ')}
          onClick={openAll}
        >
          All workspaces
        </button>
      </div>

      {tab === 'workspace' ? (
        <>
          <div className={shell.searchRow}>
            <input
              className={shell.search}
              type="text"
              placeholder="Search sessions..."
              value={query}
              onChange={e => setQuery(e.target.value)}
              aria-label="Search sessions"
            />
          </div>

          <div className={shell.body}>
            {loading ? (
              <div className={shell.placeholder}>Loading...</div>
            ) : filtered.length === 0 ? (
              <div className={shell.placeholder}>
                <div>{sessions.length === 0 ? 'No sessions in this workspace.' : 'No matching sessions in this workspace.'}</div>
                <button type="button" className={styles.searchAll} onClick={searchAll}>Search all workspaces</button>
              </div>
            ) : (
              filtered.map(s => (
                <div
                  key={s.id}
                  data-session-id={s.id}
                  className={[styles.row, s.id === effectiveCurrentId ? shell.rowCurrent : '', editingId === s.id ? styles.rowEditing : ''].filter(Boolean).join(' ')}
                  onClick={() => editingId === s.id ? undefined : resume(s.id, s.lines)}
                  title={s.lastPrompt || s.title}
                >
                  <div className={styles.rowMain}>
                    {editingId === s.id ? (
                      <input
                        className={styles.renameInput}
                        type="text"
                        value={editValue}
                        autoFocus
                        onClick={e => e.stopPropagation()}
                        onChange={e => setEditValue(e.target.value)}
                        onBlur={() => commitEdit(s.id)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') { e.preventDefault(); commitEdit(s.id); }
                          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
                        }}
                        aria-label="Rename session"
                      />
                    ) : (
                      <span className={styles.rowTitle}>
                        <ProviderIcon providerId={s.id.startsWith('codex:') ? 'codex' : s.id.startsWith('antigravity:') ? 'antigravity' : 'claude'} label active={activeIds.has(s.id)} size={14} className={activeIds.has(s.id) ? styles.activeProviderIcon : undefined} />
                        {s.delegated && <span aria-label="Delegated session">🤖</span>}
                        <span className={styles.titleText}>{s.title}</span>
                        {s.taskKey && <span className={styles.taskKey}>{s.taskKey}</span>}
                      </span>
                    )}
                  </div>
                  {editingId !== s.id && (
                    <>
                      <span className={styles.rowCount}>{s.lines > 0 ? fmtLineCount(s.lines) : ''}</span>
                      <span className={styles.rowTime}>{relativeTime(s.updatedAt)}</span>
                      {!isVsCode && (
                        <button
                          className={styles.linkBtn}
                          onClick={e => copyLink(e, s.id)}
                          aria-label="Copy session link"
                          title="Copy session link"
                        >
                          {copiedId === s.id ? (
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                              <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                            </svg>
                          )}
                        </button>
                      )}
                      <button
                        className={styles.statsBtn}
                        onClick={e => { e.stopPropagation(); setStatsSession({ id: s.id, title: s.title }); }}
                        aria-label="Session statistics"
                        title="Session statistics"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M4 20V12m6 8V4m6 16v-9m4 9V7" />
                        </svg>
                      </button>
                      <button
                        className={styles.editBtn}
                        onClick={e => startEdit(e, s)}
                        aria-label="Rename session"
                        title="Rename session"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M12 20h9" />
                          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
                        </svg>
                      </button>
                      <button
                        className={styles.deleteBtn}
                        onClick={e => remove(e, s.id)}
                        aria-label="Delete session"
                        title="Delete session"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="3 6 5 6 21 6" />
                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                        </svg>
                      </button>
                    </>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      ) : (
        <>
          <div className={shell.searchRow}>
            <input
              className={shell.search}
              type="text"
              placeholder="Search all sessions..."
              value={allQuery}
              onChange={e => setAllQuery(e.target.value)}
              aria-label="Search all sessions"
            />
          </div>

          <div className={shell.body}>
            {allLoading ? (
              <div className={shell.placeholder}>Loading...</div>
            ) : filteredAll.length === 0 ? (
              <div className={shell.placeholder}>
                {idLookupPending ? 'Looking up session...' : allSessions.length === 0 && !aq ? 'No recent sessions.' : 'No matching sessions.'}
              </div>
            ) : (
              filteredAll.map(s => (
                <div
                  key={s.id}
                  data-session-id={s.id}
                  className={[styles.row, s.id === allCurrentId ? shell.rowCurrent : ''].filter(Boolean).join(' ')}
                  onClick={() => resumeGlobal(s)}
                  title={`${s.title}\n${s.workspacePath}`}
                >
                  <div className={styles.allRowMain}>
                    <span className={styles.rowTitle}>
                      <ProviderIcon providerId={s.id.startsWith('codex:') ? 'codex' : s.id.startsWith('antigravity:') ? 'antigravity' : 'claude'} label active={activeIds.has(s.id)} size={14} className={activeIds.has(s.id) ? styles.activeProviderIcon : undefined} />
                      {s.delegated && <span aria-label="Delegated session">🤖</span>}
                      <span className={styles.titleText}>{s.title}</span>
                      {s.taskKey && <span className={styles.taskKey}>{s.taskKey}</span>}
                    </span>
                    <span className={styles.rowSub}>{s.workspaceName}</span>
                  </div>
                  <span className={styles.rowCount}>{s.lines > 0 ? fmtLineCount(s.lines) : ''}</span>
                  <span className={styles.rowTimeStatic}>{relativeTime(s.updatedAt)}</span>
                  <button className={styles.allStatsBtn} onClick={e => { e.stopPropagation(); setStatsSession({ id: s.id, title: s.title }); }}
                    aria-label="Session statistics" title="Session statistics">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M4 20V12m6 8V4m6 16v-9m4 9V7" />
                    </svg>
                  </button>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </Modal>
    {statsSession && <SessionStatsModal sessionId={statsSession.id} title={statsSession.title}
      onTaskKeyChange={taskKey => updateTaskKey(statsSession.id, taskKey)} onClose={() => setStatsSession(null)} />}
    </>
  );
}
