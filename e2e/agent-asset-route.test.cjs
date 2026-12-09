const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { privateQuestionServer } = require('./fixtures/private-question-server.cjs');

function request(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, response => {
      let bytes = 0; response.on('data', chunk => { bytes += chunk.length; }); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes }));
    });
    req.on('error', reject); req.end();
  });
}

test('optional diagram asset has an exact bounded route and cache contract', async () => {
  const server = await privateQuestionServer();
  try {
    const port = server.info.port, get = await request(port, 'GET', '/agent-flow.js'), head = await request(port, 'HEAD', '/agent-flow.js');
    assert.equal(get.status, 200); assert(get.bytes > 0);
    assert.equal(get.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(get.headers['cache-control'], 'no-cache'); assert.equal(get.headers['x-content-type-options'], 'nosniff');
    assert.equal(head.status, 200); assert.equal(head.bytes, 0);
    for (const [method, path] of [['POST', '/agent-flow.js'], ['GET', '/%61gent-flow.js'], ['GET', '/%2e%2e/agent-flow.js'], ['GET', '/agent-flow.js/'], ['GET', '/agent-flow-extra.js']]) assert.equal((await request(port, method, path)).status, 404, `${method} ${path}`);
    assert.equal((await request(port, 'GET', '/agent-flow.js?preview=1')).status, 200);
  } finally { await server.close(); }
});
