import { randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type ServerOptions as TlsOptions } from 'node:https';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { SEND_APPROVAL_KIND } from '../shared/sendApproval';
import { canonicalRequestId, digest, inspectHubPreview } from '../shared/sendApprovalProtocol';
import { decodeBase64url, verifyOperatorAssertion, type OperatorCredential } from './sendApprovalAuthenticator';
import { SendApprovalLogin } from './sendApprovalLogin';
import type { HostWorkerAuthority } from './hostWorkerAuthority';
import { SendApprovalStore } from './sendApprovalStore';

const SESSION_TTL_MS = 15 * 60_000;
const TICKET_TTL_MS = 60_000;
const MAX_BODY_BYTES = 256 * 1024;
const hexSecret = /^[a-f0-9]{64}$/;
const loopback = '127.0.0.1';

interface Options {
  origin: string;
  host?: string;
  port: number;
  tls?: TlsOptions;
  allowIsolatedHttpFixture?: true;
  database: string;
  key: KeyObject;
  hubPreviewPublicKey: KeyObject;
  operatorCredential: OperatorCredential;
  workerAuthority?: HostWorkerAuthority;
  enrollmentSignature?: string;
  verifyWorkerDaemon?: () => Promise<boolean>;
  submitTokenHash: string;
  verifyOperator: (user: string, password: string) => boolean | Promise<boolean>;
  now?: () => number;
  elapsedNow?: () => number;
}

interface Decision {
  requestId: string;
  previewDigest: string;
  decision: 'send' | 'reject';
}

interface Operator {
  deadline: number;
  control?: { ticket: string; challenge: string; envelopeHash: string; target: Decision; deadline: number };
}

const assets = {
  '/': ['send-approval.html', 'text/html; charset=utf-8'],
  '/send-approval.js': ['send-approval.js', 'text/javascript; charset=utf-8'],
  '/send-approval.css': ['send-approval.css', 'text/css; charset=utf-8'],
};

function secret() {
  return randomBytes(32).toString('hex');
}

function respond(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function error(res: ServerResponse, status: number, code: string) {
  respond(res, status, { error: code });
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) done(undefined);
      else chunks.push(chunk);
    });
    req.on('error', fail);
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      try {
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        done(value && typeof value === 'object' && !Array.isArray(value) ? value : undefined);
      } catch { done(undefined); }
    });
  });
}

function bearer(req: IncomingMessage) {
  const value = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  return value;
}

function approvedTarget(value: Record<string, unknown>): Decision | undefined {
  const { requestId, previewDigest, decision } = value;
  if (typeof requestId !== 'string' || !canonicalRequestId(requestId)
    || typeof previewDigest !== 'string' || !hexSecret.test(previewDigest)
    || (decision !== 'send' && decision !== 'reject')) return;
  return { requestId, previewDigest, decision };
}

