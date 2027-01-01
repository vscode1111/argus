import type { AgentProvider, AgentSession, SendAdmission, TurnInput } from './types';
import { duringGraphAdmission } from '../graphDrain';
import { AdmissionCancelled, admitLocalWrite, checkAdmission } from './types';
import { handleSend, handleStop, handleToolAnswer } from './claudeExecution';
import { clearClaudeQuestions } from './claudeQuestions';
import { killProc } from '../cli';
import { readConfig, writeConfig } from '../config';
import { fetchModels, fetchAccountInfo } from '../accountUsage';
import { requestUsageRefresh } from '../usagePoller';
import { describeModel } from '../modelData';
import { getSkills } from '../skills';
import { listSessionsAsync, readSessionTitles, loadSession, renameSession, deleteSession } from '../sessions';
import type { SessionState } from '../sessionState';
import type { CodexOwnershipBinding } from './rpc';
import { retirementSettled } from '../superRetirementState';
import { hubInterlockEnabled, routeHubSend, type HubWriteGate } from '../hubInterlock';

export function createClaudeSession(state: SessionState, ownership?: CodexOwnershipBinding): AgentSession {
  let disposed = false;
  // With an interlock gate the admission's irreversible effect runs inside the gate's last
  // veto at the frame (ClaudeHubWrite.consume), never before it.
  const sendNow = (input: TurnInput, admission?: SendAdmission, hubGate?: HubWriteGate, unboundVeto?: () => void) => {
    hubGate?.check(hubGate.kind);
    const nativeAutonomous = state.autonomousTurn, wasActive = !!state.currentProc && !state.cliDone;
    if (admission?.nextTurnOnly && wasActive) throw new AdmissionCancelled();
    if (admission?.approvalNotice && wasActive && (!state.currentProc?.stdin?.writable || state.stopping)) throw new AdmissionCancelled();
    if (admission?.inboxOnly || admission?.approvalNotice) {
      checkAdmission(admission);
      const previousMessage = state.lastMessage;
      let admitted = false;
      try {
        handleSend(state, input, () => {
          if (unboundVeto && !admission.approvalNotice) admitLocalWrite(admission, unboundVeto);
          else {
            checkAdmission(admission, !unboundVeto);
            if (unboundVeto) {
              unboundVeto();
              admission.admitted();
            }
          }
          admitted = true;
        }, ownership, admission.approvalNotice,
          hubGate && { gate: hubGate }, unboundVeto && { veto: unboundVeto });
      } catch (error) {
        if (!admitted && !wasActive) {
          state.cliDone = true;
          state.watchdog.state.active = false;
          if (admission.approvalNotice && error instanceof AdmissionCancelled) state.lastMessage = previousMessage;
        }
        throw error;
      }
    } else if (hubGate) {
      checkAdmission(admission);
      handleSend(state, input, undefined, ownership, false, { gate: hubGate, consume: () => checkAdmission(admission, true) });
    } else {
      const defer = !!(unboundVeto && admission?.automatic);
      checkAdmission(admission, !defer);
      if (defer) admission?.consumeLocalReport?.();
      handleSend(state, input, undefined, ownership, false, undefined, unboundVeto && {
        veto: unboundVeto,
        validate: defer ? () => checkAdmission(admission) : undefined,
        consume: defer ? () => admission?.admitted() : undefined,
      });
    }
    if (admission?.automatic && wasActive) state.autonomousTurn = nativeAutonomous;
  };
  const result: AgentSession = {
    get ownedRetirement() { return !!ownership; },
    get reconnectNeeded() { return !!ownership && disposed; },
    get active() { return !!state.currentProc && !state.cliDone; },
    get pid() { return state.currentProc?.pid; },
    send(input, admission) { return duringGraphAdmission(async () => {
      if (ownership && disposed) throw new Error('Claude session is closed');
      if (!hubInterlockEnabled()) return sendNow(input, admission);
      const route = routeHubSend(state, input, { admission, active: !!state.currentProc && !state.cliDone, activeTurn: () => state.currentProc });
      if (route.local) {
        if (route.unbound || route.frameVeto) return sendNow(input, admission, undefined, route.veto);
        route.veto();
        return sendNow(input, admission);
      }
      const gate = await route.admit();
      try {
        if (ownership && disposed) throw new Error('Claude session is closed');
        sendNow(route.input, admission, gate);
      } finally { gate.close(); }
    }); },
    async stop() { handleStop(state, ownership); },
    respond(id, answers) { handleToolAnswer(state, { type: 'toolAnswer', id, answers }, ownership); },
    dispose() {
      if (ownership && disposed) return;
      const requestedProc = state.currentProc;
      const finish = () => {
        if (ownership && disposed) return;
        const graceful = !!ownership && retirementSettled(state);
        disposed = true;
        clearClaudeQuestions(state, 'superseded');
        const proc = requestedProc;
        if (state.currentProc === proc) { state.currentProc = undefined; state.currentProcKey = undefined; }
        if (state.stopKillTimer) clearTimeout(state.stopKillTimer);
        if (proc) { if (graceful && proc.stdin) proc.stdin.end(); else killProc(proc); }
        ownership?.onDispose?.(state, result);
      };
      if (!ownership?.deferDispose?.(state, result, finish)) finish();
    },
  };
  return result;
}

export const claudeProvider: AgentProvider = {
  descriptor: { id: 'claude', label: 'Claude Code', thinkingToggle: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], inputKinds: ['text', 'image', 'pdf'] },
  createSession: createClaudeSession,
  async models() {
    const { models, error } = await fetchModels(); const cfg = readConfig();
    if (models.length && JSON.stringify(models) !== JSON.stringify(cfg.modelListCache)) writeConfig({ ...cfg, modelListCache: models });
    return { models: (models.length ? models : cfg.modelListCache).map(m => ({ ...m, description: describeModel(m.id, cfg.modelFamilyDescriptions), efforts: claudeProvider.descriptor.efforts })),
      error, runtimeDefaultModel: cfg.runtimeDefaultModel };
  },
  async account() {
    const [account, usage] = await Promise.all([fetchAccountInfo(), requestUsageRefresh()]);
    return { account, rateLimits: usage.windows, usageError: usage.error };
  },
  async skills(cwd) { return getSkills(cwd); },
  async list(cwd) { return (await listSessionsAsync(cwd)).map(s => ({ ...s, providerId: 'claude' })); },
  listTitles: readSessionTitles,
  async load(id, cwd) { return loadSession(id, cwd); },
  async rename(id, cwd, title) { if (!renameSession(id, cwd, title)) throw new Error('Cannot rename conversation'); },
  async remove(id, cwd) { deleteSession(id, cwd); },
  async validate(selection) {
    if (selection.model.length > 200 || !/^[a-zA-Z0-9._:/-]*$/.test(selection.model)) throw new Error('Invalid model');
    if (selection.effort && !claudeProvider.descriptor.efforts.includes(selection.effort)) throw new Error('Unsupported effort');
  },
};
