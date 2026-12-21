import type { AgentProvider, AgentSession } from './types';
import type { SessionState } from '../sessionState';
import { claudeProvider, createClaudeSession } from './claude';
import { codexProvider, CodexSession } from './codex';
import { antigravityProvider } from './antigravity';
import { saveSession, sessionRecord, selectionFor } from './store';
import type { SuperRuntimeOwnership } from '../superRuntimeOwnership';
import type { CodexOwnershipBinding } from './rpc';

let registry: Map<string, AgentProvider> | undefined;
function providerRegistry(): Map<string, AgentProvider> {
  // Provider modules can reach graph validation while their exports are still initializing.
  return registry ??= new Map([claudeProvider, codexProvider, antigravityProvider].map(p => [p.descriptor.id, p]));
}
let runtimeOwnership: SuperRuntimeOwnership | undefined;
const ownedRuntimes = new WeakMap<SessionState, { binding: CodexOwnershipBinding; runtime: AgentSession }>();
// Installation is process-lifetime only. No production configuration installs this authority.
export function installRuntimeOwnership(value: SuperRuntimeOwnership): void {
  if (runtimeOwnership && runtimeOwnership !== value) throw Error('super_runtime_authority_already_installed');
  runtimeOwnership = value;
}
export function providers(): AgentProvider[] { return [...providerRegistry().values()]; }
export function provider(id: string): AgentProvider {
  const value = providerRegistry().get(id);
  if (!value) throw new Error('Unknown provider');
  return value;
}
export function providerForSession(id: string): AgentProvider { return provider(id.includes(':') ? id.split(':')[0] : 'claude'); }
export function runtime(state: SessionState): AgentSession {
  if (!state.runtime) state.runtime = runtimeOwnership?.resumeDeferred(state);
  const target = runtimeOwnership?.target(state), prior = ownedRuntimes.get(state);
  if (prior && !target && state.runtime === prior.runtime) throw Error('super_session_not_eligible');
  if (target && ((state.runtime && state.runtime !== prior?.runtime) || (state.currentProc && !prior))) throw Error('super_session_unprotected_runtime');
  if (state.runtime?.reconnectNeeded) { state.runtime.dispose(); state.runtime = undefined; }
  if (!target) return state.runtime ?? (state.runtime = provider(state.selection.providerId).createSession(state));
  if (prior && state.runtime && !prior.binding.store.isActive(prior.binding.owner)) throw Error('super_session_ownership_unavailable');
  const binding = runtimeOwnership!.bind(target, state);
  if (!binding || prior && prior.binding !== binding && state.runtime) throw Error('super_session_ownership_unavailable');
  if (state.runtime) return state.runtime;
  const result = target.providerId === 'claude' ? createClaudeSession(state, binding)
    : target.providerId === 'codex' ? new CodexSession(state, undefined, undefined, binding) : undefined;
  if (!result) throw Error('super_session_provider_unsupported');
  state.runtime = result;
  ownedRuntimes.set(state, { binding, runtime: result });
  return result;
}
export function persistSelection(state: SessionState): void {
  if (!state.sessionId) return;
  const previous = sessionRecord(state.sessionId, state.workspaceDir);
  if (state.selection.providerId === 'antigravity' && !previous?.antigravityVerified) return;
  saveSession({ ...previous, id: state.sessionId, cwd: state.workspaceDir, selection: { ...state.selection }, title: previous?.title || state.lastMessage?.text.slice(0, 100) || '', updatedAt: Date.now() });
}
export function restoreSelection(state: SessionState, id: string): void {
  if (state.sessionId !== id || state.selection.providerId !== providerForSession(id).descriptor.id || state.runtime?.reconnectNeeded) {
    state.runtime?.dispose(); state.runtime = undefined;
  }
  state.sessionId = id;
  state.selection = selectionFor(id, state.workspaceDir);
}
export function selectionMessage(state: SessionState) {
  return { type: 'providerSelection', ...state.selection };
}
