const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { makeCerts, withEnv } = require('./remote-test-helpers.cjs');
const { getCallerScope } = require('../scripts/agent-scope.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-scope-client-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const identities = ['daemon', 'other'].map(name => {
  const folder = path.join(dir, name);
  fs.mkdirSync(folder);
  return makeCerts(folder);
});
const [daemon, other] = identities;
const verified = { status: 'verified', sessionId: 'claude:inventory-worker', company: 'inventory', goal: 'stock-check', role: 'work' };

async function listen(keys, handler, port = 0) {
  const server = https.createServer({ cert: keys.cert, key: keys.key }, handler);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test('the launcher ignores caller routing environment and discloses no bearer to a wrong service', { skip: !daemon || !other }, async t => {
  const token = randomBytes(32).toString('hex');
  const seen = [];
  const trusted = await listen(daemon, (req, res) => {
    seen.push(req.headers.authorization === `Bearer ${token}`);
    res.end(JSON.stringify(verified));
  });
  t.after(() => close(trusted));
  let wrongRequests = 0;
  const wrong = await listen(other, (_, res) => {
    wrongRequests++;
    res.end(JSON.stringify(verified));
  });
  t.after(() => close(wrong));
  t.after(withEnv({
    ARGUS_AGENT_SCOPE_TOKEN: token, ARGUS_DAEMON_PORT: String(wrong.address().port),
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
  }));
  assert.deepEqual(await getCallerScope({ port: trusted.address().port, certificate: daemon.cert }), verified);
  assert.deepEqual(seen, [true]);
  await assert.rejects(getCallerScope({ port: wrong.address().port, certificate: daemon.cert }), /certificate/i);
  assert.equal(wrongRequests, 0);
});

test('a fresh TLS connection after a restart rejects stale credentials and accepts the renewed credential', { skip: !daemon || !other }, async t => {
  const oldToken = randomBytes(32).toString('hex'), newToken = randomBytes(32).toString('hex');
  const service = accepted => (req, res) => {
    if (req.headers.authorization !== `Bearer ${accepted}`) {
      res.writeHead(401).end();
      return;
    }
    res.end(JSON.stringify(verified));
  };
  const first = await listen(daemon, service(oldToken));
  const endpoint = { port: first.address().port, certificate: daemon.cert };
  try { assert.deepEqual(await getCallerScope(endpoint, oldToken), verified); }
  finally { await close(first); }
  let wrongRequests = 0;
  const replacement = await listen(other, (_, res) => { wrongRequests++; res.end(JSON.stringify(verified)); }, endpoint.port);
  try {
    await assert.rejects(getCallerScope(endpoint, oldToken), /certificate/i);
    assert.equal(wrongRequests, 0);
  } finally { await close(replacement); }
  const restarted = await listen(daemon, service(newToken), endpoint.port);
  t.after(() => close(restarted));
  await assert.rejects(getCallerScope(endpoint, oldToken), /HTTP 401/);
  assert.deepEqual(await getCallerScope(endpoint, newToken), verified);
});

test('the helper validates both exact response shapes from the pinned service', { skip: !daemon }, async t => {
  let body = { status: 'unknown' };
  const server = await listen(daemon, (_, res) => res.end(JSON.stringify(body)));
  t.after(() => close(server));
  const endpoint = { port: server.address().port, certificate: daemon.cert };
  const token = randomBytes(32).toString('hex');
  const lookup = () => getCallerScope(endpoint, token);
  assert.deepEqual(await lookup(), body);
  body = verified;
  assert.deepEqual(await lookup(), verified);
  for (const invalid of [
    null, [], {}, { status: 'unknown', company: 'inventory' }, { status: 'verified' },
    { ...verified, sessionId: '' }, { ...verified, sessionId: ':' }, { ...verified, company: '' },
    { ...verified, company: 'stock..check' }, { ...verified, goal: ' ' }, { ...verified, role: 'owner' },
    { ...verified, status: 'pending' }, { ...verified, extra: true },
  ]) {
    body = invalid;
    await assert.rejects(lookup(), /Invalid Argus agent scope response/);
  }
});
