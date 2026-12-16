const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { privateQuestionServer } = require('./fixtures/private-question-server.cjs');
// A tokenless controller (no ARGUS_AGENT_TOKEN) names its parent by id only. The parent
// lives in another workspace than the worker it starts, and only its session record says which.
const parentId = 'codex:11111111-2222-7333-8444-555555555555';
const document = () => ({ version: 1, goal: { title: 'Inventory', status: 'active', profile: 'normal', profileRevision: 1, createdAt: 1, updatedAt: 1 }, reviewCycles: [], workers: {} });
const parentRecord = (cwd, id = parentId, providerId = 'codex') => ({ id, cwd, selection: { providerId, model: 'parent-model', effort: '', thinking: false }, title: 'Inventory parent', updatedAt: 1 });
const catalogFile = server => path.join(server.dir, 'argus-provider-sessions.json');
const writeCatalog = (server, records) => fs.writeFileSync(catalogFile(server), JSON.stringify(records));

async function request(client, message) {
  client.send(message);
  return client.wait(f => f.requestId === message.requestId);
}
// The controller sequence of a fresh worker, from a socket in the worker workspace (server.dir).
async function bindWorker(server, { parent = parentId, parentProviderId = 'codex', agentToken } = {}) {
  const client = await server.connect();
  const binding = { role: 'work', providerId: 'claude', workspace: server.dir, title: 'Inventory worker', profile: 'normal', model: '', effort: '', sessionId: null };
  const scope = { company: 'inventory', goal: 'stock' };
  assert.equal((await request(client, { type: 'updateAgentScope', requestId: 'goal', ...scope, expectedRevision: 0, data: document() })).ok, true);
  assert.equal((await request(client, { type: 'reserveAgentTurn', requestId: 'reserve', ...scope, key: 'worker', fresh: true, worker: binding, agentToken })).ok, true);
  assert.equal((await request(client, { type: 'configureSession', requestId: 'configure', providerId: 'claude', model: '', effort: '', agentToken })).selection.providerId, 'claude');
  assert.equal((await request(client, { type: 'linkAgents', requestId: 'register', parent, parentProviderId, child: null, ...scope, key: 'worker', expectedRevision: 1, worker: binding, agentToken })).pending, true);
  client.send({ type: 'send', text: 'Prepare inventory', agentToken });
  const registration = await client.wait(f => f.type === 'agentRegistration');
  assert.equal(registration.ok, true);
  await client.wait(f => f.type === 'done');
  return registration.sessionId;
}
// One after hook runs every cleanup step (a throwing hook skips the later ones) and fails the test naming the
// step, so a teardown failure stays red and is told apart from an assertion or a navigation timeout.
function cleanup(t) {
  const steps = [];
  t.after(async () => {
    const failures = [];
    for (const [name, step] of steps.reverse()) try { await step(); } catch (error) { failures.push(`${name}: ${error.message}`); }
    if (failures.length) throw new Error(`cleanup hook failed (not a test assertion): ${failures.join('; ')}`);
  });
  return (name, step) => steps.push([name, step]);
}
async function bindUnderParent(t, records = () => [], options) {
  const server = await privateQuestionServer({ providerPreload: path.join(__dirname, 'fixtures/workspace-guard-spawn.cjs') });
  const after = cleanup(t);
  // A failed stop skips the fixture's directory removal, so remove it here as well before reporting.
  after('private server close', () => server.close().catch(error => { fs.rmSync(server.dir, { recursive: true, force: true, maxRetries: 5 }); throw error; }));
  const research = path.join(server.dir, 'research'); fs.mkdirSync(research, { recursive: true });
  writeCatalog(server, records(server, research));
  const workerId = await bindWorker(server, options);
  return { server, research, workerId, graphFile: path.join(server.dir, 'graph.sqlite'), after };
}
async function graph(server) {
  const client = await server.connect();
  return (await request(client, { type: 'getAgentGraph', requestId: 'graph', company: 'inventory', goal: 'stock' })).snapshot;
}
// The parent the worker actually links to, through its delegates edge.
async function linkedParent(server, workerId) {
  const snapshot = await graph(server);
  const edge = snapshot.edges.find(e => e.kind === 'delegates' && e.to === workerId);
  assert.ok(edge, 'worker keeps its delegates edge');
  const parent = snapshot.nodes.find(node => node.id === edge.from);
  assert.ok(parent, 'linked parent node is present');
  return { parent, snapshot };
}
function storedNode(graphFile, id = parentId) {
  const db = new DatabaseSync(graphFile, { readOnly: true });
  try { return JSON.parse(db.prepare('SELECT payload FROM graph_nodes WHERE id=?').get(id).payload); } finally { db.close(); }
}
// What the webview does on a parent link or Escape: look up the parent's canonical workspace by id
// (findSession, the Session History lookup), then resume it on a socket in that workspace.
async function lookup(server, id = parentId) {
  const client = await server.connect();
  client.send({ type: 'findSession', id });
  const found = await client.wait(f => f.type === 'sessionFound' && f.query === id);
  return found.session?.id === id ? found.session.workspacePath : null;
}
async function reopen(server, workspace, id = parentId) {
  const client = await server.connect(workspace);
  client.send({ type: 'resumeSession', id, selectionRequestId: 'select-parent' });
  const frame = await client.wait(f => f.type === 'sessionLoaded' || f.type === 'providerNotice' && f.error, 8000);
  if (frame.type !== 'sessionLoaded') return frame.message;
  assert.equal(frame.id, id, 'loads the exact parent id');
  assert.equal(frame.selectionRequestId, 'select-parent');
  return 'opened';
}

