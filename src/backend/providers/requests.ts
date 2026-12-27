import type { WebSocket } from 'ws';
import { notifyAgentGraph } from '../agentGraphLive';
import { manualAgentInput } from '../agentDelivery';
import { isUiClient } from '../clients';
import type { Channel } from '../channel';
import { broadcastToWorkspace, listActiveSessions } from '../channel';
import type { SessionState } from '../sessionState';
import { provider, providers, runtime, persistSelection, selectionMessage, providerForSession } from './registry';
import { defaultSelection, selectionFor, forgetSession } from './store';
import { string } from './rpc';
import { withAutomaticMarker } from '../automaticMarker';
import { readConfig, writeConfig } from '../config';
import type { ProviderSelection } from '../../shared/provider';
import { deleteSessionStats, readSessionTaskKeys } from '../sessionStats';
import { checkManagedApprovalAnswer, projectApproval } from '../managedApproval';
import { filterHubVisible, hubInterlockEnabled, isHubHidden, routeHubSend } from '../hubInterlock';

function saveDefaultSelection(selection: ProviderSelection): void {
  const config = readConfig();
  writeConfig({ ...config, defaultProvider: selection.providerId,
    providerDefaults: { ...config.providerDefaults, [selection.providerId]: { ...selection } } });
}

const handled = new Set(['getProviders', 'getSessionControl', 'queueSessionConfiguration', 'switchProvider', 'configureSession', 'saveProviderDefault', 'switchModel', 'switchEffort', 'switchThinking',
  'getModels', 'getAccountUsage', 'getSkills', 'listSessions', 'renameSession', 'deleteSession', 'providerResponse']);

