import type { SessionState } from './sessionState';
import { agentRetryPending } from './agentGraphLive';

export function retirementSettled(state: SessionState): boolean {
  return !state.runtime?.active && !(state.currentProc && !state.cliDone) && !state.interaction && !state.pendingBgTasks.size &&
    !state.pendingFollowUp && !state.pendingFollowUpScheduled && !state.errorRetry?.pending && !agentRetryPending(state) &&
    !state.watchdog?.state.retrying && !state.stopping;
}
