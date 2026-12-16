import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { GraphView } from '../hooks/useAgentGraph';
import { AgentNodeDetail } from './AgentNodeDetail';
import { AgentEdgeDetail } from './AgentEdgeDetail';
import styles from './AgentDashboard.module.css';
import { AgentDiagram } from './AgentDiagram';
import { DiagramPreviewBoundary } from './DiagramPreviewBoundary';
import { AgentOverview } from './AgentOverview';
import { AgentTierHierarchy } from './AgentTierHierarchy';
import { ObligationsOverlay } from './ObligationsOverlay';
import { BackIcon, GoalsIcon } from './shared/icons';
import { useWorkdayObligations } from '../hooks/useWorkdayObligations';
import { layoutGraph, expandedNodes, BODY, connector, type AgentLayout } from '../utils/agentLayout';
import { ageText, eventTime, settingsText, statusText } from '../utils/agentPresentation';
import { postMessage } from '../vscode';
import { openExternal } from '../utils/url';
const AgentFlowPreview = lazy(() => import('./AgentFlowPreview').then(module => ({ default: module.AgentFlowPreview })));

const toolbarIconPaths = {
  search: 'M21 21l-4.5-4.5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  filters: 'M3 4h18l-7 8v6l-4 2v-8L3 4Z',
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  table: 'M3 4h18v16H3z M3 9h18M3 15h18M10 9v11',
  diagram: 'M9 3h6v5H9z M3 16h6v5H3z M15 16h6v5h-6z M12 8v4M6 16v-4h12v4',
  sessions: 'M3 8h14v12H3z M7 4h14v12',
};

function DashboardToolbarIcon({ kind }: { kind: keyof typeof toolbarIconPaths }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={toolbarIconPaths[kind]} />
    </svg>
  );
}

