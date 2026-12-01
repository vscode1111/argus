import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { GraphNode, GraphView } from '../hooks/useAgentGraph';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { agentStatus, statusIcon } from '../utils/agentPresentation';
import styles from './AgentConnections.module.css';
import action from './shared/actionButton.module.css';
import { ProviderIcon } from './shared/ProviderIcon';
import { LastEventIcon, lastEventLabel } from './LastEventIcon';
import { TurnStats } from './TurnStats';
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
function useChildList(sessionId: string | null) {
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
      list.style.maxHeight = first ? `${first.getBoundingClientRect().height}px` : '';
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
  }, []);
  // The same list element can be reused for another session's children.
  useLayoutEffect(() => {
    if (session.current === sessionId) return;
    session.current = sessionId;
    if (sessionId) restore.current();
  }, [sessionId]);
  return ref;
}
interface Props { graph: GraphView; sessionId: string | null; visible: boolean; toggleHost: HTMLElement | null; onOpenSession(workspace: string, id: string): void }
export function AgentConnections({ graph, sessionId, visible, toggleHost, onOpenSession }: Props) {
  // Collapsed whenever a session is opened from elsewhere. Expanding pins the open state to this
  // session, and moving through the panel's own links (or Escape to a parent) carries it along.
  const [openFor, setOpenFor] = useState<string | null>(null);
  // Any other current session releases the pin; the null gap while a session loads does not.
  if (sessionId && openFor && openFor !== sessionId) setOpenFor(null);
  const expanded = !!sessionId && openFor === sessionId;
  const go = (workspace: string, id: string) => {
    if (expanded) setOpenFor(id);
    onOpenSession(workspace, id);
  };
  const listRef = useChildList(sessionId);
  const listId = useId();
  const { snapshot, error, loading } = graph;
  const parents = new Set(snapshot?.edges.filter(e => e.kind !== 'peer' && e.to === sessionId).map(e => e.from));
  const parentNodes = snapshot?.nodes.filter(node => parents.has(node.id)) ?? [];
  useEscapeKey(() => {
    const parent = parentNodes[0];
    if (parent) go(parent.workspace, parent.id);
  }, { fallback: true });
  if (!sessionId || !visible) return null;
  const children = new Set(snapshot?.edges.filter(e => e.kind !== 'peer' && e.from === sessionId).map(e => e.to));
  const own = snapshot?.nodes.find(n => n.id === sessionId);
  if (snapshot && !parents.size && !children.size && own?.role !== 'coordinator') return null;
  const hasAgents = children.size > 0 || own?.role === 'coordinator';
  const childNodes = (snapshot?.nodes.filter(node => children.has(node.id)) ?? [])
    .sort(compareChildren);
  const runningCount = childNodes.filter(node => node.status === 'running').length;
  const toggle = hasAgents && <button type="button" className={styles.toggle}
    aria-label={`Agents, ${runningCount} of ${children.size} running`} aria-expanded={expanded} aria-controls={listId}
    onClick={() => setOpenFor(expanded ? null : sessionId)}>
    <span aria-hidden="true">{expanded ? '▾' : '▸'} 🤖</span>{' '}
    <span className={runningCount > 0 ? styles.runningCount : undefined}>{runningCount}/{children.size}</span>
  </button>;
  const link = (node: GraphNode) => <button type="button" key={node.id} className={styles.session} data-status={node.status ?? 'unknown'} onClick={() => go(node.workspace, node.id)}>
    <span className={styles.title}>
      <ProviderIcon providerId={node.providerId} label size={13} className={styles.provider}
        title={(node.activeSelection ?? node.selected)?.model || 'Model unknown'} />
      <span>{node.title || 'Untitled session'}</span>
    </span>
    <LinkedStatusIcon node={node} />
    {(node.lastEventSummary || node.turn) && <span className={styles.metaRow}>
      {node.lastEventSummary && <LastEventIcon summary={node.lastEventSummary} />}
      {node.turn && <TurnStats turn={node.turn} lastEventAt={node.lastEventAt} />}
    </span>}
    {node.pendingInteraction && <span className={`${styles.detail} ${styles.caption}`}>{node.pendingInteraction.questions?.[0]?.question || node.pendingInteraction.title || 'Waiting for input'}</span>}
  </button>;
  // Parents are one compact line, so they sit in the header beside the agents toggle instead of
  // taking a row of their own. Details that do not fit one line move to the tooltip.
  const parentChip = (node: GraphNode) => {
    const waiting = node.pendingInteraction && (node.pendingInteraction.questions?.[0]?.question || node.pendingInteraction.title || 'Waiting for input');
    const last = node.lastEventSummary && lastEventLabel(node.lastEventSummary);
    return <button type="button" key={node.id} className={`${styles.session} ${styles.parentChip}`} data-status={node.status ?? 'unknown'}
      title={[node.title || 'Untitled session', waiting, last].filter(Boolean).join('\n')} onClick={() => go(node.workspace, node.id)}>
      <ProviderIcon providerId={node.providerId} label size={13} className={styles.provider}
        title={(node.activeSelection ?? node.selected)?.model || 'Model unknown'} />
      <span className={styles.parentTitle}>{node.title || 'Untitled session'}</span>
      {node.lastEventSummary && <LastEventIcon summary={node.lastEventSummary} />}
      <LinkedStatusIcon node={node} />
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
    <section className={styles.panel} aria-label="Linked sessions" aria-live="polite"
      hidden={!!toggleHost && !!snapshot && (!hasAgents || !expanded) && !loading && !error}>
    {loading && <span role="status">Loading linked sessions…</span>}
    {!snapshot && !loading && !error && <span role="status">Waiting for connection…</span>}
    {error && <div className={styles.error}><span role="alert">{error}</span><button className={`${action.button} ${action.secondary}`} type="button" aria-label="Retry linked sessions" onClick={graph.refresh}>Retry</button></div>}
    {!toggleHost && parents.size > 0 && <div className={styles.parents}>{parentsIcon}{parentNodes.map(link)}</div>}
    {!toggleHost && toggle}
    {hasAgents && <div id={listId} hidden={!expanded}>
      {!children.size && <p>No children assigned yet.</p>}
      <div ref={listRef} className={styles.list} data-capped="" data-testid="agent-children">{childNodes.map(link)}</div>
    </div>}
    </section>
  </>;
}
