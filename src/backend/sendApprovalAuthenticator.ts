import { createHash, verify, type KeyObject } from 'node:crypto';

export interface OperatorCredential {
  id: string;
  publicKey: KeyObject;
}

export function decodeBase64url(value: unknown, max: number): Buffer | undefined {
  if (typeof value !== 'string' || !value.length || value.length > max * 2 || !/^[\w-]+$/.test(value)) return;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length <= max && bytes.toString('base64url') === value) return bytes;
}

export function verifyOperatorAssertion(value: unknown, credential: OperatorCredential,
  challenge: string, origin: URL): boolean {
  if (!value || typeof value !== 'object') return false;
  const { id, authenticatorData, clientDataJSON, signature } = value as Record<string, unknown>;
  if (id !== credential.id) return false;
  const clientBytes = decodeBase64url(clientDataJSON, 2048);
  const authenticator = decodeBase64url(authenticatorData, 37);
  const proof = decodeBase64url(signature, 80);
  if (!clientBytes || authenticator?.length !== 37 || !proof) return false;
  try {
    const client = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clientBytes));
    if (client.type !== 'webauthn.get' || client.challenge !== challenge || client.origin !== origin.origin
      || (client.crossOrigin !== undefined && client.crossOrigin !== false) || client.topOrigin !== undefined) return false;
    const rpHash = createHash('sha256').update(origin.hostname).digest();
    const flags = authenticator[32];
    // Require user presence and verification. This assertion requests no extensions.
    if (!rpHash.equals(authenticator.subarray(0, 32)) || (flags & 0xc5) !== 0x05) return false;
    const clientHash = createHash('sha256').update(clientBytes).digest();
    return verify('sha256', Buffer.concat([authenticator, clientHash]), credential.publicKey, proof);
  } catch {
    return false;
  }
}
