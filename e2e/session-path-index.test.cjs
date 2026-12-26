const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

test('request-local transcript lookup preserves fallback and reflects later filesystem changes', { timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..'), parent = path.join(repo, 'tmp');
  fs.mkdirSync(parent, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(parent, 'path-index-'));
  require('./fixtures/runtime-home.cjs')(scratch);
  t.after(() => fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const out = path.join(scratch, 'out');
  const build = spawnSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  if (process.env.ARGUS_PATH_INDEX_NEGATIVE === '1') {
    const compiled = path.join(out, 'backend/sessions.js'), original = fs.readFileSync(compiled, 'utf8');
    const changed = original.replace('return sessionId => readCodexSessionMeta(sessionId, snapshot);', 'return sessionId => readCodexSessionMeta(sessionId);');
    assert.notEqual(changed, original); fs.writeFileSync(compiled, changed);
  }
  if (process.env.ARGUS_PATH_VERSION_NEGATIVE === '1') {
    const compiled = path.join(out, 'backend/sessions.js'), original = fs.readFileSync(compiled, 'utf8');
    const changed = original.replace('cached.ctimeMs === stat.ctimeMs && cached.dev === stat.dev && cached.ino === stat.ino && ', '');
    assert.notEqual(changed, original); fs.writeFileSync(compiled, changed);
  }
  const home = path.join(scratch, 'provider'), root = path.join(home, 'sessions');
  const previous = process.env.CODEX_HOME; process.env.CODEX_HOME = home;
  const previousConfig = process.env.ARGUS_CONFIG; process.env.ARGUS_CONFIG = path.join(scratch, 'config.json');
  t.after(() => { if (previousConfig === undefined) delete process.env.ARGUS_CONFIG; else process.env.ARGUS_CONFIG = previousConfig; });
  const previousPoll = process.env.ARGUS_USAGE_POLL; process.env.ARGUS_USAGE_POLL = '0';
  t.after(() => { if (previousPoll === undefined) delete process.env.ARGUS_USAGE_POLL; else process.env.ARGUS_USAGE_POLL = previousPoll; });
  const originalHome = os.homedir; os.homedir = () => scratch;
  t.after(() => { os.homedir = originalHome; });
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const id = i => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const record = text => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }) + '\n';
  const paths = [];
  for (let i = 0; i < 205; i++) {
    const folder = path.join(root, '2026', String(1 + i % 4).padStart(2, '0'), String(1 + i % 16).padStart(2, '0'));
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `rollout-2026-${id(i)}.jsonl`);
    fs.writeFileSync(file, record('stock')); paths.push(file);
  }
  const sessions = require(path.join(out, 'backend/sessions.js'));
  const ids = paths.map((_, i) => 'codex:' + id(i));
  // The same immutable snapshot and warmed metadata cache are used on each side.
  ids.forEach(sessions.codexSessionMeta);
  const readdir = fs.readdirSync; let reads = 0;
  fs.readdirSync = function (...args) { if (String(args[0]).startsWith(root)) reads++; return readdir.apply(this, args); };
  t.after(() => { fs.readdirSync = readdir; });
  const measure = fn => { reads = 0; const start = performance.now(), rows = ids.map(fn); return { rows, reads, ms: Math.round(performance.now() - start) }; };
  const before = measure(sessions.codexSessionMeta);
  const reader = sessions.createCodexSessionMetaReader();
  const after = measure(reader);
  assert.deepEqual(after.rows, before.rows);
  assert.ok(after.reads * 4 < before.reads, `directory reads: ${before.reads} -> ${after.reads}`);
  console.log(JSON.stringify({ snapshot: 'immutable', records: ids.length, beforeReads: before.reads, afterReads: after.reads, beforeMs: before.ms, afterMs: after.ms }));
  const selection = { providerId: 'codex', model: 'standard', effort: '', thinking: false };
  fs.writeFileSync(path.join(scratch, 'argus-provider-sessions.json'), JSON.stringify(ids.map((sessionId, i) => ({ id: sessionId, cwd: scratch, title: 'Stock', updatedAt: i, selection }))));
  const provider = require(path.join(out, 'backend/providers/registry.js')).provider('codex');
  reads = 0; const listed = await provider.list(scratch);
  assert.equal(listed.length, ids.length);
  assert.ok(reads * 4 < before.reads, 'workspace list must use a request-local reader');
  assert.deepEqual(listed.map(({ lines, delegated }) => ({ lines, delegated })), before.rows);
  const stats = require(path.join(out, 'backend/sessionStats.js')); stats.setSessionTaskKey(ids[0], 'INV-1');
  const originalCreate = sessions.createCodexSessionMetaReader; let batches = 0, calls = 0, atYield = -1;
  sessions.createCodexSessionMetaReader = () => { batches++; const reader = originalCreate(); return sessionId => { calls++; if (calls === 1) setImmediate(() => { atYield = calls; }); return reader(sessionId); }; };
  const server = await require(path.join(out, 'backend/index.js')).startServer({ port: 0 });
  const url = new URL(`ws://127.0.0.1:${server.port}/agent`);
  url.searchParams.set('nonce', server.nonce); url.searchParams.set('dir', scratch);
  const socket = new (require('ws'))(url);
  try {
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    reads = 0;
    const global = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('global list timeout')), 5000);
      socket.on('message', raw => { const message = JSON.parse(raw); if (message.type === 'allSessionList') { clearTimeout(timer); resolve(message.sessions); } });
      socket.send(JSON.stringify({ type: 'listAllSessions' }));
    });
    assert.equal(global.length, 201); assert.equal(batches, 1); assert.equal(calls, 201);
    assert.ok(atYield > 0 && atYield < calls, `queued callback ran after ${atYield}/${calls} native rows`);
    assert.deepEqual(global.map(row => row.id), [...ids.slice(5).reverse(), ids[0]]);
    assert.equal(global.at(-1).taskKey, 'INV-1');
    assert.ok(reads * 4 < before.reads, 'global list must use a request-local reader');
    const expected = new Map(ids.map((sessionId, i) => [sessionId, before.rows[i]]));
    for (const row of global) assert.deepEqual({ lines: row.lines, delegated: row.delegated }, expected.get(row.id));
    const closedSocket = new (require('ws'))(url); let closedFrames = 0, completed;
    await new Promise((resolve, reject) => { closedSocket.once('open', resolve); closedSocket.once('error', reject); });
    closedSocket.on('message', raw => { if (JSON.parse(raw).type === 'allSessionList') closedFrames++; });
    const processed = new Promise(resolve => { completed = resolve; }); let closedCalls = 0;
    sessions.createCodexSessionMetaReader = () => { const reader = originalCreate(); return sessionId => {
      closedCalls++; if (closedCalls === 1) setImmediate(() => closedSocket.terminate());
      const result = reader(sessionId); if (closedCalls === 201) completed(); return result;
    }; };
    closedSocket.send(JSON.stringify({ type: 'listAllSessions' }));
    let timer; try { await Promise.race([processed, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('closed list timeout')), 5000); })]); }
    finally { clearTimeout(timer); }
    await new Promise(resolve => setImmediate(resolve)); assert.equal(closedFrames, 0);
  } finally { socket.terminate(); server.close(); stats.closeStatsDatabase(); sessions.createCodexSessionMetaReader = originalCreate; }
  const sameDirectoryDuplicate = path.join(path.dirname(paths[4]), `rollout-earlier-${id(4)}.jsonl`);
  fs.writeFileSync(sameDirectoryDuplicate, record('one\ntwo'));
  assert.deepEqual(sessions.createCodexSessionMetaReader()(ids[4]), sessions.codexSessionMeta(ids[4]));
  fs.unlinkSync(sameDirectoryDuplicate);

  const duplicate = path.join(root, '2027', '01', '01'); fs.mkdirSync(duplicate, { recursive: true });
  const duplicateFile = path.join(duplicate, `rollout-later-${id(0)}.jsonl`); fs.writeFileSync(duplicateFile, record('one\ntwo'));
  const compare = key => assert.deepEqual(sessions.createCodexSessionMetaReader()(key), sessions.codexSessionMeta(key));
  compare(ids[0]);
  const countedReaddir = fs.readdirSync;
  try {
    fs.readdirSync = function (directory, ...args) {
      if (String(directory) === path.dirname(paths[0])) throw Object.assign(Error('unavailable'), { code: 'EACCES' });
      return countedReaddir.call(this, directory, ...args);
    };
    compare(ids[0]); assert.equal(sessions.createCodexSessionMetaReader()(ids[0]).lines, 2);
  } finally { fs.readdirSync = countedReaddir; }
  fs.appendFileSync(paths[1], record('another')); compare(ids[1]);
  const renamed = paths[2].replace(id(2), id(300)); fs.renameSync(paths[2], renamed); compare(ids[2]); compare('codex:' + id(300));
  const olderRequest = sessions.createCodexSessionMetaReader();
  olderRequest(ids[5]);
  const newFile = path.join(path.dirname(paths[5]), `rollout-new-${id(301)}.jsonl`);
  fs.writeFileSync(newFile, record('new stock'));
  assert.equal(olderRequest('codex:' + id(301)).lines, 0);
  assert.equal(sessions.createCodexSessionMetaReader()('codex:' + id(301)).lines, 1);
  fs.unlinkSync(paths[0]); compare(ids[0]); assert.equal(sessions.codexSessionMeta(ids[0]).lines, 2);
  fs.unlinkSync(duplicateFile); compare(ids[0]); assert.equal(sessions.codexSessionMeta(ids[0]).lines, 0);
  const archived = path.join(home, 'archived_sessions'); fs.mkdirSync(archived); fs.writeFileSync(path.join(archived, `rollout-archive-${id(0)}.jsonl`), record('archived'));
  compare(ids[0]); assert.equal(sessions.codexSessionMeta(ids[0]).lines, 0);
  const fixed = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(paths[3], fixed, fixed); sessions.codexSessionMeta(ids[3]);
  const originalSize = fs.statSync(paths[3]).size;
  fs.unlinkSync(paths[3]); fs.writeFileSync(paths[3], record('a\nb ')); fs.utimesSync(paths[3], fixed, fixed);
  assert.equal(fs.statSync(paths[3]).size, originalSize); compare(ids[3]);
  assert.equal(sessions.createCodexSessionMetaReader()(ids[3]).lines, 2);
  const [a, b] = await Promise.all([Promise.resolve().then(() => ids.map(sessions.createCodexSessionMetaReader())), Promise.resolve().then(() => ids.map(sessions.createCodexSessionMetaReader()))]);
  assert.deepEqual(a, b);
  assert.deepEqual(sessions.createCodexSessionMetaReader()('codex:not-an-id'), sessions.codexSessionMeta('codex:not-an-id'));
});