test('returning from a worker opens a parent from another workspace in its own workspace', async t => {
  const { server, research, workerId, graphFile } = await bindUnderParent(t, (_server, research) => [parentRecord(research)]);
  const { parent } = await linkedParent(server, workerId);
  assert.equal(parent.id, parentId);
  assert.equal(await lookup(server), research);
  assert.equal(await reopen(server, research), 'opened');
  assert.match(await reopen(server, server.dir), /does not belong to this workspace/, 'session-to-workspace check stays in place');
  await server.stop();
  assert.equal(storedNode(graphFile).workspace, research, 'bind stores the parent in its recorded workspace');
});

test('a parent in the worker workspace still opens there', async t => {
  const { server, workerId } = await bindUnderParent(t, server => [parentRecord(server.dir)]);
  const { parent } = await linkedParent(server, workerId);
  assert.equal(parent.workspace, server.dir);
  assert.equal(await lookup(server), server.dir);
  assert.equal(await reopen(server, server.dir), 'opened');
});

test('an already persisted parent link with the worker workspace reopens in the parent workspace', async t => {
  const { server, research, workerId, graphFile } = await bindUnderParent(t, (_server, research) => [parentRecord(research)]);
  await server.stop();
  // Rewrite the stored parent as builds before the fix saved it: with the worker workspace.
  const db = new DatabaseSync(graphFile);
  try { db.prepare('UPDATE graph_nodes SET payload=? WHERE id=?').run(JSON.stringify({ ...storedNode(graphFile), workspace: server.dir }), parentId); } finally { db.close(); }
  await server.restart();
  const { parent } = await linkedParent(server, workerId);
  assert.equal(parent.workspace, server.dir, 'the graph keeps the stored identity');
  assert.equal(await lookup(server), research);
  assert.equal(await reopen(server, research), 'opened');
  await server.stop();
  assert.equal(storedNode(graphFile).workspace, server.dir, 'navigation leaves the stored node unchanged');
});

test('a parent record saved after the bind opens the parent without a graph change or restart', async t => {
  const { server, research, workerId } = await bindUnderParent(t);
  const before = await linkedParent(server, workerId);
  assert.equal(before.parent.workspace, server.dir, 'without a record the bind falls back to the worker workspace');
  assert.equal(await lookup(server), null, 'no record: the parent is unavailable');
  assert.match(await reopen(server, server.dir), /does not belong to this workspace/);
  writeCatalog(server, [parentRecord(research)]);
  assert.equal(await lookup(server), research);
  assert.equal(await reopen(server, research), 'opened');
  const after = await linkedParent(server, workerId);
  assert.equal(after.snapshot.storeRevision, before.snapshot.storeRevision, 'no graph mutation');
  assert.equal(after.parent.workspace, server.dir);
});

test('a tokenless non-Codex parent keeps the worker workspace even with a session record', async t => {
  const claudeParent = 'claude:11111111-2222-4333-8444-555555555555';
  const { server, graphFile } = await bindUnderParent(t, (_server, research) => [parentRecord(research, claudeParent, 'claude')], { parent: claudeParent, parentProviderId: 'claude' });
  await server.stop();
  assert.equal(storedNode(graphFile, claudeParent).workspace, server.dir);
});

