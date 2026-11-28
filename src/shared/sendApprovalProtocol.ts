import { createHash, verify, type KeyObject } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AttestedSendApproval, HubPreviewEvidence, SendApprovalCheck, SendApprovalGrant, SendApprovalRequest } from './sendApproval.js';

// This wire contract is mirrored in the Hub and Access API. Keep consumer fixtures in sync.

export const GRANT_TTL_MS = 120_000;
const sha256 = /^[a-f0-9]{64}$/;
const headSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const requestIdPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const alias = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const invisible = /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const singleLine = /[\r\n\t]/u;
const ambiguousIdentity = /[\p{Cf}\p{Zl}\p{Zp}]/u;
const invalidGitRef = /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{/u;

export function digest(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function token(value: unknown, limit = 300): value is string {
  return typeof value === 'string' && value.length <= limit && Boolean(value.trim())
    && !singleLine.test(value) && !invisible.test(value) && Buffer.from(value).toString() === value;
}

function identityToken(value: unknown): value is string {
  return token(value) && value.trim() === value && !ambiguousIdentity.test(value);
}

export function record(value: unknown, names: string): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = names.split(' ');
  return Object.keys(value).length === fields.length && fields.every(name => Object.prototype.hasOwnProperty.call(value, name));
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isCodeChannel(value: unknown) {
  return value === 'github-comment' || value === 'gitlab-comment';
}

function isHead(value: unknown) {
  if (!record(value, 'pr headSha base') || !record(value.pr, 'channel repo number')) return false;
  const { pr, base } = value;
  if (!token(value.headSha, 64) || !headSha.test(value.headSha) || !token(base) ||
    !isCodeChannel(pr.channel) || !token(pr.repo) || !positiveId(pr.number)) return false;
  const repo = pr.repo.split('/');
  return repo.length >= 2 && (pr.channel !== 'github-comment' || repo.length === 2)
    && repo.every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
    && base !== '@' && !base.endsWith('.') && !invalidGitRef.test(base)
    && base.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function isoTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function isCheck(value: unknown) {
  return record(value, 'claim result observedAt') && token(value.claim, 1024)
    && (value.result === 'supported' || value.result === 'unsupported') && isoTime(value.observedAt);
}

export function canonicalRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && requestIdPattern.test(value) ? value.replace(/-/g, '') : undefined;
}

export function parseSendApproval(value: unknown): SendApprovalRequest | undefined {
  if (!record(value, 'requestId previewDigest envelope')) return;
  const { envelope: e, previewDigest } = value;
  if (!canonicalRequestId(value.requestId) || typeof previewDigest !== 'string' || !sha256.test(previewDigest)
    || !record(e, 'company channel destination replyTo textHash text referencedHeads checks')) return;
  const { company, channel, destination: d, replyTo, textHash, text, referencedHeads, checks } = e;
  if (!token(company, 64) || !alias.test(company) || !(channel === 'telegram' || isCodeChannel(channel))
    || !record(d, 'account resource alias thread') || !identityToken(d.account) || !identityToken(d.resource)
    || !token(d.alias, 64) || !alias.test(d.alias) || !(d.thread === null || identityToken(d.thread))
    || !(replyTo === null || channel === 'telegram' && positiveId(replyTo) && replyTo <= 0x7fffffff)) return;
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 4096 || invisible.test(text)
    || Buffer.from(text).toString() !== text || textHash !== digest(text)
    || !Array.isArray(referencedHeads) || referencedHeads.length > 20 || !referencedHeads.every(isHead)
    || !Array.isArray(checks) || checks.length > 64 || !checks.every(isCheck)) return;
  if (isCodeChannel(channel) && (d.thread !== null || !referencedHeads.some(head => head.pr.channel === channel))) return;
  return value as unknown as SendApprovalRequest;
}

export function writeGrantPayload(grant: Omit<SendApprovalGrant, 'signature'>, checks: readonly SendApprovalCheck[]) {
  const { requestId, company, channel, destination, replyTo, textHash, referencedHeads, previewDigest, issuedAt, expiresAt } = grant;
  return JSON.stringify([
    'access-api/write/v2', requestId, company, channel,
    [destination.account, destination.resource, destination.alias, destination.thread], replyTo, textHash,
    referencedHeads.map(({ pr, headSha, base }) => [[pr.channel, pr.repo, pr.number], headSha, base]),
    previewDigest, issuedAt, expiresAt, checks.map(({ claim, result, observedAt }) => [claim, result, observedAt]),
  ]);
}

interface OriginalPreview {
  type: 'PREVIEW';
  id: string;
  observedAt: string;
  draft: {
    company: string;
    channel: SendApprovalRequest['envelope']['channel'];
    target: { repo: string; number: number } | { chatOrThread: string };
    replyTo?: number;
    claims?: Array<{ kind: string; pr: { channel: string; repo: string; number: number };
      headSha: string; base: string; baseSha?: string }>;
  };
  inspection: {
    destination: { account: string; resource: string; thread?: string; replyTo?: number };
    revisions: Array<{ channel: string; repo: string; number: number; head: string; base?: string; resourceId?: number }>;
    issues: string[];
    unsupportedClaims?: number[];
  };
  text: string;
  boundTextHash: string;
  boundHeadSha?: string;
}

export function previewAttestationBytes({ original, alias: routeAlias }: Omit<HubPreviewEvidence, 'signature'>) {
  return JSON.stringify(['workday-hub/send-preview/v1', original, routeAlias]);
}

export function codeHostReplyRefusal(channel: unknown, hasReply: boolean) {
  if (!hasReply) return;
  if (channel === 'github-comment') return 'GitHub inline review replies are unsupported by the protected writer.';
  if (channel === 'gitlab-comment') return 'GitLab discussion replies are unsupported by the protected writer.';
}

function previewReplyRefusal(preview: OriginalPreview) {
  const { draft, inspection } = preview;
  const destination = inspection.destination;
  return codeHostReplyRefusal(draft.channel, draft.replyTo != null || destination.replyTo != null || destination.thread != null);
}

/** Project the exact Hub digest, resolved route, revisions and every inspection result. */
export function projectHubPreview(original: string, routeAlias: string): SendApprovalRequest | undefined {
  try {
    const preview = JSON.parse(original) as OriginalPreview;
    if (!previewReplyRefusal(preview)) return projectPreview(preview, original, routeAlias);
  } catch {
    return undefined;
  }
}

function projectPreview(preview: OriginalPreview, original: string, routeAlias: string): SendApprovalRequest | undefined {
  const { id, draft, inspection, text, boundTextHash, observedAt } = preview;
  if (preview.type !== 'PREVIEW' || Object.prototype.hasOwnProperty.call(preview, 'previewHash')
    || !isoTime(observedAt) || !Array.isArray(inspection.issues)) return;
  const { company, channel, claims = [] } = draft;
  const { destination, revisions, issues, unsupportedClaims = [] } = inspection;
  if (!Array.isArray(claims) || !Array.isArray(unsupportedClaims)
    || !unsupportedClaims.every(index => Number.isInteger(index) && index >= 0 && index < claims.length)) return;
  const checks = [
    ...claims.map(({ kind, pr, headSha, base, baseSha }, index) => ({
      claim: `${kind} for ${pr.channel} ${pr.repo} #${pr.number} at ${headSha} against ${base}${baseSha ? ' at ' + baseSha : ''}`,
      result: unsupportedClaims.includes(index) ? 'unsupported' : 'supported', observedAt,
    })),
    ...issues.map(claim => ({ claim, result: 'unsupported', observedAt })),
  ];
  const referencedHeads = revisions.map(({ channel, repo, number, head, base }) => ({
    pr: { channel, repo, number }, headSha: head, base,
  }));
  const identities = new Set(revisions.map(revision => revisionIdentity(revision)));
  if (identities.size !== revisions.length) return;
  if (channel !== 'telegram') {
    if (!('repo' in draft.target)) return;
    const identity = revisionIdentity({ channel, ...draft.target });
    const revision = revisions.find(revision => revisionIdentity(revision) === identity);
    if (!revision || revision.head !== preview.boundHeadSha || !positiveId(revision.resourceId)) return;
    const resource = channel === 'github-comment'
      ? `/${revision.resourceId}/pull/${revision.number}`
      : `/projects/${revision.resourceId}/merge_requests/${revision.number}`;
    if (!destination.resource.endsWith(resource)) return;
  }
  return parseSendApproval({
    requestId: id, previewDigest: digest(original),
    envelope: {
      company, channel, destination: { account: destination.account, resource: destination.resource,
        alias: routeAlias, thread: destination.thread ?? null },
      replyTo: destination.replyTo ?? null, textHash: boundTextHash, text, referencedHeads, checks,
    },
  });
}

function revisionIdentity({ channel, repo, number }: { channel: string; repo: string; number: number }) {
  return JSON.stringify([channel, repo.toLowerCase(), number]);
}

export function inspectHubPreview(value: unknown, key: KeyObject): { attested: AttestedSendApproval } | { unsupportedReply: string } | undefined {
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519'
    || !record(value, 'request evidence') || !record(value.evidence, 'original alias signature')) return;
  const { original, alias: routeAlias, signature } = value.evidence;
  if (typeof original !== 'string' || Buffer.byteLength(original) > 96 * 1024 || !token(routeAlias, 64)
    || !alias.test(routeAlias) || typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature)) return;
  if (!verify(null, Buffer.from(previewAttestationBytes({ original, alias: routeAlias })), key, Buffer.from(signature, 'hex'))) return;
  try {
    const preview = JSON.parse(original) as OriginalPreview;
    const refusal = previewReplyRefusal(preview);
    if (refusal) return { unsupportedReply: refusal };
    const request = projectPreview(preview, original, routeAlias);
    if (request && isDeepStrictEqual(request, value.request)) {
      return { attested: { request, evidence: { original, alias: routeAlias, signature } } };
    }
  } catch {
    return undefined;
  }
}

export function verifyHubPreview(value: unknown, key: KeyObject): AttestedSendApproval | undefined {
  const result = inspectHubPreview(value, key);
  return result && 'attested' in result ? result.attested : undefined;
}
