import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { isAbsolute } from 'node:path';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ConfirmedTransfer } from './agentTransferConfirmed';
import type { AgentGraph } from './agentGraph';
import type { TargetObservation } from './agentTransferTargetProof';
import type { HostWorkerAuthority } from './hostWorkerAuthority';
import { validProtectedGraphLease } from './graphRuntimeLease';
import { decodeBase64url, type OperatorCredential } from './sendApprovalAuthenticator';
import { SendApprovalLogin } from './sendApprovalLogin';
import type { TransferPreviewRequest } from './agentTransferPreview';
import { startLiveRelay } from './liveRelay';
import { fields } from './agentGraphValidation';
export interface TransferOperatorOptions {
  origin: string;
  credential: OperatorCredential;
  enrollmentSignature: string;
  roots: TargetObservation['roots'];
  verifyOperator: (user: string, password: string) => boolean | Promise<boolean>;
}
export function validateTransferOperator(options: TransferOperatorOptions, authority: HostWorkerAuthority) {
  const origin = new URL(options.origin),
    credential = options.credential;
  if (origin.protocol !== 'https:' || origin.origin !== options.origin || origin.username || origin.password ||
    !decodeBase64url(credential.id, 1023) || credential.publicKey.type !== 'public' ||
    credential.publicKey.asymmetricKeyType !== 'ec' || credential.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
    !options.roots || ![options.roots.projectsRoot, options.roots.codexHome, options.roots.recordsFile]
      .every(value => typeof value === 'string' && isAbsolute(value)) ||
    typeof options.verifyOperator !== 'function' ||
    !authority.verifiesEnrollment(origin.origin, credential, options.enrollmentSignature)) {
    throw Error('transfer_operator_configuration_invalid');
  }
  return origin;
}

