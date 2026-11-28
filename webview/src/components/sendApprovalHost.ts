import type { SendApprovalRequest } from '../../../src/shared/sendApproval';

const prefix = '/send-approval';
const requestTimeout = 5000;
let operatorToken: string | undefined;

interface DecisionChallenge {
  ticket: string;
  challenge: string;
  credentialId: string;
  timeout: number;
}

export class ApprovalHostError extends Error {
  constructor(readonly status: number) { super('Approval request failed'); }
}

async function request<T>(route: string, body?: object): Promise<T> {
  const headers: Record<string, string> = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (operatorToken) headers.Authorization = 'Bearer ' + operatorToken;
  const response = await fetch(prefix + route, {
    credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers,
    signal: AbortSignal.timeout(requestTimeout),
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  if (response.status === 401) operatorToken = undefined;
  if (!response.ok) throw new ApprovalHostError(response.status);
  return response.json();
}

function encode(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

export const sendApprovalHost = {
  login: async (user: string, password: string) => {
    if (location.protocol !== 'https:' || !window.isSecureContext) throw new Error('HTTPS is required');
    operatorToken = (await request<{ token: string }>('/login', { user, password })).token;
  },
  watch: async () => (await request<{ requests: SendApprovalRequest[] }>('/watch')).requests,
  decide: async (preview: SendApprovalRequest, decision: 'send' | 'reject') => {
    const target = { requestId: preview.requestId, previewDigest: preview.previewDigest, decision };
    if (!window.PublicKeyCredential || !navigator.credentials) throw new Error('Authenticator unavailable');
    const { ticket, challenge, credentialId, timeout } = await request<DecisionChallenge>('/control/prepare', target);
    const credential = await navigator.credentials.get({
      publicKey: {
        challenge: decode(challenge), rpId: location.hostname, timeout,
        allowCredentials: [{ type: 'public-key', id: decode(credentialId) }], userVerification: 'required',
      },
    });
    if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse)) {
      throw new Error('Operator confirmation is required');
    }
    const { clientDataJSON, authenticatorData, signature } = credential.response;
    await request('/control/decide', { ...target, ticket, assertion: {
      id: credential.id, clientDataJSON: encode(clientDataJSON),
      authenticatorData: encode(authenticatorData), signature: encode(signature),
    } });
  },
};
