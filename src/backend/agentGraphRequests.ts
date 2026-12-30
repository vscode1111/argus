import { detachedReceipts } from './detachedOwner';
import { canonicalSessionId } from '../shared/sessionId';
import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import type { WebSocket } from 'ws';
import { CONFIG_PATH } from './config';
import { AgentGraph, type StoredGraph, type GraphNode } from './agentGraph';
import { bounded, name, sessionId, choice, kinds, type EdgeKind } from './agentGraphValidation';
import { listAgentStates, findAgentState } from './channel';
import { onAgentGraphChange, projectAgentState } from './agentGraphLive';
import { provider } from './providers/registry';
import { readSessionTotals, type SessionTotals } from './sessionStats';
import { checkApprovalRelationshipMutation, hasApprovalHost } from './managedApproval';
import { liveRelay } from './liveRelay';
import { hubInterlock, hubInterlockActive } from './hubInterlock';
import { sameWorkspace } from './providers/store';

interface Filter { company?: string; goal?: string }
interface Revision { epoch: string; seq: number }
type Snapshot = ReturnType<AgentGraphService['filter']>;
const subscribersLimit = 256;
export class AgentGraphService {
  private stored: StoredGraph;
  private epoch = randomUUID(); private seq = 0; private signature = '';
  private timer?: NodeJS.Timeout;
  private publishing = false; private dirty = false; private closed = false;
  private subscriptions = new Map<WebSocket, { filter: Filter; snapshot?: Snapshot; refreshTitles?: boolean }>();
  private closeHandlers = new Map<WebSocket, () => void>();
  private unsubscribe: (() => void)[];
  private titles = new Map<string, { title: string; updatedAt?: number }>();
  private knownIds = new Set<string>();
  private refreshing?: Promise<Snapshot>;
  constructor(readonly store: AgentGraph, private states = listAgentStates,
    private readTitles = (providerId: string, workspace: string, ids: readonly string[]) => provider(providerId).listTitles(workspace, ids)) {
    this.stored = store.snapshot({ projectSuper: true });
    this.unsubscribe = [store.onChange(() => { this.stored = store.snapshot({ projectSuper: true }); this.schedule(); }), onAgentGraphChange((state, event) => {
      // A pre-write terminal ends the panel's staged turn without answering a forward.
      if (state?.sessionId && (event?.type === 'done' && event.unwritten !== true ||
        event?.type === 'error' || event?.type === 'interaction' && event.request)
        && this.stored.edges.some(e => e.to === state.sessionId && e.forward?.awaitingReply)) store.resolveForward(state.sessionId);
      if (event?.type === 'sessionRenamed' && typeof event.id === 'string') {
        if (!this.knownIds.has(event.id)) return;
        if (typeof event.title === 'string') this.titles.set(event.id, { title: event.title.slice(0, 200), updatedAt: this.titles.get(event.id)?.updatedAt }); else this.titles.delete(event.id);
      }
      if (state?.sessionId && (event?.type === 'sessionId' || event?.type === 'sessionAttached')) this.titles.delete(state.sessionId);
      this.schedule();
    })];
  }
  capability() {
    const receipts = detachedReceipts(this.store.file);
    const pilot = hubInterlockActive() && hubInterlock().store.companyMode('scub111g').mode !== 'legacy';
    return { version: 1, storeId: this.stored.storeId, orchestration: 1, ...(receipts && { detachedSend: 2 }),
      ...(pilot && receipts && { teamAdapter: 1 }),
      ...(liveRelay(this.store)?.available() && { ownerRelay: 1 }),
      ...(receipts?.idleEnabled && { sendWhenIdle: 1 }),
      ...(this.store.sealedVersion && receipts ? { workerSlots: { version: 1, work: 1, review: 2 } } : {}),
      scopeArchive: 1, superRegistration: 1 };
  }
  isExpandedWorker(id: string | undefined): boolean {
    return !!id && this.stored.scopes.some(scope => scope.data?.reviewSlots === 2 &&
      Object.values(scope.data.workers).some(worker => worker.sessionId === id && worker.role !== 'orchestrator'));
  }
  private async refreshTitles(nodes: GraphNode[], force?: ReadonlySet<string>) {
    const needed = nodes.filter(node => force?.has(node.id) || !this.titles.has(node.id));
    const requested = new Map<string, { title: string; updatedAt?: number }>();
    const groups = new Map<string, { providerId: string; workspace: string; ids: string[] }>();
    for (const node of needed) {
      const previous = this.titles.get(node.id);
      const entry = { title: previous?.title ?? node.title, updatedAt: previous?.updatedAt };
      this.titles.set(node.id, entry);
      requested.set(node.id, entry);
      const key = JSON.stringify([node.providerId, node.workspace]);
      let group = groups.get(key);
      if (!group) {
        group = { providerId: node.providerId, workspace: node.workspace, ids: [] };
        groups.set(key, group);
      }
      group.ids.push(node.id);
    }
    const queue = [...groups.values()];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let group = queue.shift(); group; group = queue.shift()) {
        try {
          for (const session of await this.readTitles(group.providerId, group.workspace, group.ids)) {
            const entry = requested.get(session.id);
            if (entry && this.titles.get(session.id) === entry) {
              entry.title = session.title.slice(0, 200);
              if (typeof session.updatedAt === 'number') entry.updatedAt = session.updatedAt;
            }
          }
        }
        catch { /* Stored metadata is a fallback, never a reason to start execution. */ }
      }
    }));
  }
  private async current() {
    // Frequent status/stream updates consume memory facts, never native history.
    const stored = this.stored; const states = this.states();
    const ids = new Set(stored.nodes.map(n => n.id)); for (const id of this.titles.keys()) if (!ids.has(id)) this.titles.delete(id);
    this.knownIds = ids;
    let totals: Record<string, SessionTotals> = {};
    try { totals = readSessionTotals(stored.nodes.map(node => node.id), states); } catch { /* Statistics are optional; graph controls remain usable. */ }
    const slots = new Map(stored.scopes.filter(scope => scope.data?.reviewSlots === 2)
      .flatMap(scope => Object.entries(scope.data!.workers).flatMap(([key, worker]) =>
        worker.sessionId && worker.role !== 'orchestrator' ? [[worker.sessionId, { key, focus: worker.focus }] as const] : [])));
    const nodes = stored.nodes.map(node => ({ ...node, workerSlot: slots.get(node.id),
      title: this.titles.get(node.id)?.title ?? node.title, transcriptAt: this.titles.get(node.id)?.updatedAt ?? null,
      ...projectAgentState(states.find(s => s.sessionId === node.id)), sessionTotals: totals[node.id] ?? null }));
    const value = { ...stored, nodes };
    const signature = JSON.stringify(value); if (Buffer.byteLength(signature) > 4 * 1024 * 1024) throw Error('graph_snapshot_limit');
    if (signature !== this.signature) { this.signature = signature; this.seq++; }
    return { ...value, revision: { epoch: this.epoch, seq: this.seq } };
  }
  private refresh(): Promise<Snapshot> {
    return this.refreshing ?? (this.refreshing = this.current().finally(() => { this.refreshing = undefined; }));
  }
  filter(snapshot: Omit<StoredGraph, 'nodes'> & { nodes: (StoredGraph['nodes'][number] & ReturnType<typeof projectAgentState> & { transcriptAt?: number | null; sessionTotals?: SessionTotals | null; workerSlot?: { key: string; focus?: string } })[]; revision: Revision }, filter: Filter = {}) {
    const matches = (company: string, goal: string) => (!filter.company || company === filter.company) && (!filter.goal || goal === filter.goal);
    let scopes = snapshot.scopes.filter(s => matches(s.company, s.goal)).map(scope => scope.data?.orchestratorConfiguration ? { ...scope, data: { ...scope.data, coordinatorConfiguration: scope.data.orchestratorConfiguration } } : scope);
    let eligibleNodes = snapshot.nodes;
    if (matches('scub111g', filter.goal ?? '') && hubInterlockActive()) {
      const store = hubInterlock().store;
      if (store.companyMode('scub111g').mode !== 'legacy') {
        const managed = new Map(store.companyNodes('scub111g').map(binding => [binding.identity.key, binding]));
        const visible = new Set([...managed.values()].filter(binding => binding.node.role === 'super').map(binding => binding.identity.key));
        scopes = scopes.flatMap(scope => {
          if (scope.company !== 'scub111g') return [scope];
          if (!scope.data) return [];
          const workers = Object.fromEntries(Object.entries(scope.data.workers).flatMap(([key, worker]) => {
            const binding = worker.sessionId && managed.get(worker.sessionId);
            if (!binding || binding.node.team !== scope.goal || binding.node.nodeKey !== key || binding.node.role !== worker.role
              || binding.identity.mode !== worker.mode || !binding.identity.mode || !binding.identity.selection
              || !sameWorkspace(binding.node.workspace, worker.workspace)) return [];
            const selection = binding.identity.selection;
            if (selection.providerId !== worker.providerId || selection.model !== worker.model || selection.effort !== worker.effort) return [];
            visible.add(binding.identity.key);
            return [[key, { ...worker, thinking: selection.thinking, ...(binding.node.focus && { focus: binding.node.focus }) }]];
          }));
          return Object.keys(workers).length ? [{ ...scope, data: { ...scope.data, workers } }] : [];
        });
        eligibleNodes = eligibleNodes.filter(node => node.company !== 'scub111g' || visible.has(node.id) || node.ordinarySuper);
      }
    }
    const members = new Set(scopes.flatMap(s => s.data ? [...Object.values(s.data.workers).map(w => w.sessionId), s.data.orchestratorConfiguration?.sessionId] : []).filter((id): id is string => typeof id === 'string'));
    const nodes = eligibleNodes.filter(n => matches(n.company, n.goal) || members.has(n.id)); const ids = new Set(nodes.map(n => n.id));
    return { ...snapshot, nodes, edges: snapshot.edges.filter(e => ids.has(e.from) && ids.has(e.to)), scopes };
  }
  private send(ws: WebSocket, value: object) {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > 1024 * 1024) { ws.close(1009, 'Graph client is too slow'); return; }
    ws.send(JSON.stringify(value));
  }
  async get(ws: WebSocket, requestId: string, filter: Filter, subscribe: boolean, observedId?: string): Promise<void> {
    if (subscribe && !this.subscriptions.has(ws) && this.subscriptions.size >= subscribersLimit) throw Error('graph_busy');
    let subscription = this.subscriptions.get(ws);
    if (subscribe) {
      if (!subscription) {
        subscription = { filter, refreshTitles: true }; this.subscriptions.set(ws, subscription);
        const close = () => { this.subscriptions.delete(ws); this.closeHandlers.delete(ws); };
        this.closeHandlers.set(ws, close); ws.once('close', close);
      }
      subscription.filter = filter; subscription.snapshot = undefined;
    } else this.detach(ws);
    try {
      // A subscriber can render stored titles immediately and receive native titles in a diff.
      let snapshot = this.filter(await this.refresh(), filter);
      if (!subscribe) {
        await this.refreshTitles(snapshot.nodes);
        snapshot = this.filter(await this.refresh(), filter);
      }
      const state = observedId ? this.states().find(s => s.sessionId === observedId) : undefined;
      const observation = observedId ? { sessionId: observedId, ...projectAgentState(state),
        ...(state ? { providerId: state.selection.providerId, workspace: state.workspaceDir } : {}) } : undefined;
      this.send(ws, { type: 'agentGraph', requestId, ok: true, snapshot, ...(observation ? { observation } : {}) });
      if (subscribe && this.subscriptions.get(ws) === subscription) { subscription!.snapshot = snapshot; this.schedule(); }
    } catch (error) { if (subscribe) this.detach(ws); throw error; }
  }
  private schedule() {
    this.dirty = true;
    if (this.closed || this.timer || this.publishing || !this.subscriptions.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined; this.publishing = true; this.dirty = false;
      void this.publish().catch(() => {
        for (const ws of this.subscriptions.keys()) this.send(ws, { type: 'agentGraph', ok: false, error: { code: 'graph_refresh_failed', message: 'Refresh the graph snapshot' } });
      }).finally(() => { this.publishing = false; if (this.dirty) this.schedule(); });
    }, 25); this.timer.unref();
  }
  private async publish() {
    const base = await this.refresh(); const visible = new Map<string, GraphNode>();
    const refreshTitles = new Set<string>();
    for (const sub of this.subscriptions.values()) {
      for (const node of this.filter(base, sub.filter).nodes) {
        visible.set(node.id, node);
        if (sub.refreshTitles) refreshTitles.add(node.id);
      }
      sub.refreshTitles = false;
    }
    await this.refreshTitles([...visible.values()], refreshTitles);
    const current = await this.refresh();
    for (const [ws, sub] of this.subscriptions) {
      const before = sub.snapshot; if (!before) continue;
      const after = this.filter(current, sub.filter);
      const upsert: Record<string, unknown[]> = {}, remove: Record<string, string[]> = {};
      for (const key of ['nodes', 'edges', 'scopes'] as const) {
        const id = (v: unknown) => { const item = v as { id?: string; company?: string; goal?: string }; return item.id ?? JSON.stringify([item.company, item.goal]); };
        const old = new Map(before[key].map(value => [id(value), JSON.stringify(value)]));
        const now = new Set(after[key].map(id)); upsert[key] = after[key].filter(v => old.get(id(v)) !== JSON.stringify(v)); remove[key] = [...old.keys()].filter(id => !now.has(id));
      }
      if (before.storeId !== after.storeId || before.storeRevision !== after.storeRevision ||
        Object.values(upsert).some(v => v.length) || Object.values(remove).some(v => v.length)) {
        this.send(ws, { type: 'agentGraph', baseRevision: before.revision, revision: after.revision,
          storeId: after.storeId, storeRevision: after.storeRevision, upsert, remove }); sub.snapshot = after;
      }
    }
  }
  private detach(ws: WebSocket) { const close = this.closeHandlers.get(ws); if (close) ws.removeListener('close', close); this.closeHandlers.delete(ws); this.subscriptions.delete(ws); }
  dispose() { this.closed = true; if (this.timer) clearTimeout(this.timer); for (const remove of this.unsubscribe) remove(); for (const ws of this.subscriptions.keys()) this.detach(ws); }
}
let service: AgentGraphService | undefined;
let graphBinding: { path: string; dev: bigint; ino: bigint } | undefined;
export function agentGraphPath(): string {
  return process.env.ARGUS_GRAPH_DB || path.join(path.dirname(CONFIG_PATH), 'agent-graph.sqlite');
}
export function bindAgentGraphPath(file: string): void {
  const canonical = fs.realpathSync(file), stat = fs.statSync(canonical, { bigint: true });
  if (stat.nlink !== 1n) throw Error('graph_runtime_hardlinks_unsupported');
  if (stat.dev === 0n || stat.ino === 0n) throw Error('graph_runtime_identity_unavailable');
  if (graphBinding && (graphBinding.path !== canonical || graphBinding.dev !== stat.dev || graphBinding.ino !== stat.ino)) throw Error('graph_runtime_store_mismatch');
  graphBinding ??= { path: canonical, dev: stat.dev, ino: stat.ino };
}
/** The service only if this process already opened it: never creates, opens or initializes the store. */
export function initializedAgentGraphService(): AgentGraphService | undefined { return service; }
export function agentGraphService(): AgentGraphService {
  const file = agentGraphPath();
  if (service) { bindAgentGraphPath(file); return service; }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, 'a'));
  bindAgentGraphPath(file);
  const graph = new AgentGraph(graphBinding!.path);
  graph.setRuntimeGuard(() => { bindAgentGraphPath(file); bindAgentGraphPath(agentGraphPath()); });
  return service = new AgentGraphService(graph);
}
export async function handleAgentGraphRequest(ws: WebSocket, message: Record<string, unknown>): Promise<boolean> {
  if (!['linkAgents', 'unlinkAgents', 'getAgentGraph', 'setAgentEdgePush'].includes(String(message.type))) return false;
  const requestId = typeof message.requestId === 'string' && message.requestId.length <= 128 ? message.requestId : undefined;
  try {
    if (!requestId) throw Error('graph_invalid_request'); const graph = agentGraphService();
    if (message.type === 'getAgentGraph') {
      if (message.subscribe !== undefined && typeof message.subscribe !== 'boolean') throw Error('graph_invalid_request');
      await graph.get(ws, requestId, { ...(message.company === undefined ? {} : { company: name(message.company) }), ...(message.goal === undefined ? {} : { goal: name(message.goal) }) }, message.subscribe === true, message.sessionId === undefined ? undefined : sessionId(message.sessionId));
    } else {
      const parent = sessionId(message.parent), child = sessionId(message.child), kind = choice(message.kind, kinds);
      const supplied = message.agentToken !== undefined; const caller = supplied ? findAgentState(message.agentToken) : undefined;
      if (!supplied && kind !== 'peer' && !hasApprovalHost(ws) && graph.isExpandedWorker(child)) throw Error('graph_forbidden');
      if (supplied) {
        if (!caller?.sessionId || (kind === 'peer' ? ![parent, child].includes(caller.sessionId) : parent !== caller.sessionId)) throw Error('graph_forbidden');
        if (message.nodes !== undefined) throw Error('graph_forbidden');
        if (message.type === 'linkAgents' && kind !== 'peer' && !graph.store.snapshot().edges.some(e => e.from === parent && e.to === child && e.kind === kind)) throw Error('graph_assignment_required');
      }
      const nodes = message.type === 'linkAgents' && message.nodes !== undefined ? message.nodes : [];
      if (!Array.isArray(nodes) || nodes.length > 2 || nodes.some(n => ![parent, child].includes(canonicalSessionId((n as { id?: string })?.id ?? '')))) throw Error('graph_invalid_nodes');
      checkApprovalRelationshipMutation(ws, graph.store, parent, child, kind, caller, nodes);
      if (message.type === 'setAgentEdgePush') {
        graph.store.configurePush(parent, child, kind, message.push, message.expectedStoreRevision as number);
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentGraph', requestId, ok: true }));
      } else if (message.type === 'linkAgents') {
        const edge = graph.store.link(parent, child, kind as EdgeKind, nodes, message.role === undefined ? undefined : bounded(message.role, 40));
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentGraph', requestId, ok: true, edge }));
      } else { graph.store.unlink(parent, child, kind as EdgeKind); if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentGraph', requestId, ok: true })); }
    }
  } catch (error) {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'agentGraph', requestId, ok: false, error: { code: error instanceof Error && /^graph_|^invalid_graph_/.test(error.message) ? error.message : 'graph_request_failed', message: 'Cannot apply graph request' } }));
  }
  return true;
}
