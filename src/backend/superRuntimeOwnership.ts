import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { AgentGraph, GraphNode } from './agentGraph';
import type { SessionState } from './sessionState';
import { sameWorkspace } from './providers/store';
import { SuperOwnership, type SuperOwner } from './superOwnership';
import { SupervisorEvidence } from './supervisorEvidence';
import type { CodexOwnershipBinding } from './providers/rpc';
import type { AgentSession } from './providers/types';
import { retirementSettled } from './superRetirementState';
import { DurableSupervisorEvidence } from './durableSupervisorEvidence';
import { acquireInventoriedOwner, inventoriedOwner, releaseInventoriedOwner, recoverDeadInventoriedOwner } from './supervisorDurableEvidence';

// This must remain true for the whole ownership lifetime; a configuration flag is not proof.
export type LegacyWriterFence = (sessionId: string) => boolean;

export class SuperRuntimeOwnership {
  readonly store: SuperOwnership;
  private readonly owner = randomUUID();
  private readonly entries = new Map<string, { node: GraphNode; binding: CodexOwnershipBinding }>();
  private readonly states = new Map<string, SessionState>();
  private readonly retiring = new Map<string, { state: SessionState; runtime: AgentSession; remove: () => void; timer?: NodeJS.Timeout }>();
  private readonly deferred = new Map<string, { state: SessionState; runtime: AgentSession; timer?: NodeJS.Timeout }>();

  constructor(private readonly graph: AgentGraph, private readonly legacyFence: LegacyWriterFence) {
    this.store = new SuperOwnership(graph.file, (id, previous) => {
      if (!this.legacyFence(id)) return false;
      if (!previous || !previous.active) return true;
      const entry = this.entries.get(id);
      return !!entry && entry.binding.evidence.matches(previous) &&
        (entry.binding.evidence.sealedWithoutLaunch() || entry.binding.evidence.verify(id, previous));
    });
  }

  matchesGraph(graph: AgentGraph): boolean { return realpathSync(this.graph.file) === realpathSync(graph.file); }

  target(state: SessionState): GraphNode | undefined {
    if (!state.sessionId) return;
    const node = [...this.graph.superTargets().values()].find(target => target.id === state.sessionId);
    if (!node && this.graph.isRegisteredSuper(state.sessionId)) throw Error('super_session_not_eligible');
    if (node && (node.providerId !== state.selection.providerId || !sameWorkspace(node.workspace, state.workspaceDir))) throw Error('super_session_identity_mismatch');
    return node;
  }

  acquire(node: GraphNode): { owner: SuperOwner; valid(): boolean } | undefined {
    const entry = this.binding(node);
    if (!entry) return;
    return { owner: entry.owner, valid: () => this.valid(node, entry) };
  }

