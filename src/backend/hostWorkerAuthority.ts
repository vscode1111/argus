import { X509Certificate, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { isAbsolute } from 'node:path';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { decodeBase64url, type OperatorCredential } from './sendApprovalAuthenticator';

const CLIENT_AUTH_EXTENDED_KEY_USAGE = [1, 3, 6, 1, 5, 5, 7, 3, 2].join('.');

export function loadHostWorkerAuthority() {
  const path = process.env.ARGUS_HOST_WORKER_CERT_FILE;
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error('Host worker control requires an absolute certificate path');
  return new HostWorkerAuthority(new X509Certificate(readFileSync(path)));
}

export class HostWorkerAuthority {
  constructor(private readonly certificate: X509Certificate) {
    if (certificate.ca || !certificate.keyUsage?.includes(CLIENT_AUTH_EXTENDED_KEY_USAGE)) {
      throw new Error('Host worker control requires a client authentication leaf certificate');
    }
  }

  get fingerprint(): string {
    return this.certificate.fingerprint256;
  }

  verifiesDaemon(origin: URL, ca?: Buffer): Promise<boolean> {
    return new Promise(resolve => {
      const req = request(new URL(HOST_WORKER_AUTHORITY_PATH, origin), {
        ca, agent: false, rejectUnauthorized: true,
      }, response => {
        response.destroy();
        resolve(response.statusCode === 204 && response.headers[HOST_WORKER_AUTHORITY_HEADER] === this.fingerprint);
      });
      const deadline = setTimeout(() => req.destroy(new Error('Host authority check timed out')), 2000);
      req.once('error', () => resolve(false));
      req.once('close', () => clearTimeout(deadline));
      req.end();
    });
  }

  admits(socket: Duplex): boolean {
    if (!(socket instanceof TLSSocket)) return false;
    const peer = socket.getPeerX509Certificate();
    const now = Date.now();
    return !!peer && this.certificate.raw.equals(peer.raw)
      && Date.parse(peer.validFrom) <= now && now < Date.parse(peer.validTo);
  }

  verifiesEnrollment(origin: string, credential: OperatorCredential, signature: string): boolean {
    const proof = decodeBase64url(signature, 1024);
    const spki = credential.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const payload = JSON.stringify(['argus/host-worker-enrollment/v1', origin, credential.id, spki]);
    return !!proof && verify('sha256', Buffer.from(payload), this.certificate.publicKey, proof);
  }
}

export const HOST_WORKER_AUTHORITY_PATH = '/host-worker-authority';
export const HOST_WORKER_AUTHORITY_HEADER = 'argus-host-worker-certificate';
