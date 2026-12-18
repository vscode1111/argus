const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Paired cold probe from review round 1. Each command starts in a separate process, with
// a slow settings read control. Run the same file against the pinned baseline via ARGUS_TEST_OUT.
for (const [type, company] of [['getDetachedReceipt', 'inventory'], ['sendDetached', 'scub111g'], ['sendWhenIdle', 'scub111g']]) {
  test(`cold default-off ${type} for ${company} enters legacy handling without settings I/O`, () => {
    const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
    const script = String.raw`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { randomUUID } = require('node:crypto');
      const [out, type, company] = process.argv.slice(1);
      process.env.ARGUS_CONFIG = path.join(out, randomUUID(), 'settings.json');
      const { detachedCommand } = require(path.join(out, 'backend/detachedSend'));
      const trace = [];
      const read = fs.readFileSync;
      const stat = fs.statSync;
      fs.readFileSync = function(file, ...args) {
        if (file !== process.env.ARGUS_CONFIG) return read.call(this, file, ...args);
        trace.push('settings');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        return '{}';
      };
      fs.statSync = function(file, ...args) {
        if (file === process.env.ARGUS_CONFIG) trace.push('settings stat');
        return stat.call(this, file, ...args);
      };
      const graph = { get file() { trace.push('legacy'); return process.env.ARGUS_CONFIG + '.sqlite'; } };
      (async () => {
        await assert.rejects(detachedCommand(graph, { type, company }, () => {}, () => false),
          { message: 'detached_owner_unavailable' });
        assert.deepEqual(trace, ['legacy']);
      })().finally(() => { fs.readFileSync = read; fs.statSync = stat; });
    `;
    const result = spawnSync(process.execPath, ['-e', script, out, type, company], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
  });
}