test('a token-bearing Codex parent stays in its own live workspace over its session record', async t => {
  const server = await privateQuestionServer({ providerPreload: path.join(__dirname, 'fixtures/workspace-guard-spawn.cjs'), captureIdentity: true });
  cleanup(t)('private server close', () => server.close());
  const live = path.join(server.dir, 'research'), owner = await server.connect(live);
  assert.equal((await request(owner, { type: 'configureSession', requestId: 'parent-configure', providerId: 'codex', model: 'inventory-model', effort: 'low' })).selection.providerId, 'codex');
  owner.send({ type: 'send', text: 'Prepare inventory' });
  const id = (await owner.wait(f => f.type === 'sessionId')).id; await owner.wait(f => f.type === 'done');
  const token = server.spawns.find(f => f.type === 'identity' && f.id === id).agentToken;
  const records = JSON.parse(fs.readFileSync(catalogFile(server), 'utf8'));
  writeCatalog(server, records.map(record => record.id === id ? { ...record, cwd: path.join(server.dir, 'elsewhere') } : record));
  await bindWorker(server, { parent: id, agentToken: token });
  await server.stop();
  assert.equal(storedNode(path.join(server.dir, 'graph.sqlite'), id).workspace, live);
});

// The built webview against the private server. The page sockets pass through a proxy that records
// what the page sends, can hold server frames back and can inject graph deltas.
async function parentPage(t, records) {
  assert.ok(fs.existsSync(path.join(__dirname, '../media/webview.js')), 'build the webview first (yarn build)');
  const { server, research, workerId, after } = await bindUnderParent(t, records);
  const { chromium } = require(require.resolve('@playwright/test', { paths: [path.join(__dirname, '..')] }));
  const browser = await chromium.launch({ executablePath: process.env.ARGUS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  after('browser close', () => browser.close());
  const page = await browser.newPage(), base = `http://127.0.0.1:${server.info.port}`;
  const view = { page, server, research, workerId, loaded: [], sent: [], received: [], held: [], hold: null, graph: null, frozen: false, inject: null, deferSend: null, deferred: [] };
  await page.routeWebSocket(/\/agent\?/, socket => {
    const dir = new URL(socket.url()).searchParams.get('dir'), upstream = socket.connectToServer();
    view.inject = frame => socket.send(JSON.stringify(frame));
    // deferSend keeps a page frame from the server until the test forwards it (view.deferred).
    socket.onMessage(message => {
      const frame = JSON.parse(String(message)); view.sent.push({ ...frame, dir });
      if (view.deferSend?.(frame)) view.deferred.push(() => upstream.send(message)); else upstream.send(message);
    });
    upstream.onMessage(message => {
      const frame = JSON.parse(String(message));
      // After an injected delta the page keeps it: later server deltas would not apply to it.
      if (frame.type === 'agentGraph' && view.frozen) return;
      const deliver = () => {
        view.received.push(frame);
        if (frame.type === 'sessionLoaded') view.loaded.push(frame.id);
        if (frame.type === 'agentGraph' && frame.snapshot?.revision) view.graph = frame.snapshot;
        else if (frame.type === 'agentGraph' && frame.revision && view.graph) view.graph = { ...view.graph, revision: frame.revision };
        socket.send(message);
      };
      if (view.hold?.(frame)) view.held.push({ frame, deliver }); else deliver();
    });
  });
  view.until = async (check, label, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (!await check()) { assert.ok(Date.now() < end, `${label} (timed out after ${timeout / 1000} s) ${view.report()}`); await new Promise(resolve => setTimeout(resolve, 25)); }
  };
  // On a failure: the first error frame, the lookups and their replies, the resumes with their socket
  // workspace and the loaded ids since the worker was opened.
  const isError = frame => frame.type === 'error' || frame.error === true;
  view.errors = () => view.received.filter(isError);
  view.report = () => JSON.stringify({ at: view.at(), firstError: view.errors()[0] ?? null,
    lookups: view.lookups().map(({ id, requestId, dir }) => ({ id, requestId, dir })),
    replies: view.received.filter(frame => frame.type === 'sessionFound').map(({ requestId, query, session }) => ({ requestId, query, found: session?.id ?? null, workspace: session?.workspacePath })),
    resumes: view.sent.filter(frame => frame.type === 'resumeSession').map(({ id, selectionRequestId, dir }) => ({ id, selectionRequestId, dir })),
    loaded: view.loaded });
  view.settle = () => new Promise(resolve => setTimeout(resolve, 500));
  view.at = () => { const url = new URL(page.url()); return { dir: url.searchParams.get('dir'), session: url.searchParams.get('session') }; };
  view.chip = name => page.getByRole('group', { name: 'Parent sessions' }).getByRole('button', name && { name });
  view.unavailable = () => page.getByRole('alert').filter({ hasText: 'Parent session is not available' });
  view.lookups = () => view.sent.filter(frame => frame.type === 'findSession');
  view.resumed = (id = parentId) => view.sent.filter(frame => frame.type === 'resumeSession' && frame.id === id);
  view.openWorker = async () => {
    view.frozen = false;
    await page.goto(`${base}/?${new URLSearchParams({ dir: server.dir, session: workerId })}`);
    await view.chip().waitFor();
    for (const list of [view.loaded, view.sent, view.received, view.held]) list.length = 0;
  };
  // Hold the first lookup reply only (delayed), or it and every later frame (ordered, released in server order).
  view.holdLookup = ordered => { view.hold = frame => !view.held.length ? frame.type === 'sessionFound' : ordered; };
  view.heldFrame = type => view.held.some(entry => entry.frame.type === type);
  view.release = () => { view.hold = null; view.held.splice(0).forEach(entry => entry.deliver()); };
  // A delta chained on the last delivered revision; injected on the page socket unless the caller delivers it.
  view.graphDelta = (upsert, remove = {}, inject = true) => {
    const revision = view.graph.revision, next = { ...revision, seq: revision.seq + 1 };
    view.frozen = true; view.graph = { ...view.graph, revision: next };
    const delta = { type: 'agentGraph', baseRevision: revision, revision: next, upsert: { nodes: [], edges: [], scopes: [], ...upsert }, remove: { nodes: [], edges: [], scopes: [], ...remove } };
    if (inject) view.inject(delta);
    return delta;
  };
  // What a transfer does to the worker's delegates edge (agentGraph.ts): the parent edge is replaced.
  view.replacement = 'codex:99999999-2222-7333-8444-555555555555';
  view.replaceParent = async ({ wait = true, inject = true } = {}) => {
    const replacement = { ...view.graph.nodes.find(node => node.id === parentId), id: view.replacement, title: 'Replacement parent' };
    const edge = from => JSON.stringify(['delegates', from, workerId]);
    const delta = view.graphDelta({ nodes: [replacement], edges: [{ id: edge(replacement.id), from: replacement.id, to: workerId, kind: 'delegates', createdAt: 2, forward: null, reverse: null }] }, { edges: [edge(parentId)] }, inject);
    if (wait) await view.until(async () => await view.chip().count() === 1 && await view.chip('Replacement parent').count() === 1, 'the replacement parent chip is shown');
    return delta;
  };
  // The 15 s bound covers a cross-workspace reconnect and load; a pass still requires exactly one resume
  // and no error frame, so slowness that recovers is not hidden.
  view.openedParent = async label => {
    await view.until(() => view.at().dir?.toLowerCase() === research.toLowerCase() && view.at().session === parentId && view.loaded.includes(parentId), label, 15000);
    assert.equal(view.resumed().length, 1, `${label}: exactly one parent resume ${view.report()}`);
    assert.equal(view.resumed()[0].dir.toLowerCase(), research.toLowerCase(), 'the parent is resumed on a socket in its recorded workspace');
    assert.deepEqual(view.errors(), [], `${label}: no error frames ${view.report()}`);
  };
  view.stayed = async label => {
    await view.settle();
    assert.deepEqual(view.resumed(), [], `${label} ${view.report()}`);
    assert.equal(view.loaded.includes(parentId), false, label);
    assert.equal(view.at().dir, server.dir, label);
  };
  return view;
}

// The parent chip, Retry and Escape look the parent up by id when followed, so a record saved after
// the bind works without a graph change or restart.
test('the parent chip and Escape open a Codex parent through its record, ignoring stale lookups', { timeout: 90000 }, async t => {
  const view = await parentPage(t), { page, server, research, workerId } = view;
  const revision = (await graph(server)).storeRevision;
  await view.openWorker();
  await view.chip().click();
  await view.unavailable().waitFor({ timeout: 5000 });
  assert.deepEqual(view.at(), { dir: server.dir, session: workerId }, 'an unknown parent does not open in the worker workspace');
  writeCatalog(server, [parentRecord(research)]);
  await page.getByRole('button', { name: 'Retry parent session' }).click();
  await view.openedParent('Retry opens the parent in its recorded workspace');

  await view.openWorker();
  await page.keyboard.press('Escape');
  await view.openedParent('Escape opens the parent in its recorded workspace');

  for (const ordered of [false, true]) {
    await view.openWorker(); view.holdLookup(ordered);
    await view.chip().click();
    await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup was sent');
    await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'sessionFound', query: 'codex:another', session: { id: 'codex:another', workspacePath: 'C:\\another' } } })));
    await page.getByRole('button', { name: 'New chat' }).click();
    await view.until(() => ordered ? view.heldFrame('clear') : view.at().session !== workerId, 'the new chat replaced the worker selection');
    view.release();
    await view.stayed(`${ordered ? 'ordered' : 'delayed'} reply after New chat: a reply for an abandoned selection is ignored`);
  }
  assert.equal((await graph(server)).storeRevision, revision, 'navigation does not change the graph');
});

