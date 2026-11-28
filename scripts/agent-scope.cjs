const https = require('node:https');
const { X509Certificate } = require('node:crypto');

function isName(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value) && !value.includes('..');
}

function parseScope(text) {
  const scope = JSON.parse(text);
  if (scope && typeof scope === 'object' && !Array.isArray(scope)) {
    const size = Object.keys(scope).length;
    if (scope.status === 'unknown' && size === 1) return scope;
    if (scope.status === 'verified' && size === 5 && typeof scope.sessionId === 'string' &&
      scope.sessionId.length <= 160 && /^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/.test(scope.sessionId) &&
      isName(scope.company) && isName(scope.goal) && ['work', 'review', 'orchestrator'].includes(scope.role)) return scope;
  }
  throw new Error('Invalid Argus agent scope response');
}

// Endpoint configuration belongs to the trusted launcher. Only the caller token is inherited.
async function getCallerScope({ port, certificate }, token = process.env.ARGUS_AGENT_SCOPE_TOKEN) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Argus caller identity requires a trusted HTTPS port');
  }
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Argus caller identity requires ARGUS_AGENT_SCOPE_TOKEN');
  }
  const pin = new X509Certificate(certificate).fingerprint256;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port, path: '/agent/scope', agent: false,
      ca: certificate, allowPartialTrustChain: true, rejectUnauthorized: true,
      checkServerIdentity: (_host, peer) => peer.fingerprint256 === pin ? undefined : new Error('Unexpected Argus TLS certificate'),
      signal: AbortSignal.timeout(3000),
    }, async res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`Argus agent scope lookup failed (HTTP ${res.statusCode})`));
        return;
      }
      try {
        let text = '';
        for await (const chunk of res) {
          text += chunk;
          if (Buffer.byteLength(text) > 2048) throw new Error('Argus agent scope response too large');
        }
        resolve(parseScope(text));
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.on('socket', socket => {
      socket.once('secureConnect', () => {
        if (!socket.authorized) {
          req.destroy(new Error('Argus TLS service authentication failed'));
          return;
        }
        req.setHeader('Authorization', `Bearer ${token}`);
        req.end();
      });
    });
  });
}

module.exports = { getCallerScope };
