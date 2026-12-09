const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
test('private protected daemon serves authenticated transfer HTTPS', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-transfer-https-'));
  try {
    const childEnv = { ...process.env, ARGUS_TEST_TRANSFER_ROOT: root }; delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', '--test-force-exit', path.join(__dirname, 'fixtures', 'agent-transfer-https-child.cjs')], { env: childEnv, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /pass 1/, result.stdout + result.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