/** One configured credential is the store-wide operator for this optional endpoint. */
export function createTransferHttp(
  options: TransferOperatorOptions, authority: HostWorkerAuthority, store: AgentGraph, lease: object,
) {
  const origin = validateTransferOperator(options, authority),
    credential = options.credential;
  const enrollment = createHash('sha256').update(JSON.stringify([
    authority.fingerprint, credential.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
  ])).digest('hex');
  const sessions = new Map<string, {
    deadline: number;
    transfer: ConfirmedTransfer;
  }>();
  const login = new SendApprovalLogin(() => performance.now());
  const relay = startLiveRelay(store, process.env.ARGUS_OWNER_RELAY === '1');
  let closed = false;
  let active = 0;
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  function expire() {
    for (const [key, item] of sessions) if (item.deadline <= performance.now()) {
      item.transfer.disconnect();
      sessions.delete(key);
    }
  }
  function reply(res: ServerResponse, status: number, value: unknown) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify(value));
  }
  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) throw Error('request_too_large');
      chunks.push(chunk);
    }
    const value: unknown = JSON.parse(new TextDecoder('utf-8', {
      fatal: true
    }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_request');
    return value as Record<string, unknown>;
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (closed) return reply(res, 503, {
      error: 'transfer_authority_required'
    });
    const pathname = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' &&
      ['/operator/transfer/', '/operator/transfer/app.js', '/operator/transfer/style.css'].includes(pathname)) {
      if (req.headers.host !== origin.host || !authority.admits(req.socket) ||
        !validProtectedGraphLease(lease, store.file)) return reply(res, 403, {
        error: 'transfer_authority_required'
      });
      try {
        const script = pathname.endsWith('app.js'),
          style = pathname.endsWith('style.css');
        const asset = readFileSync(join(__dirname, '..', '..', 'media',
          script ? 'transfer-operator.js' : style ? 'transfer-operator.css' : 'transfer-operator.html'));
        res.writeHead(200, {
          'Content-Type': script ? 'text/javascript; charset=utf-8' :
            style ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
            "base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
          'Referrer-Policy': 'no-referrer'
        });
        res.end(asset);
      } catch {
        reply(res, 404, {
          error: 'not_found'
        });
      }
      return;
    }
    if (req.method !== 'POST' || req.headers.origin !== origin.origin || req.headers.host !== origin.host ||
      req.headers['content-type'] !== 'application/json' || !authority.admits(req.socket) ||
      !validProtectedGraphLease(lease, store.file)) return reply(res, 403, {
      error: 'transfer_authority_required'
    });
    if (active >= 32) return reply(res, 429, {
      error: 'transfer_busy'
    });
    active++;
    const deadline = setTimeout(() => req.destroy(), 10_000);
    try {
      const value = await body(req);
      if (closed || req.socket.destroyed || !authority.admits(req.socket) ||
        !validProtectedGraphLease(lease, store.file)) return reply(res, 403, {
        error: 'transfer_authority_required'
      });
      expire();
      const route = req.url;
      if (route === '/operator/transfer/login') {
        const {
          user,
          password
        } = value;
        const accepted = await login.verify(req.socket.remoteAddress ?? '', () =>
          typeof user === 'string' && user.length > 0 && user.length <= 64 &&
          typeof password === 'string' && password.length > 0 && password.length <= 1024 &&
          options.verifyOperator(user, password));
        if (!accepted) return reply(res, accepted === undefined ? 429 : 401, {
          error: 'operator_auth_required'
        });
        if (closed || req.socket.destroyed || !authority.admits(req.socket) ||
          !validProtectedGraphLease(lease, store.file)) return reply(res, 403, {
          error: 'transfer_authority_required'
        });
        expire();
        if (sessions.size >= 32) return reply(res, 429, {
          error: 'operator_capacity'
        });
        const token = randomBytes(32).toString('hex');
        const transfer = new ConfirmedTransfer(store, lease, credential.id, credential, origin, options.roots, enrollment);
        sessions.set(hash(token), {
          deadline: performance.now() + 15 * 60_000,
          transfer
        });
        return reply(res, 200, {
          token,
          credentialId: credential.id,
          ...(transfer.reviewExtensionAvailable() && { reviewCycleExtension: 1 }),
          ...(transfer.relayAvailable() && { ownerRelay: 1 })
        });
      }
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      const session = token && sessions.get(hash(token));
      if (!session) return reply(res, 401, {
        error: 'operator_auth_required'
      });
      const transfer = session.transfer;
      const admits = () => !closed && !req.socket.destroyed && authority.admits(req.socket) && session.deadline > performance.now();
      if (route === '/operator/transfer/snapshot') return reply(res, 200, store.snapshot({
        readOnly: true
      }));
      if (route === '/operator/transfer/prepare') {
        return reply(res, 200, transfer.prepare(value.input as TransferPreviewRequest, value.operationId as string));
      }
      if (route === '/operator/transfer/confirm') {
        return reply(res, 200, await transfer.confirm(value.handle as string, value.assertion));
      }
      if (route === '/operator/transfer/prepare-review-extension') {
        return reply(res, 200, transfer.prepareReviewExtension(value));
      }
      if (route === '/operator/transfer/confirm-review-extension') {
        if (Object.keys(value).some(key => key !== 'handle' && key !== 'assertion')) throw Error('graph_review_extension_conflict');
        return reply(res, 200, await transfer.confirmReviewExtension(value.handle as string, value.assertion, admits));
      }
      if (route === '/operator/transfer/list-relays') return reply(res, 200, transfer.listRelays());
      if (route === '/operator/transfer/prepare-relay') {
        fields(value, ['id', 'action', 'offlineResume']);
        return reply(res, 200, transfer.prepareRelay(value.id, value.action, value.offlineResume));
      }
      if (route === '/operator/transfer/confirm-relay') {
        fields(value, ['handle', 'assertion']);
        return reply(res, 200, await transfer.confirmRelay(value.handle as string, value.assertion, admits));
      }
      if (route === '/operator/transfer/prepare-lookup') return reply(res, 200, {
        ...transfer.prepareLookup(value.operationId as string),
        storeId: store.snapshot({
          readOnly: true
        }).storeId
      });
      if (route === '/operator/transfer/lookup') {
        return reply(res, 200, await transfer.lookup(
          value.handle as string, value.assertion, value.storeId as string, value.operationId as string,
        ));
      }
      return reply(res, 404, {
        error: 'not_found'
      });
    } catch (error) {
      const code = error instanceof Error && /^(?:graph_|transfer_|target_)[a-z_]{1,80}$/.test(error.message)
        ? error.message : 'invalid_request';
      if (!res.headersSent) reply(res, 409, {
        error: code
      });
    } finally {
      clearTimeout(deadline);
      active--;
    }
  }
  return {
    handle,
    close() {
      closed = true;
      relay?.close();
      for (const item of sessions.values()) item.transfer.disconnect();
      sessions.clear();
    }
  };
}
