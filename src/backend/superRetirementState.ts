import type { SessionState } from './sessionState';
import { agentRetryPending } from './agentGraphLive';

export function retirementSettled(state: SessionState, ignoreBackgroundTasks = false): boolean {
  return !state.runtime?.active && !(state.currentProc && !state.cliDone) && !state.interaction && (ignoreBackgroundTasks || !state.pendingBgTasks.size) &&
    !state.pendingFollowUp && !state.pendingFollowUpScheduled && !state.errorRetry?.pending && !agentRetryPending(state) &&
    !state.watchdog?.state.retrying && !state.stopping;
}