  binding(node: GraphNode): CodexOwnershipBinding | undefined {
    if (this.retiring.has(node.id)) return;
    const existing = this.entries.get(node.id);
    if (existing) return this.valid(node, existing.binding) ? existing.binding : undefined;
    let owner: SuperOwner | undefined;
    const durable = node.providerId === 'codex' || node.providerId === 'claude' && process.platform === 'win32';
    if (durable) {
      try { if (process.platform !== 'win32' || !this.legacyFence(node.id)) return; }
      catch { return; }
      const helper = node.providerId === 'claude' ? process.env.ARGUS_CLAUDE_SUPERVISOR : process.env.ARGUS_CODEX_SUPERVISOR;
      if (!helper || !path.win32.isAbsolute(helper)) return;
      let identity: string;
      try {
        if (!statSync(helper).isFile()) return;
        identity = execFileSync(helper, ['--argus-owner-identity-v1'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
        if (!new RegExp(`^${process.pid}:[1-9][0-9]*$`).test(identity)) return;
      } catch { return; }
      const previous = inventoriedOwner(this.graph.file, node.id);
      if (previous && !releaseInventoriedOwner(this.graph.file, previous)) recoverDeadInventoriedOwner(this.graph.file, previous, helper);
      owner = acquireInventoriedOwner(this.graph.file, node.company, node.id, this.owner, identity);
    } else owner = this.store.acquire(node.company, node.id, this.owner);
    if (!owner) return;
    const binding: CodexOwnershipBinding = { owner, store: this.store, evidence: durable
      ? new DurableSupervisorEvidence(this.graph.file, owner) : new SupervisorEvidence(owner),
      onDispose: (state, runtime) => this.requestRetirement(node.id, state, runtime),
      deferDispose: (state, runtime, finish) => this.deferDisposal(node.id, state, runtime, finish) };
    this.entries.set(node.id, { node, binding });
    return binding;
  }

  bind(node: GraphNode, state: SessionState): CodexOwnershipBinding | undefined {
    const prior = this.states.get(node.id);
    if (prior && prior !== state) throw Error('super_session_already_attached');
    const pending = this.retiring.get(node.id), entry = this.entries.get(node.id);
    if (pending) {
      if (!entry || entry.binding.evidence.isSealed() || !entry.binding.evidence.quiescent()) return;
      this.cancelRetirement(node.id);
    }
    const binding = this.binding(node);
    if (binding) this.states.set(node.id, state);
    return binding;
  }

  private valid(node: GraphNode, binding: CodexOwnershipBinding): boolean {
    try {
      const current = this.graph.superTargets().get(node.company);
      return !this.retiring.has(node.id) && this.legacyFence(node.id) && current?.id === node.id && current.providerId === node.providerId &&
        sameWorkspace(current.workspace, node.workspace) && this.store.isActive(binding.owner);
    } catch { return false; }
  }

  private cancelRetirement(id: string): void {
    const pending = this.retiring.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.remove(); this.retiring.delete(id);
  }

  private deferDisposal(id: string, state: SessionState, runtime: AgentSession, finish: () => void): boolean {
    if (retirementSettled(state) && !runtime.active) return false;
    if (this.deferred.has(id)) return true;
    const pending = { state, runtime, timer: undefined as NodeJS.Timeout | undefined };
    const check = () => {
      if (this.deferred.get(id) !== pending) return;
      // The state object can be repurposed for a different conversation. Its new
      // work cannot establish that the old conversation's continuation settled.
      if (state.sessionId !== id) return;
      if (state.runtime && state.runtime !== runtime) { pending.timer = setTimeout(check, 100); pending.timer.unref(); return; }
      if (runtime.active || !retirementSettled(state)) { pending.timer = setTimeout(check, 100); pending.timer.unref(); return; }
      this.deferred.delete(id); finish();
    };
    this.deferred.set(id, pending);
    pending.timer = setTimeout(check, 100); pending.timer.unref();
    return true;
  }

  resumeDeferred(state: SessionState): AgentSession | undefined {
    if (!state.sessionId) return;
    const pending = this.deferred.get(state.sessionId);
    if (!pending || pending.state !== state) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.deferred.delete(state.sessionId);
    return pending.runtime;
  }

  private requestRetirement(id: string, state: SessionState, runtime: AgentSession): void {
    const entry = this.entries.get(id);
    if (!entry || this.retiring.has(id)) return;
    const pending = { state, runtime, settledOnDispose: retirementSettled(state) && !runtime.active,
      remove: () => {}, timer: undefined as NodeJS.Timeout | undefined };
    const check = () => {
      if (this.retiring.get(id) !== pending) return;
      if (pending.timer) { clearTimeout(pending.timer); pending.timer = undefined; }
      const replaced = state.sessionId !== id;
      if (!replaced && state.runtime && state.runtime !== runtime) { this.cancelRetirement(id); return; }
      if (replaced && !pending.settledOnDispose) return;
      if (!replaced && !retirementSettled(state)) {
        pending.timer = setTimeout(check, 100); pending.timer.unref(); return;
      }
      try {
        entry.binding.evidence.seal();
        const released = entry.binding.evidence instanceof DurableSupervisorEvidence
          ? releaseInventoriedOwner(this.graph.file, entry.binding.owner) : this.store.release(entry.binding.owner);
        if (released) {
          this.cancelRetirement(id); this.entries.delete(id); this.states.delete(id);
        }
      } catch {
        // Keep the generation held and retry transient storage errors asynchronously.
        pending.timer = setTimeout(check, 250); pending.timer.unref();
      }
    };
    pending.remove = entry.binding.evidence.onChange(check);
    this.retiring.set(id, pending);
    pending.timer = setTimeout(check, 0); pending.timer.unref();
  }

  // Only call after all retries and continuations have stopped creating processes.
  retire(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.binding.evidence.seal();
    if (!(entry.binding.evidence instanceof DurableSupervisorEvidence
      ? releaseInventoriedOwner(this.graph.file, entry.binding.owner) : this.store.release(entry.binding.owner))) return false;
    this.entries.delete(id);
    this.states.delete(id);
    return true;
  }
}
