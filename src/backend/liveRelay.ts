import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { AgentGraph } from './agentGraph';
import { bounded, fields, name, sessionId } from './agentGraphValidation';
import { scheduledRetry } from './agentDelivery';
import { hasPendingWorkspaceInput } from './agentPendingInputs';
import { withAutomaticMarker } from './automaticMarker';
import { acquireSessionEntry, findAgentState, listAgentStates } from './channel';
import { detachedReceipts } from './detachedOwner';
import type { DetachedReceipts, RelayAudit } from './detachedReceipt';
import { runtime as getRuntime } from './providers/registry';
import { physicalWorkspaceIdentity, records, sameWorkspace } from './providers/store';
import { hubInterlockEnabled } from './hubInterlock';
import type { SessionState } from './sessionState';

const TTL = 120_000;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const relays = new WeakMap<AgentGraph, LiveRelay>();
export const liveRelay = (store: AgentGraph) => relays.get(store);

interface Request {
  audit: RelayAudit;
  text: string;
  token: unknown;
  sender: SessionState;
  identity: Pick<SessionState, 'sessionId' | 'workspaceDir' | 'selection'>;
  target?: SessionState;
  runtime?: NonNullable<SessionState['runtime']>;
  offline?: { directory: string; catalog: string };
  init: (state: SessionState) => void;
  reserved: (id: string) => boolean;
  dispatching: boolean;
  deadline: number;
}

function offlineIdentity(id: string) {
  const matches = records().filter(record => record.id === id);
  const record = matches[0];
  if (matches.length !== 1 || record.selection.providerId !== 'codex') throw Error('graph_relay_target');
  const directory = physicalWorkspaceIdentity(record.cwd);
  if (!directory) throw Error('graph_relay_target');
  return { sessionId: record.id, workspaceDir: record.cwd, selection: record.selection,
    offline: { directory, catalog: digest(JSON.stringify([record, directory])) } };
}

export function startLiveRelay(store: AgentGraph, enabled: boolean) {
  if (!enabled || !store.sealedVersion) return;
  const ledger = detachedReceipts(store.file);
  if (!ledger) return;
  ledger.enableRelay();
  const relay = new LiveRelay(store, ledger);
  relays.set(store, relay);
  return relay;
}

export class LiveRelay {
  private readonly pending = new Map<string, Request>();
  private readonly sweep = setInterval(() => this.expire(), 1000).unref();

  constructor(private readonly store: AgentGraph, private readonly ledger: DetachedReceipts) {}

  available() { return liveRelay(this.store) === this && this.ledger.available(); }

  close() {
    clearInterval(this.sweep);
    this.pending.clear();
    relays.delete(this.store);
  }

  private expire() {
    for (const [id, item] of this.pending) if (item.audit.expiresAt <= Date.now() || item.deadline <= performance.now()) {
      this.pending.delete(id);
      try { this.ledger.decideRelay(id, 'expired'); } catch { /* Keep the in-memory payload retired if the ledger is unavailable. */ }
    }
  }

  private proof(sender: SessionState, target: Request['identity'], offline?: Request['offline']) {
    return this.store.identitySnapshot((graph, archived) => {
      const from = graph.nodes.find(node => node.id === sender.sessionId);
      const to = graph.nodes.find(node => node.id === target.sessionId);
      if (!from || !to || from.id === to.id || from.company !== to.company || from.userStopped || to.userStopped ||
          from.providerId !== sender.selection.providerId || to.providerId !== 'codex' ||
          archived.has(from.id) || archived.has(to.id) || !sameWorkspace(from.workspace, sender.workspaceDir) ||
          !sameWorkspace(to.workspace, target.workspaceDir) || this.store.isTransferEnrolled(to.id)) throw Error('graph_relay_target');
      if (offline && physicalWorkspaceIdentity(to.workspace) !== offline.directory) throw Error('graph_relay_target');
      const binding = [graph.storeId, graph.storeRevision, from.id, to.id, to.workspace, target.selection];
      if (offline) binding.push(offline.catalog);
      return { graphProof: digest(JSON.stringify(binding)), company: to.company, goal: to.goal };
    });
  }

