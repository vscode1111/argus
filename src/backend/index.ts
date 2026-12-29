import { canonicalSessionId } from '../shared/sessionId';
import { duringGraphAdmission, graphDraining } from './graphDrain';
import { sessionRecord, sameWorkspace, selectionFor } from './providers/store';
import { createServer } from 'http';
import { createServer as createHttpsServer } from 'https';
import { randomBytes } from 'crypto';
import { existsSync, lstatSync, readFileSync } from 'fs';
import { resolve, isAbsolute, join } from 'path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage, ServerResponse } from 'http';

import { attachClientHandlers, startGraphDelivery } from './session';
import { hasQueuedGraphReports } from './agentDelivery';
import { getOrCreateChannel, listAgentStates, reapIdleCliProcs, reapIdleClients, hasDispatchOwnership, onDispatchOwnership } from './channel';
import { closeClient, isLocalAddress, listClients, normalizeAddress, noteClientConnect } from './clients';
import { WorkdayHubGoals } from './workdayHubGoals';
import { logAccess, pruneAccessLog, type AccessEvent } from './accessLog';
import { checkRateLimit, createSession, hasPassword, isValidSession, noteLoginFailure, noteLoginSuccess, verifyPassword } from './auth';
import { findWorkspaceForSession } from './sessions';
import { hubInterlockEnabled, isHubHidden } from './hubInterlock';
import { createHubPilotOperator, runGraphDrainStatus } from './hubPilotOperator';
import { lookupGrant, serveMedia } from './media';
import { readConfig, CONFIG_PATH, hubDiagnostics, startHubVaultProbe } from './config';
import { stopHubVaultProbes } from './hubVaultProbe';
import { startUsagePoller } from './usagePoller';
import { serveAgentScope } from './agentIdentity';
import { createSuperNotify } from './superNotify';
import { HOST_WORKER_AUTHORITY_PATH, HOST_WORKER_AUTHORITY_HEADER, loadHostWorkerAuthority } from './hostWorkerAuthority';
import { TLSSocket } from 'node:tls';
import { bindDetachedOwner, detachedReceipts } from './detachedOwner';
import { acquireGraphRuntimeLease, validProtectedGraphLease } from './graphRuntimeLease';
import { agentGraphPath, bindAgentGraphPath, agentGraphService } from './agentGraphRequests';
import { createTransferHttp, validateTransferOperator, type TransferOperatorOptions } from './agentTransferHttp';

export type { ArgusConfig } from './config';

const DEFAULT_MODEL = process.env.ARGUS_MODEL ?? '';
// Extra origin hosts (IPs or hostnames) allowed to connect, comma-separated.
// e.g. ARGUS_ALLOWED_ORIGINS="203.0.113.1,dev.example.com" - used for the VLESS
// reverse-mesh entry IP so a remote phone reaches this dev box over the tunnel.
const DEFAULT_ALLOWED_ORIGINS = process.env.ARGUS_ALLOWED_ORIGINS ?? '';

// How often idle CLI processes AND idle client connections are swept for. Coarse on
// purpose: both limits are housekeeping thresholds in minutes, so checking more often
// would only spend wakeups to make something die sooner. Note this is also the
// granularity of both limits - something dies somewhere between its configured timeout
// and that plus one sweep. Overridable for tests, which would otherwise wait a real
// minute to see a reap happen - read inside startServer() (per call, not at import),
// so a test worker that reuses this module across spec files with different overrides
// cannot have an earlier one silently stick.
function reapSweepMs(): number {
  return Number(process.env.ARGUS_REAP_SWEEP_MS) || 60_000;
}

export interface StartServerOptions {
  workdayHubMcpConfig?: string;
  exclusiveGraphLease?: boolean;
  detachedOwner?: boolean;
  transferOperator?: TransferOperatorOptions;
  // Programmatic authority only; no configuration enables legacy exclusion.
  superRuntimeOwnership?: import('./superRuntimeOwnership').SuperRuntimeOwnership;
  // Hub delivery is owned by the daemon entry point alone.
  dispatchSuper?: boolean;
  // Accept durable Hub notices without permitting a native super dispatch.
  intakeSuper?: boolean;
  port?: number;
  model?: string;
  allowedOrigins?: string;
  // When set, the server shuts itself down after this many ms with zero connected
  // clients (idle). Used by the daemon entry; left undefined by the extension/dev
  // paths so they never self-exit. onIdleShutdown fires after close() so the caller
  // (the daemon) can process.exit - startServer never exits the process itself.
  idleTimeoutMs?: number;
  onIdleShutdown?: () => void;
  // Supplied only by the daemon: spawn a force-start replacement that takes over the
  // port. Its presence is what enables the "restart daemon" request (the dev server
  // does not pass it, so a restart request there is a no-op).
  onRespawn?: () => void;
  // Optional HTTPS listener (see tls.ts). Same handlers as the HTTP port, so auth,
  // sessions and the access log behave identically; only the transport differs.
  tls?: { port: number; cert: string; key: string };
  // Why HTTPS is off although it was configured (the TLS settings failed to load).
  // Reported on /health: the daemon runs with its output discarded, so a log line
  // alone is invisible.
  tlsProblem?: string;
}