/** Approval-only host. No conversation, provider, file preview or general daemon routes. */
export function createSendApprovalServer(options: Options) {
  const origin = new URL(options.origin);
  const host = options.host ?? loopback;
  const isLoopback = host === loopback || host === '::1';
  const credential = options.operatorCredential;
  if (options.origin !== origin.origin || origin.protocol !== (options.tls ? 'https:' : 'http:')
    || !isIP(host) || (options.tls ? isIP(origin.hostname.replace(/^\[|\]$/g, ''))
      : !options.allowIsolatedHttpFixture || options.database !== ':memory:' || !isLoopback || origin.hostname !== 'localhost')
    || !hexSecret.test(options.submitTokenHash) || options.key.type !== 'secret' || options.key.symmetricKeySize !== 32
    || options.hubPreviewPublicKey.type !== 'public' || options.hubPreviewPublicKey.asymmetricKeyType !== 'ed25519'
    || !decodeBase64url(credential.id, 1023) || credential.publicKey.type !== 'public'
    || credential.publicKey.asymmetricKeyType !== 'ec' || credential.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Invalid approval listener or credential configuration');
  }
  const authority = options.workerAuthority;
  const isolatedFixture = options.allowIsolatedHttpFixture && !options.tls;
  if (!isolatedFixture && (!authority || !options.enrollmentSignature || !options.verifyWorkerDaemon
    || !authority.verifiesEnrollment(origin.origin, credential, options.enrollmentSignature))) {
    throw new Error('Approval credential is not enrolled by the host worker-control authority');
  }
  const now = options.now ?? Date.now;
  const elapsedNow = options.elapsedNow ?? (() => performance.now());
  const store = new SendApprovalStore(options.database, options.key, options.hubPreviewPublicKey, now);
  const submitTokenHash = Buffer.from(options.submitTokenHash, 'hex');
  const operators = new Map<string, Operator>();
  const login = new SendApprovalLogin(elapsedNow);

  function authenticate(req: IncomingMessage) {
    const value = bearer(req);
    if (!value) return;
    const key = digest(value);
    const session = operators.get(key);
    if (session && session.deadline > elapsedNow()) return session;
    if (session) operators.delete(key);
  }

  async function checkWorkerAuthority(req: IncomingMessage) {
    if (!authority) return;
    const matches = await options.verifyWorkerDaemon?.();
    if (req.socket.destroyed || !authority.admits(req.socket)) return 'host-worker-authority-required';
    if (!matches) return 'host-worker-authority-unavailable';
  }

  async function signIn(req: IncomingMessage, res: ServerResponse, { user, password }: Record<string, unknown>) {
    const verified = await login.verify(req.socket.remoteAddress ?? '', () =>
      typeof user === 'string' && user.length <= 64 && typeof password === 'string'
      && password.length > 0 && password.length <= 1024 && options.verifyOperator(user, password));
    if (verified === undefined) return error(res, 429, 'login-rate-limited');
    if (!verified) return error(res, 401, 'operator-auth-required');
    const denied = await checkWorkerAuthority(req);
    if (denied) return error(res, 403, denied);
    const time = elapsedNow();
    for (const [id, session] of operators) {
      if (session.deadline <= time) operators.delete(id);
    }
    if (operators.size >= 32) return error(res, 429, 'too-many-operator-sessions');
    const id = secret();
    operators.set(digest(id), { deadline: time + SESSION_TTL_MS });
    respond(res, 200, { token: id });
  }

  function control(res: ServerResponse, path: string, body: Record<string, unknown>, operator: Operator) {
    if (operator.control && operator.control.deadline <= elapsedNow()) operator.control = undefined;
    const target = approvedTarget(body);
    if (!target) return error(res, 400, 'invalid-target');
    if (path === '/send-approval/control/prepare') {
      const preview = store.pending(target.requestId, target.previewDigest);
      if (!preview || target.decision === 'send' && preview.envelope.checks.some(check => check.result === 'unsupported')) {
        return error(res, 409, 'target-unavailable');
      }
      const ticket = secret();
      const deadline = elapsedNow() + TICKET_TTL_MS;
      const envelopeHash = digest(JSON.stringify(preview.envelope));
      const challenge = Buffer.from(digest(JSON.stringify([
        'argus/send-decision/v1', origin.origin, target.requestId, target.previewDigest, envelopeHash,
        target.decision, deadline, ticket,
      ])), 'hex').toString('base64url');
      operator.control = { ticket, challenge, envelopeHash, target, deadline };
      return respond(res, 200, { ticket, challenge, credentialId: credential.id, timeout: TICKET_TTL_MS });
    }
    const command = operator.control;
    if (!command || body.ticket !== command.ticket
      || target.requestId !== command.target.requestId || target.previewDigest !== command.target.previewDigest
      || target.decision !== command.target.decision) return error(res, 409, 'target-unavailable');
    operator.control = undefined;
    if (!verifyOperatorAssertion(body.assertion, credential, command.challenge, origin)) {
      return error(res, 403, 'operator-confirmation-required');
    }
    if (!store.decide(target.requestId, target.previewDigest, target.decision, command.envelopeHash)) {
      return error(res, 409, 'decision-refused');
    }
    respond(res, 200, { status: target.decision === 'send' ? 'approved' : 'rejected' });
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (options.tls) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (req.headers.host !== origin.host) return error(res, 403, 'host-refused');
    const path = req.url ?? '';
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(assets, path)) {
      const [file, mime] = assets[path as keyof typeof assets];
      const data = readFileSync(join(resolve(__dirname, '../../media'), file));
      res.writeHead(200, { 'Content-Type': mime });
      return res.end(data);
    }
    if (path === '/send-approval/watch' && req.method === 'GET') {
      if (authority && !authority.admits(req.socket)) return error(res, 403, 'host-worker-authority-required');
      if (!authenticate(req)) return error(res, 401, 'operator-auth-required');
      return respond(res, 200, { kind: SEND_APPROVAL_KIND, requests: store.watch() });
    }
    if (req.method !== 'POST') return error(res, 404, 'not-found');
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return error(res, 415, 'json-required');
    if (path === '/send-approval/requests' || path === '/send-approval/result') {
      const token = bearer(req);
      if (!token) return error(res, 401, 'submitter-auth-required');
      if (path === '/send-approval/result') return respond(res, 200, store.result(token));
      if (!timingSafeEqual(Buffer.from(digest(token), 'hex'), submitTokenHash)) return error(res, 401, 'submitter-auth-required');
      const preview = inspectHubPreview(await readBody(req), options.hubPreviewPublicKey);
      if (!preview) return error(res, 400, 'invalid-preview');
      if ('unsupportedReply' in preview) {
        return respond(res, 422, { error: 'unsupported-code-host-reply', message: preview.unsupportedReply });
      }
      const result = store.submit(preview.attested);
      return respond(res, result.receipt ? 201 : result.error === 'duplicate' ? 409 : 429, result);
    }
    if (req.headers.origin !== origin.origin) return error(res, 403, 'origin-refused');
    if (authority && !authority.admits(req.socket)) return error(res, 403, 'host-worker-authority-required');
    if (path === '/send-approval/login') {
      const body = await readBody(req);
      return body ? signIn(req, res, body) : error(res, 400, 'invalid-login');
    }
    if (path !== '/send-approval/control/prepare' && path !== '/send-approval/control/decide') return error(res, 404, 'not-found');
    if (!authenticate(req)) return error(res, 401, 'operator-auth-required');
    const body = await readBody(req);
    if (!body) return error(res, 400, 'invalid-target');
    const denied = await checkWorkerAuthority(req);
    if (denied) return error(res, 403, denied);
    const operator = authenticate(req);
    if (!operator) return error(res, 401, 'operator-auth-required');
    return control(res, path, body, operator);
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void route(req, res).catch(() => {
      if (!res.headersSent) error(res, 503, 'approval-service-unavailable');
      else res.destroy();
    });
  };
  const listener = options.tls ? createHttpsServer({
    ...options.tls, minVersion: 'TLSv1.2', requestCert: true, rejectUnauthorized: false,
  }, handler) : createServer(handler);
  listener.requestTimeout = 10_000;
  listener.on('close', () => store.close());
  return { listener, listen: () => listener.listen(options.port, host) };
}