  private id(sender: string, operationId: unknown) {
    return 'relay-' + digest(JSON.stringify([sender, name(operationId)]));
  }

  request(message: Record<string, unknown>, reserved: Request['reserved'], init: Request['init']) {
    if (!this.available()) throw Error('graph_relay_unavailable');
    this.expire();
    const sender = findAgentState(message.agentToken);
    if (!sender?.sessionId) throw Error('agent_forbidden');
    const id = this.id(sender.sessionId, message.operationId);
    if (message.type === 'cancelRelay') {
      fields(message, ['type', 'requestId', 'agentToken', 'operationId']);
      const cancelled = this.ledger.decideRelay(id, 'cancelled', sender.sessionId);
      if (cancelled) this.pending.delete(id);
      return { id, cancelled };
    }
    fields(message, ['type', 'requestId', 'agentToken', 'operationId', 'sessionId', 'text']);
    const targetId = sessionId(message.sessionId);
    if (targetId !== message.sessionId || !targetId.startsWith('codex:')) throw Error('graph_relay_target');
    const text = bounded(message.text, 8192);
    if (Buffer.from(text, 'utf8').toString('utf8') !== text) throw Error('graph_relay_text');
    const textDigest = digest(text);
    const prior = this.ledger.relayReceipt(id);
    if (prior) {
      if (prior.request.sender !== sender.sessionId || prior.request.target !== targetId ||
          prior.request.digest !== textDigest) throw Error('graph_relay_conflict');
      const disposition = prior.disposition === 'pending' && !this.pending.has(id)
        ? prior.request.expiresAt <= Date.now() ? 'expired' : 'unavailable'
        : prior.disposition;
      return { id, disposition, expiresAt: prior.request.expiresAt,
        ...(prior.native && { nativeDisposition: prior.native }) };
    }
    const matches = listAgentStates().filter(state => state.sessionId === targetId);
    const target = matches[0], runtime = target?.runtime;
    if (matches.length > 1 || target && runtime?.liveRelayThread !== targetId) throw Error('graph_relay_target');
    const offline = target ? undefined : offlineIdentity(targetId);
    const identity = target ?? offline!;
    if (this.pending.size >= 32 && !this.pending.has(id)) throw Error('graph_relay_capacity');
    const createdAt = Date.now();
    const { graphProof, company, goal } = this.proof(sender, identity, offline?.offline);
    const audit: RelayAudit = { id, sender: sender.sessionId, target: targetId, workspace: identity.workspaceDir,
      digest: textDigest, graphProof, expiresAt: createdAt + TTL, createdAt, ...(offline && { offlineScope: { company, goal } }) };
    const request = { audit, text, token: message.agentToken, sender, identity, target, runtime, reserved, init,
      offline: offline?.offline,
      dispatching: false, deadline: performance.now() + TTL };
    if (!this.ready(request) || runtime?.active) throw Error('graph_relay_busy');
    this.ledger.proposeRelay(audit);
    this.pending.set(id, request);
    return { id, disposition: 'pending', expiresAt: audit.expiresAt };
  }

  list() {
    this.expire();
    return [...this.pending.values()].filter(item => !item.dispatching).map(item => item.audit);
  }

  preview(id: string) {
    this.expire();
    const item = this.pending.get(id);
    if (!this.available() || !item || item.dispatching) throw Error('graph_relay_unavailable');
    return { ...item.audit, text: item.text };
  }