test('a second click on the same parent after a held miss opens it without a third click', { timeout: 90000 }, async t => {
  const view = await parentPage(t), { server, research } = view;
  for (const ordered of [true, false]) {
    writeCatalog(server, []);
    await view.openWorker(); view.holdLookup(ordered);
    await view.chip().click();
    await view.until(() => view.heldFrame('sessionFound'), 'the first lookup reply (a miss) is held');
    writeCatalog(server, [parentRecord(research)]);
    await view.chip().click();
    if (ordered) { await view.until(() => view.held.filter(entry => entry.frame.type === 'sessionFound').length === 2, 'the second reply is held behind the first'); view.release(); }
    await view.openedParent(`${ordered ? 'ordered' : 'delayed'} replies: the second click opens the parent`);
    view.release(); await view.settle();
    assert.equal(view.lookups().length, 2, 'two clicks, two lookups');
    assert.notEqual(view.lookups()[0].requestId, view.lookups()[1].requestId, 'each lookup carries its own request id');
    assert.equal(view.at().session, parentId);
    assert.equal(await view.unavailable().count(), 0, 'the earlier miss shows no error');
  }
});

test('a lookup held through a completed refresh of the same session is dropped', { timeout: 90000 }, async t => {
  const view = await parentPage(t, (_server, research) => [parentRecord(research)]), { page, workerId } = view;
  for (const ordered of [false, true]) {
    await view.openWorker(); view.holdLookup(ordered);
    await view.chip().click();
    await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup reply is held');
    await page.getByRole('button', { name: 'Refresh current session' }).click();
    if (ordered) { await view.until(() => view.heldFrame('sessionLoaded'), 'the refresh reply is held behind the lookup'); view.release(); }
    await view.until(async () => view.loaded.includes(workerId) && await view.chip().count() === 1, 'the refresh reloads the worker');
    view.release();
    await view.stayed(`${ordered ? 'ordered' : 'delayed'} reply after the refresh: the worker stays selected`);
    assert.equal(view.at().session, workerId);
    assert.equal(await view.unavailable().count(), 0);
  }
});

