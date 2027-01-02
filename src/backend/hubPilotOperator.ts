import { existsSync } from 'node:fs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { agentGraphPath, agentGraphService } from './agentGraphRequests';
import { broadcastToAllChannels, listAgentStates } from './channel';
import { detachedReceipts } from './detachedOwner';
import { graphEvidence, hubInterlock, hubInterlockEnabled, hubPilotService } from './hubInterlock';
import { hubShadowEnabled } from './hubShadowSwitch';
import { OWNER_LOST, sameImportAuthority, type HubInterlockStore, type ImportProof } from './hubInterlockStore';
import type { ProjectedBinding } from './hubService';
import type { SessionState } from './sessionState';
import { admissionsInFlight, fenceGraph, graphDraining, resumeGraph } from './graphDrain';
import { graphFamilyOutstanding } from './graphFamily';
import { pendingGraphDelivery, resumeGraphDelivery, scheduledRetry } from './agentDelivery';
import { dirname, join } from 'node:path';
import { CONFIG_PATH, hubDiagnostics, refreshHubVaultProof } from './config';
import { CodexSession } from './providers/codex';
import { hasPendingWorkspaceInput } from './agentPendingInputs';
import { claudeBlockingProcesses, claudeProviderIdle } from './claudeIdleEvidence';

const company = 'scub111g';
const keyPattern = /^[0-9a-f]{64}$/;

function calendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// The regular discovery nonce is also available to agent tools. The owner supplies a separate
// key when starting the daemon. Consume it before the server can spawn a provider or helper.
const ownerKey = process.env.ARGUS_S3A_OWNER_KEY;
delete process.env.ARGUS_S3A_OWNER_KEY;

export function runGraphDrainStatus() {
  const states = listAgentStates();
  const live = states.filter(state => state.pendingInputs || state.runtime?.active || state.currentProc && !state.cliDone
    || state.pendingBgTasks.size || scheduledRetry(state) || state.pendingFollowUp || state.pendingFollowUpScheduled).length;
  const approvals = states.filter(state => state.interaction).length;
  const admitting = admissionsInFlight();
  const notifications = pendingGraphDelivery();
  try {
    const home = dirname(CONFIG_PATH);
    const outstanding = graphFamilyOutstanding(agentGraphPath(), process.env.ARGUS_HUB_INTERLOCK_DB || join(home, 'hub-interlock.sqlite'),
      process.env.ARGUS_HUB_SHADOW_DB || join(home, 'hub-shadow.sqlite'));
    return { fenced: graphDraining(), live, approvals, admitting, notifications, outstanding,
      ready: graphDraining() && !live && !approvals && !admitting && !notifications && !Object.values(outstanding).some(Boolean) };
  } catch {
    return { fenced: graphDraining(), live, approvals, admitting, notifications, ready: false, error: 'graph_family_unreadable' };
  }
}

/**
 * True only when the ordinary queue is verified settled: the ledger was read and its queued ordinary rows cancelled, or no
 * ledger exists beside the graph. A ledger that exists but cannot be read or opened is unknown, never empty.
 */
function settleOrdinaryQueue(): boolean {
  const file = agentGraphPath();
  const receipts = detachedReceipts(file);
  if (receipts) { try { receipts.settleOrdinaryIdle(); return true; } catch { return false; } }
  return !existsSync(file + '.detached.sqlite');
}

function status(store?: HubInterlockStore) {
  return {
    company,
    ...(store?.companyMode(company) ?? { mode: 'legacy', generation: 0 }),
    interlock: store !== undefined,
    ...(store?.lostState && { lostState: true, lostStateExited: store.lostStateExited(company) }),
    shadowEffective: hubShadowEnabled(),
    ...hubDiagnostics(),
    detachedOwner: !!detachedReceipts(agentGraphPath()),
    outstanding: store?.outstandingOperations(company) ?? [],
    bindings: store?.companyTransitions(company).map(({ key, state, bindingGeneration, transitionId }) =>
      ({ sessionId: key, state, bindingGeneration, transitionId })) ?? [],
  };
}

async function projectedBindings(requirePilot = false): Promise<ProjectedBinding[]> {
  const hub = hubPilotService();
  if (!hub) throw Error('hub_unavailable');
  const view = await (requirePilot ? hub.pilotProjection() : hub.projection());
  if (view.company !== company || !view.super) throw Error('hub_pilot_bindings_incomplete');
  const supervisor = view.super;
  return [supervisor, ...view.teams.filter(team => ['staged', 'open'].includes(team.state))
    .flatMap(team => team.bindings.filter(binding => binding.selection.providerId === 'codex'
      && binding.node.parent === supervisor.node.nodeKey))];
}

