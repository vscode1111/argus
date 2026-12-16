import type { AgentGraph } from './agentGraph';
import type { TransferPreviewRequest } from './agentTransferPreview';
import { previewTransfer } from './agentTransferPreview';
import { TransferOperatorCapabilities } from './agentTransferOperator';
import { captureTargetObservation, type TargetObservation } from './agentTransferTargetProof';
import { verifyOperatorAssertion, type OperatorCredential } from './sendApprovalAuthenticator';
import { assertTransferTargetIdentity, assertTransferWorkerIdle, transferIdleSelected } from './agentCommands';
import { validProtectedGraphLease } from './graphRuntimeLease';
import { performance } from 'node:perf_hooks';
import { canonicalSessionId } from '../shared/sessionId';
import { reviewExtensionRequest, type ReviewExtensionPreview } from './reviewExtension';
import { ownsDetachedStore } from './detachedOwner';
import { liveRelay } from './liveRelay';
import type { RelayAudit } from './detachedReceipt';

/** Internal composition only. The caller must establish the principal and trusted origin. */
export class ConfirmedTransfer {
  private readonly capabilities: TransferOperatorCapabilities;
  private readonly connection: object;
  private readonly pending = new Map<string, { input: TransferPreviewRequest; preview: ReturnType<typeof previewTransfer>; enrollment?: TargetObservation; operationId: string; deadline: number }>();
  private readonly reviewExtensions = new Map<string, { preview: ReviewExtensionPreview; deadline: number }>();
  private readonly relayTickets = new Map<string, { audit: RelayAudit; action: 'approve' | 'reject'; deadline: number }>();

  constructor(private readonly store: AgentGraph, private readonly lease: object, private readonly principal: string,
    credential: OperatorCredential, origin: URL, private readonly roots: TargetObservation['roots'],
    private readonly ownerEnrollment?: string) {
    if (origin.protocol !== 'https:' || origin.username || origin.password) throw Error('transfer_operator_origin_invalid');
    this.capabilities = new TransferOperatorCapabilities({ verify: (assertion, challenge) => verifyOperatorAssertion(assertion, credential, challenge, origin) });
    this.connection = this.capabilities.connect(principal);
  }

  prepare(input: TransferPreviewRequest, operationId: string) {
    for (const [handle, pending] of this.pending) if (pending.deadline <= performance.now()) this.pending.delete(handle);
    if (this.pending.size >= 256) throw Error('transfer_capability_capacity');
    if (!validProtectedGraphLease(this.lease, this.store.file)) throw Error('graph_transfer_authority_unavailable');
    if (input.selection === 'all' || (input.target.providerId !== 'claude' && input.target.providerId !== 'codex')) throw Error('graph_transfer_selection_required');
    assertTransferTargetIdentity(input.target);
    const frozen = JSON.parse(JSON.stringify(input)) as TransferPreviewRequest;
    const snapshot = this.store.transferSnapshot();
    const targetId = canonicalSessionId(frozen.target.id);
    const enrollment = snapshot.graph.nodes.some(node => node.id === targetId) ? undefined :
      captureTargetObservation({ ...frozen.target, providerId: input.target.providerId }, this.roots);
    const preview = previewTransfer(snapshot, frozen, enrollment);
    for (const worker of preview.workers) assertTransferWorkerIdle(this.store, this.lease, frozen.target, worker.binding);
    const ticket = this.capabilities.prepareConfirm(this.connection, preview, operationId);
    this.pending.set(ticket.handle, { input: frozen, preview, enrollment, operationId, deadline: performance.now() + 30_000 });
    return { ...ticket, preview };
  }

  confirm(handle: string, assertion: unknown) {
    const pending = this.pending.get(handle);
    if (!pending) throw Error('transfer_capability_unavailable');
    this.pending.delete(handle);
    return this.capabilities.confirm(this.connection, handle, assertion, pending.preview, pending.operationId, () => {
      const { input, preview, operationId, enrollment } = pending;
      const receipt = { operationId, storeId: input.storeId, storeRevision: input.storeRevision, company: input.company,
        goal: input.goal, scopeRevision: input.scopeRevision, requestJson: JSON.stringify({ input, digest: preview.digest, ...(enrollment && { enrollmentFingerprint: enrollment.fingerprint }) }) };
      return transferIdleSelected(this.store, this.lease, input, preview.digest, receipt, enrollment);
    });
  }