test('a lookup sent before /clear is dropped', { timeout: 90000 }, async t => {
  const view = await parentPage(t, (_server, research) => [parentRecord(research)]), { page } = view;
  for (const ordered of [true, false]) {
    await view.openWorker(); view.holdLookup(ordered);
    await view.chip().click();
    await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup reply is held');
    await page.locator('textarea').fill('/clear '); // the trailing space closes the command menu; send trims it
    await page.locator('textarea').press('Enter');
    await view.until(() => view.sent.some(frame => frame.type === 'send' && frame.text === '/clear'), '/clear was sent');
    await view.until(() => ordered ? view.heldFrame('clear') : view.received.some(frame => frame.type === 'clear'), 'the server confirmed /clear');
    view.release();
    await view.stayed(`${ordered ? 'ordered' : 'delayed'} reply after /clear: the parent is not opened`);
  }
});

// Review round 3, the other actions that open a new conversation: they drop a pending lookup when taken,
// before the server's clear exists. Each runs with the lookup reply released first, right after the action,
// and with the server's clear held behind it and everything released in order.
test("an error's New session, a provider switch and the host's New session drop a pending parent lookup", { timeout: 150000 }, async t => {
  const view = await parentPage(t, (_server, research) => [parentRecord(research)]), { page } = view;
  const actions = {
    'New session': async () => {
      await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'error', text: 'The session could not be resumed.', errorKind: 'session' } })));
      await page.getByRole('button', { name: 'New session', exact: true }).click();
      return 'newSession';
    },
    'provider switch': async () => {
      await page.getByRole('button', { name: 'Choose provider and model' }).click();
      await page.getByRole('button', { name: 'Provider', exact: true }).click();
      await page.getByRole('option', { name: /codex/i }).click();
      return 'switchProvider';
    },
  };
  for (const [name, act] of Object.entries(actions)) for (const replyFirst of [true, false]) {
    await view.openWorker();
    // Hold the lookup reply and every later frame except the provider list the dialog needs.
    view.hold = frame => view.held.length ? frame.type !== 'providers' : frame.type === 'sessionFound';
    await view.chip().click();
    await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup reply is held');
    const type = await act();
    await view.until(() => view.sent.some(frame => frame.type === type), `${name} was sent`);
    if (!replyFirst) await view.until(() => view.heldFrame('clear'), "the server's clear is held behind the lookup reply");
    assert.equal(view.held[0].frame.type, 'sessionFound', 'the lookup reply is released first');
    view.release();
    await view.stayed(`${name}, ${replyFirst ? 'reply released before the server clear' : 'replies released in server order'}: the parent is not resumed`);
    assert.equal(await view.unavailable().count(), 0);
  }
  // The VS Code host's New session (ChatPanel.newSession) posts newSession, which chat.html forwards to the
  // server, and then its own clear. Here the page gets those two host messages directly (chat.html is not
  // loaded in the browser), with the lookup reply received between them or after them.
  const host = type => page.evaluate(type => window.dispatchEvent(new MessageEvent('message', { data: { type } })), type);
  for (const between of [true, false]) {
    await view.openWorker(); view.holdLookup(false);
    await page.evaluate(() => { window.lookupReplies = 0; window.addEventListener('message', ({ data }) => { if (data?.type === 'sessionFound') window.lookupReplies++; }); });
    await view.chip().click();
    await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup reply is held');
    await host('newSession');
    if (between) { view.release(); await view.until(() => page.evaluate(() => window.lookupReplies === 1), 'the page received the reply'); }
    await host('clear');
    view.release();
    await view.stayed(`VS Code host New session, reply ${between ? 'between its newSession and clear' : 'after both'}: the parent is not resumed`);
  }
});