/**
 * The one attached Codex runtime of a session, running its thread and idle as far as this daemon can see. A send
 * queued anywhere in the workspace counts: a pending session switch can still carry it to this target.
 */
function importTarget(session: string): CodexSession {
  const targets = listAgentStates().filter(state => state.sessionId === session);
  if (!targets.length) throw Error('hub_import_target_cold');
  if (targets.some(state => targetBusy(state) || hasPendingWorkspaceInput(state.workspaceDir))) throw Error('hub_import_target_busy');
  const runtime = targets[0].runtime;
  if (targets.length !== 1 || !(runtime instanceof CodexSession) || runtime.liveRelayThread !== session) throw Error('hub_import_target_cold');
  return runtime;
}

/**
 * Provider facts on the one attached state: every process spawned for it has closed and its last turn ended with a
 * recorded result. Stop, errors and detaches set `cliDone` too, so the display flags are not the proof.
 */
function claudeLocalProof(session: string): void {
  const targets = listAgentStates().filter(state => state.sessionId === session);
  const [state] = targets;
  if (targets.length !== 1 || state.currentProc || !claudeProviderIdle(state, session) || targetBusy(state)
    || hasPendingWorkspaceInput(state.workspaceDir)) {
    // The cause can be a process on another panel: name each open process that keeps the session unproven. A deployed
    // daemon runs with its output discarded, so the line also goes to the Debug Log of every open panel.
    for (const each of claudeBlockingProcesses(session)) {
      const line = `[hub-pilot] Claude import of ${session} refused while process ${each.pid ?? 'unknown'} is open (${each.attached ? 'attached' : 'detached'}, workspace ${each.workspace ?? 'unknown'}): ${each.sessions.length ? `sessions ${each.sessions.join(', ')}` : 'no session learned'}`;
      console.warn(line);
      broadcastToAllChannels(JSON.stringify({ type: 'log', level: 'warn', text: line, timestamp: new Date().toISOString() }));
    }
    throw Error('hub_import_provider_unproven');
  }
}

function targetBusy(state: ReturnType<typeof listAgentStates>[number]): boolean {
  return !!(state.pendingInputs || state.runtime?.active || state.currentProc && !state.cliDone || state.stopping || state.interaction
    || scheduledRetry(state) || state.pendingBgTasks.size || state.pendingFollowUp || state.pendingFollowUpScheduled);
}

function hubPilotProjection(): Promise<unknown> {
  const hub = hubPilotService();
  return hub ? hub.pilotProjection() : Promise.reject(Error('hub_unavailable'));
}
/** Any live provider state of any conversation, or an admission in progress: the store's watch maps see neither. Names what blocks. */
function localWork(states: SessionState[]): { sessions: string[]; unidentified: number; admissions: number } | undefined {
  const live = states.filter(state => state.pendingInputs || state.runtime?.active
    || state.currentProc && !state.cliDone || state.stopping || state.interaction || state.pendingBgTasks.size
    || state.pendingFollowUp || state.pendingFollowUpScheduled || scheduledRetry(state));
  const admissions = admissionsInFlight();
  if (!live.length && !admissions) return;
  const sessions = live.flatMap(state => state.sessionId ? [state.sessionId] : []);
  return { sessions, unidentified: live.length - sessions.length, admissions };
}
/**
 * A move to legacy after a loss needs the Hub's own word that it admits nothing for the company: its authenticated
 * refusal `pilot_mode_off`, the answer of a Hub in shadow (the runbook's rollback order). A served projection means
 * the Hub is still in pilot and holds its bindings. `unknown_method` (Hub off, or a build without the method), a
 * transport failure and any other answer prove nothing. Either refusal tells the owner to put the Hub in shadow first.
 */
