import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Background, BaseEdge, Controls, MiniMap, Panel, ReactFlow, getSmoothStepPath, useReactFlow, useReactFlowStoreApi, type Edge, type EdgeProps, type Node, type NodeProps, type Viewport } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import ELK, { type ElkNode, type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { GraphNode, GraphSnapshot } from '../hooks/useAgentGraph';
import { mapAgentFlow } from '../utils/agentFlowMapping';
import { clearPositions, goalIdentity, identity, positionKey, readPositions, writeGoalPosition, writePosition } from '../utils/agentFlowPositions';
import { agentStatus, ageText, exchangeState, roleText } from '../utils/agentPresentation';
import { exchangeLabel } from './AgentTraffic';
import styles from './AgentFlowPreview.module.css';

interface Props { graphId: string; workspace: string; nodes: GraphNode[]; countNodes: GraphNode[]; edges: GraphSnapshot['edges']; focusId: string | null; selectedId: string | null; revealFocus?: boolean; onSelect(id: string): void; onEdgeSelect(id: string): void; now: number }
type Mapping = ReturnType<typeof mapAgentFlow<GraphNode, GraphSnapshot['edges'][number]>>;
function goalFits(mapping: Mapping, positions: Map<string, ElkNode>, id: string, x: number, y: number) {
  const item = mapping.nodes.find(node => node.id === id), point = positions.get(id), parent = item?.parentId && positions.get(item.parentId);
  if (!item || !point || !parent || x < 0 || y < 42 || x + (point.width ?? 0) > (parent.width ?? 0) || y + (point.height ?? 0) > (parent.height ?? 0)) return false;
  return !mapping.nodes.some(other => { if (other.id === id || other.parentId !== item.parentId) return false; const p = positions.get(other.id); return !!p && x < (p.x ?? 0) + (p.width ?? 0) && x + (point.width ?? 0) > (p.x ?? 0) && y < (p.y ?? 0) + (p.height ?? 0) && y + (point.height ?? 0) > (p.y ?? 0); });
}
const elk = new ELK();
function Frame({ data }: NodeProps) { return <>{data.label as ReactNode}</>; }
const nodeTypes = { frame: Frame };
function ParallelEdge(props: EdgeProps) {
  const [path, labelX, labelY] = getSmoothStepPath(props), marker = useId().replace(/:/g, '');
  const edge = props.data?.edge as GraphSnapshot['edges'][number], now = Number(props.data?.now), from = String(props.data?.fromTitle), to = String(props.data?.toTitle);
  const dash = edge.kind === 'reviews' ? '9 5' : edge.kind === 'peer' ? '2 6' : undefined;
  return <>
    <BaseEdge id={props.id} path={path} label={props.data?.label as string} labelX={labelX} labelY={labelY + Number(props.data?.offset ?? 0)} style={{ stroke: 'var(--fg)', strokeWidth: 2, strokeDasharray: dash }} />
    {(['forward', 'reverse'] as const).map(direction => { const state = exchangeState(edge, direction, now); if (!state.recent && !state.waiting) return null; const label = exchangeLabel(edge, direction, from, to, now), id = `${marker}-${direction}`; return <g key={direction} className={direction === 'forward' ? styles.forward : styles.reverse}>
      <defs><marker id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor" /></marker></defs>
      <path data-flow-traffic={`${edge.id}-${direction}`} data-waiting={state.waiting} data-recent={state.recent} d={path} className={`${styles.traffic} ${state.recent ? direction === 'forward' ? styles.flowForward : styles.flowReverse : ''}`} style={{ opacity: state.recent ? state.opacity : 1 }} markerEnd={direction === 'forward' ? `url(#${id})` : undefined} markerStart={direction === 'reverse' ? `url(#${id})` : undefined} role="img" aria-label={label}><title>{label}</title></path>
      {state.waiting && <text x={labelX + (direction === 'forward' ? 20 : -20)} y={labelY + (direction === 'forward' ? 28 : -20)} className={styles.waitLabel} aria-hidden="true">? {edge.kind === 'peer' ? direction === 'reverse' ? 'Source' : 'Target' : direction === 'reverse' ? 'Parent' : 'Child'}</text>}
    </g>; })}
  </>;
}
const edgeTypes = { parallel: ParallelEdge };

function preservePositions(previous: { mapping: Mapping; positions: Map<string, ElkNode> }, mapping: Mapping, fresh: Map<string, ElkNode>) {
  const old = new Map(previous.mapping.nodes.map(node => [node.id, node]));
  const positions = new Map<string, ElkNode>();
  for (const item of mapping.nodes) {
    const prior = old.get(item.id);
    if (prior && prior.parentId !== item.parentId) throw new Error('Reparenting needs a layout reset');
    const point = previous.positions.get(item.id) ?? fresh.get(item.id);
    if (!point) throw new Error('Missing layout position');
    positions.set(item.id, { ...point });
  }
  const children = (parent: string | undefined) => mapping.nodes.filter(node => node.parentId === parent);
  const overlap = (a: ElkNode, b: ElkNode) => (a.x ?? 0) < (b.x ?? 0) + (b.width ?? 0) + 20 && (a.x ?? 0) + (a.width ?? 0) + 20 > (b.x ?? 0) && (a.y ?? 0) < (b.y ?? 0) + (b.height ?? 0) + 20 && (a.y ?? 0) + (a.height ?? 0) + 20 > (b.y ?? 0);
  for (const item of mapping.nodes) {
    if (old.has(item.id)) continue;
    const point = positions.get(item.id)!;
    const siblings = children(item.parentId).filter(other => other.id !== item.id && (old.has(other.id) || mapping.nodes.indexOf(other) < mapping.nodes.indexOf(item))).map(other => positions.get(other.id)!);
    let attempts = 0;
    while (siblings.some(other => overlap(point, other))) {
      point.x = 20; point.y = Math.max(42, ...siblings.map(other => (other.y ?? 0) + (other.height ?? 0) + 28));
      if (++attempts > 1) throw new Error('No safe layout slot');
    }
    let child = item;
    while (child.parentId) {
      const parent = mapping.nodes.find(node => node.id === child.parentId)!;
      const frame = positions.get(parent.id)!, value = positions.get(child.id)!;
      frame.width = Math.max(frame.width ?? 0, (value.x ?? 0) + (value.width ?? 0) + 20);
      frame.height = Math.max(frame.height ?? 0, (value.y ?? 0) + (value.height ?? 0) + 20);
      if (children(parent.parentId).some(other => other.id !== parent.id && (old.has(other.id) || mapping.nodes.indexOf(other) < mapping.nodes.indexOf(parent)) && overlap(frame, positions.get(other.id)!))) throw new Error('No safe frame expansion');
      child = parent;
    }
  }
  return positions;
}

async function arrange(mapping: Mapping) {
  const containers = new Map<string, ElkNode>();
  const root: ElkNode = { id: 'root', children: [], layoutOptions: { 'elk.algorithm': 'box', 'elk.spacing.nodeNode': '48' } };
  containers.set(root.id, root);
  for (const item of mapping.nodes) {
    const isAgent = item.type === 'agent';
    const entry: ElkNode = isAgent ? { id: item.id, width: 210, height: 92 } : {
      id: item.id, children: [], edges: [], layoutOptions: { 'elk.algorithm': item.type === 'company' ? 'box' : 'layered', 'elk.direction': 'RIGHT', 'elk.padding': '[top=42,left=20,bottom=20,right=20]', 'elk.spacing.nodeNode': '28', 'elk.layered.spacing.nodeNodeBetweenLayers': '70' },
    };
    const parent = containers.get(item.parentId ?? root.id);
    if (!parent?.children) throw new Error('Missing flow frame');
    parent.children.push(entry);
    containers.set(item.id, entry);
  }
  const parents = new Map(mapping.nodes.map(item => [item.id, item.parentId]));
  for (const edge of mapping.edges) {
    const parent = parents.get(edge.source);
    if (parent && parent === parents.get(edge.target) && edge.data.kind !== 'peer') {
      containers.get(parent)?.edges?.push({ id: edge.id, sources: [edge.source], targets: [edge.target] } as ElkExtendedEdge);
    }
  }
  const positions = new Map<string, ElkNode>();
  const layoutFrame = async (frame: ElkNode): Promise<ElkNode> => {
    for (const child of frame.children ?? []) if (child.children) {
      const laidOut = await layoutFrame(child);
      child.width = laidOut.width; child.height = laidOut.height;
    }
    const result = await elk.layout({ ...frame, children: frame.children?.map(child => ({ id: child.id, width: child.width, height: child.height })) });
    for (const child of result.children ?? []) positions.set(child.id, child);
    return result;
  };
  await layoutFrame(root);
  return positions;
}

function FocusSelected({ point }: { point: { x: number; y: number } | null }) {
  const { setCenter, getZoom } = useReactFlow();
  const focus = () => { if (point) void setCenter(point.x, point.y, { zoom: Math.max(1, getZoom()), duration: 0 }); };
  return <Panel position="top-right"><button type="button" className={styles.focusSelected} disabled={!point} onClick={focus} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (!event.repeat) focus(); } }}>Focus selected</button></Panel>;
}