// Review round 4: a second client on the same worker sends /clear. The page gets the server's clear with no
// local action before it, then the reply to its own earlier lookup. Its lookup reaches the server only after
// the clear, so the reply is a real hit for the old relationship. Immediate: clear and reply delivered back to
// back; settled: clear alone, rendered (the parent chips gone), then the reply.
test('a clear from another client drops a pending parent lookup', { timeout: 120000 }, async t => {
  const view = await parentPage(t, (_server, research) => [parentRecord(research)]), { page, server, workerId } = view;
  for (const immediate of [true, false]) {
    await view.openWorker();
    const peer = await server.connect(server.dir, workerId);
    peer.send({ type: 'getSessionControl', requestId: 'peer-control' });
    assert.equal((await peer.wait(frame => frame.requestId === 'peer-control')).sessionId, workerId, 'the second client is on the same worker');
    await page.evaluate(() => {
      window.clearReceipts = [];
      window.addEventListener('message', ({ data }) => {
        const group = !!document.querySelector('[role="group"][aria-label="Parent sessions"]');
        if (data?.type === 'clear') window.clearReceipts.push({ type: 'clear', group });
        if (data?.type === 'sessionFound') window.clearReceipts.push({ type: 'sessionFound', found: data.session?.id ?? null, group });
      });
    });
    view.deferSend = frame => frame.type === 'findSession';
    await view.chip().click();
    await view.until(() => view.deferred.length === 1, 'the parent lookup is kept from the server');
    view.deferSend = null;
    view.hold = frame => view.held.length > 0 || frame.type === 'clear';
    peer.send({ type: 'send', text: '/clear' });
    await view.until(() => view.heldFrame('clear'), "the server's clear is held");
    view.deferred.splice(0).forEach(send => send());
    await view.until(() => view.heldFrame('sessionFound'), 'the lookup reply is held behind the clear');
    if (!immediate) {
      view.held.shift().deliver();
      await view.until(async () => await view.chip().count() === 0, 'the cleared page shows no parent chip');
    }
    view.release();
    const label = `clear from another client, ${immediate ? 'reply right behind it' : 'reply after it rendered'}`;
    await view.stayed(`${label}: the parent is not resumed`);
    const receipts = await page.evaluate(() => window.clearReceipts);
    assert.deepEqual(receipts.map(({ type, found }) => found === undefined ? type : `${type}:${found}`), ['clear', `sessionFound:${parentId}`], `${label}: the page received the clear before the reply`);
    if (immediate) assert.equal(receipts[1].group, true, 'the old parent group was still rendered when the reply arrived');
    peer.ws.close();
  }
});