/** HTTPS listener state as reported on /health. */
export interface HttpsStatus {
  state: 'off' | 'starting' | 'ready' | 'failed';
  port?: number;
  error?: string;
}

// Build a matcher for `http(s)://<host>(:port)` from a comma-separated host list.
function buildOriginMatcher(list: string): (origin: string) => boolean {
  const patterns = list
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)
    .map((host) => new RegExp(`^https?:\\/\\/${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(:\\d+)?$`));
  return (origin: string) => patterns.some((re) => re.test(origin));
}

export interface ArgusServer {
  httpServer: ReturnType<typeof createServer>;
  port: number;
  nonce: string;
  close: () => void;
}

// A busy HTTPS port is waited out, never given up on. The port is busy exactly while
// another daemon still holds it - a handover - and that daemon can outlive any fixed
// window: on 2026-11-28 a move to a new HTTP port left the old daemon holding the TLS
// port for ~7 s while the replacement's 5 s of retries expired, and HTTPS stayed down
// for that daemon's whole life. Fast retries first (a same-port handover releases within
// a second), then a slower poll. Any other error (EACCES on a port Windows reserved) is
// final: waiting cannot fix it.
const TLS_RETRY_FAST_MS = 200;
const TLS_RETRY_FAST_COUNT = 25;
const TLS_RETRY_SLOW_MS = 2000;
// Protected ownership outlives listener shutdown until the process exits. Native
// children and in-flight delivery are not proven drained by socket closure.
const protectedGraphLeases = new Set<{ close(): void }>();