export async function handleProviderRequest(ws: WebSocket, channel: Channel, msg: Record<string, unknown>, init: (s: SessionState) => void, authorize = () => {}, admitted = () => {}, deleted = (_id: string, _workspace: string) => {}): Promise<boolean> {
  const type = string(msg.type);
  let state = channel.getClientState(ws);
  const viewing = channel.getViewingSessionId(ws);
  const selection = viewing ? selectionFor(viewing, state.workspaceDir) : state.selection;
  if (!handled.has(type) && !(selection.providerId !== 'claude' && ['getUsageLimits', 'getUsageInsights', 'login', 'loginCode'].includes(type))) return false;
  const reply = (value: object) => { if (ws.readyState === 1) ws.send(JSON.stringify({ providerId: selection.providerId, requestId: msg.requestId, ...value })); };
  const checkAntigravityAuthority = (providerId: string) => {
    if (providerId !== 'antigravity' || !hubInterlockEnabled()) return;
    const target = viewing ? { ...state, sessionId: viewing } : state;
    const route = routeHubSend(target, { mode: 'edit' }, { active: false });
    if (!route.local) throw new Error('Antigravity managed routes are unsupported');
    route.veto();
  };
  try {
    const p = provider(selection.providerId);
    if (type === 'getProviders') {
      reply({ type: 'providers', providers: providers().map(p => p.descriptor) });
      reply({ type: 'providerSelection', ...selection });
    } else if (type === 'getSessionControl') {
      if (viewing) throw new Error('Return to the active conversation before inspecting its control state');
      reply({ type: 'sessionControl', sessionId: state.sessionId, workspace: state.workspaceDir, selection: state.selection,
        pendingInteraction: projectApproval(ws, state),
        active: !!state.runtime?.active || !!state.currentProc && !state.cliDone,
        ...state.runtime?.getSessionControl?.(),
        capabilities: { configureAfterTurn: !!state.runtime?.queueConfiguration } });
    } else if (type === 'queueSessionConfiguration') {
      if (viewing) throw new Error('Return to the active conversation before configuring it');
      const current = state.runtime;
      if (!current?.queueConfiguration) throw new Error('This session does not support configuration after a turn');
      if (msg.providerId !== undefined && msg.providerId !== state.selection.providerId) throw new Error('An existing conversation cannot change provider');
      for (const key of ['operationId', 'expectedTurnId', 'model', 'effort', 'continuation']) {
        const value = msg[key];
        if (typeof value !== 'string' || !value.trim() || value.length > (key === 'continuation' ? 65536 : 200))
          throw new Error(`Invalid ${key}`);
      }
      const continuation = withAutomaticMarker(string(msg.continuation).trim());
      const configuration = await current.queueConfiguration({
        operationId: string(msg.operationId), expectedTurnId: string(msg.expectedTurnId),
        selection: { ...state.selection, model: string(msg.model), effort: string(msg.effort) },
        continuation,
      }, () => { try { authorize(); return ws.readyState === 1 && channel.getClientState(ws) === state && !channel.getViewingSessionId(ws); } catch { return false; } });
      reply({ type: 'sessionConfigurationQueued', configuration });
    } else if (type === 'configureSession') {
      if (viewing || state.runtime?.active || state.currentProc && !state.cliDone) throw new Error('Wait for the active turn before configuring this conversation');
      if (msg.providerId !== undefined && typeof msg.providerId !== 'string') throw new Error('Invalid provider');
      const providerId = string(msg.providerId) || state.selection.providerId;
      if (state.sessionId && providerId !== state.selection.providerId) throw new Error('An existing conversation cannot change provider');
      checkAntigravityAuthority(providerId);
      const target = provider(providerId);
      const base = providerId === state.selection.providerId ? state.selection : defaultSelection(providerId);
      const next: ProviderSelection = {
        providerId,
        model: msg.model === undefined ? base.model : string(msg.model),
        effort: msg.effort === undefined ? base.effort : string(msg.effort),
        thinking: msg.thinking === undefined ? base.thinking : msg.thinking === true,
      };
      if ((msg.model !== undefined && typeof msg.model !== 'string') || (msg.effort !== undefined && typeof msg.effort !== 'string')
        || (msg.thinking !== undefined && typeof msg.thinking !== 'boolean')) throw new Error('Invalid session selection');
      if (next.thinking !== base.thinking && !target.descriptor.thinkingToggle) throw new Error('This provider does not support a thinking toggle');
      await target.validate(next);
      authorize();
      if (channel.getClientState(ws) !== state || channel.getViewingSessionId(ws)) throw new Error('Conversation changed; try again');
      if (state.runtime?.active || state.currentProc && !state.cliDone) throw new Error('Wait for the active turn before configuring this conversation');
      checkAntigravityAuthority(providerId);
      state.runtime?.dispose(); state.runtime = undefined;
      state.selection = next; persistSelection(state);
      state.broadcast(JSON.stringify(selectionMessage(state)));
      reply({ type: 'sessionConfigured', selection: next });
    } else if (type === 'switchProvider') {
      const id = string(msg.providerId); provider(id);
      if (id === selection.providerId) return true;
      const fresh = channel.moveToNewSession(ws); init(fresh);
      fresh.selection = defaultSelection(id);
      saveDefaultSelection(fresh.selection);
      fresh.broadcast(JSON.stringify({ type: 'clear' }));
      fresh.broadcast(JSON.stringify(selectionMessage(fresh)));
    } else if (type === 'providerResponse') {
      if (viewing) throw new Error('Return to the active conversation before answering');
      authorize();
      checkManagedApprovalAnswer(ws, state, msg);
      runtime(state).respond(string(msg.id), msg.response);
      admitted();
      if (isUiClient(ws)) manualAgentInput(state);
      reply({ type: 'providerResponseAccepted' });
    } else if (type === 'saveProviderDefault') {
      saveDefaultSelection(selection);
      reply({ type: 'providerNotice', message: 'Saved for new conversations' });
    } else if (['switchModel', 'switchEffort', 'switchThinking'].includes(type)) {
      if (msg.providerId !== undefined && msg.providerId !== selection.providerId) throw new Error('Provider selection changed; try again');
      checkAntigravityAuthority(selection.providerId);
      const next = { ...selection };
      if (type === 'switchModel') { next.model = string(msg.model); next.effort = ''; }
      if (type === 'switchEffort') next.effort = string(msg.effort);
      if (type === 'switchThinking') {
        if (!p.descriptor.thinkingToggle) throw new Error('This provider does not support a thinking toggle');
        next.thinking = msg.thinking !== false;
      }
      if (!viewing) state.runtime?.cancelConfiguration?.('Session selection changed');
      await p.validate(next);
      authorize();
      if (channel.getClientState(ws) !== state || (channel.getViewingSessionId(ws) || undefined) !== viewing) throw new Error('Conversation changed; try again');
      checkAntigravityAuthority(selection.providerId);
      const detached = channel.detachToBrowsedSession(ws);
      if (detached) { state = detached; init(state); }
      state.errorRetry?.cancel(true, !!state.runtime?.active);
      state.selection = next; persistSelection(state);
      saveDefaultSelection(next);
      state.broadcast(JSON.stringify(selectionMessage(state)));
    } else if (type === 'getModels') {
      reply({ type: 'modelList', ...await p.models() });
    } else if (type === 'getAccountUsage' || type === 'getUsageLimits') {
      const result = await p.account();
      if (type === 'getAccountUsage') {
        reply({ type: 'accountUsage', account: result.account, usagePending: true });
        reply({ type: 'accountUsage', ...result, usagePending: false });
      } else reply({ type: 'usageLimits', windows: result.rateLimits, error: result.usageError, fetchedAt: Date.now() });
    } else if (type === 'getSkills') {
      reply({ type: 'skills', skills: await p.skills(state.workspaceDir) });
    } else if (type === 'getUsageInsights') {
      reply({ type: 'usageInsights', error: 'Local attribution is not available for this provider.' });
    } else if (type === 'login' || type === 'loginCode') {
      reply({ type: 'loginResult', success: false, message: 'Run codex login on the server, then reopen this dialog.' });
    } else {
      const id = string(msg.id);
      let renamed = false;
      if (type !== 'listSessions') {
        const owner = providerForSession(id);
        authorize();
        if (type === 'renameSession') {
          await owner.rename(id, state.workspaceDir, string(msg.title));
          renamed = true;
        }
        else {
          if (listActiveSessions().some(s => s.id === id)) throw new Error('Stop the conversation before deleting it');
          await owner.remove(id, state.workspaceDir); deleted(id, state.workspaceDir); forgetSession(id);
          deleteSessionStats(id);
          if (state.sessionId === id) { state.runtime?.dispose(); state.runtime = undefined; state.sessionId = undefined; }
        }
      }
      const lists = await Promise.all(providers().map(p => p.list(state.workspaceDir)));
      let sessions = lists.flat().sort((a, b) => b.updatedAt - a.updatedAt);
      // A session the Hub has not bound and committed stays out of the list; unknown visibility lists nothing.
      if (hubInterlockEnabled()) sessions = filterHubVisible(sessions) ?? [];
      if (renamed) {
        const title = sessions.find(session => session.id === id)?.title;
        notifyAgentGraph(undefined, { type: 'sessionRenamed', id, title });
        if (title) broadcastToWorkspace(state.workspaceDir, JSON.stringify({ type: 'sessionRenamed', id, title }));
      }
      const taskKeys = readSessionTaskKeys();
      const currentId = channel.getViewingSessionId(ws) || channel.getClientState(ws).sessionId;
      reply({ type: 'sessionList', sessions: sessions.map(session => ({ ...session, taskKey: taskKeys[session.id] ?? null })),
        currentId: hubInterlockEnabled() && isHubHidden(currentId) ? null : currentId });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Provider request failed';
    if (type === 'getModels') reply({ type: 'modelList', models: [], error: message });
    else if (type === 'getAccountUsage') reply({ type: 'accountUsage', account: { loggedIn: false }, rateLimits: [], usageError: message, usagePending: false });
    else if (type === 'getUsageLimits') reply({ type: 'usageLimits', windows: [], error: message });
    else if (type === 'getSkills') reply({ type: 'skills', skills: [], error: message });
    else reply({ type: 'providerNotice', message, error: true });
  }
  return true;
}
