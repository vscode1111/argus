import type { SessionState } from './sessionState';
import { sameWorkspace } from './providers/store';

const pending = new Map<SessionState, number>();

export function beginPendingInput(state: SessionState): () => void {
  state.pendingInputs++;
  pending.set(state, (pending.get(state) ?? 0) + 1);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    state.pendingInputs--;
    const count = pending.get(state)! - 1;
    if (count) pending.set(state, count); else pending.delete(state);
  };
}

/** A queued selection may retarget any worker in its workspace before it settles. */
export function hasPendingWorkspaceInput(workspace: string): boolean {
  return [...pending.keys()].some(state => sameWorkspace(state.workspaceDir, workspace));
}
