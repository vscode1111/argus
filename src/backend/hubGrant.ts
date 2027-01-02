import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { HubGrantStore } from './hubInterlock';
import { isProtectedApproval } from './managedApproval';
import type { SessionState } from './sessionState';

// Slice A-GRANT (design Revision 5, section 6, Argus part): the local copy of a Hub holder grant, its invalidation, and the
// approved local proof for an answer given while the Hub cannot be asked. Dormant: nothing installs a `HolderGrants`, so the
// interlock keeps its `noGrants` default and every forward flag stays closed.
//
// What the copy is. The Hub (H6) owns the grant. Argus keeps a copy in the memory of this process only, so a restart voids
// every copy and the holder must ask the Hub again. The copy is a convenience for the sync seam `holderGrant`; it is
// never the authority online (the Hub's `check` is, and its `usable` flag is advisory only). A copy is never written to disk.
//
// One clock. The deadline is the local send time of the issue or renewal request plus the window, capped by the Hub's own
// deadline. It is never counted from the reply, a late reply cannot move it, and a reply to an older renewal is ignored.
// `clock` is the only time source of this module (tests replace it).
//
// A copy covers a use only while all of these hold: not expired; the holder's identity is `managed` at the grant's holder
// generation and the target's at the target generation; the cancellation generation of the target has not moved since the
// copy was made (an owner Stop voids it); and the action is one the grant names. A grant never covers a start: `holderGrant`
// answers only for `stop` and `inject` (a steer into the running turn), and a start still needs the Hub's admission.
//
// The proof. An answer to an interaction (an approval or a question) while the Hub is unreachable needs a proof that names
// the exact grant digest, the holder and target generations, the cancellation generation, the native turn, the interaction,
// the command, the working directory and the options. It is an HMAC under a key that lives in this process only, so it dies
// with a restart. `verifyAnswer` recomputes it from the facts of the moment, so a change to any field refuses the answer.
export const grantWindowMs = 10 * 60 * 1000;
export type GrantAction = 'steer' | 'answer' | 'approve' | 'stop';

/** The shape of the Hub's reply (H6 `GrantView`). `usable` is advisory: it is never read here. */
export interface GrantView {
  grantId: string; state: string; version: number; usable?: boolean; expiresAt: string; holder: string; target: string; nativeTurn: string;
  holderGeneration: number; targetGeneration: number; actions: string[]; approvalCategories: string[]; grantDigest: string;
}
/** The H6 wire, as a transport: issue, renew, revoke, lookup and the authoritative check. */
export interface GrantTransport {
  issue(request: Record<string, unknown>): Promise<GrantView>;
  renew(request: Record<string, unknown>): Promise<GrantView>;
  revoke(request: Record<string, unknown>): Promise<GrantView>;
  lookup(company: string, grantId: string): Promise<GrantView>;
  check(request: Record<string, unknown>): Promise<{ valid: boolean; code?: string }>;
}
/** What Argus knows locally; the module asks it at the moment of each use. */
export interface GrantFacts {
  /** The authenticated session key of the caller behind an agent token. */
  holder(token: unknown): string | undefined;
  identity(key: string): { state: string; bindingGeneration?: number } | undefined;
  cancellation(key: string): number;
  /** The interaction the target waits on now. */
  interaction(key: string): { id: string; nativeTurn?: string; command?: string; cwd?: string; options?: readonly string[]; category?: string } | undefined;
}
export interface IssueArgs {
  company: string; grantId: string; holderKey: string; holder: string; holderGeneration: number; targetKey: string; target: string;
  targetGeneration: number; operationKey: string; nativeTurn: string; actions: GrantAction[]; approvalCategories?: string[];
}
interface Copy {
  company: string; grantId: string; holderKey: string; holder: string; holderGeneration: number; targetKey: string; target: string;
  targetGeneration: number; nativeTurn: string; actions: string[]; approvalCategories: string[]; digest: string;
  version: number; expiresAt: number; cancellation: number;
  /** The newest renewal request sent; only its reply may move the version. */
  latestRenewal?: string;
}

const nonEmpty = (value: unknown) => typeof value === 'string' && value !== '';

export class HolderGrants implements HubGrantStore {
  /** Tests replace the clock; it is the only time source. */
  clock: () => number = Date.now;
  private readonly copies = new Map<string, Copy>();
  private readonly key = randomBytes(32);
  private renewals = 0;
  constructor(private readonly transport: GrantTransport, private readonly facts: GrantFacts) {}

