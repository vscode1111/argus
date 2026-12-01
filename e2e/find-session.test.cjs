// Session History "All workspaces" lists only the most recent sessions, so a pasted
// session id is resolved by the server (`findSession` -> `sessionFound`). Covers a
// provider record past the list cutoff, a Claude transcript, both id forms, and the
// null reply for an unknown or malformed id.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');

// Every store resolves its path at import, so the isolated home and files come first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-find-session-'));
const env = { USERPROFILE: home, HOME: home, ARGUS_CONFIG: path.join(home, 'config.json'),
  ARGUS_STATS_DB: path.join(home, 'stats.sqlite'), ARGUS_PUSH_FILE: path.join(home, 'push.json') };
const prior = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
Object.assign(process.env, env);
fs.writeFileSync(env.ARGUS_CONFIG, '{}');

const workspace = path.join(home, 'inventory');
fs.mkdirSync(workspace);
const THREAD = '01a1a020-d45d-74d1-9c2e-d3305e12f87a';
const CLAUDE = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
// Far more provider records than the global list keeps; the wanted one is the oldest.
const recordsFile = path.join(home, 'argus-provider-sessions.json');
const selection = { providerId: 'codex', model: '', effort: '', thinking: true };
const recs = Array.from({ length: 250 }, (_, i) => ({ id: `codex:${randomUUID()}`, cwd: workspace, selection, title: `Crate batch ${i}`, updatedAt: 2_000_000 + i }));
recs.push({ id: `codex:${THREAD}`, cwd: workspace, selection, title: 'Inventory audit', updatedAt: 1_000_000 });
fs.writeFileSync(recordsFile, JSON.stringify(recs));
const projectDir = path.join(home, '.claude', 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(projectDir, { recursive: true });
fs.writeFileSync(path.join(projectDir, `${CLAUDE}.jsonl`), [
  { type: 'user', sessionId: CLAUDE, cwd: workspace, message: { role: 'user', content: 'Count the crates' } },
  { type: 'custom-title', sessionId: CLAUDE, customTitle: 'Crate count' },
].map(l => JSON.stringify(l)).join('\n') + '\n');

const { getOrCreateChannel, destroyChannel } = require('../out/backend/channel');
const { attachClientHandlers } = require('../out/backend/session');

after(() => {
  destroyChannel(workspace);
  try { require('../out/backend/sessionStats').closeStatsDatabase(); } catch {}
  for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

async function find(id) {
  const ws = new EventEmitter(); ws.readyState = 1; ws.frames = []; ws.send = raw => ws.frames.push(JSON.parse(raw));
  attachClientHandlers(ws, getOrCreateChannel(workspace), '', { fresh: true, panelId: randomUUID() });
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'findSession', id })));
  for (let i = 0; i < 50 && !ws.frames.some(f => f.type === 'sessionFound'); i++) await new Promise(r => setTimeout(r, 10));
  const reply = ws.frames.find(f => f.type === 'sessionFound');
  assert.ok(reply, `no sessionFound for ${id}`);
  assert.equal(reply.query, id);
  return reply.session;
}

test('a provider session past the global list cutoff is found by either id form', async () => {
  for (const form of [`codex:${THREAD}`, THREAD]) {
    const session = await find(form);
    assert.equal(session?.id, `codex:${THREAD}`, form);
    assert.equal(session.title, 'Inventory audit');
    assert.equal(session.workspacePath, workspace);
  }
});

test('a Claude transcript is found by either id form', async () => {
  for (const form of [`claude:${CLAUDE}`, CLAUDE]) {
    const session = await find(form);
    assert.equal(session?.id, `claude:${CLAUDE}`, form);
    assert.equal(session.title, 'Crate count');
    assert.equal(session.workspacePath, workspace);
  }
});

test('an unknown, mismatched or malformed id answers null', async () => {
  for (const id of [`codex:${CLAUDE}`, `claude:${THREAD}`, '16fd2706-8baf-433b-82eb-8c7fada847da', '../../etc/passwd', '']) {
    assert.equal(await find(id), null, id);
  }
});