function MeasureLayout({ nodes }: { nodes: Node[] }) {
  const { optionsStore } = useReactFlowStoreApi();
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const state = optionsStore.getState();
      // Node ids are JSON strings; the library's selector-based update helper cannot quote them safely.
      const nodes = state.domNode?.querySelectorAll<HTMLDivElement>('.react-flow__node') ?? [];
      const updates = new Map([...nodes].flatMap(node => { const id = node.getAttribute('data-id'); return id ? [[id, { id, nodeElement: node, force: true }] as const] : []; }));
      if (updates.size) state.updateNodeInternals(updates);
    });
    return () => cancelAnimationFrame(frame);
  }, [optionsStore, nodes]);
  return null;
}

export function AgentFlowPreview({ graphId, workspace, nodes, countNodes, edges, focusId, selectedId, revealFocus, onSelect, onEdgeSelect, now }: Props) {
  const surface = useRef<HTMLElement>(null);
  const camera = useRef<Viewport | null>(null);
  const touchGoal = useRef<{ id: string; pointer: number; startX: number; startY: number; x: number; y: number; zoom: number; generation: number; mapping: Mapping } | null>(null);
  const touchGeneration = useRef(0);
  const structure = JSON.stringify([nodes.map(n => JSON.stringify([n.id, n.company, n.goal, n.role])).sort(), edges.map(e => JSON.stringify([e.id, e.from, e.to, e.kind])).sort()]);
  const mapping = useMemo(() => mapAgentFlow(nodes, edges), [structure]);
  const currentNodes = new Map(nodes.map(node => [node.id, node]));
  const [rendered, setRendered] = useState<{ mapping: Mapping; positions: Map<string, ElkNode> } | null>(null);
  const memory = useRef<typeof rendered>(null);
  const resetPending = useRef(false);
  const [resetCount, setResetCount] = useState(0);
  const [error, setError] = useState(false);
  const [keyboardNode, setKeyboardNode] = useState<string | null>(null);
  const storageKey = positionKey(graphId, workspace);
  const storage = () => { try { return window.localStorage; } catch { return null; } };
  const cancelTouch = () => { const active = touchGoal.current; touchGoal.current = null; touchGeneration.current++; if (!active || !memory.current || memory.current.mapping !== active.mapping) return; const point = memory.current.positions.get(active.id); if (!point) return; const next = { ...memory.current, positions: new Map(memory.current.positions) }; next.positions.set(active.id, { ...point, x: active.x, y: active.y }); memory.current = next; setRendered(next); };
  useLayoutEffect(() => { cancelTouch(); }, [mapping]);
  const reset = () => { cancelTouch(); const s = storage(); if (s) clearPositions(s, storageKey); setKeyboardNode(null); resetPending.current = true; setResetCount(count => count + 1); };
  useEffect(() => {
    let current = true; setError(false);
    arrange(mapping).then(value => { if (!current) return; try {
      const previous = memory.current, resetting = resetPending.current;
      const positions = previous && !resetting ? preservePositions(previous, mapping, value) : value;
      const s = storage(), saved = s && !resetting ? readPositions(s, storageKey) : [];
      for (const item of mapping.nodes) {
        if ((item.type !== 'agent' && item.type !== 'goal') || !item.parentId || previous?.positions.has(item.id)) continue;
        const scope = item.data as { company: string; goal: string };
        const key = item.type === 'goal' ? goalIdentity(scope.company, scope.goal) : identity(item.data as GraphNode);
        const record = saved.find(entry => entry.identity === key && entry.parent === item.parentId);
        const point = positions.get(item.id), parent = positions.get(item.parentId);
        if (record && point && parent && record.y >= 42 && record.x + (point.width ?? 0) <= (parent.width ?? 0) && record.y + (point.height ?? 0) <= (parent.height ?? 0) && (item.type !== 'goal' || goalFits(mapping, positions, item.id, record.x, record.y))) positions.set(item.id, { ...point, x: record.x, y: record.y });
      }
      const next = { mapping, positions }; resetPending.current = false; memory.current = next; setRendered(next);
    } catch { setError(true); } }, () => { if (current) setError(true); });
    return () => { current = false; };
  }, [mapping, resetCount]);
  const stale = !!rendered && (rendered.mapping !== mapping || error || resetPending.current);
  const lastRevealed = useRef<string | null>(null);
  useEffect(() => {
    if (!revealFocus || !focusId || stale || !rendered || lastRevealed.current === focusId) return;
    const frame = requestAnimationFrame(() => {
      const target = surface.current?.querySelector<HTMLElement>(`[data-flow-agent="${CSS.escape(focusId)}"]`);
      if (target) { target.focus(); lastRevealed.current = focusId; }
    });
    return () => cancelAnimationFrame(frame);
  }, [revealFocus, focusId, stale, rendered]);
  const displayed = rendered?.mapping ?? mapping;
  const displayKey = JSON.stringify([displayed.nodes.map(item => [item.id, item.parentId]), displayed.edges.map(edge => edge.id)]);
  const positions = rendered?.positions ?? null;
  const flowNodes: Node[] = positions ? displayed.nodes.map(item => {
    const position = positions.get(item.id)!;
    const agent = item.type === 'agent' ? (stale ? item.data as GraphNode : currentNodes.get((item.data as GraphNode).id) ?? item.data as GraphNode) : null;
    const scope = item.data as { company: string; goal?: string };
    const selection = agent?.activeSelection ?? agent?.selected;
    const meta = agent ? [agent.providerId, selection?.model, selection?.effort].filter((v): v is string => typeof v === 'string' && !!v.trim() && v.trim().toLowerCase() !== 'unknown').join(' · ') : '';
    const movable = (!!agent || item.type === 'goal') && !!item.parentId && !!storageKey && !stale;
    const scoped = agent ? [] : Array.from(new Map(countNodes.filter(n => n.company === scope.company && (item.type === 'company' || (n.role !== 'super' && n.goal === scope.goal))).map(n => [n.id, n])).values());
    const activeCount = scoped.filter(n => n.status === 'running').length, inputCount = scoped.filter(n => n.status === 'needs-input').length;
    return { id: item.id, parentId: item.parentId, type: agent ? 'default' : 'frame', position: { x: position.x ?? 0, y: position.y ?? 0 }, selected: movable && keyboardNode === item.id, draggable: movable, ...(item.type === 'goal' ? { dragHandle: `.${styles.goalHandle}` } : {}), ...(movable ? { extent: 'parent' as const } : {}), initialWidth: position.width, initialHeight: position.height, measured: { width: position.width, height: position.height },
      style: agent ? { width: 210, height: 92 } : { width: position.width, height: position.height },
      className: agent ? `${styles.card} ${styles[agent.status ?? 'unknown'] ?? styles.unknown}` : item.type === 'company' ? styles.company : styles.goal,
      data: { label: agent ? <div data-flow-agent={agent.id} data-flow-status={agent.status ?? 'unknown'} role="button" aria-label={`Inspect ${agent.title || 'Untitled session'}`} aria-disabled={stale} tabIndex={stale ? -1 : 0} onKeyDown={event => { if (!stale && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); event.stopPropagation(); onSelect(agent.id); } }}><strong title={agent.title || 'Untitled session'}>{agent.title || 'Untitled session'}</strong><span>{roleText(agent.role)} · {agentStatus(agent)}</span>{meta && <span title={meta}>{meta}</span>}<span>{agent.lastEventAt == null ? '' : ageText(agent.lastEventAt, now)}</span></div> : <><strong className={item.type === 'goal' ? styles.goalHandle : undefined}
        onTouchStartCapture={event => { if (movable && item.type === 'goal') event.stopPropagation(); }}
        onPointerDown={event => { if (event.pointerType !== 'touch' || !movable || item.type !== 'goal') return; event.stopPropagation(); if (touchGoal.current) { cancelTouch(); return; } event.currentTarget.setPointerCapture(event.pointerId); touchGoal.current = { id: item.id, pointer: event.pointerId, startX: event.clientX, startY: event.clientY, x: position.x ?? 0, y: position.y ?? 0, zoom: camera.current?.zoom ?? 1, generation: ++touchGeneration.current, mapping: displayed }; }}
        onPointerMove={event => { const active = touchGoal.current; if (!active || active.id !== item.id || active.pointer !== event.pointerId || active.generation !== touchGeneration.current || active.mapping !== displayed || stale || !memory.current || !item.parentId) return; event.stopPropagation(); const parent = memory.current.positions.get(item.parentId), point = memory.current.positions.get(item.id); if (!parent || !point) return; const x = Math.max(0, Math.min((parent.width ?? 0) - (point.width ?? 0), active.x + (event.clientX - active.startX) / active.zoom)), y = Math.max(42, Math.min((parent.height ?? 0) - (point.height ?? 0), active.y + (event.clientY - active.startY) / active.zoom)); if (!goalFits(displayed, memory.current.positions, item.id, x, y)) return; const next = { ...memory.current, positions: new Map(memory.current.positions) }; next.positions.set(item.id, { ...point, x, y }); memory.current = next; setRendered(next); }}
        onPointerUp={event => { const active = touchGoal.current; if (!active || active.id !== item.id || active.pointer !== event.pointerId || active.generation !== touchGeneration.current || active.mapping !== displayed) return; event.stopPropagation(); touchGoal.current = null; const point = memory.current?.positions.get(item.id), s = storage(); if (!stale && s && point && item.parentId && (point.x !== active.x || point.y !== active.y)) writeGoalPosition(s, storageKey, scope.company, scope.goal ?? '', item.parentId, { x: point.x ?? 0, y: point.y ?? 0 }); }}
        onPointerCancel={event => { const active = touchGoal.current; if (!active || active.id !== item.id || active.pointer !== event.pointerId) return; cancelTouch(); }}
      >{item.type === 'company' ? scope.company : scope.goal}</strong><span className={styles.frameCounts} aria-label={`${activeCount} active, ${inputCount} needs input`}>{activeCount} active · {inputCount} input</span></> } };
  }) : [];
  const currentEdges = new Map(edges.map(edge => [edge.id, edge]));
  const flowEdges: Edge[] = displayed.edges.map(edge => { const parallel = displayed.edges.filter(other => (other.source === edge.source && other.target === edge.target) || (other.source === edge.target && other.target === edge.source)); const index = parallel.findIndex(other => other.id === edge.id), original = currentEdges.get(edge.data.id) ?? edge.data; return { id: edge.id, type: 'parallel', source: edge.source, target: edge.target, data: { originalId: original.id, label: original.kind, offset: (index - (parallel.length - 1) / 2) * 26, edge: original, now, fromTitle: currentNodes.get(original.from)?.title ?? original.from, toTitle: currentNodes.get(original.to)?.title ?? original.to }, selectable: !stale }; });
  const firstFrame = positions && displayed.nodes.find(node => node.type === 'company');
  const origin = firstFrame && positions?.get(firstFrame.id);
  const focusNode = focusId && displayed.nodes.find(item => item.type === 'agent' && (item.data as GraphNode).id === focusId);
  let focusX = 105, focusY = 46;
  for (let item = focusNode || undefined; item; item = displayed.nodes.find(node => node.id === item?.parentId)) { const point = positions?.get(item.id); focusX += point?.x ?? 0; focusY += point?.y ?? 0; }
  const selectedNode = !stale && selectedId && displayed.nodes.find(item => item.type === 'agent' && (item.data as GraphNode).id === selectedId && nodes.some(node => node.id === selectedId));
  let selectedX = 105, selectedY = 46;
  for (let item = selectedNode || undefined; item; item = displayed.nodes.find(node => node.id === item?.parentId)) { const point = positions?.get(item.id); selectedX += point?.x ?? 0; selectedY += point?.y ?? 0; }
  const viewport = focusNode ? { x: (surface.current?.clientWidth ?? 800) / 2 - focusX, y: (surface.current?.clientHeight ?? 600) / 2 - focusY, zoom: 1 } : { x: 20 - (origin?.x ?? 0), y: 20 - (origin?.y ?? 0), zoom: 1 };
  return <section ref={surface} className={styles.preview} aria-label="Experimental agent flow" onKeyDownCapture={event => {
    if (stale || !storageKey || !(event.target instanceof HTMLElement) || !event.target.classList.contains('react-flow__node')) return;
    const id = event.target.getAttribute('data-id'), item = displayed.nodes.find(node => node.id === id);
    if (!item || (item.type !== 'agent' && item.type !== 'goal') || !item.parentId) return;
    if (event.key === 'Escape') { setKeyboardNode(null); event.target.blur(); return; }
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); if (!event.repeat) setKeyboardNode(current => current === id ? null : id); return; }
    const delta = event.key === 'ArrowLeft' ? [-5, 0] : event.key === 'ArrowRight' ? [5, 0] : event.key === 'ArrowUp' ? [0, -5] : event.key === 'ArrowDown' ? [0, 5] : null;
    if (!delta || keyboardNode !== id || !memory.current) return;
    event.preventDefault(); event.stopPropagation();
    cancelTouch();
    const point = memory.current.positions.get(item.id), parent = memory.current.positions.get(item.parentId);
    if (!point || !parent) return;
    const x = Math.max(0, Math.min((parent.width ?? 0) - (point.width ?? 0), (point.x ?? 0) + delta[0]));
    const y = Math.max(42, Math.min((parent.height ?? 0) - (point.height ?? 0), (point.y ?? 0) + delta[1]));
    if ((x === point.x && y === point.y) || (item.type === 'goal' && !goalFits(displayed, memory.current.positions, item.id, x, y))) return;
    const next = { ...memory.current, positions: new Map(memory.current.positions) }; next.positions.set(item.id, { ...point, x, y }); memory.current = next; setRendered(next);
    const s = storage(); if (s) { if (item.type === 'agent') writePosition(s, storageKey, item.data as GraphNode, item.parentId, { x, y }); else { const scope = item.data as { company: string; goal: string }; writeGoalPosition(s, storageKey, scope.company, scope.goal, item.parentId, { x, y }); } }
  }}>
    {error && <div className={styles.recovery} role="alert">The layout is out of date. <button type="button" onClick={reset}>Reset layout</button></div>}
    {!positions ? !error && <p role="status">Laying out agents…</p> : <ReactFlow key={displayKey} nodes={flowNodes} edges={flowEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} defaultViewport={camera.current ?? viewport} onMoveEnd={(_, value) => { camera.current = value; }} nodesDraggable={!stale && !!storageKey} nodesConnectable={false} onNodeDrag={(_, node) => { if (stale || !memory.current) return; const next = { ...memory.current, positions: new Map(memory.current.positions) }; const point = next.positions.get(node.id), item = displayed.nodes.find(value => value.id === node.id), x = node.position.x, y = Math.max(42, node.position.y); if (!point || !item || (item.type === 'goal' && !goalFits(displayed, next.positions, node.id, x, y))) return; next.positions.set(node.id, { ...point, x, y }); memory.current = next; setRendered(next); }} onNodeDragStop={(_, node) => { if (stale) return; const item = displayed.nodes.find(value => value.id === node.id), s = storage(); const point = memory.current?.positions.get(node.id); if (item?.parentId && s && point) { const position = { x: point.x ?? 0, y: point.y ?? 0 }; if (item.type === 'agent') writePosition(s, storageKey, item.data as GraphNode, item.parentId, position); else if (item.type === 'goal') { const scope = item.data as { company: string; goal: string }; writeGoalPosition(s, storageKey, scope.company, scope.goal, item.parentId, position); } } }} nodesFocusable={!stale} edgesFocusable={!stale} elementsSelectable={!stale} deleteKeyCode={null} onNodeClick={(_, item) => { if (stale) return; const original = displayed.nodes.find(node => node.id === item.id); if (original?.type === 'agent') onSelect((original.data as GraphNode).id); }} onEdgeClick={(_, item) => { if (!stale) onEdgeSelect(String(item.data?.originalId)); }}><Background /><Controls /><MiniMap className={styles.minimap} style={{ width: 148, height: 88 }} pannable zoomable ariaLabel="Diagram minimap" nodeColor="var(--fg)" nodeStrokeColor="var(--border)" maskColor="color-mix(in srgb, var(--bg) 75%, transparent)" /><Panel position="top-left">{!error && <button type="button" onClick={reset}>Reset layout</button>}<details className={styles.legend}><summary onKeyDown={event => { if (event.key === ' ') event.stopPropagation(); }}>Diagram legend</summary><section aria-label="Diagram legend"><p>Running, Needs input, Error, Stopped, Idle, Unknown</p><p>Solid: delegates; Dashed: reviews; Dotted: peer</p><p>Forward and reverse arrows show recent traffic; ? marks a pending reply.</p></section></details></Panel><FocusSelected point={selectedNode ? { x: selectedX, y: selectedY } : null} /><MeasureLayout nodes={flowNodes} /></ReactFlow>}
  </section>;
}
