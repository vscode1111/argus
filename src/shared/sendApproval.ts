export interface SendApprovalDestination {
  account: string;
  resource: string;
  alias: string;
  thread: string | null;
}

export interface SendApprovalHead {
  pr: { channel: 'github-comment' | 'gitlab-comment'; repo: string; number: number };
  headSha: string;
  base: string;
}

export interface SendApprovalCheck {
  claim: string;
  result: 'supported' | 'unsupported';
  observedAt: string;
}

export interface SendApprovalRequest {
  requestId: string;
  previewDigest: string;
  envelope: {
    company: string;
    channel: 'telegram' | 'github-comment' | 'gitlab-comment';
    destination: SendApprovalDestination;
    replyTo: number | null;
    textHash: string;
    text: string;
    referencedHeads: SendApprovalHead[];
    checks: SendApprovalCheck[];
  };
}

export interface SendApprovalGrant {
  requestId: string;
  company: string;
  channel: SendApprovalRequest['envelope']['channel'];
  destination: SendApprovalDestination;
  replyTo: number | null;
  textHash: string;
  referencedHeads: SendApprovalHead[];
  previewDigest: string;
  issuedAt: string;
  expiresAt: string;
  signature: string;
}

export interface HubPreviewEvidence {
  original: string;
  alias: string;
  signature: string;
}

export interface AttestedSendApproval {
  request: SendApprovalRequest;
  evidence: HubPreviewEvidence;
}

export const SEND_APPROVAL_KIND = 'sendApproval';
