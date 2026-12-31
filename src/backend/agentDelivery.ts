import type { AgentGraph, GraphEdge, GraphNode, StoredGraph } from './agentGraph';
import type { SessionState } from './sessionState';
import type { SendAdmission, TurnInput } from './providers/types';
import { AdmissionCancelled, StoppedBeforeTurnWrite } from './providers/types';
import { trackReportRetry } from './providers/nativeInput';
import { SuperInbox, type SuperNotice } from './superInbox';
import type { SuperOwner } from './superOwnership';
import { withAutomaticMarker } from './automaticMarker';
import { projectAgentState, agentRetryPending } from './agentGraphLive';
import { sameWorkspace } from './providers/store';
import { isProtectedApproval, managedApprovalWakeups } from './managedApproval';
import { randomUUID } from 'crypto';
import { graphDraining } from './graphDrain';
import { hubApprovedMode, hubInterlockEnabled, HubStartRefused, HubWriteRefused, markedAsFreeze } from './hubInterlock';

interface Dependencies {
  states(): SessionState[];
  acquire(node: GraphNode, settled?: () => void): { state: SessionState; retain?(): boolean; release(force?: boolean): boolean | void };
  send(state: SessionState, input: TurnInput, admission: SendAdmission): Promise<void>;
  now?(): number;
  // Optional supervised dispatch. When supplied, an unavailable owner leaves the notice pending.
  superAdmission?: { acquire(node: GraphNode): { owner: SuperOwner; valid(): boolean } | undefined };
}
const StateRef = (globalThis as unknown as { WeakRef: new<T extends object>(value: T) => { deref(): T | undefined } }).WeakRef;
const DISPATCH_LOCK_RETRY_MS = 1000;
interface Report {
  generation: object; source: { deref(): SessionState | undefined }; question?: string;
  error: boolean; end: boolean; milestone: boolean; due: number; version: number;
  /** Interlock only: this report's own identity, kept across retries of it and never reused by a later one. */
  id?: string;
  /** Interlock only: facts that arrived while this report was being sent; they become the next report. */
  next?: Report;
}
type ApprovalTarget = ReturnType<typeof managedApprovalWakeups>[number];
interface ApprovalHead { id: string; due: number; targets: ApprovalTarget[]; attempted: Set<string> }
const origins = new WeakMap<SessionState, boolean>();
export const DELIVERY_LIMITS = { coalesce: 2000, interval: 5000, reports: 4000, concurrent: 4 };
/**
 * Local entry refusals that an owner action clears (thaw, import or abort of a transition): a report refused with one
 * waits, with no time limit, until it is delivered or the owner stops the parent (SP-A6, supervisor decision 2026-12-27).
 * A refusal with the interlock's own mark (`markedAsFreeze`: the unbound proof held, or a rollback to legacy since the
 * route's read, SP-A6d) is kept too: the next attempt routes afresh.
 */
const KEPT_ENTRY_REFUSALS = new Set(['hub_company_frozen', 'hub_identity_pending']);
const keptEntryRefusal = (error: HubStartRefused) => KEPT_ENTRY_REFUSALS.has(error.code) || markedAsFreeze(error);
/** The interlock's own vetoes at the frame (SP-A6); a provider's target check is not one of them. */
const FRAME_VETOES = new Set(['hub_company_frozen', 'hub_identity_changed', 'hub_identity_unavailable']);
let active: AgentDelivery | undefined;
export function installAgentDelivery(value: AgentDelivery | undefined) { active = value; }
export function deliveryMetadata(state: SessionState, event: Record<string, unknown>) { return active?.metadata(state, event) ?? event; }
export function stopAgentDelivery(state: SessionState) { active?.stop(state); }
export function pendingOwnerStopId(state: SessionState) { return active?.pendingStopId(state); }
export function resumeAgentDelivery(state: SessionState, attemptId: string) { return active?.resume(state, attemptId) === true; }
export function hasQueuedAgentPush(ids: ReadonlySet<string>) { return active?.hasQueuedPush(ids) ?? false; }
export function pendingGraphDelivery() { return active?.pendingCount() ?? 0; }
/** A queued report, kept, due or not yet attempted, holds the daemon past its idle timeout, interlock on or off (SP-A6). */
export function hasQueuedGraphReports() { return active?.hasReports() ?? false; }
export function resumeGraphDelivery() { if (active) void active.flush(); }
export function hasAgentDeliveryFor(store: AgentGraph) { return !!active && active.store === store && !active.isClosed(); }
export function manualAgentInput(state: SessionState) { origins.delete(state); active?.manual(state); }
export function scheduledRetry(state: SessionState) { return !!(agentRetryPending(state) || state.errorRetry?.pending || state.watchdog?.state.retrying); }

