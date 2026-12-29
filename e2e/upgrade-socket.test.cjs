const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

test('unsupported HTTP upgrades close the socket even when the peer sends FIN', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-upgrade-'));
  const restoreHome = require('./fixtures/runtime-home.cjs')(dir);
  process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
  process.env.ARGUS_GRAPH_DB = path.join(dir, 'graph.sqlite');
  process.env.ARGUS_USAGE_POLL = '0';
  process.env.ARGUS_MODEL_REFRESH = '0';

  const { startServer } = require('../out/backend/index');
  let server, ws, client, accepted;
  try {
    server = await startServer({ port: 0 });
    assert.ok(![44852, 44853, 3817].includes(server.port)); // leak-check: allow (guard: never the live daemon ports)
    const signal = AbortSignal.timeout(5000);

    const url = new URL(`ws://127.0.0.1:${server.port}/agent`);
    url.search = new URLSearchParams({ dir, nonce: server.nonce });
    ws = new WebSocket(url);
    await once(ws, 'open', { signal });
    const wsClose = once(ws, 'close', { signal });
    ws.close(1000);
    assert.equal((await wsClose)[0], 1000);

    const upgrade = once(server.httpServer, 'upgrade', { signal });
    client = net.createConnection({ host: '127.0.0.1', port: server.port });
    await once(client, 'connect', { signal });
    client.end([
      'GET /unsupported HTTP/1.1',
      'Host: localhost',
      'Connection: Upgrade',
      'Upgrade: websocket',
      '',
      '',
    ].join('\r\n'));

    const [request, socket] = await upgrade;
    accepted = socket;
    assert.equal(request.url, '/unsupported');
    assert.equal(accepted.destroyed, true, 'unsupported upgrades must release the server socket');
    if (!client.closed) await once(client, 'close', { signal });
  } finally {
    accepted?.destroy();
    client?.destroy();
    ws?.terminate();
    server?.close();
    require('../out/backend/sessionStats').closeStatsDatabase();
    restoreHome();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