  // --- copy ----------------------------------------------------------------------------
  /** Ask the Hub for a grant. The window counts from this request's send time, not from the reply. */
  async issue(args: IssueArgs): Promise<string> {
    const sentAt = this.clock();
    // What the grant is bound to is read before the send: every await after it is a window in which an owner Stop or a
    // rebind can land, and a baseline read after the reply would absorb it.
    const cancellation = this.facts.cancellation(args.targetKey), before = this.baseline(args.holderKey, args.targetKey);
    const view = await this.transport.issue({ company: args.company, grantId: args.grantId, holder: args.holder, holderGeneration: args.holderGeneration,
      target: args.target, targetGeneration: args.targetGeneration, operationKey: args.operationKey, nativeTurn: args.nativeTurn, actions: args.actions,
      approvalCategories: args.approvalCategories ?? [], callerKey: args.holderKey, sentAt });
    const problem = this.mismatch(view, args);
    if (problem) throw Error(problem);
    if (this.baseline(args.holderKey, args.targetKey) !== before) throw Error('grant_target_moved');
    this.copies.set(args.grantId, { company: args.company, grantId: args.grantId, holderKey: args.holderKey, holder: args.holder, holderGeneration: view.holderGeneration,
      targetKey: args.targetKey, target: args.target, targetGeneration: view.targetGeneration, nativeTurn: view.nativeTurn, actions: view.actions,
      approvalCategories: view.approvalCategories, digest: view.grantDigest, version: view.version, expiresAt: this.deadline(view, sentAt),
      cancellation });
    // A second grant for the same holder and target replaces the first (the Hub supersedes it): the old copy is void.
    for (const [id, other] of this.copies) if (id !== args.grantId && other.holderKey === args.holderKey && other.targetKey === args.targetKey) this.copies.delete(id);
    return args.grantId;
  }
  /** Renew. The new deadline is this request's send time plus the window; a reply that is not for the newest request is ignored. */
  async renew(grantId: string): Promise<boolean> {
    const copy = this.copies.get(grantId);
    if (!copy) return false;
    const sentAt = this.clock();
    const renewalId = `r-${++this.renewals}`;
    copy.latestRenewal = renewalId;
    let view: GrantView;
    try { view = await this.transport.renew({ company: copy.company, grantId, renewalId, expectedVersion: copy.version, callerKey: copy.holderKey, sentAt }); }
    catch (error) {
      // An ignored stale reply leaves the copy one version behind: read the Hub's version back, never a later deadline.
      if ((error as { code?: unknown }).code !== 'grant_stale') throw error;
      const seen = await this.transport.lookup(copy.company, grantId), held = this.copies.get(grantId);
      if (held && !this.mismatch(seen, held) && seen.grantDigest === held.digest && seen.version > held.version) held.version = seen.version;
      return false;
    }
    const current = this.copies.get(grantId);
    if (!current || current.latestRenewal !== renewalId || view.version <= current.version || this.mismatch(view, current) || view.grantDigest !== current.digest) return false;
    current.version = view.version;
    // The Hub's deadline is the authority: a renewal that brings an earlier one is followed, never a later one than its own window.
    current.expiresAt = this.deadline(view, sentAt);
    return true;
  }
  /** Revoke at the Hub; the copy is dropped first, so a Hub that cannot be reached still ends local cover. */
  async revoke(grantId: string): Promise<void> {
    const copy = this.copies.get(grantId);
    this.copies.delete(grantId);
    if (copy) await this.transport.revoke({ company: copy.company, grantId, principal: 'agent', callerKey: copy.holderKey });
  }
  /** The authority while the Hub is reachable: the Hub's own check, never the `usable` flag. */
  async confirm(grantId: string, action: GrantAction, category?: string): Promise<boolean> {
    const copy = this.copies.get(grantId);
    if (!copy || !this.covers(copy, action === 'stop' ? 'stop' : action)) return false;
    const reply = await this.transport.check({ company: copy.company, grantId, action, category, nativeTurn: copy.nativeTurn, holderGeneration: copy.holderGeneration,
      targetGeneration: copy.targetGeneration, callerKey: copy.holderKey });
    return reply.valid === true;
  }

  /** The cancellation generation of the target and both binding generations, as one comparable value. */
  private baseline(holderKey: string, targetKey: string) {
    const holder = this.facts.identity(holderKey), target = this.facts.identity(targetKey);
    return [this.facts.cancellation(targetKey), holder?.state, holder?.bindingGeneration, target?.state, target?.bindingGeneration].join('|');
  }
  private deadline(view: GrantView, sentAt: number) { return Math.min(sentAt + grantWindowMs, Date.parse(view.expiresAt)); }
  private mismatch(view: GrantView, want: { grantId: string; holder: string; holderGeneration: number; target: string; targetGeneration: number; nativeTurn: string;
    actions: readonly string[]; approvalCategories?: readonly string[] }) {
    if (view.state !== 'active') return 'grant_not_active';
    if (view.grantId !== want.grantId || view.holder !== want.holder || view.target !== want.target || view.holderGeneration !== want.holderGeneration
      || view.targetGeneration !== want.targetGeneration || view.nativeTurn !== want.nativeTurn) return 'grant_reply_mismatch';
    if (!Number.isFinite(Date.parse(view.expiresAt)) || !Array.isArray(view.actions) || typeof view.grantDigest !== 'string') return 'grant_reply_malformed';
    // A reply may be narrower than the request, never broader: what the Hub names beyond it is not adopted.
    if (!view.actions.every(action => want.actions.includes(action)) || !Array.isArray(view.approvalCategories)
      || !view.approvalCategories.every(name => (want.approvalCategories ?? []).includes(name))) return 'grant_reply_broader';
    return undefined;
  }

