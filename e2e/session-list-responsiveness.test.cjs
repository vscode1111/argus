const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');

test('cold workspace list yields before completion without changing rows', { timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..'), parent = path.join(repo, 'tmp'); fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'list-responsive-')), out = path.join(dir, 'out');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const build = spawnSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  const home = os.homedir, config = process.env.ARGUS_CONFIG; os.homedir = () => dir; process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
  t.after(() => { os.homedir = home; if (config === undefined) delete process.env.ARGUS_CONFIG; else process.env.ARGUS_CONFIG = config; });
  const workspace = path.join(dir, 'inventory'); fs.mkdirSync(workspace);
  const project = path.join(dir, '.claude', 'projects', path.resolve(workspace).replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(project, { recursive: true });
  for (let i = 0; i < 40; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    fs.writeFileSync(path.join(project, id + '.jsonl'), JSON.stringify({ type: 'user', cwd: workspace, message: { content: 'inventory '.repeat(20000) } }) + '\n');
  }
  const sessions = require(path.join(out, 'backend/sessions'));
  const provider = require(path.join(out, 'backend/providers/registry')).provider('claude');
  let reads = 0, readsAtYield = -1, readsAtMidYield = -1; const read = fs.readFileSync;
  fs.readFileSync = function (file, ...args) { if (typeof file === 'string' && file.startsWith(project) && file.endsWith('.jsonl')) { reads++; if (reads === 1) setImmediate(() => { readsAtMidYield = reads; }); } return read.call(this, file, ...args); };
  t.after(() => { fs.readFileSync = read; });
  const queued = new Promise(resolve => setImmediate(() => { readsAtYield = reads; resolve(); }));
  const rows = await provider.list(workspace); await queued;
  assert.equal(rows.length, 40); assert.ok(readsAtYield < reads, `event ran after ${readsAtYield}/${reads} transcript reads`);
  assert.ok(readsAtMidYield > 0 && readsAtMidYield < reads, `mid-scan event ran after ${readsAtMidYield}/${reads} transcript reads`);
  const expected = sessions.listSessions(workspace).map(row => ({ ...row, providerId: 'claude' }));
  assert.deepEqual(rows, expected);
  const concurrent = await Promise.all([provider.list(workspace), provider.list(workspace)]);
  assert.deepEqual(concurrent, [expected, expected]);
});
