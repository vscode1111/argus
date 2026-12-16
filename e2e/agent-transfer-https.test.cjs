const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
test('private protected daemon serves authenticated transfer HTTPS', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-transfer-https-'));
  try {
    const childEnv = { ...process.env, ARGUS_TEST_TRANSFER_ROOT: root }; delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-name-pattern=^authenticated HTTPS transfer', path.join(__dirname, 'fixtures', 'agent-transfer-https-child.cjs')], { env: childEnv, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /pass 1/, result.stdout + result.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('A5 enrolled HTTPS owner approves a bounded review-cycle extension and the daemon reopens it', () => {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'argus-review-extension-'));
  try {
    const env = { ...process.env, ARGUS_TEST_TRANSFER_ROOT: root };
    delete env.NODE_TEST_CONTEXT;
    for (const phase of ['approve', 'rotated', 'reopen']) {
      const result = spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-name-pattern=^A5 dedicated',
        path.join(__dirname, 'fixtures', 'agent-transfer-https-child.cjs')], {
        env: { ...env, ARGUS_TEST_REVIEW_PHASE: phase }, encoding: 'utf8', timeout: 45000
      });
      assert.equal(result.status, 0, result.stdout + result.stderr + (result.error ?? ''));
      assert.match(result.stdout, /pass 1/, result.stdout + result.stderr);
    }
  } finally {
    if (path.dirname(fs.realpathSync(root)) === temp) fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const [variant, title] of [
  ['live', 'A7 protected browser relay uses one idle native write and grants no graph edge'],
  ['retry', 'A7 browser Retry after a failed relay uses the saved ordinary prompt'],
  ['offline', 'A7 offline relay proves one native resume and fences replay across daemon restart'],
]) test(title, () => {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'argus-live-relay-'));
  try {
    const env = { ...process.env, ARGUS_TEST_TRANSFER_ROOT: root, ARGUS_TEST_REVIEW_PHASE: 'relay', ARGUS_OWNER_RELAY: '1' };
    env.ARGUS_TEST_RELAY_RETRY = variant === 'retry' ? '1' : '0';
    delete env.NODE_TEST_CONTEXT;
    for (const key of Object.keys(env)) if (/^(CODEX_|CLAUDE|ANTHROPIC_|VSCODE_|ARGUS_AGENT_(?:SCOPE_)?TOKEN$|ARGUS_DAEMON_PORT$)/.test(key)) delete env[key];
    for (const phase of variant === 'offline' ? (env.ARGUS_TEST_OFFLINE_CORRECTION_CASE ? ['dispatch'] : ['dispatch', 'reopen']) : ['0']) {
      const result = spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-name-pattern=^A7 dedicated',
        path.join(__dirname, 'fixtures', 'agent-transfer-https-child.cjs')], {
        env: { ...env, ARGUS_TEST_OFFLINE_RELAY: phase }, encoding: 'utf8', timeout: 45000
      });
      assert.equal(result.status, 0, result.stdout + result.stderr + (result.error ?? ''));
      assert.match(result.stdout, /pass 1/, result.stdout + result.stderr);
    }
  } finally {
    if (path.dirname(fs.realpathSync(root)) === temp) fs.rmSync(root, { recursive: true, force: true });
  }
});
