// Claude session IDs are `claude:<uuid>` inside Argus (src/shared/sessionId.ts), like
// `codex:<thread>`. The CLI and its transcripts keep the bare UUID, and records written
// before the prefix existed are read as canonical.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Every store resolves its path at import, so the isolated home and files come first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-session-prefix-'));
const env = { USERPROFILE: home, HOME: home, ARGUS_CONFIG: path.join(home, 'config.json'),
  ARGUS_STATS_DB: path.join(home, 'stats.sqlite'), ARGUS_PUSH_FILE: path.join(home, 'push.json') };
const prior = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
Object.assign(process.env, env);
fs.writeFileSync(env.ARGUS_CONFIG, '{}');

const ids = require('../out/shared/sessionId');
const sessions = require('../out/backend/sessions');
const { AgentGraph } = require('../out/backend/agentGraph');
const UUID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const OTHER = '16fd2706-8baf-433b-82eb-8c7fada847da';

after(() => {
  try { require('../out/backend/sessionStats').closeStatsDatabase(); } catch {}
  for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

test('canonical, native and equality helpers', () => {
  assert.equal(ids.canonicalSessionId(UUID), `claude:${UUID}`);
  assert.equal(ids.canonicalSessionId(`claude:${UUID}`), `claude:${UUID}`);
  assert.equal(ids.canonicalSessionId('codex:019a7c1e-0000-7000-8000-000000000001'), 'codex:019a7c1e-0000-7000-8000-000000000001');
  for (const other of ['inventory-turn', '', undefined, null, `x${UUID}`]) assert.equal(ids.canonicalSessionId(other), other);
  assert.equal(ids.nativeClaudeSessionId(`claude:${UUID}`), UUID);
  assert.equal(ids.nativeClaudeSessionId(UUID), UUID);
  assert.ok(ids.sameSessionId(UUID, `claude:${UUID}`));
  assert.ok(!ids.sameSessionId(UUID, OTHER));
});

test('transcripts are listed canonical and found, renamed and deleted by either form', () => {
  const workspace = path.join(home, 'inventory');
  fs.mkdirSync(workspace);
  const dir = path.join(home, '.claude', 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${UUID}.jsonl`);
  fs.writeFileSync(file, [{ type: 'user', sessionId: UUID, cwd: workspace, message: { role: 'user', content: 'Count the crates' } },
    { type: 'last-prompt', sessionId: UUID, lastPrompt: 'Count the crates' }].map(l => JSON.stringify(l)).join('\n') + '\n');
  assert.deepEqual(sessions.listSessions(workspace).map(s => s.id), [`claude:${UUID}`]);
  for (const form of [UUID, `claude:${UUID}`]) {
    assert.equal(sessions.loadSession(form, workspace).length, 1, form);
    assert.equal(sessions.findWorkspaceForSession(form), workspace, form);
  }
  assert.ok(sessions.renameSession(`claude:${UUID}`, workspace, 'Crate count'));
  // The transcript belongs to the CLI: the record it reads back carries its own bare ID.
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)).sessionId, UUID);
  assert.equal(sessions.listSessions(workspace)[0].title, 'Crate count');
  assert.ok(sessions.deleteSession(`claude:${UUID}`, workspace));
  assert.equal(fs.existsSync(file), false);
});

test('a graph written with bare Claude IDs is read canonical and rewritten on the next change', () => {
  const file = path.join(home, 'graph.sqlite');
  const graph = new AgentGraph(file);
  const node = (id, role) => ({ id, providerId: 'claude', role, title: '', company: 'inventory', goal: 'stock', workspace: home, createdAt: 1, updatedAt: 1 });
  const edgeId = JSON.stringify(['delegates', UUID, OTHER]);
  const scope = { company: 'inventory', goal: 'stock', owned: true, revision: 1, receipt: null, data: { version: 1,
    goal: { title: 'Stock', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [],
    coordinatorConfiguration: { sessionId: UUID }, workers: { work: { role: 'work', providerId: 'claude', workspace: home, title: 'Work', profile: 'normal', model: '', effort: '', sessionId: OTHER } } } };
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO graph_nodes VALUES (?,?)').run(UUID, JSON.stringify(node(UUID, 'coordinator')));
  db.prepare('INSERT INTO graph_nodes VALUES (?,?)').run(OTHER, JSON.stringify(node(OTHER, 'work')));
  db.prepare('INSERT INTO graph_edges VALUES (?,?,?,?)').run(edgeId, UUID, OTHER, JSON.stringify({ id: edgeId, from: UUID, to: OTHER, kind: 'delegates', createdAt: 1, forward: null, reverse: null }));
  db.prepare('INSERT INTO graph_scopes VALUES (?,?,?)').run('inventory', 'stock', JSON.stringify(scope));
  db.close();

  const snap = graph.snapshot();
  assert.deepEqual(snap.nodes.map(n => n.id).sort(), [`claude:${OTHER}`, `claude:${UUID}`]);
  assert.deepEqual([snap.edges[0].from, snap.edges[0].to, snap.edges[0].id], [`claude:${UUID}`, `claude:${OTHER}`, JSON.stringify(['delegates', `claude:${UUID}`, `claude:${OTHER}`])]);
  assert.equal(snap.scopes[0].data.workers.work.sessionId, `claude:${OTHER}`);
  assert.equal(snap.scopes[0].data.orchestratorConfiguration.sessionId, `claude:${UUID}`);
  assert.equal(snap.scopes[0].data.coordinatorConfiguration, undefined);
  // Callers may still pass the bare form.
  graph.setUserStopped(OTHER, true);
  assert.equal(graph.snapshot().nodes.find(n => n.id === `claude:${OTHER}`).userStopped, true);
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(raw.prepare('SELECT id FROM graph_nodes ORDER BY id').all().map(r => r.id), [`claude:${OTHER}`, `claude:${UUID}`]);
    assert.deepEqual({ ...raw.prepare('SELECT source, target FROM graph_edges').get() }, { source: `claude:${UUID}`, target: `claude:${OTHER}` });
  } finally { raw.close(); }
});

test('session statistics stored under bare IDs are migrated once, other IDs untouched', () => {
  const db = new DatabaseSync(env.ARGUS_STATS_DB);
  db.exec(`CREATE TABLE workspaces (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id INTEGER REFERENCES workspaces(id), provider_id TEXT, task_key TEXT);
    CREATE TABLE models (id INTEGER PRIMARY KEY, provider_id TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(provider_id, name));
    CREATE TABLE requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, model_id INTEGER NOT NULL REFERENCES models(id),
      started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
      input_tokens INTEGER CHECK(input_tokens >= 0), output_tokens INTEGER CHECK(output_tokens >= 0), outcome TEXT NOT NULL CHECK(outcome IN ('success', 'error', 'stopped')));
    INSERT INTO workspaces VALUES (1, 'D:/inventory'); INSERT INTO models VALUES (1, 'claude', 'catalog-engine');
    INSERT INTO sessions VALUES ('${UUID}', 1, 'claude', 'STOCK-12'), ('claude:${UUID}', NULL, NULL, NULL),
      ('${OTHER}', 1, 'claude', 'STOCK-13'), ('codex:thread-a', 1, 'codex', NULL);
    INSERT INTO requests VALUES ('request-1', '${UUID}', 1, 10, 20, 10, 5, 7, 'success'),
      ('request-2', 'codex:thread-a', 1, 30, 40, 10, 1, 1, 'success'),
      ('request-3', 'claude:${UUID}', 1, 50, 60, 10, 2, 3, 'success');`);
  db.close();
  const stats = require('../out/backend/sessionStats');
  assert.equal(stats.readSessionTaskKeys()[`claude:${UUID}`], 'STOCK-12');
  for (const form of [UUID, `claude:${UUID}`]) {
    const rows = stats.readRequestStats(form);
    assert.deepEqual(rows.map(r => r.id).sort(), ['request-1', 'request-3'], form);
    assert.ok(rows.every(r => r.sessionId === `claude:${UUID}` && r.workspacePath === 'D:/inventory'));
    assert.equal(stats.readSessionTaskKey(form), 'STOCK-12');
  }
  stats.closeStatsDatabase();
  assert.equal(stats.readSessionTaskKey(OTHER), 'STOCK-13');
  assert.deepEqual(stats.readRequestStats('codex:thread-a').map(r => r.sessionId), ['codex:thread-a']);
});

test('provider session records and push subscriptions keyed by bare IDs are found by the canonical one', () => {
  const store = require('../out/backend/providers/store');
  const file = path.join(home, 'argus-provider-sessions.json');
  fs.writeFileSync(file, JSON.stringify([{ id: UUID, cwd: home, title: 'Stock', updatedAt: 1, selection: { providerId: 'claude', model: '', effort: 'high', thinking: true } }]));
  assert.equal(store.sessionRecord(`claude:${UUID}`)?.title, 'Stock');
  assert.equal(store.sessionRecord(UUID)?.id, `claude:${UUID}`);

  const push = require('../out/backend/webPush');
  fs.writeFileSync(env.ARGUS_PUSH_FILE, JSON.stringify([{ endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: { p256dh: 'x', auth: 'y' }, sessions: [UUID], createdAt: 1 }]));
  assert.deepEqual(push.listSubscriptions()[0].sessions, [`claude:${UUID}`]);
});