export function startServer(options: StartServerOptions = {}): Promise<ArgusServer> {
  startHubVaultProbe();
  const workerAuthority = loadHostWorkerAuthority();
  const hubGoals = workerAuthority && options.workdayHubMcpConfig ? new WorkdayHubGoals(options.workdayHubMcpConfig) : undefined;
  const closeHubGoals = () => {
    process.removeListener('exit', closeHubGoals);
    hubGoals?.close();
  };
  const protectedMode = options.exclusiveGraphLease === true;
  const transferOptions = options.transferOperator && Object.freeze({ ...options.transferOperator,
    credential: Object.freeze({ ...options.transferOperator.credential }), roots: Object.freeze({ ...options.transferOperator.roots }) });
  const requiredTls = transferOptions && options.tls ? { ...options.tls } : undefined;
  if (workerAuthority && !options.tls) throw new Error('Host worker control requires Argus HTTPS');
  if (transferOptions && (!workerAuthority || !requiredTls || !protectedMode)) throw new Error('Transfer operator requires HTTPS, host authority and protected graph lease');
  if (transferOptions && workerAuthority) validateTransferOperator(transferOptions, workerAuthority);
  const graphLease = acquireGraphRuntimeLease(agentGraphPath(), protectedMode, true);
  if (protectedMode) protectedGraphLeases.add(graphLease);
  const releaseBeforeRuntime = () => { protectedGraphLeases.delete(graphLease); graphLease.close(); };
  try {
  bindAgentGraphPath(graphLease.canonical);
  bindAgentGraphPath(agentGraphPath());
  const PORT = options.port ?? 3001;
  const MODEL = options.model ?? DEFAULT_MODEL;
  const nonce = randomBytes(16).toString('hex');
  let graphDelivery: ReturnType<typeof startGraphDelivery> | undefined;
  let transferHttp: ReturnType<typeof createTransferHttp> | undefined;
  let runtimeReady = !transferOptions && !options.detachedOwner;
  let detachedUnavailable = protectedMode ? 'receipt_store_unavailable' : 'exclusive_graph_required';
  const detachedHealth = () => detachedReceipts(graphLease.canonical)
    ? { state: 'ready' }
    : { state: 'unavailable', reason: detachedUnavailable };
  const superNotify = createSuperNotify(nonce, () => graphDelivery?.delivery);

  // Serve the built webview directly over HTTP so a plain browser can use Argus at
  // http://localhost:<port>/ without Vite (the daemon hosts the same bundle the VS
  // Code webview loads). Fixed allowlist - no arbitrary path serving, no traversal.
  // Requires `yarn build` to have produced media/webview.{js,css}.
  const MEDIA_DIR = join(__dirname, '..', '..', 'media');
  const STATIC: Record<string, [file: string, type: string]> = {
    '/': ['browser.html', 'text/html; charset=utf-8'],
    '/webview.js': ['webview.js', 'text/javascript; charset=utf-8'],
    '/webview.css': ['webview.css', 'text/css; charset=utf-8'],
    '/ws-bridge.js': ['ws-bridge.js', 'text/javascript; charset=utf-8'],
    // Service worker for Web Push (src/backend/webPush.ts); served from the root so its
    // scope covers the whole page.
    '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
    '/argus-icon.ico': ['argus-icon.ico', 'image/x-icon'],
  };

  const httpServer = createServer((req, res) => {
    if (!runtimeReady) { res.writeHead(503, { 'Cache-Control': 'no-store' }); res.end(); return; }
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath.startsWith('/operator/transfer/')) {
      const operator = transferHttp;
      if (operator) void duringGraphAdmission(() => operator.handle(req, res)).catch(() => {
        if (!res.headersSent) res.writeHead(503);
        res.end();
      });
      else { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end(); }
      return;
    }
    if (urlPath === HOST_WORKER_AUTHORITY_PATH) {
      if (req.method === 'GET' && workerAuthority && req.socket instanceof TLSSocket) {
        res.writeHead(204, { 'Cache-Control': 'no-store', [HOST_WORKER_AUTHORITY_HEADER]: workerAuthority.fingerprint });
      } else {
        res.writeHead(404);
      }
      res.end();
      return;
    }
    if (urlPath === '/agent/scope') { serveAgentScope(req, res); return; }
    if (urlPath === '/hub/super-notify') {
      void duringGraphAdmission(() => superNotify(req, res)).catch(() => {
        if (!res.headersSent) res.writeHead(503);
        res.end();
      });
      return;
    }
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    // Peer address, not the Origin header: Origin is client-supplied, and a request that
    // omits it was treated as local from anywhere (measured - see auth.ts).
    const local = isLocalAddress(req.socket.remoteAddress ?? '');

    if (urlPath === '/login') { handleLogin(req, res); return; }

    if (urlPath === '/nonce') {
      // The nonce is what a client needs to open a WebSocket, so for a remote peer this
      // is the gate. Local peers are exempt and unchanged.
      if (!local && !isValidSession(query.get('auth'))) {
        res.writeHead(401, { 'Content-Type': 'text/plain', ...corsHeaders(req) });
        res.end('authentication required');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', ...corsHeaders(req) });
      res.end(nonce);
      return;
    }
    // Which settings file this process is actually reading. The e2e global setup
    // uses it to detect a reused dev server that was started without ARGUS_CONFIG -
    // such a server writes the user's real ~/.argus/config.json and reads settings
    // the tests never set, which fails tests for reasons invisible in their output.
    // Loopback only, so the path is never disclosed to a LAN client.
    if (urlPath === '/health') {
      const addr = req.socket.remoteAddress ?? '';
      const local = addr === '::1' || addr === '127.0.0.1' || addr === '::ffff:127.0.0.1';
      res.writeHead(local ? 200 : 403, { 'Content-Type': 'application/json' });
      res.end(local ? JSON.stringify({ configPath: CONFIG_PATH, pid: process.pid, https: httpsStatus,
        ...hubDiagnostics(),
        ...(graphDraining() && { graphDrain: runGraphDrainStatus() }),
        ...(options.detachedOwner && { detached: detachedHealth() }) }) : '');
      return;
    }
    // Media playback. The token is the capability - it carries the path, so this route
    // takes none and the "no arbitrary path serving" property of STATIC below survives.
    // A remote peer must still hold a session on top of it, matching /nonce: the token
    // travels in a URL, and a URL leaks in ways a WebSocket frame does not.
    if (urlPath.startsWith('/media/')) {
      // CORS on HEAD only. The player never needs it (a media element loads
      // cross-origin without CORS), but the failure card asks the server what went
      // wrong with a HEAD probe, and under Vite the page is on :5173 while this is on
      // :3001 - so that probe was blocked and every failure came back as "the server
      // could not be reached", including a file the server had just served happily.
      // It applies to the 401 and 404 below as well: a status a script cannot read is
      // no better than no status. Headers only, so script learns the status, never the
      // bytes.
      const mediaCors = req.method === 'HEAD' ? corsHeaders(req) : {};
      if (!local && !isValidSession(query.get('auth'))) {
        res.writeHead(401, { 'Content-Type': 'text/plain', ...mediaCors });
        res.end('authentication required');
        return;
      }
      const grant = lookupGrant(urlPath.slice('/media/'.length));
      if (!grant) {
        // The common failure, not an exotic one: grants live in this process's memory,
        // so a daemon that idle-exits invalidates every preview link still on screen.
        // The card says "expired" rather than blaming the codec only because it can
        // read THIS status, which cross-origin means only with the header above.
        res.writeHead(404, { 'Content-Type': 'text/plain', ...mediaCors });
        res.end('unknown or expired media token');
        return;
      }
      serveMedia(req, res, grant, mediaCors);
      return;
    }

    if (urlPath === '/agent-flow.js') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(404); res.end(); return; }
      try {
        const file = join(MEDIA_DIR, 'agent-flow.js');
        if (!lstatSync(file).isFile()) throw new Error('Not a regular asset');
        const buf = readFileSync(file);
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch { res.writeHead(404); res.end(); }
      return;
    }
    const asset = STATIC[urlPath];
    if (asset) {
      try {
        const buf = readFileSync(join(MEDIA_DIR, asset[0]));
        // `no-cache` means "store it, but check with me before reusing it". These files
        // are rebuilt by `yarn build` under URLs that never change, so without this a
        // phone that loaded the page once keeps its copy and silently misses every later
        // build - which is exactly how a fixed UI kept rendering the old layout on a
        // device while the server was serving the new one.
        res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache' });
        res.end(buf);
      } catch {
        res.writeHead(asset[0] === 'browser.html' ? 503 : 404);
        res.end(asset[0] === 'browser.html' ? 'Argus webview not built. Run `yarn build`.' : '');
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // The dev path serves its page from Vite (:5173) and talks to this server on another
  // port, so the login POST and the nonce read are cross-origin. Reflect the origin only
  // when it would be allowed to connect anyway; `*` cannot be combined with credentials
  // and would be a wider grant than the WS gate itself.
  function corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin ?? '';
    if (!origin) return { 'Access-Control-Allow-Origin': '*' };
    if (!originAllowed(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      Vary: 'Origin',
    };
  }

  // Body cap: the only field worth sending here is a password, and an unbounded read on
  // an unauthenticated endpoint is a free memory DoS.
  const MAX_LOGIN_BODY = 4096;

  function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_LOGIN_BODY) { reject(new Error('body too large')); req.destroy(); }
      });
      req.on('end', () => resolve(body));
      req.on('error', reject);
    });
  }

  function handleLogin(req: IncomingMessage, res: ServerResponse): void {
    const cors = corsHeaders(req);
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, cors); res.end(); return; }

    const address = normalizeAddress(req.socket.remoteAddress ?? '');
    // Every remote attempt is audited, failures included; local peers never need to log in.
    const audit = (event: AccessEvent, user?: string, detail?: string) => {
      if (!isLocalAddress(address)) logAccess({ event, req, user, detail });
    };
    const json = (status: number, payload: object) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...cors });
      res.end(JSON.stringify(payload));
    };

    const limit = checkRateLimit(address);
    if (!limit.allowed) {
      audit('login_locked', undefined, `retry after ${Math.ceil(limit.retryAfterMs / 1000)}s`);
      json(429, { ok: false, error: 'too many attempts', retryAfterMs: limit.retryAfterMs });
      return;
    }
    // Requiring JSON forces a preflight for a cross-origin POST, so a page on another
    // site cannot silently submit this form; the token is returned in the body rather
    // than set as a cookie, so it could not read the answer either.
    if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
      audit('login_bad_request', undefined, 'expected application/json');
      json(415, { ok: false, error: 'expected application/json' });
      return;
    }

    readBody(req).then((body) => {
      let creds: { user?: string; password?: string } = {};
      try { creds = JSON.parse(body || '{}'); } catch { audit('login_bad_request', undefined, 'malformed body'); json(400, { ok: false, error: 'malformed request' }); return; }

      if (!hasPassword()) {
        // Distinct from a wrong password on purpose: "nobody can get in until you set
        // one" is a configuration state, not a failed attempt, and must not be counted
        // against the rate limiter.
        audit('login_unconfigured', creds.user);
        json(403, { ok: false, error: 'remote access is not configured on this server' });
        return;
      }
      if (!verifyPassword(creds.user ?? '', creds.password ?? '')) {
        const rec = noteLoginFailure(address);
        audit('login_failed', creds.user, `${rec.fails} failed in a row`);
        console.log(`[argus-server] remote login failed from ${address} (${rec.fails} failed)`);
        json(401, { ok: false, error: 'invalid credentials' });
        return;
      }
      noteLoginSuccess(address);
      const token = createSession(address);
      audit('login_ok', creds.user);
      console.log(`[argus-server] remote login succeeded from ${address}`);
      json(200, { ok: true, token });
    }).catch(() => { audit('login_bad_request', undefined, 'request too large'); json(413, { ok: false, error: 'request too large' }); });
  }

  const wss = new WebSocketServer({ noServer: true });
  const runHubPilotCommand = createHubPilotOperator();

  // Remembers each live connection's Origin so it can be re-checked when the
  // Network settings change (not only at upgrade time).
  const wsOrigin = new WeakMap<WebSocket, string>();
  // The token and address a connection was accepted with, so a later credential change
  // can re-check it without the upgrade request, which is long gone by then.
  const wsToken = new WeakMap<WebSocket, string>();
  const wsAddress = new WeakMap<WebSocket, string>();

  // Whether an Origin may connect, given the current config. Local origins (no
  // Origin, the VS Code webview, localhost/loopback) are always allowed; non-local
  // origins (private-LAN ranges + configured extra hosts) are gated by
  // allowNetworkAccess. Reads config fresh so edits to argus.json apply at once.
  function originAllowed(origin: string): boolean {
    const localOk = !origin
      || origin.startsWith('vscode-webview:')
      || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    if (localOk) return true;
    const cfg = readConfig();
    return cfg.allowNetworkAccess !== false && (
      /^https?:\/\/(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/.test(origin)
      || buildOriginMatcher(
        [options.allowedOrigins, DEFAULT_ALLOWED_ORIGINS, cfg.allowedOrigins].filter(Boolean).join(','),
      )(origin)
    );
  }

  // Drop any live connection whose Origin is no longer allowed. Called after a
  // settings change so turning Network access off (or removing an allowed origin)
  // disconnects remote clients immediately instead of only blocking new upgrades.
  function enforceOrigins(): void {
    for (const client of wss.clients) {
      if (!originAllowed(wsOrigin.get(client) ?? '')) {
        try { client.close(4403, 'Network access revoked'); } catch { /* already closing */ }
      }
    }
  }

  // Drop every remote connection whose session token no longer exists. Called after a
  // password change or a "sign out all", the same shape as enforceOrigins above: a
  // credential change that left live sockets running would revoke nothing that matters.
  // Local peers are never touched - they were never asked to log in.
  function enforceAuth(): void {
    for (const client of wss.clients) {
      const token = wsToken.get(client);
      if (isLocalAddress(wsAddress.get(client) ?? '127.0.0.1')) continue;
      if (!isValidSession(token)) {
        try { client.close(4401, 'Authentication revoked'); } catch { /* already closing */ }
      }
    }
  }

  // Number of currently-open client sockets. Counts only OPEN (readyState 1) so a
  // socket mid-close (during its own 'close' event) is excluded, regardless of when
  // ws removes it from wss.clients.
  function clientCount(): number {
    let n = 0;
    for (const client of wss.clients) if (client.readyState === 1) n++;
    return n;
  }

  // Send one message to every open client socket.
  function broadcastAll(payload: object): void {
    const msg = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === 1) { try { client.send(msg); } catch { /* closing */ } }
    }
  }

  // Push the live client count to every open client. Sent on connect/disconnect so
  // the Settings "Network" tab reflects connections opening and closing in real time.
  function broadcastClientCount(): void {
    broadcastAll({ type: 'clientCount', count: clientCount() });
  }

  // Idle self-shutdown: when idleTimeoutMs is set, start a timer once the last
  // client disconnects and exit if nobody reconnects within the window. Connection
  // count based (not activity based): an open panel keeps its socket open, so a long
  // agent turn is never killed mid-task; closing the last panel starts the countdown.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const removeDispatchListener = onDispatchOwnership(() => { if (hasDispatchOwnership()) clearIdleTimer(); else scheduleIdleShutdown(); });
  function clearIdleTimer(): void {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
  }
  function scheduleIdleShutdown(): void {
    if (options.idleTimeoutMs === undefined) return;
    clearIdleTimer();
    if (clientCount() > 0 || hasDispatchOwnership() || graphDraining()) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (clientCount() > 0 || hasDispatchOwnership() || graphDraining()) return;
      // A queued graph report (one kept through a freeze included) holds the daemon: look again after another period.
      if (hasQueuedGraphReports()) { scheduleIdleShutdown(); return; }
      console.log('[argus-server] idle timeout reached, shutting down');
      shutdown();
    }, options.idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  // Stop serving and hand back to the caller, which decides whether the process
  // itself exits (the daemon passes onIdleShutdown = process.exit; the dev server
  // and the extension pass nothing and stay alive).
  function shutdown(): void {
    runtimeReady = false;
    stopHubVaultProbes();
    closeHubGoals();
    transferHttp?.close(); transferHttp = undefined;
    graphDelivery?.stop(); graphDelivery = undefined; removeDispatchListener();
    clearIdleTimer();
    clearInterval(pingTimer);
    wss.close();
    httpServer.close();
    stopHttps();
    options.onIdleShutdown?.();
  }

  // Restart the daemon (browser-served path): tell every client the URL the new
  // daemon will listen on, spawn the replacement, then exit so it can take the port.
  // Only meaningful when onRespawn is provided (the daemon); a no-op otherwise.
  function doRestart(): void {
    if (!options.onRespawn) return;
    const cfg = readConfig();
    const newPort = cfg.daemonPort || PORT;
    const url = `http://localhost:${newPort}/`;
    broadcastAll({ type: 'daemonRestarting', port: newPort, url });
    options.onRespawn();
    setTimeout(shutdown, 500);
  }

  // Stop the daemon for good (Settings "Stop daemon", the in-app equivalent of
  // `yarn daemon:stop`): tell every client before the socket dies, then shut down
  // with no replacement. Gated on onIdleShutdown - that option is what makes a
  // process willing to exit itself, so the dev server (which has none) never stops
  // here and answers the request as unsupported instead.
  function doStop(): void {
    if (!options.onIdleShutdown) return;
    broadcastAll({ type: 'daemonStopping', stopped: true });
    // Give the broadcast a moment to flush; closing immediately drops it.
    setTimeout(shutdown, 300);
  }

  const wsAlive = new WeakMap<WebSocket, boolean>();
  const PING_INTERVAL = 15_000;
  const pingTimer = setInterval(() => {
    for (const client of wss.clients) {
      if (wsAlive.get(client) === false) {
        client.terminate();
        continue;
      }
      wsAlive.set(client, false);
      client.ping();
    }
  }, PING_INTERVAL);
  wss.on('close', () => clearInterval(pingTimer));

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    wsAlive.set(ws, true);
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    if (reqUrl.searchParams.get('purpose') === 's3a-pilot') {
      if (!isLocalAddress(req.socket.remoteAddress ?? '') || req.headers.origin) { ws.close(4403, 'Local owner only'); return; }
      ws.once('message', async data => {
        const result = await runHubPilotCommand(data.toString());
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 's3aPilot', ...result }), () => ws.close());
      });
      return;
    }
    wsOrigin.set(ws, req.headers.origin ?? '');
    wsAddress.set(ws, req.socket.remoteAddress ?? '');
    wsToken.set(ws, new URL(req.url ?? '/', 'http://localhost').searchParams.get('auth') ?? '');
    clearIdleTimer();
    ws.on('pong', () => { wsAlive.set(ws, true); });
    ws.on('close', () => { broadcastClientCount(); scheduleIdleShutdown(); });
    if (!isLocalAddress(req.socket.remoteAddress ?? '')) {
      const openedAt = Date.now();
      logAccess({ event: 'ws_open', req, detail: new URL(req.url ?? '/', 'http://localhost').searchParams.get('dir') ?? undefined });
      ws.on('close', (code) => logAccess({ event: 'ws_close', req, detail: `code ${code}, ${Math.round((Date.now() - openedAt) / 1000)}s` }));
    }
    const rawDir = reqUrl.searchParams.get('dir') || process.cwd();
    let workspaceDir = resolve(rawDir);
    // Deep link: ?session= resolves its own workspace from the transcript's recorded
    // cwd, and that wins over ?dir= (the id is the more specific intent; a dir copied
    // between machines can be stale). Must happen before getOrCreateChannel - a socket
    // placed in the wrong channel could not be fixed by any later message. An id that
    // resolves nowhere (malformed, unknown, or its workspace is gone) is dropped and
    // the connection proceeds on ?dir= alone.
    const rawSession = canonicalSessionId(reqUrl.searchParams.get('session'));
    const strict = reqUrl.searchParams.get('purpose') === 'dashboard-target';
    const providerId = reqUrl.searchParams.get('provider');
    // An explicit link to a session the Hub has not bound and committed is refused before any
    // channel is chosen, so the socket never joins another entry in its place.
    if (rawSession && hubInterlockEnabled() && isHubHidden(rawSession)) { ws.close(4404, 'Target unavailable'); return; }
    if (strict) {
      const live = listAgentStates().find(s => s.sessionId === rawSession && sameWorkspace(s.workspaceDir, workspaceDir));
      const storedWorkspace = rawSession && (rawSession.startsWith('codex:') ? sessionRecord(rawSession)?.cwd : findWorkspaceForSession(rawSession));
      if (!rawSession || !providerId || !(live || storedWorkspace && sameWorkspace(storedWorkspace, workspaceDir))
        || (live?.selection ?? selectionFor(rawSession, workspaceDir)).providerId !== providerId) { ws.close(4404, 'Target unavailable'); return; }
    }
    let sessionId: string | undefined;
    if (rawSession && !strict) {
      const sessionWs = rawSession.startsWith('codex:') ? sessionRecord(rawSession)?.cwd : findWorkspaceForSession(rawSession);
      if (sessionWs) {
        sessionId = rawSession;
        if (resolve(sessionWs) !== workspaceDir) {
          console.log(`[argus-server] deep link ${rawSession}: workspace ${sessionWs} overrides dir ${rawDir}`);
        }
        workspaceDir = resolve(sessionWs);
      } else {
        console.log(`[argus-server] deep link ${rawSession.slice(0, 64)}: no workspace found, ignoring`);
      }
    }
    if (strict && rawSession) sessionId = rawSession;
    if (!isAbsolute(workspaceDir) || !existsSync(workspaceDir)) {
      ws.close(4400, 'Invalid workspace directory');
      return;
    }
    // A connection that arrived over HTTPS reports the TLS port as its local port, but
    // channels and spawned agents must keep using the one daemon port, or a remote
    // client would land in a separate channel from the local panels.
    const serverPort = (req.socket as { encrypted?: boolean }).encrypted
      ? (httpServer.address() as { port: number }).port
      : req.socket.localPort ?? PORT;
    const channel = getOrCreateChannel(workspaceDir, serverPort);
    const isBrowserClient = reqUrl.searchParams.get('client') === 'browser';
    // Extension panels pass a stable per-panel id so each panel gets its own session
    // entry (without it they all share the channel default and see each other's turns),
    // while a reconnect of the same panel rejoins the entry it already owns.
    const panelId = reqUrl.searchParams.get('panel')?.slice(0, 64) || undefined;
    // The upgrade headers (Origin, User-Agent, peer address) are gone once this handler
    // returns, so what the connection list shows about a client is captured here.
    noteClientConnect(ws, req, { browser: isBrowserClient });
    attachClientHandlers(ws, channel, MODEL, { onSettingsChange: enforceOrigins, getClientCount: clientCount, getClients: () => listClients(wss.clients, ws), closeClient: (id) => closeClient(wss.clients, id, ws), onAuthChange: enforceAuth, getServerPort: () => serverPort, onRestartRequest: options.onRespawn ? doRestart : undefined, onStopRequest: options.onIdleShutdown ? doStop : undefined, fresh: isBrowserClient, sessionId, panelId, strictTarget: strict ? { sessionId: sessionId!, workspace: workspaceDir, providerId: providerId! } : undefined,
      hostWorkerControl: workerAuthority && (() => workerAuthority.admits(req.socket)),
      workdayGoalRead: hubGoals && ((snapshot, admitted) => hubGoals.read(snapshot, () =>
        runtimeReady && admitted() && isLocalAddress(req.socket.remoteAddress ?? '') &&
        /^https:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(req.headers.origin ?? '') &&
        req.headers.origin === 'https://' + req.headers.host &&
        !!workerAuthority?.admits(req.socket))),
      transferOperatorOrigin: () => transferHttp && httpsStatus.state === 'ready' ? transferOptions?.origin : undefined });
    if (strict && ws.readyState === 1) ws.send(JSON.stringify({ type: 'targetReady', sessionId, workspace: channel.getClientState(ws).workspaceDir, providerId }));
    broadcastClientCount();
  });

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    if (!runtimeReady) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    if (!req.url?.startsWith('/agent')) {
      socket.destroy();
      return;
    }
    if (!originAllowed(req.headers.origin ?? '')) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const reqUrl = new URL(req.url, 'http://localhost');
    // Remote peers must carry a session token as well as the nonce. Checked before the
    // nonce so that "not logged in" and "wrong nonce" cannot be told apart by timing,
    // and because the nonce is only obtainable with a token in the first place.
    if (!isLocalAddress(req.socket.remoteAddress ?? '') && !isValidSession(reqUrl.searchParams.get('auth'))) {
      console.log(`[argus-server] refused unauthenticated remote client ${normalizeAddress(req.socket.remoteAddress ?? '')}`);
      logAccess({ event: 'ws_refused', req, detail: reqUrl.searchParams.get('auth') ? 'unknown or expired session' : 'no session' });
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (reqUrl.searchParams.get('nonce') !== nonce) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (workerAuthority && reqUrl.searchParams.get('purpose') === 'dashboard-target' && !workerAuthority.admits(req.socket)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head as Buffer, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  // HTTPS shares every handler with the HTTP server by re-emitting its events there, so
  // the two transports cannot drift apart in what they allow.
  let httpsServer: ReturnType<typeof createHttpsServer> | undefined;
  let httpsStatus: HttpsStatus = options.tls
    ? { state: 'starting', port: options.tls.port }
    : options.tlsProblem ? { state: 'failed', error: options.tlsProblem } : { state: 'off' };
  let httpsRetry: ReturnType<typeof setTimeout> | undefined;
  let httpsClosed = false;
  function stopHttps(): void {
    httpsClosed = true;
    if (httpsRetry) clearTimeout(httpsRetry);
    httpsServer?.close();
  }
  function startHttps(tls: NonNullable<StartServerOptions['tls']>, attempt = 0): void {
    if (httpsClosed) return;
    const server = createHttpsServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2',
      ...(workerAuthority && { requestCert: true, rejectUnauthorized: false }) },
      (req, res) => httpServer.emit('request', req, res));
    server.on('upgrade', (req, socket, head) => httpServer.emit('upgrade', req, socket, head));
    // A failed handshake (a scanner, a client that does not trust the certificate) is
    // routine and must not surface as an unhandled error.
    server.on('tlsClientError', () => { /* dropped */ });
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        // Still 'starting', with the reason, so /health says what it is waiting for.
        httpsStatus = { state: 'starting', port: tls.port, error: err.message };
        if (attempt === TLS_RETRY_FAST_COUNT) console.log(`[argus-server] HTTPS port ${tls.port} busy; waiting for it to be released`);
        httpsRetry = setTimeout(() => startHttps(tls, attempt + 1),
          attempt < TLS_RETRY_FAST_COUNT ? TLS_RETRY_FAST_MS : TLS_RETRY_SLOW_MS);
        return;
      }
      // HTTPS is an extra for remote access; local panels keep working over HTTP.
      httpsStatus = { state: 'failed', port: tls.port, error: err.message };
      console.log(`[argus-server] HTTPS listener on port ${tls.port} failed: ${err.message}`);
    });
    server.listen(tls.port, () => {
      if (httpsClosed) { server.close(); return; }
      httpsServer = server;
      httpsStatus = { state: 'ready', port: tls.port };
      console.log(`[argus-server] HTTPS ready at https://localhost:${tls.port}/`);
    });
  }
  function bindRequiredHttps(tls: NonNullable<StartServerOptions['tls']>): Promise<void> {
    return new Promise((resolve, reject) => {
      let server: ReturnType<typeof createHttpsServer>;
      try {
        server = createHttpsServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2', requestCert: true, rejectUnauthorized: false },
          (req, res) => httpServer.emit('request', req, res));
        server.on('upgrade', (req, socket, head) => httpServer.emit('upgrade', req, socket, head));
        server.on('tlsClientError', () => {});
        server.once('error', reject);
        server.listen(tls.port, () => {
          server.removeListener('error', reject);
          httpsServer = server; httpsStatus = { state: 'ready', port: tls.port }; resolve();
        });
      } catch (error) { reject(error); }
    });
  }

  return new Promise<ArgusServer>((resolve, reject) => {
    const fail = (error: Error) => {
      clearIdleTimer(); clearInterval(pingTimer); removeDispatchListener(); wss.close(); stopHttps();
      releaseBeforeRuntime(); reject(error);
    };
    httpServer.once('error', fail); // e.g. EADDRINUSE - let the caller retry/handle
    try { httpServer.listen(PORT, async () => {
      httpServer.removeListener('error', fail);
      const addr = httpServer.address() as { port: number };
      const actualPort = addr.port;
      try { if (transferOptions && requiredTls) await bindRequiredHttps(requiredTls); }
      catch (error) { httpServer.close(); fail(error as Error); return; }
      let releaseDetached: (() => void) | undefined;
      try {
        if (options.detachedOwner && protectedMode) {
          const binding = bindDetachedOwner(graphLease);
          releaseDetached = binding.release;
          if (binding.graphNotEmpty) detachedUnavailable = 'graph_not_empty';
        }
        if (options.detachedOwner && detachedHealth().state === 'unavailable') {
          console.warn(`[argus-server] Detached mode unavailable: ${detachedUnavailable}`);
        }
        if (transferOptions && workerAuthority) {
          if (options.detachedOwner && !validProtectedGraphLease(graphLease, graphLease.canonical)) throw Error('graph_transfer_authority_unavailable');
          transferHttp = createTransferHttp(transferOptions, workerAuthority, agentGraphService().store, graphLease);
        }
        if (protectedMode && !options.detachedOwner) graphLease.protect();
      } catch (error) {
        releaseDetached?.();
        httpServer.close(); fail(error as Error); return;
      }
      try {
        graphDelivery = startGraphDelivery(MODEL, actualPort, options.dispatchSuper, options.superRuntimeOwnership, options.intakeSuper);
        runtimeReady = true;
      }
      catch (error) {
        clearIdleTimer(); clearInterval(pingTimer); removeDispatchListener();
        graphDelivery?.stop();
        releaseDetached?.();
        httpServer.close(); wss.close(); stopHttps(); if (!protectedMode) graphLease.close(); reject(error); return;
      }
      let httpClosed = false, socketsClosed = false;
      const release = () => { if (httpClosed && socketsClosed && !protectedMode) graphLease.close(); };
      httpServer.once('close', () => { httpClosed = true; release(); });
      wss.once('close', () => { socketsClosed = true; release(); });
      console.log(`[argus-server] WebSocket agent ready at ws://localhost:${actualPort}/agent`);
      if (options.tls && !transferOptions) startHttps(options.tls);
      // Arm the idle timer at startup too, so a daemon that never gets a client still
      // exits (no-op unless idleTimeoutMs is set; the first connection clears it).
      scheduleIdleShutdown();
      // One usage poller per server process (daemon or dev), never per client. It lives
      // here rather than in daemon.ts so the dev server shows real numbers too, and so
      // a transient failure (the usage API rate-limits hard) is retried a minute later
      // instead of leaving the indicator blank until someone reloads the page.
      startUsagePoller((msg) => console.log(`[argus-server] ${msg}`));
      // Reap this server's idle CLI processes and idle client connections when the user
      // has set a limit for either. Config is read on every sweep, so a change in
      // Settings applies immediately - unlike the daemon port/idle fields, neither of
      // these has a reason to wait for a restart.
      pruneAccessLog();
      const reapTimer = setInterval(() => {
        pruneAccessLog();
        const cfg = readConfig();
        if (cfg.cliIdleTimeoutSec > 0) {
          for (const r of reapIdleCliProcs(cfg.cliIdleTimeoutSec * 1000)) {
            console.log(`[argus-server] reaped idle CLI pid ${r.pid} (idle ${Math.round(r.idleMs / 1000)}s) in ${r.workspacePath}`);
          }
        }
        if (cfg.connectionIdleTimeoutSec > 0) {
          for (const r of reapIdleClients(cfg.connectionIdleTimeoutSec * 1000)) {
            console.log(`[argus-server] closed ${r.clientsClosed} idle connection(s) (idle ${Math.round(r.idleMs / 1000)}s) in ${r.workspacePath}`);
          }
        }
      }, reapSweepMs());
      if (typeof reapTimer.unref === 'function') reapTimer.unref();
      httpServer.once('close', () => clearInterval(reapTimer));
      if (hubGoals) process.once('exit', closeHubGoals);
      resolve({ httpServer, port: actualPort, nonce, close: () => { runtimeReady = false; closeHubGoals(); transferHttp?.close(); transferHttp = undefined; graphDelivery?.stop(); graphDelivery = undefined; removeDispatchListener(); clearIdleTimer(); clearInterval(pingTimer); clearInterval(reapTimer); wss.close(); httpServer.close(); stopHttps(); } });
    }); } catch (error) { fail(error as Error); }
  });
  } catch (error) { releaseBeforeRuntime(); throw error; }
}
