import { createHmac, type KeyObject } from 'node:crypto';
import type { SendApprovalGrant, SendApprovalRequest } from '../shared/sendApproval';
import { GRANT_TTL_MS, writeGrantPayload } from '../shared/sendApprovalProtocol';

export { canonicalRequestId, digest, GRANT_TTL_MS, parseSendApproval, writeGrantPayload } from '../shared/sendApprovalProtocol';

export function signGrant(key: KeyObject, request: SendApprovalRequest, time: number): SendApprovalGrant {
  const { company, channel, destination, replyTo, textHash, referencedHeads, checks } = request.envelope;
  const grant = {
    requestId: request.requestId, company, channel, destination, replyTo, textHash, referencedHeads,
    previewDigest: request.previewDigest, issuedAt: new Date(time).toISOString(),
    expiresAt: new Date(time + GRANT_TTL_MS).toISOString(),
  };
  return { ...grant, signature: createHmac('sha256', key).update(writeGrantPayload(grant, checks), 'utf8').digest('hex') };
}