interface Props { graph: GraphView; connected: boolean; workspace: string; initialSessionId?: string | null; onBack(): void; onGoals(): void; onOpenSession(workspace: string, id: string): void }
export function AgentDashboard({ graph, connected, workspace, initialSessionId, onBack, onGoals, onOpenSession }: Props) {
  const [transferOrigin, setTransferOrigin] = useState('');
  useEffect(() => {
    setTransferOrigin('');
    if (!connected) return;
    const receive = ({ data }: MessageEvent) => {
      if (data?.type !== 'serverInfo') return;
      try { const origin = new URL(data.capabilities?.transferOperator?.origin); setTransferOrigin(origin.protocol === 'https:' && origin.origin === data.capabilities.transferOperator.origin ? origin.origin : ''); }
      catch { setTransferOrigin(''); }
    };
    window.addEventListener('message', receive); postMessage({ type: 'getServerInfo' });
    return () => window.removeEventListener('message', receive);
  }, [connected]);
  const [, setTick] = useState(0), now = Date.now();
  useEffect(() => { const timer = window.setInterval(() => setTick(tick => tick + 1), 1000); return () => window.clearInterval(timer); }, []);
  const [company, setCompany] = useState(''), [goal, setGoal] = useState(''), [status, setStatus] = useState(''), [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [edgeId,setEdgeId]=useState<string|null>(null);
  useEffect(()=>{if(selectedId)setEdgeId(null);},[selectedId]);
  const [mode, setMode] = useState<'overview' | 'table' | 'diagram'>(initialSessionId ? 'diagram' : 'overview'), [collapsed, setCollapsed] = useState(new Set<string>());
  const [branchId, setBranchId] = useState<string | null>(initialSessionId ?? null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [showObligations, setShowObligations] = useState(false);
  const [showPending, setShowPending] = useState(false);
  const [revealDetails, setRevealDetails] = useState(false);
  const detailsRef = useRef<HTMLDivElement>(null);
  const obligations = useWorkdayObligations(showObligations, connected);
  const layoutMemory = useRef<AgentLayout>();
  const { snapshot, loading, error } = graph;
  const layout = useMemo(() => snapshot ? layoutGraph(snapshot.nodes, snapshot.edges, layoutMemory.current) : layoutMemory.current, [snapshot]);
  useLayoutEffect(() => { layoutMemory.current = layout; }, [layout]);
  const { nodes, parents, children, byId } = useMemo(() => {
    const nodes = snapshot?.nodes ?? [], parents = new Map<string, Set<string>>(), children = new Map<string, Set<string>>();
    for (const edge of snapshot?.edges ?? []) if (edge.kind !== 'peer') {
      if (!parents.has(edge.to)) parents.set(edge.to, new Set());
      if (!children.has(edge.from)) children.set(edge.from, new Set());
      parents.get(edge.to)!.add(edge.from); children.get(edge.from)!.add(edge.to);
    }
    return { nodes, parents, children, byId: new Map(nodes.map(n => [n.id, n])) };
  }, [snapshot]);
  const view = useMemo(() => {
    const matches = new Set(nodes.filter(n => (!company || n.company === company) && (!goal || n.goal === goal)
      && (!status || (n.status ?? 'unknown') === status) && n.title.toLowerCase().includes(search.trim().toLowerCase())).map(n => n.id));
    const visible = new Set(matches), queue = [...matches];
    for (let id = queue.pop(); id; id = queue.pop()) for (const parent of parents.get(id) ?? []) {
      if (!visible.has(parent)) { visible.add(parent); queue.push(parent); }
    }
    const rows = nodes.filter(n => visible.has(n.id)).sort((a, b) => a.company.localeCompare(b.company) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    return { matches, rows };
  }, [nodes, parents, company, goal, status, search]);
  const tierVisibleIds = useMemo(() => new Set(view.rows.map(node => node.id)), [view.rows]);
  const reachable = useMemo(() => expandedNodes(nodes, snapshot?.edges ?? [], collapsed), [nodes, snapshot, collapsed]);
  const previewActive = mode === 'diagram' && new URLSearchParams(window.location.search).get('agentFlow') === '1';
  const previewBranchNodes = useMemo(() => {
    if (!previewActive || !branchId || !byId.has(branchId)) return [];
    const parentIds = parents.get(branchId) ?? [];
    const ids = new Set([branchId, ...parentIds, ...(children.get(branchId) ?? [])]);
    for (const edge of snapshot?.edges ?? []) {
      if (edge.from === branchId) ids.add(edge.to);
      if (edge.to === branchId) ids.add(edge.from);
    }
    return nodes.filter(node => ids.has(node.id));
  }, [previewActive, branchId, byId, parents, children, nodes, snapshot]);
  const previewBranchIds = useMemo(() => new Set(previewBranchNodes.map(node => node.id)), [previewBranchNodes]);
  const previewSiblings = useMemo(() => {
    if (!previewActive || !branchId) return [];
    const ids = new Set<string>();
    for (const parent of parents.get(branchId) ?? []) for (const sibling of children.get(parent) ?? []) if (!previewBranchIds.has(sibling)) ids.add(sibling);
    return view.rows.filter(node => ids.has(node.id));
  }, [previewActive, branchId, parents, children, previewBranchIds, view.rows]);
  const previewBranchEdges = useMemo(() => (snapshot?.edges ?? []).filter(edge => previewBranchIds.has(edge.from) && previewBranchIds.has(edge.to)), [snapshot, previewBranchIds]);
  const previewBranchRows = useMemo(() => view.rows.filter(node => previewBranchIds.has(node.id)), [view.rows, previewBranchIds]);
  const previewBranchReachable = useMemo(() => expandedNodes(previewBranchNodes, previewBranchEdges, collapsed), [previewBranchNodes, previewBranchEdges, collapsed]);
  const branchNodes = useMemo(() => {
    if (!branchId || !byId.has(branchId)) return [];
    const ids = new Set([branchId, ...(parents.get(branchId) ?? []), ...(children.get(branchId) ?? [])]);
    return nodes.filter(node => ids.has(node.id));
  }, [branchId, byId, parents, children, nodes]);
  const branchIds = useMemo(() => new Set(branchNodes.map(node => node.id)), [branchNodes]);
  const branchEdges = useMemo(() => (snapshot?.edges ?? []).filter(edge => branchIds.has(edge.from) && branchIds.has(edge.to)), [snapshot, branchIds]);
  const branchMemory = useRef<{ id: string; layout: AgentLayout }>();
  const branchLayout = useMemo(() => branchNodes.length ? layoutGraph(branchNodes, branchEdges, branchMemory.current?.id === branchId ? branchMemory.current.layout : undefined) : undefined, [branchId, branchNodes, branchEdges]);
  useLayoutEffect(() => { if (branchId && branchLayout) branchMemory.current = { id: branchId, layout: branchLayout }; }, [branchId, branchLayout]);
  const compactMemory = useRef<{ id: string; layout: AgentLayout }>();
  const compactLayout = useMemo(() => {
    if (!branchLayout) return undefined;
    if (compactMemory.current?.id === branchId) return layoutGraph(branchNodes, branchEdges, compactMemory.current.layout);
    const body = (role: string) => role === 'super' ? BODY.super : role === 'orchestrator' ? BODY.coordinator : BODY.worker;
    for (const factor of [.5, .6, .7, .8, .9]) {
      const placements = Object.fromEntries(Object.entries(branchLayout.placements).map(([id, point]) => [id, { ...point, x: point.x * factor, y: point.y * factor }]));
      let collision = false;
      for (let i = 0; i < branchNodes.length; i++) for (let j = i + 1; j < branchNodes.length; j++) {
        const a = branchNodes[i], b = branchNodes[j], pa = placements[a.id], pb = placements[b.id], ba = body(a.role), bb = body(b.role);
        if (Math.abs(pa.x - pb.x) < (ba.width + bb.width) / 2 + 2 && Math.abs(pa.y - pb.y) < (ba.height + bb.height) / 2 + 2) collision = true;
      }
      if (collision || branchEdges.some(edge => { const from = byId.get(edge.from), to = byId.get(edge.to); return !from || !to || !(connector(placements[edge.from], placements[edge.to], from.role, to.role).length > 0); })) continue;
      return { ...branchLayout, slots: branchLayout.slots.map(slot => ({ ...slot, x: slot.x * factor, y: slot.y * factor })), placements, centres: Object.fromEntries(Object.entries(branchLayout.centres).map(([id, point]) => [id, { x: point.x * factor, y: point.y * factor }])) };
    }
    return branchLayout;
  }, [branchId, branchLayout, branchNodes, branchEdges, byId]);
  useLayoutEffect(() => { if (branchId && compactLayout) compactMemory.current = { id: branchId, layout: compactLayout }; }, [branchId, compactLayout]);
  const branchReachable = useMemo(() => expandedNodes(branchNodes, branchEdges, collapsed), [branchNodes, branchEdges, collapsed]);
  const branchRows = useMemo(() => view.rows.filter(node => branchIds.has(node.id)), [view.rows, branchIds]);
  useEffect(() => { if (snapshot && branchId && !byId.has(branchId)) { setBranchId(null); setMode('overview'); } }, [snapshot, branchId, byId]);
  const effectiveRows = mode === 'diagram' && branchId ? (previewActive ? previewBranchRows : branchRows) : view.rows;
  const effectiveReachable = mode === 'diagram' && branchId ? (previewActive ? previewBranchReachable : branchReachable) : reachable;
  const selected = effectiveRows.find(n => n.id === selectedId && (mode === 'table' || effectiveReachable.has(n.id)));
  const visibleIds=new Set(effectiveRows.filter(n=>mode==='table'||effectiveReachable.has(n.id)).map(n=>n.id));
  const visibleEdges=snapshot?.edges.filter(e=>visibleIds.has(e.from)&&visibleIds.has(e.to))??[];
  const selectedEdge=(previewActive ? snapshot?.edges ?? [] : visibleEdges).find(e=>e.id===edgeId);
  const hiddenEdges = previewActive ? (snapshot?.edges ?? []).filter(e => visibleIds.has(e.from) !== visibleIds.has(e.to)) : [];
  useEffect(()=>{if(edgeId&&!selectedEdge)setEdgeId(null);},[edgeId,selectedEdge]);
  useEffect(() => { if (selectedId && !selected) setSelectedId(null); }, [selectedId, selected]);
  useEffect(() => { if (revealDetails && selected && detailsRef.current) { detailsRef.current.scrollIntoView({ block: 'start' }); detailsRef.current.focus({ preventScroll: true }); setRevealDetails(false); } }, [revealDetails, selected]);
  const relationNames = (id: string, incoming: boolean) => [...((incoming ? parents : children).get(id) ?? [])].map(id => byId.get(id)?.title || 'Untitled session').join(', ') || 'None';
  const graphCompanies = new Set(nodes.map(n => n.company));
  const summaryCompanies = obligations.reply?.ok ? obligations.reply.summaries.map(summary => summary.company) : [];
  const companies = [...new Set([...graphCompanies, ...summaryCompanies, ...(showObligations && company ? [company] : [])])].sort();
  const goals = [...new Set(nodes.map(n => n.goal))].sort();
  const toggleObligations = () => {
    if (showObligations && company && !graphCompanies.has(company)) setCompany('');
    setShowObligations(!showObligations);
  };
  const clear = () => { setCompany(''); setGoal(''); setStatus(''); setSearch(''); };
  const focusInDiagram = () => {
    if (!selected) return;
    const ancestry = new Set<string>(), queue = [selected.id];
    for (let id = queue.pop(); id; id = queue.pop()) for (const parent of parents.get(id) ?? []) if (!ancestry.has(parent)) { ancestry.add(parent); queue.push(parent); }
    setCollapsed(current => new Set([...current].filter(id => !ancestry.has(id))));
    setBranchId(null); setFocusId(selected.id); setMode('diagram');
  };
  const showOverview = () => { setBranchId(null); setFocusId(null); setSelectedId(null); setEdgeId(null); setMode('overview'); };
  const focusBranch = (id: string) => { setBranchId(id); setFocusId(null); setSelectedId(null); setEdgeId(null); setCollapsed(new Set()); setMode('diagram'); };
  const existingDiagram = layout && snapshot ? <AgentDiagram nodes={branchId && branchNodes.length ? branchNodes : nodes} edges={branchId && branchNodes.length ? branchEdges : snapshot.edges} rows={branchId && branchNodes.length ? branchRows : view.rows} matches={view.matches} layout={branchId && compactLayout ? compactLayout : layout} collapsed={collapsed} selectedId={selectedId} onSelect={setSelectedId} onEdgeSelect={id=>{setSelectedId(null);setEdgeId(id);}} focusId={focusId} reachable={branchId && branchNodes.length ? branchReachable : reachable} childIds={children} now={now} onCollapse={id => setCollapsed(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; })} />: null;
  const pending = nodes.filter(node => node.status === 'needs-input' && node.pendingInteraction);
  const sessionCountLabel = `${nodes.length} ${nodes.length === 1 ? 'session' : 'sessions'}`;
  return <main className={styles.dashboard} aria-label="Agent dashboard">
    <header className={styles.header}><div className={styles.heading}>
      <button type="button" className={styles.headerIcon} title="Back to conversation" aria-label="Back to conversation" onClick={onBack}><BackIcon size={16} /></button>
      <h1>Agent dashboard</h1></div><div className={styles.actions}>
      <button type="button" className={styles.headerIcon} title="Obligations" aria-label="Obligations" aria-expanded={showObligations} onClick={toggleObligations}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m3 6 1.5 1.5L7 5m-4 7 1.5 1.5L7 11m-4 7 1.5 1.5L7 17M11 6h10m-10 6h10m-10 6h10" />
        </svg>
      </button>
      <button type="button" className={styles.headerIcon} title="Company goals" aria-label="Company goals" onClick={onGoals}><GoalsIcon size={16} /></button>
      {transferOrigin && <button type="button" onClick={() => { const url = new URL('/operator/transfer/', transferOrigin); if (company) url.searchParams.set('company', company); if (goal) url.searchParams.set('goal', goal); openExternal(url.toString()); }}>Transfer worker</button>}
    </div></header>
    <div className={styles.primaryBar}><div className={styles.search}>
      <label title="Search title">
        <DashboardToolbarIcon kind="search" />
        <input type="search" aria-label="Search title" value={search} onChange={e => { setSearch(e.target.value); if (e.target.value) { setBranchId(null); if (mode === 'overview') setMode('table'); } }} />
      </label>
    </div>
    <details className={styles.filterPanel}>
      <summary className={styles.headerIcon} title="Filters" aria-label="Filters"><DashboardToolbarIcon kind="filters" /></summary>
      <div className={styles.filters}>
      <label>Company<select value={company} onChange={e => setCompany(e.target.value)}><option value="">All companies</option>{companies.map(c => <option key={c}>{c}</option>)}</select></label>
      <label>Goal<select value={goal} onChange={e => setGoal(e.target.value)}><option value="">All goals</option>{goals.map(g => <option key={g}>{g}</option>)}</select></label>
      <label>Status<select value={status} onChange={e => setStatus(e.target.value)}><option value="">All statuses</option>{['running', 'needs-input', 'idle', 'error', 'stopped', 'unknown'].map(s => <option key={s} value={s}>{s === 'unknown' ? 'Unknown' : s === 'needs-input' ? 'Needs input' : s[0].toUpperCase() + s.slice(1)}</option>)}</select></label>
      {snapshot && <p role="status">{view.matches.size} {view.matches.size === 1 ? 'match' : 'matches'} · {view.rows.length - view.matches.size} context</p>}
    </div></details>
    {snapshot && <div className={styles.viewBar}>
      <div className={styles.actions} role="group" aria-label="Dashboard view">
        <button type="button" className={styles.headerIcon} title="Full overview" aria-label="Full overview" aria-pressed={mode === 'overview'} onClick={showOverview}>
          <DashboardToolbarIcon kind="overview" />
        </button>
        <button type="button" className={styles.headerIcon} title="Table" aria-label="Table" aria-pressed={mode === 'table'} onClick={() => { setBranchId(null); setMode('table'); }}>
          <DashboardToolbarIcon kind="table" />
        </button>
        <button type="button" className={styles.headerIcon} title="Diagram" aria-label="Diagram" aria-pressed={mode === 'diagram'} onClick={() => { setBranchId(null); setFocusId(null); setMode('diagram'); }}>
          <DashboardToolbarIcon kind="diagram" />
        </button>
      </div>
      <span className={styles.sessionCount} role="img" title={sessionCountLabel} aria-label={sessionCountLabel}>
        {nodes.length}<DashboardToolbarIcon kind="sessions" />
      </span>
      {pending.length > 0 && <button type="button" className={styles.needsInput} aria-expanded={showPending} onClick={() => setShowPending(!showPending)}> ? {pending.length} needs input</button>}
    </div>}</div>
    {showObligations && <ObligationsOverlay company={company} connected={connected} snapshot={snapshot} {...obligations} onOpenSession={onOpenSession} />}
    {loading && <p role="status">Loading agents…</p>}
    {!snapshot && !loading && !error && <p role="status">Waiting for connection…</p>}
    {error && <div role="alert"><p>{error}</p><button type="button" onClick={graph.refresh} aria-label="Retry agents">Retry</button></div>}
    {snapshot && <>
      {mode === 'overview' && <AgentTierHierarchy snapshot={snapshot} visibleIds={tierVisibleIds} company={company} />}
      {showPending && pending.length > 0 && <section aria-label="Sessions needing input" className={styles.pendingList}>{pending.map(node => <button type="button" key={node.id} onClick={() => { clear(); setStatus('needs-input'); setBranchId(null); setMode('table'); setSelectedId(node.id); setShowPending(false); setRevealDetails(true); }}>{node.title || 'Untitled session'} · {node.pendingInteraction?.title || 'Pending request'}</button>)}</section>}
      {previewActive && previewSiblings.length > 0 && <details><summary>{previewSiblings.length} sibling sessions ({previewSiblings.filter(node => node.status === 'running').length} running, {previewSiblings.filter(node => node.status === 'needs-input').length} needs input)</summary><section aria-label="Sibling sessions">{previewSiblings.map(node => <p key={node.id}><button type="button" aria-label={`Focus sibling ${node.title || 'Untitled session'}`} onClick={() => { focusBranch(node.id); setSelectedId(node.id); }}>{node.title || 'Untitled session'} · {statusText(node)}</button></p>)}</section></details>}
      {!nodes.length ? <p>No agents yet.</p> : !view.matches.size ? <div><p>No matching agents.</p><button type="button" onClick={clear}>Clear filters</button></div> : mode === 'overview' ? <AgentOverview nodes={view.rows} onFocus={focusBranch} /> : mode === 'diagram' && new URLSearchParams(window.location.search).get('agentFlow') === '1' ? <DiagramPreviewBoundary fallback={existingDiagram}><Suspense fallback={<p role="status">Loading diagram preview…</p>}><AgentFlowPreview key={JSON.stringify([snapshot.storeId, workspace])} graphId={snapshot.storeId} workspace={workspace} countNodes={view.rows.filter(node => view.matches.has(node.id))} revealFocus={!!focusId} focusId={branchId ?? focusId} selectedId={selected?.id ?? null} nodes={(branchId && previewBranchNodes.length ? previewBranchRows : view.rows).filter(node => (branchId && previewBranchNodes.length ? previewBranchReachable : reachable).has(node.id))} edges={branchId && previewBranchNodes.length ? previewBranchEdges : snapshot.edges} onSelect={setSelectedId} onEdgeSelect={id => { setSelectedId(null); setEdgeId(id); }} now={now} /></Suspense></DiagramPreviewBoundary> : mode === 'diagram' && layout ? existingDiagram : <table className={styles.table}>
        <caption>Agent sessions</caption><thead><tr><th scope="col">Session</th><th scope="col">Status and provider</th><th scope="col">Scope and parents</th><th scope="col">Actions</th></tr></thead>
        <tbody>{view.rows.map(n => <tr key={n.id}>
          <td data-label="Session"><strong>{n.title || 'Untitled session'}</strong><span>{n.role}</span>{n.workerSlot && <span>{n.workerSlot.key}{n.workerSlot.focus && ` · ${n.workerSlot.focus}`}</span>}{!view.matches.has(n.id) && <span className={styles.context}>Ancestor context</span>}</td>
          <td data-label="Status and provider">{statusText(n)}<span>{n.providerId} · {settingsText(n)}</span><span title={eventTime(n.lastEventAt,now)}>Last event: {ageText(n.lastEventAt,now)}</span></td>
          <td data-label="Scope and parents">{n.company} · {n.goal}<span>Parents: {relationNames(n.id, true)}</span></td>
          <td data-label="Actions"><div className={styles.actions}><button type="button" aria-label={`Inspect ${n.title || 'Untitled session'}`} aria-pressed={selectedId === n.id} onClick={() => setSelectedId(n.id)}>Inspect</button><button type="button" aria-label={`Open ${n.title || 'Untitled session'}`} onClick={() => onOpenSession(n.workspace, n.id)}>Open session</button></div></td>
        </tr>)}</tbody>
      </table>}
      {mode !== 'overview' && <details><summary>Links</summary><section aria-label="Agent links">{visibleEdges.map(edge=><p key={edge.id}><button type="button" aria-pressed={edgeId===edge.id} aria-label={`Inspect link ${byId.get(edge.from)?.title} to ${byId.get(edge.to)?.title} (${edge.kind})`} onClick={()=>{setEdgeId(edge.id);setSelectedId(null);}}>{byId.get(edge.from)?.title} → {byId.get(edge.to)?.title} · {edge.kind}</button></p>)}</section></details>}
      {hiddenEdges.length > 0 && <details><summary>Hidden relationships ({hiddenEdges.length})</summary><section aria-label="Hidden relationships">{hiddenEdges.map(edge => <p key={edge.id}><button type="button" aria-label={`Inspect hidden link ${byId.get(edge.from)?.title ?? edge.from} to ${byId.get(edge.to)?.title ?? edge.to} (${edge.kind})`} onClick={() => { setEdgeId(edge.id); setSelectedId(null); }}>{byId.get(edge.from)?.title ?? edge.from} → {byId.get(edge.to)?.title ?? edge.to} · {edge.kind}</button></p>)}</section></details>}
      {selected && <div ref={detailsRef} tabIndex={-1}><AgentNodeDetail key={`${snapshot.revision.epoch}:${selected.id}:${selected.workspace}:${selected.providerId}`} node={selected} parents={[...parents.get(selected.id)??[]].flatMap(id=>byId.has(id)?[byId.get(id)!]:[])} children={[...children.get(selected.id)??[]].flatMap(id=>byId.has(id)?[byId.get(id)!]:[])} onFocus={mode==='table'?focusInDiagram:undefined} onOpen={()=>onOpenSession(selected.workspace,selected.id)} onClose={()=>setSelectedId(null)}/></div>}
      {selectedEdge&&<AgentEdgeDetail edge={selectedEdge} from={byId.get(selectedEdge.from)!} to={byId.get(selectedEdge.to)!} now={now} onClose={()=>setEdgeId(null)}/>}
    </>}
  </main>;
}