  /** The version of the copy held, for the next renewal's expected version. */
  version(grantId: string): number | undefined { return this.copies.get(grantId)?.version; }

  // --- cover ---------------------------------------------------------------------------
  /** Whether the copy still covers `action` at this moment. */
  private covers(copy: Copy, action: GrantAction): boolean {
    if (this.clock() >= copy.expiresAt || !copy.actions.includes(action)) return false;
    const holder = this.facts.identity(copy.holderKey), target = this.facts.identity(copy.targetKey);
    return holder?.state === 'managed' && holder.bindingGeneration === copy.holderGeneration
      && target?.state === 'managed' && target.bindingGeneration === copy.targetGeneration
      && this.facts.cancellation(copy.targetKey) === copy.cancellation;
  }
  private find(token: unknown, targetKey: string) {
    const caller = this.facts.holder(token);
    for (const copy of this.copies.values()) if (copy.holderKey === caller && copy.targetKey === targetKey) return copy;
    return undefined;
  }
  /** The interlock seam. A start never passes here: only Stop and a steer into the running turn. */
  holderGrant(agentToken: unknown, targetKey: string, action: 'stop' | 'inject'): { grantId: string } | undefined {
    const copy = this.find(agentToken, targetKey);
    return copy && this.covers(copy, action === 'stop' ? 'stop' : 'steer') ? { grantId: copy.grantId } : undefined;
  }

  // --- offline proof -------------------------------------------------------------------
  private proofOf(copy: Copy, interaction: NonNullable<ReturnType<GrantFacts['interaction']>>) {
    return createHmac('sha256', this.key).update(JSON.stringify([1, copy.company, copy.grantId, copy.digest, copy.holderKey, copy.holderGeneration,
      copy.targetKey, copy.targetGeneration, copy.cancellation, copy.nativeTurn, interaction.id, interaction.command ?? null, interaction.cwd ?? null,
      interaction.options ?? null])).digest('hex');
  }
  /** The proof for the interaction the target waits on now, or nothing when no valid copy covers an answer to it. */
  answerProof(agentToken: unknown, targetKey: string): string | undefined {
    const copy = this.find(agentToken, targetKey), interaction = copy && this.facts.interaction(targetKey);
    return copy && interaction && this.coversAnswer(copy, interaction, undefined) ? this.proofOf(copy, interaction) : undefined;
  }
  private coversAnswer(copy: Copy, interaction: NonNullable<ReturnType<GrantFacts['interaction']>>, decision: unknown) {
    if (interaction.nativeTurn !== copy.nativeTurn) return false;
    if (decision !== undefined && (typeof decision !== 'string' || !interaction.options?.includes(decision))) return false;
    // Accepting is an approval of a delegated category; anything else is an answer.
    if (decision === 'accept') return this.covers(copy, 'approve') && interaction.category !== undefined && copy.approvalCategories.includes(interaction.category);
    return this.covers(copy, 'answer');
  }
  /** Check an answer against the proof and against the facts of this moment. Returns a refusal code, or nothing. */
  verifyAnswer(request: { agentToken: unknown; targetKey: string; interactionId: unknown; decision: unknown; proof: unknown }): string | undefined {
    const copy = this.find(request.agentToken, request.targetKey);
    if (!copy) return 'hub_grant_required';
    const interaction = this.facts.interaction(request.targetKey);
    if (!interaction || interaction.id !== request.interactionId) return 'approval_unavailable';
    if (typeof request.proof !== 'string' || !/^[0-9a-f]{64}$/.test(request.proof)) return 'approval_proof_required';
    // An answer is `accept` or `decline`, as on the edge path; an accept names the command and the directory it approves.
    if (request.decision !== 'accept' && request.decision !== 'decline') return 'approval_unavailable';
    if (request.decision === 'accept' && !(nonEmpty(interaction.command) && nonEmpty(interaction.cwd))) return 'approval_unavailable';
    if (!this.coversAnswer(copy, interaction, request.decision)) return 'hub_grant_required';
    return timingSafeEqual(Buffer.from(request.proof, 'hex'), Buffer.from(this.proofOf(copy, interaction), 'hex')) ? undefined : 'approval_unavailable';
  }
}

/** The check `managedApproval` calls for an answer that carries `grantProof`. A session that is not a protected approval never accepts it. */
export function grantAnswerCheck(grants: HolderGrants, protectedApproval: (state: SessionState) => boolean = state => isProtectedApproval(state)) {
  return (state: SessionState, message: Record<string, unknown>) => !protectedApproval(state) ? 'approval_unavailable' : grants.verifyAnswer({
    agentToken: message.agentToken, targetKey: String(state.sessionId), interactionId: message.id,
    decision: (message.response as { decision?: unknown } | undefined)?.decision, proof: message.grantProof });
}
