import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { GraphNode, GraphView } from '../hooks/useAgentGraph';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useWebviewMessage } from '../hooks/useWebviewMessage';
import { postMessage } from '../vscode';
import { agentStatus, statusIcon } from '../utils/agentPresentation';
import styles from './AgentConnections.module.css';
import action from './shared/actionButton.module.css';
import { ProviderIcon } from './shared/ProviderIcon';
import { LastEventIcon, lastEventLabel } from './LastEventIcon';
import { TurnStats } from './TurnStats';
import { SessionTotals } from './SessionTotals';
function LinkedStatusIcon({ node }: { node: GraphNode }) {
  const label = agentStatus(node);
  return <span className={styles.status} role="img" aria-label={label} title={label}>
    {node.status === 'running' ? <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 2v12l10-6z" /></svg>
      : node.status === 'idle' ? <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 3h3v10H4zm5 0h3v10H9z" /></svg>
      : !node.status ? <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round">
        <path d="M5 5.5a3 3 0 1 1 4.8 2.4C8.6 8.8 8 9.3 8 10.5m0 2.5h.01" />
      </svg> : statusIcon(node)}
  </span>;
}
function PendingActionIcon({ node, waitingFor }: { node: GraphNode; waitingFor?: 'owner' | 'parent' }) {
  const icon = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const label = node.pendingInteraction?.kind === 'question' ? 'Answer a question' : 'Review an approval';
  const waitingForOwner = waitingFor === 'owner';
  const tooltip = waitingForOwner ? 'Waiting for you' : waitingFor === 'parent' ? 'Waiting for the parent' : label;
  useLayoutEffect(() => {
    const button = icon.current?.closest('button'); if (!button) return;
    const show = () => { const rect = icon.current?.getBoundingClientRect(); if (rect) setPosition({ left: Math.max(4, Math.min(rect.left, window.innerWidth - 180)), top: Math.max(4, rect.top - 30) }); };
    const hide = () => setPosition(null);
    const blur = () => { if (!button.matches(':hover')) hide(); }, leave = () => { if (document.activeElement !== button) hide(); };
    const reposition = () => { if (document.activeElement === button || button.matches(':hover')) show(); else hide(); };
    button.addEventListener('focus', show); button.addEventListener('blur', blur); button.addEventListener('mouseenter', show); button.addEventListener('mouseleave', leave);
    window.addEventListener('scroll', reposition, true); window.addEventListener('resize', reposition); if (document.activeElement === button) show();
    return () => { button.removeEventListener('focus', show); button.removeEventListener('blur', blur); button.removeEventListener('mouseenter', show); button.removeEventListener('mouseleave', leave); window.removeEventListener('scroll', reposition, true); window.removeEventListener('resize', reposition); };
  }, [node.pendingInteraction]);
  if (!node.pendingInteraction) return null;
  return <><span ref={icon} className={styles.pendingAction} role="img" aria-label={label}
    aria-description={waitingFor ? tooltip : undefined} title={tooltip} data-owner-waiting={waitingForOwner ? '' : undefined}>
    {waitingForOwner
      ? <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4">
        <circle cx="8" cy="5.25" r="2.3" /><path d="M3.6 12.7a4.4 4.4 0 0 1 8.8 0" strokeLinecap="round" />
      </svg>
      : <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" /><path d="M8 4v5m0 2v1" stroke="currentColor" strokeWidth="1.5" /></svg>}
  </span>{position && createPortal(<span className={styles.pendingTooltip} role="tooltip" style={position}>{tooltip}</span>, document.body)}</>;
}
// Most recently active first: the live event clock when this server saw one, else the transcript mtime.
export function lastActivity(node: GraphNode): number {
  return Math.max(node.lastEventAt ?? 0, node.transcriptAt ?? 0);
}
// Sessions in a turn come first, ordered by when that turn started, which does not move while it
// runs. Ordering them by their last event made two live workers swap places several times a second.
// The rest follow by latest activity, which is still for them.
function isActive(node: GraphNode): boolean {
  return node.status === 'running' || node.status === 'needs-input';
}
// Every session below `id` through non-peer edges, at any depth. The visited set stops a
// cycle in a broken graph from looping, and `id` itself never counts as its own descendant.
export function descendantNodes(snapshot: { nodes: GraphNode[]; edges: { from: string; to: string; kind?: string }[] } | null | undefined, id: string): GraphNode[] {
  if (!snapshot) return [];
  const below = new Map<string, string[]>();
  for (const edge of snapshot.edges) {
    if (edge.kind === 'peer') continue;
    const list = below.get(edge.from);
    if (list) list.push(edge.to); else below.set(edge.from, [edge.to]);
  }
  const seen = new Set<string>([id]);
  const queue = [id];
  while (queue.length) {
    for (const next of below.get(queue.shift()!) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  seen.delete(id);
  return snapshot.nodes.filter(node => seen.has(node.id));
}

export function compareChildren(a: GraphNode, b: GraphNode): number {
  const active = Number(isActive(b)) - Number(isActive(a));
  if (active) return active;
  const key = isActive(a)
    ? (b.turn?.startedAt ?? 0) - (a.turn?.startedAt ?? 0)
    : lastActivity(b) - lastActivity(a);
  return key || (a.title || '').localeCompare(b.title || '') || a.id.localeCompare(b.id);
}
// Scroll position of each session's children list. Module scope, because the list unmounts while
// another session loads, and returning from a sub-session must land where the user left off.
const listScroll = new Map<string, number>();
const LIST_SCROLL_LIMIT = 200;
function rememberScroll(id: string, top: number) {
  listScroll.delete(id);
  listScroll.set(id, top);
  if (listScroll.size > LIST_SCROLL_LIMIT) listScroll.delete(listScroll.keys().next().value!);
}

// Caps a grid to the height of its first row, whatever the content makes that row, and keeps its
// scroll position per session. A callback ref, because the list mounts conditionally and its first
// child changes as the order does.
function useChildList(sessionId: string | null, height: number | null) {
  const cleanup = useRef<(() => void) | null>(null);
  const session = useRef(sessionId);
  const restore = useRef<() => void>(() => {});
  const ref = useCallback((list: HTMLDivElement | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!list) return;
    let first: Element | null = null;
    // Restoring waits until the list is laid out: a collapsed (hidden) list cannot hold a scroll offset.
    let pending = true;
    const tryRestore = () => {
      if (!pending || !list.clientHeight) return;
      pending = false;
      const top = session.current ? listScroll.get(session.current) : undefined;
      list.scrollTop = top ?? 0;
    };
    const resize = new ResizeObserver(() => apply());
    const apply = () => {
      const next = list.firstElementChild;
      if (next !== first) {
        if (first) resize.unobserve(first);
        first = next;
        if (first) resize.observe(first);
      }
      list.style.height = height === null ? '' : `${height}px`;
      list.style.maxHeight = first ? `${height ?? first.getBoundingClientRect().height}px` : '';
      tryRestore();
    };
    const onScroll = () => { if (!pending && session.current) rememberScroll(session.current, list.scrollTop); };
    restore.current = () => { pending = true; tryRestore(); };
    const mutations = new MutationObserver(apply);
    mutations.observe(list, { childList: true });
    resize.observe(list);
    list.addEventListener('scroll', onScroll, { passive: true });
    apply();
    cleanup.current = () => { resize.disconnect(); mutations.disconnect(); list.removeEventListener('scroll', onScroll); restore.current = () => {}; };
  }, [height]);
  // The same list element can be reused for another session's children.
  useLayoutEffect(() => {
    if (session.current === sessionId) return;
    session.current = sessionId;
    if (sessionId) restore.current();
  }, [sessionId]);
  return ref;
}
const MIN_LIST_HEIGHT = 44;
let lookupSequence = 0;

// selection() is App's selection sequence, which every selection intent advances.
interface Props { graph: GraphView; sessionId: string | null; visible: boolean; toggleHost: HTMLElement | null; onOpenSession(workspace: string, id: string): void; selection(): number }
export function AgentConnections({ graph, sessionId, visible, toggleHost, onOpenSession, selection }: Props) {
  const [listHeight, setListHeight] = useState<number | null>(null);
  const listElement = useRef<HTMLDivElement | null>(null);
  const measurement = useRef<ResizeObserver | null>(null);
  const [actualHeight, setActualHeight] = useState(MIN_LIST_HEIGHT);
  const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight);
  const gesture = useRef<{ y: number; height: number } | null>(null);
  const clampHeight = (value: number) => Math.max(MIN_LIST_HEIGHT, Math.min(Math.floor(window.innerHeight * 0.45), value));
  useLayoutEffect(() => {
    const resize = () => { setViewportHeight(window.innerHeight); setListHeight(current => current === null ? null : clampHeight(current)); };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  // Collapsed whenever a session is opened from elsewhere. Expanding pins the open state to this
  // session, and moving through the panel's own links (or Escape to a parent) carries it along.
  const [openFor, setOpenFor] = useState<string | null>(null);
  // Any other current session releases the pin; the null gap while a session loads does not.
  if (sessionId && openFor && openFor !== sessionId) setOpenFor(null);
  const expanded = !!sessionId && openFor === sessionId;
  // A Codex session opens only in its recorded workspace, which a stored parent link may lack: earlier
  // tokenless binds stored the worker's, and the record can be saved after the bind. So a Codex parent
  // is looked up by id when followed, as Session History does, and opens only for the reply to the
  // current lookup, while the same selection and the parent edge it followed last.
  const parentLookup = useRef<{ from: string; id: string; requestId: string; selection: number } | null>(null);
  const [unavailable, setUnavailable] = useState<{ from: string; id: string } | null>(null);
  const { snapshot, error, loading } = graph;
  const parents = new Set(snapshot?.edges.filter(e => e.kind !== 'peer' && e.to === sessionId).map(e => e.from));
  const parentNodes = snapshot?.nodes.filter(node => parents.has(node.id)) ?? [];
  const go = (workspace: string, id: string) => {
    parentLookup.current = null;
    if (expanded) setOpenFor(id);
    onOpenSession(workspace, id);
  };
  // A delta can be accepted after the last render, so the lookup, Retry and the reply check the parent edge
  // in the graph owner's latest snapshot (review round 3, finding 2).
  const isParent = (from: string, id: string) => !!graph.latest()?.edges.some(e => e.kind !== 'peer' && e.from === id && e.to === from);
  const lookUpParent = (id: string) => {
    if (!sessionId || !isParent(sessionId, id)) return;
    const requestId = `parent-${++lookupSequence}`;
    parentLookup.current = { from: sessionId, id, requestId, selection: selection() };
    setUnavailable(null);
    postMessage({ type: 'findSession', id, requestId });
  };
  const goParent = (node: GraphNode) => node.providerId === 'codex' ? lookUpParent(node.id) : go(node.workspace, node.id);
  useWebviewMessage(e => {
    const pending = parentLookup.current;
    if (e.data?.type !== 'sessionFound' || !pending || e.data.requestId !== pending.requestId || e.data.query !== pending.id) return;
    parentLookup.current = null;
    // A selection started since (refresh, another session or workspace, New chat, /clear), or the edge is gone.
    if (pending.from !== sessionId || pending.selection !== selection() || !isParent(pending.from, pending.id)) return;
    const session = e.data.session;
    if (session?.id === pending.id && typeof session.workspacePath === 'string') go(session.workspacePath, pending.id);
    else setUnavailable(pending);
  });
  // A replaced parent edge (a transfer) drops the lookup and the miss that followed it.
  useEffect(() => {
    if (!snapshot || !sessionId) return;
    if (parentLookup.current && !parents.has(parentLookup.current.id)) parentLookup.current = null;
    setUnavailable(current => current && !parents.has(current.id) ? null : current);
  }, [snapshot, sessionId]);
  const listRef = useChildList(sessionId, listHeight);
  const bindList = useCallback((element: HTMLDivElement | null) => {
    measurement.current?.disconnect(); measurement.current = null; listElement.current = element; listRef(element);
    if (element) { const update = () => setActualHeight(element.clientHeight); measurement.current = new ResizeObserver(update); measurement.current.observe(element); update(); }
  }, [listRef]);
  const listId = useId();
  useEscapeKey(() => {
    const parent = parentNodes[0];
    if (parent) goParent(parent);
  }, { fallback: true });
  const missingParent = unavailable?.from === sessionId ? unavailable.id : null;
  const missing = missingParent && <div className={styles.error}><span role="alert">Parent session is not available: its workspace is not recorded yet.</span><button className={`${action.button} ${action.secondary}`} type="button" aria-label="Retry parent session" onClick={() => lookUpParent(missingParent)}>Retry</button></div>;
  // Escape follows a parent with the session bar hidden too, so its miss shows there as well.
  if (!sessionId || !visible) return missing ? <section className={styles.panel} aria-label="Linked sessions">{missing}</section> : null;
  const children = new Set(snapshot?.edges.filter(e => e.kind !== 'peer' && e.from === sessionId).map(e => e.to));
  const own = snapshot?.nodes.find(n => n.id === sessionId);
  // An asynchronous question can keep needs-input visible after its parent turn has ended.
  const parentQuestionAfterTurn = own?.status === 'needs-input' && own.pendingInteraction?.async && own.turn?.endedAt != null;
  const waitingFor = own?.status && (!isActive(own) || parentQuestionAfterTurn) ? 'owner' : 'parent';
  if (snapshot && !parents.size && !children.size && own?.role !== 'orchestrator') return null;
  const hasAgents = children.size > 0 || own?.role === 'orchestrator';
  const childNodes = (snapshot?.nodes.filter(node => children.has(node.id)) ?? [])
    .sort(compareChildren);
  // The header counts the whole subtree, not only direct children, so work running in a
  // grandchild still shows that someone is busy.
  const allBelow = descendantNodes(snapshot, sessionId);
  const runningCount = allBelow.filter(node => node.status === 'running').length;
  const toggle = hasAgents && <button type="button" className={styles.toggle}
    aria-label={`Agents, ${runningCount} of ${allBelow.length} running`} aria-expanded={expanded} aria-controls={listId}
    onClick={() => setOpenFor(expanded ? null : sessionId)}>
    <span aria-hidden="true">{expanded ? '▾' : '▸'} 🤖</span>{' '}
    <span className={runningCount > 0 ? styles.runningCount : undefined}>{runningCount}/{allBelow.length}</span>
  </button>;
  const link = (node: GraphNode) => {
    const below = descendantNodes(snapshot, node.id);
    const belowRunning = below.filter(n => n.status === 'running').length;
    // A session that is not running itself but waits on a running descendant gets a light green tint.
    const waitingOnActive = node.status !== 'running' && belowRunning > 0;
    return <button type="button" key={node.id} className={styles.session} data-status={node.status ?? 'unknown'}
      data-descendant-active={waitingOnActive ? '' : undefined} onClick={() => parents.has(node.id) ? goParent(node) : go(node.workspace, node.id)}>
    <span className={styles.title}>
      <ProviderIcon providerId={node.providerId} label size={13} className={styles.provider}
        title={(node.activeSelection ?? node.selected)?.model || 'Model unknown'} />
      <span className={styles.titleText} title={node.title || undefined}>{node.title || 'Untitled session'}</span>
    </span>
    {below.length > 0 && <span className={`${styles.descendantCount} ${belowRunning > 0 ? styles.runningCount : ''}`}
      role="img" aria-label={`Subagents, ${belowRunning} of ${below.length} running`} title={`Subagents: ${belowRunning} of ${below.length} running`}>
      🤖 {belowRunning}/{below.length}</span>}
    <LinkedStatusIcon node={node} />
    <PendingActionIcon node={node} waitingFor={waitingFor} />
    <span className={styles.metaRow}>
      {node.lastEventSummary && <LastEventIcon summary={node.lastEventSummary} />}
      {node.turn && <TurnStats turn={node.turn} lastEventAt={node.lastEventAt} />}
      <SessionTotals totals={node.sessionTotals} />
    </span>
  </button>;
  };
  // Parents are one compact line, so they sit in the header beside the agents toggle instead of
  // taking a row of their own. Details that do not fit one line move to the tooltip.
  const parentChip = (node: GraphNode) => {
    const last = node.lastEventSummary && lastEventLabel(node.lastEventSummary);
    return <button type="button" key={node.id} className={`${styles.session} ${styles.parentChip}`} data-status={node.status ?? 'unknown'}
      title={[node.title || 'Untitled session', last].filter(Boolean).join('\n')} onClick={() => goParent(node)}>
      <ProviderIcon providerId={node.providerId} label size={13} className={styles.provider}
        title={(node.activeSelection ?? node.selected)?.model || 'Model unknown'} />
      <span className={styles.parentTitle}>{node.title || 'Untitled session'}</span>
      {node.lastEventSummary && <LastEventIcon summary={node.lastEventSummary} />}
      <LinkedStatusIcon node={node} />
      <PendingActionIcon node={node} />
    </button>;
  };
  const parentsIcon = <svg role="img" aria-label="Parents" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <title>Parents</title>
    <path d="M7 8l5-5 5 5M12 3v10m-6 8v-4h12v4m-6-8v4" />
  </svg>;
  const headerItems = <>
    {parents.size > 0 && <div className={styles.headerParents} role="group" aria-label="Parent sessions">{parentNodes.map(parentChip)}</div>}
    {toggle}
  </>;
  return <>
    {toggleHost && createPortal(headerItems, toggleHost)}
    <section className={`${styles.panel} ${hasAgents && expanded && children.size > 0 ? styles.resizablePanel : ''}`} aria-label="Linked sessions" aria-live="polite"
      hidden={!!toggleHost && !!snapshot && (!hasAgents || !expanded) && !loading && !error && !missingParent}>
    {loading && <span role="status">Loading linked sessions…</span>}
    {!snapshot && !loading && !error && <span role="status">Waiting for connection…</span>}
    {error && <div className={styles.error}><span role="alert">{error}</span><button className={`${action.button} ${action.secondary}`} type="button" aria-label="Retry linked sessions" onClick={graph.refresh}>Retry</button></div>}
    {missing}
    {!toggleHost && parents.size > 0 && <div className={styles.parents}>{parentsIcon}{parentNodes.map(link)}</div>}
    {!toggleHost && toggle}
    {hasAgents && <div id={listId} className={styles.listContainer} hidden={!expanded}>
      {!children.size && <p>No children assigned yet.</p>}
      <div ref={bindList} className={styles.list} data-capped="" data-testid="agent-children">{childNodes.map(link)}</div>
    </div>}
    {hasAgents && expanded && children.size > 0 && <div className={styles.resizeHandle} role="separator" aria-label="Resize agent area" aria-orientation="horizontal" aria-valuemin={MIN_LIST_HEIGHT} aria-valuemax={Math.max(MIN_LIST_HEIGHT, Math.floor(viewportHeight * 0.45))} aria-valuenow={actualHeight} tabIndex={0}
      onPointerDown={event => { if (event.button !== 0) return; gesture.current = { y: event.clientY, height: listElement.current?.clientHeight ?? MIN_LIST_HEIGHT }; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); }}
      onPointerMove={event => { if (gesture.current) setListHeight(clampHeight(gesture.current.height + event.clientY - gesture.current.y)); }}
      onPointerUp={() => { gesture.current = null; }} onPointerCancel={() => { gesture.current = null; }}
      onKeyDown={event => { if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return; event.preventDefault(); setListHeight(clampHeight((listElement.current?.clientHeight ?? MIN_LIST_HEIGHT) + (event.key === 'ArrowDown' ? 24 : -24))); }} />}
    </section>
  </>;
}