async function requireHubShadow(projection: () => Promise<unknown>): Promise<{ code: string; hubReply: string } | undefined> {
  try { await projection(); } catch (error) {
    // Loaded only here: with the switch off the Hub client modules are never loaded.
    const { HubRefusal } = require('./hubService') as typeof import('./hubService');
    if (error instanceof HubRefusal && error.code === 'pilot_mode_off') return;
    return { code: 'hub_shadow_unverified', hubReply: error instanceof HubRefusal ? error.code : 'no_answer' };
  }
  return { code: 'hub_shadow_required', hubReply: 'pilot' };
}
export function createHubPilotOperator(deps: { states?: () => SessionState[]; projection?: () => Promise<unknown> } = {}) {
  let mutating = false;
  return async (raw: string) => {
    const fail = (code: string, details?: object) => ({ ok: false, code, ...details });
    let request: Record<string, unknown>;
    try { request = raw.length <= 4096 ? JSON.parse(raw) : null; } catch { return fail('hub_pilot_invalid_request'); }
    if (!request || request.type !== 's3aPilot') return fail('hub_pilot_invalid_request');
    if (request.agentToken !== undefined || !ownerKey || !keyPattern.test(ownerKey)
      || typeof request.ownerKey !== 'string' || !keyPattern.test(request.ownerKey)
      || !timingSafeEqual(Buffer.from(ownerKey, 'hex'), Buffer.from(request.ownerKey, 'hex'))) {
      return fail('hub_pilot_owner_required');
    }
    const { action, sessionId, bindingGeneration } = request;
    // The acknowledgement belongs to a Claude import only; checked before any action can run.
    if (request.acknowledgeLocalIdle !== undefined && (action !== 'import' || request.acknowledgeLocalIdle !== true
      || typeof sessionId !== 'string' || !sessionId.startsWith('claude:'))) return fail('hub_pilot_invalid_request');
    if (action === 'vault-proof') {
      return { ok: true, pid: process.pid, hubVaultLib: await refreshHubVaultProof() };
    }
    if (action === 'graph-window-status' || action === 'abort-graph' || action === 'drain' || action === 'resume-graph') {
      if (mutating) return fail('hub_pilot_operator_busy');
      try {
        if (action === 'graph-window-status' || action === 'abort-graph') {
          const graph = agentGraphService().store;
          const { storeId } = graph.snapshot();
          if (action === 'abort-graph') {
            if (request.sessionId !== storeId) return fail('graph_window_identity_changed');
            resumeGraph();
            resumeGraphDelivery();
          }
          return { ok: true, pid: process.pid, storeId, fenced: graphDraining(),
            supervisors: Object.fromEntries([...graph.superTargets()].map(([company, target]) => [company, target.id])) };
        }
        if (action === 'resume-graph') { resumeGraph(); resumeGraphDelivery(); return { ok: true }; }
        fenceGraph();
        const graphDrain = runGraphDrainStatus();
        return graphDrain.ready ? { ok: true, graphDrain } : fail('graph_window_outstanding', { graphDrain });
      } catch { return fail('graph_window_marker_unavailable'); }
    }
    if (action !== 'status' && action !== 'freeze' && action !== 'hub' && action !== 'legacy'
      && action !== 'import' && action !== 'release' && action !== 'settle-detached' && action !== 'settle-journal'
      && action !== 'exit-lost-state' && action !== 'settle-import')
      return fail('hub_pilot_invalid_request');
    if ((action === 'import' || action === 'release' || action === 'settle-import')
      && (typeof sessionId !== 'string' || !/^(codex|claude):[\w-]{1,128}$/.test(sessionId))) return fail('hub_pilot_invalid_request');
    if (action === 'import' && (!Number.isSafeInteger(bindingGeneration) || (bindingGeneration as number) < 1)) {
      return fail('hub_pilot_invalid_request');
    }
    if (action === 'settle-detached' && hubInterlockEnabled()) return fail('detached_settle_interlock_enabled');
    if (mutating && action !== 'status') return fail('hub_pilot_operator_busy');
    if (action !== 'status' && graphDraining()) return fail('graph_window_draining');
    if (action !== 'status') mutating = true;
    try {
      if (action === 'settle-detached') {
        const { operationId, quote, quoteDate } = request;
        if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) return fail('hub_pilot_invalid_request');
        if (typeof quote === 'string' && /["\p{Cc}]/u.test(quote)) return fail('detached_settle_quote_invalid');
        if (typeof quote !== 'string' || !quote.trim()) return fail('detached_settle_quote_required');
        if (!calendarDate(quoteDate)) return fail('detached_settle_bad_date');
        const receipts = detachedReceipts(agentGraphPath());
        if (!receipts) return fail('detached_owner_unavailable');
        const candidate = receipts.staleSettlementCandidate(operationId);
        const { session } = candidate;
        const checkTarget = () => {
          const evidence = graphEvidence(session);
          if (evidence.kind !== 'company' || evidence.company !== company) throw Error('detached_settle_target_unproven');
          const targets = listAgentStates().filter(state => state.sessionId === session);
          if (targets.some(targetBusy)) throw Error('detached_settle_target_busy');
          const runtime = targets[0]?.runtime;
          if (targets.length !== 1 || !(runtime instanceof CodexSession)) throw Error('detached_settle_target_unproven');
          return runtime;
        };
        const target = checkTarget();
        const receipt = await target.withSettlementIdleProof(session, verify => {
          if (graphDraining()) throw Error('graph_window_draining');
          if (hubInterlockEnabled()) throw Error('detached_settle_interlock_enabled');
          return receipts.settleStale(candidate, quote, quoteDate, () => {
            if (checkTarget() !== target) throw Error('detached_settle_target_unproven');
            verify();
          });
        });
        return { ok: true, receipt };
      }
      const store = hubInterlockEnabled() ? hubInterlock().store : undefined;
      if (action === 'status') return { ok: true, status: status(store) };
      if (!store) return fail('hub_interlock_disabled');
      const current = store.companyMode(company);
      if (action === 'exit-lost-state') {
        const { quote, quoteDate, to, company: named } = request;
        if (named !== undefined && named !== company) return fail('hub_company_mismatch');
        if (to !== undefined && to !== 'frozen' && to !== 'legacy') return fail('hub_pilot_invalid_request');
        if (typeof quote !== 'string' || !quote.trim()) return fail('detached_settle_quote_required');
        if (/["\p{Cc}]/u.test(quote)) return fail('detached_settle_quote_invalid');
        if (!calendarDate(quoteDate)) return fail('detached_settle_bad_date');
        // A recorded exit is answered first (the store checks it again). After it the ordinary commands apply, with one
        // gap: `import` needs an idle proof made in this daemon, and a session sent anything while the store was lost
        // holds an `unknown` record that refuses its turns while frozen and, in legacy, at the frame (SP-A6d). Its import
        // cannot succeed until that is resolved; the runbook gives the recovery order (Hub to shadow first).
        if (store.lostStateExited(company)) return fail('hub_lost_state_already_exited');
        const states = deps.states ?? listAgentStates;
        let live = localWork(states());
        if (live) return fail('hub_lost_state_provider_alive', live);
        // Frozen keeps every fence, so only legacy waits for journal rows; settle-journal opens after a frozen exit.
        if (to === 'legacy') {
          const outstanding = store.outstandingOperations(company), journalRows = store.unacknowledgedRows();
          if (outstanding.length || journalRows) return fail('hub_transition_outstanding', { outstanding, journalRows });
          // A local binding rules this path out whatever the Hub says; answer that before sending the owner to shadow.
          if (store.companyTransitions(company).length) return fail('hub_pilot_bindings_remaining');
          const refused = await requireHubShadow(deps.projection ?? hubPilotProjection);
          if (refused) return fail(refused.code, { hubReply: refused.hubReply });
          // Work may have started during the lookup; the check and the write below run with no await between them.
          if ((live = localWork(states()))) return fail('hub_lost_state_provider_alive', live);
        }
        // The same precondition as the ordinary exit to legacy; there is no await between it and the write.
        if (to === 'legacy' && !settleOrdinaryQueue()) return fail('detached_ordinary_queue_unsettled');
        const exit = store.ownerExitLostState(company, quote, quoteDate, to ?? 'frozen');
        return { ok: true, exit, status: status(store) };
      }
      if (store.lostState && !store.lostStateExited(company)) return fail('hub_identity_unavailable');
      if (action === 'settle-journal') {
        const { operationId, quote, quoteDate } = request;
        if (typeof operationId !== 'string' || !/^[A-Za-z0-9_:.-]{1,200}$/.test(operationId)) return fail('hub_pilot_invalid_request');
        if (typeof quote !== 'string' || !quote.trim()) return fail('detached_settle_quote_required');
        if (/["\p{Cc}]/u.test(quote)) return fail('detached_settle_quote_invalid');
        if (!calendarDate(quoteDate)) return fail('detached_settle_bad_date');
        return { ok: true, journal: store.settleJournal(company, operationId, quote, quoteDate) };
      }
      if ((action === 'import' || action === 'hub') && !detachedReceipts(agentGraphPath())) return fail('detached_owner_unavailable');
      if (action === 'freeze') {
        if (current.mode === 'frozen') return { ok: true, status: status(store) };
        if (current.mode === 'legacy' && listAgentStates().some(state => {
          if (!state.sessionId || !(state.pendingInputs || state.runtime?.active || state.currentProc && !state.cliDone)) return false;
          const evidence = graphEvidence(state.sessionId);
          return evidence.kind === 'ambiguous' || evidence.kind === 'company' && evidence.company === company;
        })) return fail('hub_company_busy');
        store.setCompanyMode(company, 'frozen', current.generation + 1, randomUUID(), current.generation);
      } else {
        if (current.mode !== 'frozen') return fail('hub_company_transition_invalid');
        if (action === 'settle-import') {
          // A pending import that no fresh idle proof can finish (A8-a merge fix 4): after a daemon start no target has
          // a thread until a turn ends, and a pending identity refuses every input. The owner returns it to its prior
          // state. Nothing becomes managed, so no proof is needed; the Hub must answer with its own `pilot_mode_off`,
          // which ends its import locks (the same proof as exit-lost-state legacy). Every other answer refuses.
          const { quote, quoteDate } = request;
          if (typeof quote !== 'string' || !quote.trim()) return fail('detached_settle_quote_required');
          if (/["\p{Cc}]/u.test(quote)) return fail('detached_settle_quote_invalid');
          if (!calendarDate(quoteDate)) return fail('detached_settle_bad_date');
          const id = sessionId as string;
          // The authority read refuses with its cause (another ledger, a loss with no exit) before the Hub is asked.
          const snapshot = store.importSnapshot(id, company);
          const pending = snapshot.record;
          if (pending?.state !== 'pending' || pending.transitionKind !== 'import' || pending.company !== company) return fail('hub_import_not_pending');
          const refused = await requireHubShadow(deps.projection ?? hubPilotProjection);
          if (refused) return fail(refused.code, { hubReply: refused.hubReply, status: status(store) });
          // The store settles only this pending record under the authority read above, after the lookup.
          const settlement = store.ownerSettleImport(id, company, pending.transitionId!, pending.version, snapshot.authority, quote, quoteDate);
          return { ok: true, settlement, status: status(store) };
        }
        if (action === 'import') {
          const id = sessionId as string;
          const binding = (await projectedBindings()).find(each => each.sessionId === id);
          const evidence = graphEvidence(id);
          if (!binding || binding.bindingGeneration !== bindingGeneration || evidence.kind !== 'company' || evidence.company !== company) {
            return fail('hub_binding_changed');
          }
          // Nothing is recorded before the proof: a refused import leaves an absent identity absent. Every identity write
          // of the import (proof, backfill, the Hub's reply) requires the authority this read was made under.
          const snapshot = store.importSnapshot(id, company);
          const identity = snapshot.record;
          if (identity && (identity.company && identity.company !== company || identity.hidden || identity.launchId)) return fail('hub_binding_changed');
          if (identity?.state === 'managed' && identity.bindingGeneration === bindingGeneration && store.managedNode(id)) {
            return { ok: true, identity, status: status(store) };
          }
          // Positive proof first. `commit` runs in the same synchronous step as the last checks, which repeat the
          // graph evidence; the store compares the identity version the proof was taken against.
          const prove = async <T>(commit: (proof: ImportProof) => T): Promise<T> => {
            const recheck = () => {
              const now = graphEvidence(id);
              if (now.kind !== 'company' || now.company !== company) throw Error('hub_binding_changed');
            };
            if (!id.startsWith('codex:')) {
              // Claude has no provider read: the Claude super only, the owner's acknowledgement and the provider facts.
              if (request.acknowledgeLocalIdle !== true || binding.node.role !== 'super' || binding.selection.providerId !== 'claude') {
                throw Error('hub_import_provider_unproven');
              }
              claudeLocalProof(id);
              recheck();
              return commit('local-idle');
            }
            const target = importTarget(id);
            return target.withIdleProof(id, verify => {
              if (importTarget(id) !== target) throw Error('hub_import_idle_unproven');
              recheck();
              verify();
              return commit('codex-thread-idle');
            }, { busy: 'hub_import_target_busy', unproven: 'hub_import_idle_unproven' });
          };
          // A refusal once the pending identity exists names it: `status` lists it, and the Hub may hold its decision.
          const naming = async <T>(step: () => Promise<T>): Promise<T> => {
            try { return await step(); } catch (error) {
              const details = (error as { details?: object }).details;
              // A status that cannot be read (the ledger gone from its path) leaves the refusal as it is.
              let named: ReturnType<typeof status> | undefined;
              try { named = status(store); } catch { /* the refusal names the cause */ }
              throw Object.assign(error as object, { details: { ...details, ...(named && { status: named }) } });
            }
          };
          let result;
          if (identity?.state === 'pending' && identity.transitionKind === 'import') {
            // A pending import from a build without proofs is proven before reconciliation can receive a prior commit.
            // A recorded proof counts only under the authority it was taken under: after a loss, an owner exit or a
            // restart on another store the session is proved idle again (supervisor decision 2026-12-28).
            const pendingId = identity.transitionId!;
            const recorded = store.importProof(id, pendingId);
            if (!recorded?.authority || !sameImportAuthority(recorded.authority, snapshot.authority)) {
              await prove(proof => store.recordImportProof(id, pendingId, identity.version, proof, company, snapshot.authority));
            }
            result = await naming(() => hubInterlock().reconcile(id, { transitionId: pendingId, company, authority: snapshot.authority }));
          } else {
            const started = await prove(proof => hubInterlock().startImport(id, company, identity?.version ?? 0, proof, snapshot.authority));
            result = await naming(() => hubInterlock().decideTransition(started, binding.bindingGeneration, snapshot.authority));
          }
          return { ok: result.state === 'managed', ...(result.state !== 'managed' && { code: `hub_import_${result.state}` }),
            identity: result, status: status(store) };
        }
        if (store.unsettled(company).some(row => store.hasTransition(row.opKey) || store.hasProviderEnd(row.opKey)
          || row.state === 'unknown' || row.state === 'abandoned' || row.state === 'terminal' && (row.outcome === OWNER_LOST || !!store.existingDisposition(row.opKey)))) {
          // A frozen company cannot use a fresh send to reconcile locally finished rows.
          await hubInterlock().recoverPilotAtStartup().catch(() => { /* Keep the outstanding-operation fence. */ });
        }
        if (action === 'release') {
          const id = sessionId as string;
          try { return { ok: true, identity: store.releasePilotBinding(id, company), status: status(store) }; }
          catch (error) {
            if ((error as Error).message === 'hub_transition_outstanding') {
              return fail('hub_transition_outstanding', { outstanding: store.outstandingOperations(company, id) });
            }
            throw error;
          }
        }
        const outstanding = store.outstandingOperations(company);
        if (outstanding.length) return fail('hub_transition_outstanding', { outstanding });
        const identities = store.companyTransitions(company);
        if (action === 'legacy') {
          if (identities.length) return fail('hub_pilot_bindings_remaining');
          // After a loss a journal row of any company, or of none, holds legacy as on the one-step exit.
          const journalRows = store.lostState ? store.unacknowledgedRows() : 0;
          if (journalRows) return fail('hub_transition_outstanding', { outstanding, journalRows });
          // After a loss the local ledger cannot prove the Hub holds nothing; only a Hub in shadow can.
          const refused = store.lostState ? await requireHubShadow(deps.projection ?? hubPilotProjection) : undefined;
          if (refused) return fail(refused.code, { hubReply: refused.hubReply });
        } else {
          const nodes = store.companyNodes(company);
          const superNode = nodes.find(each => each.node.role === 'super');
          const work = nodes.find(each => each.node.role === 'work');
          const review = nodes.find(each => each.node.role === 'review');
          if (identities.length !== 3 || nodes.length !== 3 || !superNode || !work || !review
            || !work.node.team || work.node.team !== review.node.team
            || work.node.parent !== superNode.node.nodeKey || review.node.parent !== superNode.node.nodeKey) {
            return fail('hub_pilot_bindings_incomplete');
          }
          const projected = await projectedBindings(true);
          if (nodes.some(({ identity }) => !projected.some(binding => binding.sessionId === identity.key
            && binding.bindingGeneration === identity.bindingGeneration))) return fail('hub_binding_changed');
        }
        // SP-S7.3: a queued ordinary row carries a proof only this build reads. Leaving legacy settles them first, as a single
        // precondition of the mode write (the company is frozen, so no ordinary row can be enqueued in between).
        if (action === 'legacy' && !settleOrdinaryQueue()) return fail('detached_ordinary_queue_unsettled');
        store.setCompanyMode(company, action, current.generation + 1, current.transitionId, current.generation);
      }
      return { ok: true, status: status(store) };
    } catch (error) {
      const code = (error as { code?: string })?.code ?? (error as Error)?.message;
      // A refusal may carry what the owner does next (a loss recorded through another handle names the exit).
      const details = (error as { details?: object })?.details;
      return typeof code === 'string' && /^[a-z][a-z_]{1,64}$/.test(code) ? { ...details, ok: false, code } : fail('hub_pilot_unavailable');
    } finally { if (action !== 'status') mutating = false; }
  };
}