test('a replaced parent edge drops a held lookup and an earlier miss, and a title change does not', { timeout: 120000 }, async t => {
  const view = await parentPage(t, (_server, research) => [parentRecord(research)]), { page, server, research } = view;
  // Review round 3: the replacing delta and the held reply arrive back to back on the page socket, with no
  // render between them. A page listener records the order in which the page received them, each graph
  // frame with its revision: another graph frame may arrive first, so only the replacing one is matched.
  await view.openWorker(); view.holdLookup(false);
  await page.evaluate(() => {
    window.parentReceipts = [];
    window.addEventListener('message', ({ data }) => {
      if (data?.type === 'agentGraph' && data.upsert) window.parentReceipts.push({ type: 'agentGraph', revision: JSON.stringify(data.revision), from: data.upsert.edges.map(edge => edge.from) });
      if (data?.type === 'sessionFound') window.parentReceipts.push({ type: 'sessionFound', found: data.session?.id ?? null });
    });
  });
  await view.chip().click();
  await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup reply is held');
  const replacing = JSON.stringify((await view.replaceParent({ wait: false })).revision);
  view.release();
  await view.stayed('a reply right behind the replacing delta does not open the former parent');
  const receipts = (await page.evaluate(() => window.parentReceipts)).filter(receipt => receipt.type === 'sessionFound' || receipt.revision === replacing);
  assert.deepEqual(receipts, [{ type: 'agentGraph', revision: replacing, from: [view.replacement] }, { type: 'sessionFound', found: parentId }], 'the page received the delta before the reply');
  await view.chip('Replacement parent').waitFor({ timeout: 5000 });
  assert.equal(await view.chip().count(), 1, 'only the replacement chip remains');
  assert.equal(await view.unavailable().count(), 0);

  // Retry in the same task that accepts the replacing delta, before any render.
  writeCatalog(server, []);
  await view.openWorker();
  await view.chip().click();
  await view.unavailable().waitFor({ timeout: 5000 });
  writeCatalog(server, [parentRecord(research)]);
  const delta = await view.replaceParent({ wait: false, inject: false });
  await page.evaluate(delta => {
    window.dispatchEvent(new MessageEvent('message', { data: delta }));
    document.querySelector('button[aria-label="Retry parent session"]').click();
  }, delta);
  await view.stayed('Retry right after the replacing delta does not open the former parent');
  assert.equal(view.lookups().length, 1, 'Retry for a former parent sends no lookup');
  await view.chip('Replacement parent').waitFor({ timeout: 5000 });

  await view.openWorker(); view.holdLookup(false);
  await view.chip().click();
  await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup reply is held');
  await view.replaceParent();
  view.release();
  await view.stayed('a held success for a former parent does not open it');
  assert.equal(await view.unavailable().count(), 0);

  writeCatalog(server, []);
  await view.openWorker();
  await view.chip().click();
  await view.unavailable().waitFor({ timeout: 5000 });
  await view.replaceParent();
  writeCatalog(server, [parentRecord(research)]);
  assert.equal(await view.unavailable().count(), 0, 'the miss for a former parent is cleared');
  assert.equal(await page.getByRole('button', { name: 'Retry parent session' }).count(), 0, 'no Retry for a former parent');
  await view.stayed('the former parent is not opened');

  await view.openWorker(); view.holdLookup(false);
  await view.chip().click();
  await view.until(() => view.heldFrame('sessionFound'), 'the parent lookup reply is held');
  view.graphDelta({ nodes: [{ ...view.graph.nodes.find(node => node.id === parentId), title: 'Renamed parent' }] });
  await view.chip('Renamed parent').waitFor();
  view.release();
  await view.openedParent('a title change keeps the lookup');
});