  private ready(item: Request) {
    const { audit, target, runtime, sender } = item;
    if (!this.available() || findAgentState(item.token) !== sender || sender.sessionId !== audit.sender ||
        item.reserved(audit.target) || hasPendingWorkspaceInput(audit.workspace) || this.ledger.hasQueuedTarget(audit.target)) return false;
    const states = listAgentStates().filter(state => state.sessionId === audit.target);
    if (item.offline && (this.ledger.hasUnresolvedDispatch(audit.target) ||
        offlineIdentity(audit.target).offline.catalog !== item.offline.catalog)) return false;
    if (!target || !runtime) return !!item.offline && states.length === 0;
    const configuration = runtime.getSessionControl?.().configuration?.status;
    return !runtime.ownedRetirement && !runtime.detachedTerminalStorage &&
      target.runtime === runtime && (item.offline ? !runtime.liveRelayThread || runtime.liveRelayThread === audit.target
        : runtime.liveRelayThread === audit.target) && target.sessionId === audit.target &&
      states.length === 1 && states[0] === target &&
      sameWorkspace(target.workspaceDir, audit.workspace) && !target.pendingInputs && !target.interaction &&
      (!item.offline || (physicalWorkspaceIdentity(target.workspaceDir) === item.offline.directory &&
        JSON.stringify(target.selection) === JSON.stringify(item.identity.selection))) &&
      !target.stopping && !target.pendingBgTasks.size && !target.pendingFollowUp && !target.pendingFollowUpScheduled &&
      !scheduledRetry(target) &&
      configuration !== 'queued' && configuration !== 'applied';
  }

  async decide(audit: RelayAudit, action: 'approve' | 'reject', actor: string, enrollment: string, admits: () => boolean) {
    const item = this.pending.get(audit.id);
    const check = () => !!item && this.pending.get(audit.id) === item && this.available() && admits() &&
      audit.expiresAt > Date.now() && item.deadline > performance.now();
    if (!item || item.dispatching || JSON.stringify(item.audit) !== JSON.stringify(audit) || !check()) throw Error('graph_relay_unavailable');
    if (action === 'reject') {
      if (!this.ledger.decideRelay(audit.id, 'rejected', actor, enrollment)) throw Error('graph_relay_unavailable');
      this.pending.delete(audit.id);
      return { id: audit.id, disposition: 'rejected' };
    }
    // The native resume write guard calls this after workspace/catalog work. Its
    // last check must still observe current owner consent and both deadlines.
    const valid = () => check() && this.ready(item) &&
      this.proof(item.sender, item.identity, item.offline).graphProof === audit.graphProof &&
      (!item.offline || check());
    item.dispatching = true;
    let nativeOperation: string | undefined;
    let acknowledged = false;
    let lease: ReturnType<typeof acquireSessionEntry> | undefined;
    try {
      if (!valid() || item.runtime?.active) throw Error('graph_relay_stale');
      lease = acquireSessionEntry(audit.workspace, audit.target, item.sender.daemonPort ?? 0, undefined, item.target);
      if (item.offline) {
        if (!lease.created) throw Error('graph_relay_stale');
        item.target = lease.state;
        item.target.selection = { ...item.identity.selection };
        item.init(item.target);
        item.runtime = getRuntime(item.target);
      }
      const runtime = item.runtime!;
      if (!valid() || runtime.active) throw Error('graph_relay_stale');
      await runtime.send({ text: withAutomaticMarker(`From session ${audit.sender} on the owner's behalf.\n\n${item.text}`), mode: 'plan' }, {
        inboxOnly: true, nextTurnOnly: true, relaySessionId: audit.target,
        // The confirmed relay request names its interlock operation.
        ...(hubInterlockEnabled() && { operationKey: `relay:${audit.id}` }),
        ...(item.offline && { resumeRelayWorkspace: item.offline.directory }),
        valid,
        admitted: () => {
          nativeOperation = this.ledger.admitRelay(audit, actor, enrollment, check);
        },
        detached: {
          accepted: turn => {
            if (!nativeOperation) throw Error('graph_relay_unavailable');
            this.ledger.accepted(nativeOperation, turn);
            acknowledged = true;
          },
          terminal: (turn, outcome) => {
            if (!nativeOperation) throw Error('graph_relay_unavailable');
            this.ledger.terminal(nativeOperation, turn, outcome);
          },
        },
      });
    } catch {
      if (nativeOperation) return { id: audit.id, disposition: 'outcome-unknown' };
    } finally {
      lease?.release();
      this.pending.delete(audit.id);
      if (!nativeOperation) this.ledger.decideRelay(audit.id, 'refused', actor, enrollment);
    }
    return { id: audit.id, disposition: acknowledged ? 'admitted' : nativeOperation ? 'outcome-unknown' : 'refused' };
  }
}