// Graph snapshots are cached on store mutations; stream traffic never reads SQLite.
export class AgentDelivery {
  private graph: StoredGraph;
  private generations = new Map<string, object>();
  private reports = new Map<string, Report>();
  // Locally consumed reports still participate in validation, but never in scheduling.
  private localInFlight = new Map<string, { report: Report; replace(source: SessionState): boolean }>();
  private readonly pendingOwnerStops = new Map<string, { id: string; state: { deref(): SessionState | undefined } }>();
  private approvals = new Map<SessionState, ApprovalHead>();
  private lastAttempt = new Map<string, number>();
  private turns = new WeakMap<SessionState, { ended: boolean; question?: string }>();
  private busy = new Map<string, string>();
  private superInbox?: SuperInbox;
  private superLockRetry?: NodeJS.Timeout;
  private superPushes: SuperNotice[] = [];
  private superTargets = new Map<string, GraphNode>();
  private superRetryAt = new Map<string, number>();
  private superInFlight = new Set<string>();
  // With the interlock: parent reports a send is carrying right now.
  private sending = new WeakSet<Report>();
  // With the interlock: attempts of a still-pending notice whose earlier operation was proven unwritten.
  private superAttempts = new Map<string, number>();
  private owners = new Map<SessionState, ReturnType<Dependencies['acquire']>>();
  private timer?: NodeJS.Timeout;
  private timerDue?: number;
  private closed = false;
  private unsubscribe: () => void;
  private readonly now: () => number;
  private readonly limits;
  isClosed() { return this.closed; }
  pendingCount() { return this.superPushes.length + this.reports.size + this.approvals.size + this.busy.size; }
  hasReports() { return !this.closed && this.reports.size > 0; }
  constructor(readonly store: AgentGraph, private deps: Dependencies, limits: Partial<typeof DELIVERY_LIMITS> = {},
    private readonly dispatchSuper = false, intakeSuper = false) {
    this.limits = { ...DELIVERY_LIMITS, ...limits }; this.now = deps.now ?? Date.now;
    this.graph = store.snapshot(); this.sync(); this.unsubscribe = store.onChange(() => this.sync());
    if (dispatchSuper || intakeSuper) this.ownSuperDispatch(new SuperInbox(store.file));
  }
  private ownSuperDispatch(inbox: SuperInbox) {
    if (this.closed) return;
    if (!inbox.tryOwnDispatch()) {
      this.superLockRetry = setTimeout(() => this.ownSuperDispatch(inbox), DISPATCH_LOCK_RETRY_MS);
      this.superLockRetry.unref();
      return;
    }
    this.superInbox = inbox;
    this.superPushes = inbox.pending();
    this.refreshSuperTargets();
    this.schedule();
  }
  private sync() {
    const before = new Map(this.graph.edges.map(e => [e.id, e])); this.graph = this.store.snapshot();
    const ids = new Set(this.graph.edges.map(e => e.id));
    for (const id of this.generations.keys()) if (!ids.has(id)) { this.generations.delete(id); this.dropReport(id); this.lastAttempt.delete(id); }
    for (const edge of this.graph.edges) {
      if (!this.generations.has(edge.id) || JSON.stringify(before.get(edge.id)?.push) !== JSON.stringify(edge.push)) {
        this.generations.set(edge.id, {}); this.dropReport(edge.id);
      }
      if (this.graph.nodes.find(n => n.id === edge.from)?.userStopped) this.dropReport(edge.id);
    }
    this.refreshSuperTargets();
    for (const [state, head] of this.approvals) this.refreshApproval(state, head);
    this.schedule();
  }
  private dropReport(id: string) {
    this.reports.delete(id);
    this.localInFlight.delete(id);
  }
  private hasPendingOwnerStop(id: string, states?: SessionState[]) {
    const stop = this.pendingOwnerStops.get(id);
    if (!stop) return false;
    const state = stop.state.deref();
    if (state?.sessionId === id && (states ?? this.deps.states()).includes(state)) return true;
    this.pendingOwnerStops.delete(id);
    return false;
  }
  pendingStopId(state: SessionState) {
    const id = state.sessionId;
    if (!id || !this.hasPendingOwnerStop(id)) return;
    const stop = this.pendingOwnerStops.get(id);
    if (stop?.state.deref() === state) return stop.id;
  }
  private stopped(id: string, states?: SessionState[]) {
    return this.hasPendingOwnerStop(id, states) || this.graph.nodes.find(node => node.id === id)?.userStopped === true;
  }
  stop(state: SessionState) {
    const id = state.sessionId;
    const stopLocally = hubInterlockEnabled();
    const target = this.graph.nodes.find(node => node.id === id);
    const dropReports = () => {
      for (const edge of this.graph.edges) if (edge.from === id) this.dropReport(edge.id);
    };
    // The interlock-on handler stops the provider even when graph bookkeeping fails.
    const attempt = stopLocally && target ? { id: randomUUID(), state: new StateRef(state) } : undefined;
    if (stopLocally) {
      if (target && attempt) this.pendingOwnerStops.set(target.id, attempt);
      dropReports();
    }
    try {
      if (target) this.store.setUserStopped(target.id, true, attempt && (() => {
        if (this.pendingOwnerStops.get(target.id) !== attempt) return;
        // A graph listener can fail after the commit. Keep scheduling fenced by the committed flag.
        target.userStopped = true;
        this.pendingOwnerStops.delete(target.id);
      }));
    } catch (error) {
      if (stopLocally) this.schedule();
      throw error;
    }
    dropReports();
    this.schedule();
  }
  manual(state: SessionState) {
    origins.delete(state);
    const id = state.sessionId;
    // Ordinary owner input can clear a durable Stop, but leaves an uncommitted Stop fenced.
    if (id && !this.hasPendingOwnerStop(id) && this.graph.nodes.find(node => node.id === id)?.userStopped) {
      this.store.setUserStopped(id, false);
    }
  }
  resume(state: SessionState, attemptId: string): boolean {
    const id = state.sessionId;
    if (!id || this.pendingStopId(state) !== attemptId) return false;
    const attempt = this.pendingOwnerStops.get(id);
    const target = this.graph.nodes.find(node => node.id === id);
    let resumed = false;
    try {
      this.store.setUserStopped(id, false, () => {
        if (this.pendingOwnerStops.get(id) !== attempt) return;
        if (target) target.userStopped = false;
        this.pendingOwnerStops.delete(id);
        resumed = true;
      });
    } catch (error) {
      if (!resumed) throw error;
      state.sendLog?.('error', `Resume: agent graph notification failed: ${(error as Error).message}`);
    }
    if (resumed) this.schedule();
    return resumed;
  }
  observe(state: SessionState, event: Record<string, unknown>) {
    this.observeApproval(state, event);
    if (this.closed || !state.sessionId) return;
    if (['done', 'error', 'interaction_resolved', 'bgTasks', 'clear'].includes(String(event.type)))
      for (const [parent, owned] of this.owners) if (owned.release()) this.owners.delete(parent);
    const child = state.sessionId;
    let turn = this.turns.get(state); if (!turn) { turn = { ended: false }; this.turns.set(state, turn); }
    if (event.type === 'thinking_start') { turn.ended = false; this.schedule(); return; }
    if (event.type === 'interaction_resolved') {
      for (const [id, report] of this.reports) if (report.source.deref() === state && report.question === event.id) {
        // Only the question is retired: facts that arrived while this report was being sent stay owed.
        report.question = undefined; report.version++;
        if (!report.end && !report.error && !report.milestone) { if (report.next) this.reports.set(id, report.next); else this.reports.delete(id); }
      }
      if (this.graph.edges.some(e => e.to === child && e.reverse?.questionId === event.id && e.reverse?.awaitingReply)) this.store.resolveReverse(child, String(event.id));
      if (turn.question === event.id) turn.question = undefined;
      this.schedule(); return;
    }
    const request = event.request as { id?: string; kind?: string } | undefined;
    // An approval that is not a protected managed approval (a Codex orchestrator's command, or any approval while managed
    // approvals are off) is owed to the parent like a question: nothing else wakes it, and the child waits on it.
    const question = event.type === 'interaction' && request?.id && (request.kind === 'question'
      || request.kind === 'approval' && state.interaction?.id === request.id && !isProtectedApproval(state)) ? request.id : undefined;
    const error = event.type === 'error' || event.type === 'retry_status' && event.timedOut === true;
    const end = event.type === 'done' && event.unwritten !== true && !turn.ended;
    const call = event.call as { outcome?: string; error?: boolean } | undefined;
    const milestone = event.type === 'tool_end' && (call?.outcome === 'failure' || call?.error === true);
    if (event.type === 'done') turn.ended = true;
    if (question && turn.question === question) { this.schedule(); return; }
    if (question) turn.question = question;
    if (!question && !error && !end && !milestone) { if (['interaction', 'bgTasks', 'retry_status', 'clear', 'sessionId', 'sessionAttached'].includes(String(event.type))) this.schedule(); return; }
    for (const edge of this.graph.edges) {
      if (edge.kind === 'peer' || edge.to !== child || this.stopped(edge.from)) continue;
      const push = edge.push!; const q = !!question && push.questions, e = error && push.errors, d = end && push.turnEnd, m = milestone && push.milestones.includes('tool-failure');
      if (!q && !e && !d && !m) continue;
      const consumed = this.localInFlight.get(edge.id);
      if (consumed && !consumed.replace(state)) continue;
      let report = this.reports.get(edge.id);
      if (!report) {
        if (this.reports.size >= this.limits.reports) continue;
        report = this.newReport(edge, state);
        this.reports.set(edge.id, report);
      } else if (this.sending.has(report)) {
        // The send in flight goes stale; its refusal retires only its own facts, never these.
        report.version++;
        report = report.next ??= this.newReport(edge, state);
      }
      report.version++; if (q) report.question = question; report.error ||= e; report.end ||= d; report.milestone ||= m;
    }
    this.schedule();
  }
  private newReport(edge: GraphEdge, state: SessionState): Report {
    const report: Report = { generation: this.generations.get(edge.id)!, source: new StateRef(state),
      error: false, end: false, milestone: false, due: this.now() + this.limits.coalesce, version: 0 };
    if (hubInterlockEnabled()) report.id = randomUUID();
    return report;
  }
  private observeApproval(state: SessionState, event: Record<string, unknown>): void {
    if (this.closed || !this.store.sealedVersion) return;
    const head = this.approvals.get(state);
    if ((event.type === 'interaction_resolved' && event.id === head?.id) || ['done', 'error', 'clear'].includes(String(event.type))) {
      if (this.approvals.delete(state)) this.schedule();
      return;
    }
    if (event.type !== 'interaction' && event.type !== 'approvalTurnProven') return;
    const request = state.interaction;
    if (!state.sessionId || request?.kind !== 'approval' || request.operation?.kind !== 'command' ||
        !/^[0-9a-f-]{36}$/.test(request.id) || process.env.ARGUS_MANAGED_APPROVALS !== '1') {
      if (this.approvals.delete(state)) this.schedule();
      return;
    }
    if (!head && this.approvals.size >= this.limits.reports) return;
    const current = head?.id === request.id ? head : { id: request.id, due: this.now() + this.limits.coalesce, targets: [], attempted: new Set<string>() };
    this.approvals.set(state, current);
    this.refreshApproval(state, current);
    this.schedule();
  }
  private refreshApproval(state: SessionState, head: ApprovalHead): void {
    try { head.targets = managedApprovalWakeups(this.store, state, head.id); }
    catch { head.targets = []; } // Graph or owner uncertainty cannot authorize a wake-up.
  }
  pending(parent: string) {
    const ids = new Set(this.graph.edges.filter(e => e.kind !== 'peer' && e.from === parent).map(e => e.to));
    const states = this.deps.states(); let pending = 0, unknown = 0;
    for (const id of ids) {
      const state = states.find(s => s.sessionId === id);
      if (!state) { unknown++; continue; }
      if (state.interaction || state.pendingBgTasks.size || scheduledRetry(state) || projectAgentState(state).status === 'running'
        || this.graph.edges.some(e => e.from === parent && e.to === id && this.reports.has(e.id))) pending++;
    }
    return { pendingAgentChildren: pending, unknownAgentChildren: unknown };
  }
  metadata(state: SessionState, event: Record<string, unknown>) {
    if (event.type === 'tool_start') return { ...event, notificationOrigin: origins.get(state) ? 'graph' : null };
    if (!['thinking_start', 'user_inject', 'done', 'error', 'interaction'].includes(String(event.type))) return event;
    if (!origins.get(state)) return event;
    return { ...event, notificationOrigin: 'graph', ...this.pending(state.sessionId ?? ''),
      notificationBlocked: !!state.interaction || state.pendingBgTasks.size > 0 || this.stopped(state.sessionId ?? '') };
  }
  private schedule() {
    const states = this.deps.states();
    for (const id of this.pendingOwnerStops.keys()) this.hasPendingOwnerStop(id, states);
    const due = this.closed || graphDraining() || (!this.reports.size && !this.superPushes.length && !this.approvals.size) || this.busy.size >= this.limits.concurrent ? Infinity
      : Math.min(...this.superPushes.filter(push => !this.superInFlight.has(push.id) && this.readySuper(this.superTargets.get(push.company), states))
        .map(push => this.superRetryAt.get(push.id) ?? 0), ...this.graph.edges.filter(e => this.reports.has(e.id) && this.readyParent(e.from, states))
      .map(e => Math.max(this.reports.get(e.id)!.due, (this.lastAttempt.get(e.id) ?? -Infinity) + this.limits.interval)),
      ...this.approvalJobs(states).map(job => job.head.due));
    if (this.timer && this.timerDue === due) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.timerDue = undefined;
    if (!Number.isFinite(due)) return;
    this.timerDue = due;
    this.timer = setTimeout(() => { this.timer = undefined; this.timerDue = undefined; void this.flush(); }, Math.max(25, due - this.now())); this.timer.unref();
  }
  private approvalJobs(states: SessionState[]) {
    return [...this.approvals].flatMap(([source, head]) => {
      if (!states.includes(source) || source.interaction?.id !== head.id) {
        this.approvals.delete(source);
        return [];
      }
      return head.targets.filter(target => !head.attempted.has(target.node.id) && this.readyParent(target.node.id, states))
        .map(target => ({ source, head, target }));
    });
  }
  private readyParent(id: string, states: SessionState[]) {
    const state = states.find(s => s.sessionId === id);
    return !this.busy.has(id) && !this.stopped(id, states) && !state?.interaction && !(state && scheduledRetry(state));
  }
  private refreshSuperTargets() {
    this.superTargets = this.superPushes.length ? this.store.superTargets() : new Map();
  }
  acceptSuper<T extends { id: string }>(batch: { company: string; batchId: string; items: T[] }, format: (items: T[]) => string,
    receiptDeadline?: number) {
    if (!this.superInbox || this.closed) return { error: 'delivery_unavailable', status: 503 };
    const result = this.superInbox.accept(batch, () => {
      const node = this.store.superTargets().get(batch.company);
      if (!node) return;
      // A durable receipt acknowledges intake before the provider admits the turn.
      return { sessionId: node.id, queued: true };
    }, format, receiptDeadline);
    if (result.added) {
      this.superPushes.push(result.added);
      this.refreshSuperTargets();
      this.schedule();
    }
    return result;
  }
  private readySuper(node: GraphNode | undefined, states: SessionState[]): node is GraphNode {
    if (!this.dispatchSuper || !node || !this.readyParent(node.id, states)) return false;
    const state = states.find(s => s.sessionId === node.id);
    return !state || !(state.runtime?.active || state.currentProc && !state.cliDone);
  }
  private acquireTarget(node: GraphNode, live: SessionState | undefined) {
    const cached = live && this.owners.get(live);
    if (cached && (!cached.retain || cached.retain())) return cached;
    const owned = this.deps.acquire(node, () => {
      if (this.owners.get(owned.state) === owned) this.owners.delete(owned.state);
    });
    this.owners.set(owned.state, owned);
    return owned;
  }
  private async flushSuper(push: SuperNotice, node: GraphNode, live: SessionState | undefined) {
    this.busy.set(node.id, node.id);
    this.superInFlight.add(push.id);
    let owned: ReturnType<Dependencies['acquire']> | undefined;
    let admitted = false;
    let cancelled = false;
    try {
      const admission = this.deps.superAdmission?.acquire(node);
      if (this.deps.superAdmission && (!admission || !admission.valid() ||
        admission.owner.sessionId !== node.id || !admission.owner.active)) return;
      owned = this.acquireTarget(node, live);
      const state = owned.state;
      const valid = () => !this.closed && !this.hasPendingOwnerStop(node.id) && this.store.superTargets().get(push.company)?.id === node.id && state.sessionId === node.id &&
        state.selection.providerId === node.providerId && sameWorkspace(state.workspaceDir, node.workspace) &&
        !state.interaction && !scheduledRetry(state) && (!admission || admission.valid());
      const admit = (veto?: () => void) => {
        if (!this.superInbox?.admit(push, valid, admission?.owner, veto)) throw new AdmissionCancelled();
        admitted = true;
        origins.set(state, true);
      };
      await this.deps.send(state, { type: 'send', text: push.text, mode: automaticMode(state) }, {
        automatic: true, nextTurnOnly: true, inboxOnly: true,
        ...(hubInterlockEnabled() && { operationKey: superOperationKey(push.id, this.superAttempts.get(push.id)) }),
        valid, admitted: () => admit(), admitWithVeto: admit,
      });
    } catch (error) {
      cancelled = error instanceof AdmissionCancelled;
      // A proven non-write settles that operation; the notice, still pending, is retried as a new one.
      if (hubInterlockEnabled() && provenUnwritten(error)) this.superAttempts.set(push.id, (this.superAttempts.get(push.id) ?? 0) + 1);
    } finally {
      if (owned && owned.release()) this.owners.delete(owned.state);
      this.busy.delete(node.id);
      this.superInFlight.delete(push.id);
      if (admitted || (cancelled && !this.superInbox?.pending().some(notice => notice.id === push.id))) {
        this.superPushes = this.superPushes.filter(notice => notice.id !== push.id);
        this.superRetryAt.delete(push.id);
        this.superAttempts.delete(push.id);
      } else if (cancelled) this.refreshSuperTargets();
      else this.superRetryAt.set(push.id, this.now() + this.limits.interval);
    }
  }
  private valid(edge: GraphEdge, report: Report) {
    return !this.closed && (this.reports.get(edge.id) === report || this.localInFlight.get(edge.id)?.report === report)
      && this.generations.get(edge.id) === report.generation
      && !this.stopped(edge.from) && (!report.source.deref() || report.source.deref()?.sessionId === edge.to);
  }
  hasQueuedPush(ids: ReadonlySet<string>): boolean {
    return [...this.busy].some(([parent, child]) => ids.has(parent) || ids.has(child)) ||
      this.graph.edges.some(edge => this.reports.has(edge.id) && (ids.has(edge.from) || ids.has(edge.to)));
  }
  async flush(): Promise<void> {
    if (this.closed || graphDraining()) return;
    const states = this.deps.states();
    const supers: Promise<void>[] = [];
    for (const push of this.superPushes) {
      if (this.busy.size >= this.limits.concurrent) break;
      const node = this.superTargets.get(push.company);
      if (this.superInFlight.has(push.id) || !this.readySuper(node, states) || (this.superRetryAt.get(push.id) ?? 0) > this.now()) continue;
      supers.push(this.flushSuper(push, node, states.find(s => s.sessionId === node.id)));
    }
    const parents = new Set(this.graph.edges.filter(e => {
      const report = this.reports.get(e.id);
      return report && this.readyParent(e.from, states) && report.due <= this.now() && (this.lastAttempt.get(e.id) ?? -Infinity) + this.limits.interval <= this.now();
    }).map(e => e.from));
    const approvals: Promise<void>[] = [];
    for (const { source, head, target } of this.approvalJobs(states)) {
      if (this.busy.size >= this.limits.concurrent) break;
      if (head.due <= this.now() && !this.busy.has(target.node.id)) {
        approvals.push(this.flushApproval(source, head, target, states.find(state => state.sessionId === target.node.id)));
      }
    }
    await Promise.all([...supers, ...approvals,
      ...[...parents].filter(id => !this.busy.has(id)).slice(0, Math.max(0, this.limits.concurrent - this.busy.size)).map(id => this.flushParent(id))]);
    this.schedule();
  }
  private async flushApproval(source: SessionState, head: ApprovalHead, target: ApprovalTarget, live: SessionState | undefined) {
    const { node, sessionId, company, goal, key, identity } = target;
    this.busy.set(node.id, sessionId);
    // A native submission can be ambiguous. Never send this head twice to the same parent.
    head.attempted.add(node.id);
    let owned: ReturnType<Dependencies['acquire']> | undefined;
    try {
      owned = this.acquireTarget(node, live);
      const state = owned.state;
      const wasActive = !!(state.runtime?.active || state.currentProc && !state.cliDone);
      const valid = () => {
        try {
          return !this.closed && !this.hasPendingOwnerStop(node.id) && this.approvals.get(source) === head &&
            state.sessionId === node.id && state.selection.providerId === node.providerId &&
            sameWorkspace(state.workspaceDir, node.workspace) && !state.interaction && !scheduledRetry(state) &&
            this.deps.states().filter(current => current.sessionId === sessionId).length === 1 &&
            managedApprovalWakeups(this.store, source, head.id).some(current => current.identity === identity);
        } catch { return false; }
      };
      if (!valid()) return;
      const text = withAutomaticMarker(`Managed worker approval pending. Next action: inspect --company ${company} --goal ${goal} --key ${key} --approval-id ${head.id}`);
      await this.deps.send(state, { type: 'send', text, mode: recordedMode(state) }, {
        automatic: true, approvalNotice: true, ...(hubInterlockEnabled() && { operationKey: `approval:${head.id}:${node.id}` }), valid,
        admitted: () => { if (!wasActive || state.autonomousTurn) origins.set(state, true); },
      });
    } catch { /* No blind retry after a failed or ambiguous wake-up. */ }
    finally { if (owned && owned.release()) this.owners.delete(owned.state); this.busy.delete(node.id); }
  }
  private async flushParent(parent: string) {
    if (this.busy.has(parent)) return;
    const node = this.graph.nodes.find(n => n.id === parent); if (!node || node.userStopped || this.hasPendingOwnerStop(parent)) return;
    const live = this.deps.states().find(s => s.sessionId === parent); if (live && (live.interaction || scheduledRetry(live))) return;
    let selected = this.graph.edges.flatMap(edge => {
      const report = this.reports.get(edge.id); if (!report) return [];
      if (!this.valid(edge, report)) { this.reports.delete(edge.id); return []; }
      if (report.question && report.source.deref() && report.source.deref()?.interaction?.id !== report.question) { report.question = undefined; report.version++; }
      if (!report.question && !report.error && !report.end && !report.milestone) { this.reports.delete(edge.id); return []; }
      return report.due <= this.now() && (this.lastAttempt.get(edge.id) ?? -Infinity) + this.limits.interval <= this.now() ? [{ edge, report, version: report.version }] : [];
    }).filter(item => item.edge.from === parent);
    if (!selected.length) return;
    selected = selected.filter(item => item.edge.to === selected[0].edge.to);
    const clearLocal = () => {
      for (const { edge, report } of selected) if (this.localInFlight.get(edge.id)?.report === report) this.localInFlight.delete(edge.id);
    };
    this.busy.set(parent, selected[0].edge.to); let owned: ReturnType<Dependencies['acquire']> | undefined, operationKey: string | undefined;
    let locallyConsumed = false, retireRetry: (() => void) | undefined;
    try {
      owned = this.acquireTarget(node, live); const state = owned.state;
      const wasActive = !!(state.runtime?.active || state.currentProc && !state.cliDone);
      let admitted = false;
      const valid = () => {
        try {
          const durable = this.store.snapshot();
          return state.sessionId === parent && sameWorkspace(state.workspaceDir, node.workspace) && !state.interaction && !scheduledRetry(state)
            && selected.every(({ edge, report, version }) => durable.edges.some(current => current.id === edge.id && JSON.stringify(current.push) === JSON.stringify(edge.push))
              && this.valid(edge, report) && report.version === version
              && (!report.question || !report.source.deref() || report.source.deref()?.interaction?.id === report.question));
        } catch { return false; }
      };
      const consume = () => {
        if (!wasActive || state.autonomousTurn) origins.set(state, true);
        for (const { edge } of selected) this.reports.delete(edge.id);
      };
      if (!valid()) return;
      const child = selected[0].edge.to;
      const pendingKind = (report: Report) => report.question && report.source.deref()?.interaction?.id === report.question
        ? report.source.deref()?.interaction?.kind : report.question && 'question';
      const facts = [selected.some(i => pendingKind(i.report) === 'question') && 'question pending',
        selected.some(i => pendingKind(i.report) === 'approval') && 'approval pending', selected.some(i => i.report.error) && 'error',
        selected.some(i => i.report.end) && 'turn ended', selected.some(i => i.report.milestone) && 'tool failure'].filter(Boolean);
      const text = withAutomaticMarker(`${facts.join(', ')}. Details: watch --session ${child}`.slice(0, 1500));
      const message = { text, images: undefined, mode: automaticMode(state) };
      const input = { type: 'send' as const, ...message };
      const replace = (source: SessionState) => {
        const current = selected.filter(({ edge, report }) => this.valid(edge, report));
        if (this.reports.size + current.length > this.limits.reports) return false;
        const due = this.now() + this.limits.coalesce;
        for (const { edge, report } of current) {
          const next = this.newReport(edge, source);
          next.due = due;
          next.question = report.question === source.interaction?.id ? report.question : undefined;
          next.error = report.error; next.end = report.end; next.milestone = report.milestone;
          report.version++;
          this.reports.set(edge.id, next);
        }
        retireRetry?.();
        clearLocal();
        return true;
      };
      const attemptedAt = this.now();
      for (const { edge } of selected) this.lastAttempt.set(edge.id, attemptedAt);
      // A retry of these exact reports names the same interlock operation; a later report never does.
      operationKey = hubInterlockEnabled()
        ? `parent:${parent}:` + selected.map(({ edge, report, version }) => `${edge.id}@${report.id}.${version}`).join(',') : undefined;
      if (operationKey) for (const { report } of selected) this.sending.add(report);
      await this.deps.send(state, input, {
        automatic: true, ...(operationKey && { operationKey }), valid,
        consumeLocalReport: () => {
          consume();
          retireRetry = trackReportRetry(input, state, message);
          for (const { edge, report } of selected) this.localInFlight.set(edge.id, { report, replace });
          locallyConsumed = true;
        },
        admitted: () => { admitted = true; if (locallyConsumed) clearLocal(); else consume(); },
      });
      // Returned without admitting: the provider handled a failure before the write, so nothing was written.
      if (operationKey && !admitted) this.keepUnwritten(selected, false);
      if (admitted) {
        const ids = selected.filter(({ edge, report }) => this.generations.get(edge.id) === report.generation).map(i => i.edge.id);
        // An approval is answered through respond, not as a reply to the parent; it records no reverse question.
        const question = selected.find(i => i.report.question && (!i.report.source.deref()
          || i.report.source.deref()?.interaction?.id === i.report.question && i.report.source.deref()?.interaction?.kind !== 'approval'))?.report.question;
        this.store.recordReverse(ids, selected.some(i => i.report.error) ? 'Child error report' : question ? 'Child question report' : 'Child turn report', question);
      }
    } catch (error) {
      // A veto at the frame after local consumption (SP-A6): the report is a queue entry again, not a Retry candidate. So
      // after a runtime Stop before the write (SP-A6 A6-2), typed at its source; a validator's cancellation keeps A6-1's
      // Retry owner, and a report that an owner Stop dropped stays dropped (requeueVetoed needs the consumed entry).
      if (locallyConsumed && (error instanceof HubWriteRefused && FRAME_VETOES.has(error.code) || error instanceof StoppedBeforeTurnWrite)) {
        this.requeueVetoed(selected, retireRetry);
      }
      // No blind retry of an ambiguously submitted native input. A proven non-write still owes its facts, and those
      // received during the send: they go out together as a new operation, as they would with the switch off.
      if (operationKey && provenUnwritten(error)) this.keepUnwritten(selected, true);
      // A local refusal at entry reserved nothing: the report waits for the refusal to clear, under the same key. A
      // refusal that settled a reserved operation is the Hub's answer and drops it below, whatever its code. So is a
      // recorded disposition (a repeated key, refused in reserveOperation before the settled wrap); no retry reaches one
      // today, since a settled report is dropped, and the check keeps it that way if one appears.
      else if (error instanceof HubStartRefused && !error.disposition && !error.settled && keptEntryRefusal(error)) this.keepUnwritten(selected, false);
      // An interlock refusal drops these reports too: recovery of the Hub is not a reason to replay them; the next
      // event reports afresh.
      else if (error instanceof HubStartRefused || error instanceof HubWriteRefused) {
        for (const { edge, report } of selected) {
          if (this.reports.get(edge.id) !== report) continue;
          console.warn(`[argus] Dropped a report on edge ${edge.id}: ${error.code}`);
          if (report.next) this.reports.set(edge.id, report.next);
          else this.reports.delete(edge.id);
        }
      }
    }
    finally {
      clearLocal();
      for (const { report } of selected) this.sending.delete(report);
      if (owned && owned.release()) this.owners.delete(owned.state);
      this.busy.delete(parent);
    }
  }
  // A proven non-write keeps its facts and takes those received during the send. The version is part of the operation
  // key. Receiving those facts already bumped it; a refusal that settled the old key bumps it too. Otherwise the retry
  // of an unchanged report keeps its key.
  private keepUnwritten(selected: { edge: GraphEdge; report: Report }[], settled: boolean) {
    for (const { edge, report } of selected) {
      if (this.reports.get(edge.id) !== report) continue;
      const next = report.next; report.next = undefined;
      if (next) { report.question = next.question ?? report.question; report.error ||= next.error; report.end ||= next.end; report.milestone ||= next.milestone; }
      if (settled) report.version++;
    }
  }
  // All or nothing: each report must still be the consumed entry of its edge with no successor queued (valid() accepts
  // only the queued or the consumed entry, and no entry may be queued) and the queue must have room. The Retry
  // candidate is retired in the same synchronous step, so the report has one owner.
  private requeueVetoed(selected: { edge: GraphEdge; report: Report }[], retireRetry?: () => void) {
    if (this.reports.size + selected.length > this.limits.reports || !selected.every(({ edge, report }) =>
      !this.reports.has(edge.id) && this.valid(edge, report))) return false;
    for (const { edge, report } of selected) this.reports.set(edge.id, report);
    retireRetry?.();
    return true;
  }
  stats() { return { reports: this.reports.size, bytes: [...this.reports.values()].reduce((n, r) => n + 256 + Buffer.byteLength(r.question ?? ''), 0), timers: this.timer ? 1 : 0, active: this.busy.size }; }
  dispose() {
    this.closed = true;
    if (this.superLockRetry) clearTimeout(this.superLockRetry);
    this.superInbox?.releaseDispatch();
    this.superInbox = undefined;
    this.unsubscribe(); if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.timerDue = undefined;
    this.reports.clear(); this.localInFlight.clear(); this.approvals.clear(); this.superPushes.length = 0; this.generations.clear(); this.lastAttempt.clear();
    this.pendingOwnerStops.clear();
    for (const owned of this.owners.values()) owned.release(true);
    this.owners.clear();
  }
}

/** The mode of the last input, which automatic deliveries reuse; an Antigravity session keeps its default mode, as before. */
function recordedMode(state: SessionState): TurnInput['mode'] {
  return state.selection.providerId === 'antigravity' ? undefined : state.lastInputMode ?? state.lastMessage?.mode;
}
/** The session's last mode; a cold managed session with none takes its approved mode from current authority. */
function automaticMode(state: SessionState): TurnInput['mode'] {
  const mode = recordedMode(state);
  return mode !== undefined || !hubInterlockEnabled() ? mode : hubApprovedMode(state.sessionId) as TurnInput['mode'];
}
function superOperationKey(id: string, attempt?: number): string { return attempt ? `super:${id}:${attempt}` : `super:${id}`; }
/** Nothing reached the provider: a veto at the frame, a cancellation, or an operation the journal recorded as abandoned. */
function provenUnwritten(error: unknown): boolean {
  return error instanceof AdmissionCancelled || error instanceof HubWriteRefused
    || error instanceof HubStartRefused && error.disposition?.state === 'abandoned';
}