test('Escape with the session bar hidden shows a parent lookup miss', { timeout: 90000 }, async t => {
  const view = await parentPage(t), { page } = view;
  await view.openWorker();
  await page.getByRole('button', { name: 'Hide session bar' }).click();
  await page.keyboard.press('Escape');
  await view.until(() => view.lookups().length === 1, 'Escape sends the lookup');
  await view.unavailable().waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Retry parent session' }).waitFor();
  await view.stayed('a miss does not open the parent');
});

// In process: the graph service must not read the session catalog on graph changes, and a node's
// workspace stays the stored one, which its scope binding and the dashboard Inspect target
// (AgentNodeDetail: { sessionId: node.id, workspace: node.workspace, providerId }) also use.
test('an unrelated graph change reads no session catalog and keeps a mismatched worker with its binding', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-workspace-catalog-'));
  const files = { ARGUS_CONFIG: 'settings.json', ARGUS_GRAPH_DB: 'service.sqlite', ARGUS_STATS_FILE: 'stats.jsonl', ARGUS_STATS_DB: 'stats.sqlite' };
  const environment = Object.fromEntries(Object.keys(files).map(key => [key, process.env[key]]));
  for (const [key, file] of Object.entries(files)) process.env[key] = path.join(dir, file);
  const { AgentGraph } = require('../out/backend/agentGraph');
  const { AgentGraphService } = require('../out/backend/agentGraphRequests');
  const catalog = path.join(dir, 'argus-provider-sessions.json'), reads = [];
  const readFileSync = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => { if (path.resolve(String(file)) === catalog) reads.push(new Error().stack); return readFileSync(file, ...rest); };
  const store = new AgentGraph(path.join(dir, 'graph.sqlite'));
  let service;
  t.after(() => {
    service?.dispose(); fs.readFileSync = readFileSync; require('../out/backend/sessionStats').closeStatsDatabase();
    for (const [key, value] of Object.entries(environment)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const assigned = path.join(dir, 'assigned'), recorded = path.join(dir, 'recorded'), workerId = 'codex:22222222-3333-7444-8555-666666666666';
  const binding = { role: 'work', providerId: 'codex', workspace: assigned, title: 'Inventory worker', profile: 'normal', model: '', effort: '', sessionId: null };
  const node = (id, role, workspace) => ({ id, providerId: 'codex', role, title: role, company: 'inventory', goal: 'stock', workspace, createdAt: 1, updatedAt: 1 });
  const scope = store.updateScope('inventory', 'stock', { ...document(), workers: { worker: binding } }, 0);
  store.bindWorker('inventory', 'stock', 'worker', node(parentId, 'orchestrator', assigned), node(workerId, 'work', assigned), scope.revision);
  fs.writeFileSync(catalog, JSON.stringify([parentRecord(recorded, workerId)]));
  service = new AgentGraphService(store, () => [], async () => []);
  const socket = () => { const ws = new EventEmitter(); ws.readyState = 1; ws.bufferedAmount = 0; ws.frames = []; ws.send = text => ws.frames.push(JSON.parse(text)); return ws; };
  await service.get(socket(), 'graph', {}, true);
  const current = store.readScope('inventory', 'stock');
  store.updateScope('inventory', 'stock', { ...current.data, goal: { ...current.data.goal, title: 'Inventory revision' } }, current.revision);
  await new Promise(resolve => setTimeout(resolve, 80));
  const reader = socket(); await service.get(reader, 'read', {}, false);
  const { snapshot } = reader.frames.at(-1);
  assert.equal(snapshot.scopes[0].data.goal.title, 'Inventory revision');
  assert.deepEqual(reads, [], 'graph changes do not read the session catalog');
  const worker = snapshot.nodes.find(n => n.id === workerId), bound = snapshot.scopes[0].data.workers.worker;
  const inspectTarget = { sessionId: worker.id, workspace: worker.workspace, providerId: worker.providerId };
  assert.equal(bound.sessionId, workerId);
  assert.equal(worker.workspace, assigned);
  assert.equal(bound.workspace, assigned);
  assert.equal(inspectTarget.workspace, bound.workspace);
});
