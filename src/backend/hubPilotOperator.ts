import { randomUUID, timingSafeEqual } from 'node:crypto';
import { agentGraphPath } from './agentGraphRequests';
import { listAgentStates } from './channel';
import { detachedReceipts } from './detachedOwner';
import { graphEvidence, hubInterlock, hubInterlockEnabled, hubPilotService } from './hubInterlock';
import { hubShadowEnabled } from './hubShadowSwitch';
import type { HubInterlockStore } from './hubInterlockStore';
import type { ProjectedBinding } from './hubService';

const company = 'scub111g';
const keyPattern = /^[0-9a-f]{64}$/;

// The regular discovery nonce is also available to agent tools. The owner supplies a separate
// key when starting the daemon. Consume it before the server can spawn a provider or helper.
const ownerKey = process.env.ARGUS_S3A_OWNER_KEY;
delete process.env.ARGUS_S3A_OWNER_KEY;

function status(store?: HubInterlockStore) {
  return {
    company,
    ...(store?.companyMode(company) ?? { mode: 'legacy', generation: 0 }),
    interlock: store !== undefined,
    shadowEffective: hubShadowEnabled(),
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

export function createHubPilotOperator() {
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
    if (action !== 'status' && action !== 'freeze' && action !== 'hub' && action !== 'legacy'
      && action !== 'import' && action !== 'release') return fail('hub_pilot_invalid_request');
    if ((action === 'import' || action === 'release')
      && (typeof sessionId !== 'string' || !/^(codex|claude):[\w-]{1,128}$/.test(sessionId))) return fail('hub_pilot_invalid_request');
    if (action === 'import' && (!Number.isSafeInteger(bindingGeneration) || (bindingGeneration as number) < 1)) {
      return fail('hub_pilot_invalid_request');
    }
    if (mutating && action !== 'status') return fail('hub_pilot_operator_busy');
    if (action !== 'status') mutating = true;
    try {
      const store = hubInterlockEnabled() ? hubInterlock().store : undefined;
      if (action === 'status') return { ok: true, status: status(store) };
      if (!store) return fail('hub_interlock_disabled');
      const current = store.companyMode(company);
      if (store.lostState) return fail('hub_identity_unavailable');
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
        if (action === 'import') {
          const id = sessionId as string;
          const binding = (await projectedBindings()).find(each => each.sessionId === id);
          const evidence = graphEvidence(id);
          if (!binding || binding.bindingGeneration !== bindingGeneration || evidence.kind !== 'company' || evidence.company !== company) {
            return fail('hub_binding_changed');
          }
          const identity = store.identity(id) ?? store.recordFirst(id, 'plain');
          if (identity.company && identity.company !== company || identity.hidden || identity.launchId) return fail('hub_binding_changed');
          if (identity.state === 'managed' && identity.bindingGeneration === bindingGeneration && store.managedNode(id)) {
            return { ok: true, identity, status: status(store) };
          }
          const result = identity.state === 'pending' && identity.transitionKind === 'import'
            ? await hubInterlock().reconcile(id)
            : await hubInterlock().requestTransition(id, 'import', company, binding.bindingGeneration);
          return { ok: result.state === 'managed', ...(result.state !== 'managed' && { code: `hub_import_${result.state}` }),
            identity: result, status: status(store) };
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
        store.setCompanyMode(company, action, current.generation + 1, current.transitionId, current.generation);
      }
      return { ok: true, status: status(store) };
    } catch (error) {
      const code = (error as { code?: string })?.code ?? (error as Error)?.message;
      return fail(typeof code === 'string' && /^[a-z][a-z_]{1,64}$/.test(code) ? code : 'hub_pilot_unavailable');
    } finally { if (action !== 'status') mutating = false; }
  };
}