  prepareLookup(operationId: string) {
    if (!validProtectedGraphLease(this.lease, this.store.file)) throw Error('graph_transfer_authority_unavailable');
    return this.capabilities.prepareLookup(this.connection, this.store.snapshot({ readOnly: true }).storeId, operationId);
  }

  lookup(handle: string, assertion: unknown, storeId: string, operationId: string) {
    return this.capabilities.lookup(this.connection, handle, assertion, storeId, operationId, () => {
      if (!validProtectedGraphLease(this.lease, this.store.file)) throw Error('graph_transfer_authority_unavailable');
      return this.store.readTransferReceipt(storeId, operationId);
    });
  }

  reviewExtensionAvailable() {
    return !!this.ownerEnrollment && this.store.sealedVersion &&
      validProtectedGraphLease(this.lease, this.store.file) && ownsDetachedStore(this.store.file);
  }

  prepareReviewExtension(input: unknown) {
    if (!this.ownerEnrollment || !this.reviewExtensionAvailable()) throw Error('graph_review_extension_unavailable');
    const now = performance.now();
    for (const [handle, item] of this.reviewExtensions) if (item.deadline <= now) this.reviewExtensions.delete(handle);
    const preview = this.store.prepareReviewExtension(reviewExtensionRequest(input),
      { actor: this.principal, enrollment: this.ownerEnrollment });
    const ticket = this.capabilities.prepareReviewExtension(this.connection, preview);
    this.reviewExtensions.set(ticket.handle, { preview, deadline: now + 30_000 });
    return { ...ticket, preview };
  }

  confirmReviewExtension(handle: string, assertion: unknown, admits: () => boolean) {
    const pending = this.reviewExtensions.get(handle);
    if (!pending) throw Error('transfer_capability_unavailable');
    this.reviewExtensions.delete(handle);
    return this.capabilities.confirmReviewExtension(this.connection, handle, assertion, pending.preview, () =>
      this.store.confirmReviewExtension(pending.preview, () => {
        if (performance.now() >= pending.deadline || !admits() || !this.reviewExtensionAvailable()) {
          throw Error('graph_review_extension_authority');
        }
      }));
  }

  relayAvailable() {
    return !!this.ownerEnrollment && validProtectedGraphLease(this.lease, this.store.file) && liveRelay(this.store)?.available() === true;
  }

  listRelays() {
    if (!this.relayAvailable()) throw Error('graph_relay_unavailable');
    return liveRelay(this.store)!.list();
  }

  prepareRelay(id: unknown, action: unknown, offlineResume?: unknown) {
    if (typeof id !== 'string' || (action !== 'approve' && action !== 'reject') || !this.relayAvailable()) throw Error('graph_relay_unavailable');
    const { text, ...audit } = liveRelay(this.store)!.preview(id);
    if (action === 'approve' && audit.offlineScope) {
      const scope = offlineResume as Partial<NonNullable<RelayAudit['offlineScope']>> | undefined;
      if (scope?.company !== audit.offlineScope.company || scope?.goal !== audit.offlineScope.goal) throw Error('graph_relay_unavailable');
    } else if (offlineResume !== undefined) throw Error('graph_relay_unavailable');
    const now = performance.now();
    for (const [handle, ticket] of this.relayTickets) if (ticket.deadline <= now) this.relayTickets.delete(handle);
    const ticket = this.capabilities.prepareRelay(this.connection, JSON.stringify([audit, action, this.ownerEnrollment]));
    this.relayTickets.set(ticket.handle, { audit, action, deadline: now + 30_000 });
    return { ...ticket, preview: { ...audit, action, text } };
  }

  confirmRelay(handle: string, assertion: unknown, admits: () => boolean) {
    const ticket = this.relayTickets.get(handle);
    const relay = liveRelay(this.store);
    const enrollment = this.ownerEnrollment;
    if (!ticket || !relay || !enrollment) throw Error('graph_relay_unavailable');
    this.relayTickets.delete(handle);
    const { audit, action, deadline } = ticket;
    return this.capabilities.confirmRelay(this.connection, handle, assertion, JSON.stringify([audit, action, enrollment]), current =>
      relay.decide(audit, action, this.principal, enrollment,
        () => this.relayAvailable() && admits() && current() && this.ownerEnrollment === enrollment && performance.now() < deadline));
  }

  disconnect() {
    this.pending.clear();
    this.reviewExtensions.clear();
    this.relayTickets.clear();
    this.capabilities.disconnect(this.connection);
  }
}
