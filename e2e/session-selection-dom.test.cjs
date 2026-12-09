// Review-only DOM and outgoing-action checks against the fixed session-opening export.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..');
const root = path.join(repo, 'tmp'); fs.mkdirSync(root, { recursive: true });
const req = createRequire(path.join(repo, 'package.json'));
const ids = { a: '11111111-1111-4111-8111-111111111111', b: '22222222-2222-4222-8222-222222222222', c: '33333333-3333-4333-8333-333333333333' };
const rows = Object.entries(ids).map(([name, id], index) => ({ id, title: `Warehouse ${name}`, updatedAt: 3 - index }));

test('independent preview DOM and outgoing action review', { timeout: 90000 }, async t => {
  const dir = fs.mkdtempSync(path.join(root, 'preview-dom-'));
  const { createServer } = await import(pathToFileURL(req.resolve('vite')).href);
  const react = (await import(pathToFileURL(req.resolve('@vitejs/plugin-react')).href)).default;
  const server = await createServer({ configFile: false, root: path.join(repo, 'webview'), plugins: [react()], cacheDir: path.join(dir, 'vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } });
  await server.listen();
  const port = server.httpServer.address().port;
  const browser = await req('@playwright/test').chromium.launch({ executablePath: process.env.ARGUS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  t.after(async () => { await browser.close(); await server.close(); fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}); });
  async function fixture(t) {
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    const blocked = [];
    await page.addInitScript(() => {
      window.__outgoing = [];
      let factory;
      Object.defineProperty(window, 'acquireVsCodeApi', {
        configurable: true,
        set(value) { factory = value; },
        get() { return () => { const api = factory(); return { ...api, postMessage(value) { window.__outgoing.push(JSON.parse(JSON.stringify(value))); return api.postMessage(value); } }; }; }
      });
    });
    await page.route('**/*', route => {
      if (new URL(route.request().url()).port === String(port)) return route.continue();
      blocked.push(route.request().url()); return route.abort();
    });
    await page.routeWebSocket(/\/agent(?:\?|$)/, () => {});
    await page.goto(`http://127.0.0.1:${port}/?mock=1`);
    await page.getByPlaceholder('Ask Argus').waitFor();
    const send = data => page.evaluate(value => window.dispatchEvent(new MessageEvent('message', { data: value })), data);
    const outgoing = () => page.evaluate(() => window.__outgoing);
    const clear = () => page.evaluate(() => { window.__outgoing.length = 0; });
    const loaded = async (id, content) => { const pending=(await outgoing()).filter(x=>['resumeSession','refreshSession'].includes(x.type)&&x.id===id).at(-1); await send({ type: 'sessionLoaded', id, selectionRequestId:pending?.selectionRequestId, messages: [{ id: content, role: 'user', content }] }); await page.getByText(content, { exact: true }).waitFor(); };
    const open = async () => {
      const pending = await page.getByRole('button', { name: 'Choose another session' }).count();
      await page.getByRole('button', { name: pending ? 'Choose another session' : 'Session history' }).click();
      await page.getByRole('tab', { name: 'This workspace' }).click();
      await send({ type: 'sessionList', sessions: rows, currentId: ids.c });
    };
    const select = async id => { await open(); await page.locator(`[data-session-id="${id}"]`).click(); };
    await send({ type: 'workspaceInfo', path: 'warehouse' });
    await loaded(ids.c, 'Current warehouse');
    t.after(() => { assert.ok(blocked.every(url => url === 'http://127.0.0.1:3001/nonce'), 'unexpected upstream attempt'); console.log(JSON.stringify({ case: 'routing-preflight', ownPort: port, blockedAttempts: blocked, effectiveUpstreams: [] })); });
    return { page, send, outgoing, clear, loaded, open, select };
  }

  await t.test('only the visible list refreshes on reopen', async t => {
    const f = await fixture(t), { page, send, outgoing, clear } = f;
    await clear(); await f.open();
    assert.deepEqual((await outgoing()).filter(x => /^list(All)?Sessions$/.test(x.type)).map(x => x.type), ['listSessions']);
    await page.getByRole('tab', { name: 'All workspaces' }).click();
    await send({ type: 'allSessionList', sessions: rows.map(x => ({ ...x, workspacePath: 'warehouse', workspaceName: 'Warehouse' })), currentId: ids.c });
    await page.keyboard.press('Escape'); await clear();
    await page.getByRole('button', { name: 'Session history' }).click();
    await page.locator(`[data-session-id="${ids.a}"]`).waitFor();
    assert.deepEqual((await outgoing()).filter(x => /^list(All)?Sessions$/.test(x.type)).map(x => x.type), ['listAllSessions']);
    console.log(JSON.stringify({ case: 'visible-tab-outgoing', reopen: (await outgoing()).filter(x => /^list(All)?Sessions$/.test(x.type)) }));
  });

  await t.test('cached DOM is inert and authoritative reload replaces it once', async t => {
    const f = await fixture(t), { page } = f;
    await f.select(ids.a); await f.loaded(ids.a, 'Saved shelves');
    await f.select(ids.b); await f.loaded(ids.b, 'Order queue');
    await f.select(ids.a);
    const preview = page.locator('.sessionPreview');
    await preview.getByText('Saved shelves', { exact: true }).waitFor();
    assert.equal(await preview.evaluate(x => x.inert), true);
    assert.equal(await page.getByRole('button', { name: 'Loading earlier messages' }).count(), 0);
    await f.loaded(ids.a, 'Updated shelves');
    assert.equal(await page.locator('.sessionPreview').count(), 0);
    assert.equal(await page.getByText('Saved shelves', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Updated shelves', { exact: true }).count(), 1);
    console.log(JSON.stringify({ case: 'inert-and-authoritative', inert: true, authoritativeCopies: 1 }));
  });

  await t.test('latest selection remains pending through earlier matching A reply', async t => {
    const f = await fixture(t), { page, send } = f;
    await f.clear(); await f.select(ids.a); await f.select(ids.b); await f.select(ids.a);
    const requests=(await f.outgoing()).filter(x => x.type === 'resumeSession');assert.deepEqual(requests.map(x => x.id), [ids.a, ids.b, ids.a]);
    await send({ type: 'replay_start' });
    await send({ type: 'sessionLoaded', id: ids.a, selectionRequestId:requests[0].selectionRequestId, messages: [{ id: 'first', role: 'user', content: 'First warehouse replay' }] });
    await send({type:'thinking_start'});await send({type:'text_chunk',text:'Stale progress'});
    await send({ type: 'replay_end' });
    const firstPending = await page.getByRole('status', { name: 'Loading session' }).count();
    await send({ type: 'replay_start' });
    await send({ type: 'sessionLoaded', id: ids.b, selectionRequestId:requests[1].selectionRequestId, messages: [{ id: 'middle', role: 'user', content: 'Middle warehouse replay' }] });
    await send({ type: 'replay_end' });
    const middleVisible = await page.getByText('Middle warehouse replay', { exact: true }).count();
    await f.loaded(ids.a, 'Latest warehouse replay');
    const evidence = { case: 'same-id-aba', firstPending, middleVisible, finalCopies: await page.getByText('Latest warehouse replay', { exact: true }).count(), outgoing: (await f.outgoing()).filter(x => ['resumeSession', 'send', 'stop'].includes(x.type)) };
    console.log(JSON.stringify(evidence)); fs.writeFileSync(path.join(dir, 'same-id-aba.json'), JSON.stringify(evidence, null, 2));
    assert.equal(firstPending, 1, 'first A response must not complete the latest A request');
    assert.equal(middleVisible,0);assert.equal(await page.getByText('Stale progress').count(),0);assert.equal(evidence.outgoing.filter(x=>x.type==='send'||x.type==='stop').length,0);
  });

  await t.test('pending switch blocks keyboard traversal into real composer', async t => {
    const f = await fixture(t), { page } = f;
    await f.select(ids.a); await f.clear();
    const traversal = []; let reached = false;
    await page.getByRole('button', { name: 'Choose another session' }).focus();
    for (let i = 0; i < 50; i++) {
      await page.keyboard.press('Tab');
      const focused = await page.evaluate(() => ({ tag: document.activeElement?.tagName, label: document.activeElement?.getAttribute('aria-label'), placeholder: document.activeElement?.getAttribute('placeholder') }));
      traversal.push(focused);
      if (focused.tag === 'TEXTAREA') { reached = true; await page.keyboard.type('Recount while loading'); await page.keyboard.press('Enter'); break; }
    }
    const sends = (await f.outgoing()).filter(x => x.type === 'send');
    const evidence = { case: 'pending-keyboard', reached, loading: await page.getByRole('status', { name: 'Loading session' }).count(), sends, traversal };
    console.log(JSON.stringify(evidence)); fs.writeFileSync(path.join(dir, 'pending-keyboard.json'), JSON.stringify(evidence, null, 2));
    assert.equal(sends.length, 0, 'no send action may leave while authoritative switch is pending');
  });

  await t.test('pending switch blocks keyboard activation of prior-session Stop', async t => {
    const f = await fixture(t), { page } = f;
    await f.send({ type: 'thinking_start' });
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
    await f.select(ids.a); await f.clear();
    await page.getByRole('button', { name: 'Choose another session' }).focus();
    let reached = false;
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab');
      const label = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      if (label === 'Stop') { reached = true; await page.keyboard.press('Space'); break; }
    }
    const stops = (await f.outgoing()).filter(x => x.type === 'stop');
    const evidence = { case: 'pending-stop-keyboard', reached, loading: await page.getByRole('status', { name: 'Loading session' }).count(), stops };
    console.log(JSON.stringify(evidence)); fs.writeFileSync(path.join(dir, 'pending-stop-keyboard.json'), JSON.stringify(evidence, null, 2));
    assert.equal(stops.length, 0, 'no prior-session stop action may leave while authoritative switch is pending');
  });

  await t.test('pending selection blocks retry in the old transcript', async t => {
    const f=await fixture(t);await f.send({type:'error',text:'Inventory request failed',errorKind:'generic'});
    await f.page.getByRole('button',{name:'Retry',exact:true}).waitFor();await f.select(ids.a);await f.clear();
    await f.page.getByRole('button',{name:'Choose another session'}).focus();
    for(let i=0;i<60;i++){await f.page.keyboard.press('Tab');const hit=await f.page.evaluate(()=>document.activeElement?.tagName==='BUTTON'&&document.activeElement?.textContent?.trim()==='Retry');if(hit){await f.page.keyboard.press('Space');break;}}
    assert.equal((await f.outgoing()).filter(x=>x.type==='retry').length,0);
  });

  await t.test('interrupted stale replay cannot discard a later idle page', async t => {
    const f=await fixture(t);await f.clear();await f.select(ids.a);const first=(await f.outgoing()).filter(x=>x.type==='resumeSession').at(-1);
    await f.select(ids.b);await f.select(ids.a);await f.send({type:'replay_start',selectionRequestId:first.selectionRequestId});
    await f.send({type:'sessionLoaded',id:ids.a,selectionRequestId:first.selectionRequestId,messages:[{id:'old',role:'user',content:'Obsolete inventory'}]});
    await f.send({type:'ws_status',connected:false});await f.send({type:'ws_status',connected:true});await f.select(ids.a);
    await f.loaded(ids.a,'Recovered inventory');assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),0);
  });

  await t.test('live replay waits for its own end before enabling input', async t => {
    const f=await fixture(t);await f.select(ids.a);const request=(await f.outgoing()).filter(x=>x.type==='resumeSession').at(-1);
    await f.send({type:'replay_start',selectionRequestId:request.selectionRequestId});
    await f.send({type:'sessionLoaded',id:ids.a,selectionRequestId:request.selectionRequestId,messages:[{id:'live',role:'user',content:'Current inventory'}]});
    assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),1);
    await f.send({type:'replay_end',selectionRequestId:'other-attempt'});assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),1);
    await f.send({type:'replay_end',selectionRequestId:request.selectionRequestId});await f.page.getByText('Current inventory',{exact:true}).waitFor();
    assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),0);
  });

  await t.test('selection changed before replay end does not accept the old batch', async t => {
    const f=await fixture(t);await f.select(ids.a);const old=(await f.outgoing()).filter(x=>x.type==='resumeSession').at(-1);
    await f.send({type:'replay_start',selectionRequestId:old.selectionRequestId});
    await f.send({type:'sessionLoaded',id:ids.a,selectionRequestId:old.selectionRequestId,messages:[{id:'old',role:'user',content:'Earlier inventory'}]});
    await f.select(ids.b);await f.send({type:'replay_end',selectionRequestId:old.selectionRequestId});
    assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),1);assert.equal(await f.page.getByText('Earlier inventory').count(),0);
    await f.loaded(ids.b,'Confirmed inventory');assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),0);
  });

  await t.test('new chat cancels the pending selection after its clear', async t => {
    const f=await fixture(t);await f.select(ids.a);await f.page.getByRole('button',{name:'New chat'}).focus();await f.page.keyboard.press('Enter');
    await f.send({type:'clear'});await f.page.waitForTimeout(30);
    assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),0);
  });

  await t.test('a rejected refresh keeps the confirmation barrier', async t => {
    const f=await fixture(t);await f.page.getByRole('button',{name:'Refresh current session'}).click();
    const request=(await f.outgoing()).filter(x=>x.type==='refreshSession').at(-1);
    await f.send({type:'sessionRefreshRejected',requestedId:ids.c,currentId:ids.b,selectionRequestId:request.selectionRequestId});
    await f.page.getByText('The selected conversation has not loaded.').waitFor();
    assert.equal(await f.page.locator('textarea').evaluate(element=>element.closest('[inert]')!==null),true);
  });

  await t.test('current live refresh remains blocked until the captured backend replay completes', async t => {
    const capture=path.join(dir,'refresh-frames.json');
    const childEnv={...process.env,REPLAY_TEST_CAPTURE:capture};delete childEnv.NODE_TEST_CONTEXT;
    const run=spawnSync(process.execPath,['--test','--test-force-exit','--test-name-pattern','current active refresh has complete tagged','e2e/session-selection-review.test.cjs'],{cwd:repo,encoding:'utf8',windowsHide:true,env:childEnv});
    assert.ok(fs.existsSync(capture),`backend capture unavailable, status ${run.status}: ${run.stdout} ${run.stderr}`);
    const frames=JSON.parse(fs.readFileSync(capture,'utf8')),f=await fixture(t);await f.send({type:'thinking_start'});
    await f.page.getByRole('button',{name:'Refresh current session'}).click();const request=(await f.outgoing()).filter(x=>x.type==='refreshSession').at(-1);
    const remapped=frames.map(frame=>({...frame,...(frame.type==='sessionLoaded'?{id:ids.c}:{}),...(Object.hasOwn(frame,'selectionRequestId')?{selectionRequestId:request.selectionRequestId}:{})}));
    const pageIndex=remapped.findIndex(frame=>frame.type==='sessionLoaded'),endIndex=remapped.findIndex(frame=>frame.type==='replay_end');
    for(const frame of remapped.slice(0,pageIndex+1))await f.send(frame);
    assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),1,'page must not confirm before active snapshot');
    assert.equal(await f.page.locator('textarea').evaluate(element=>!!element.closest('[inert]')),true);
    for(const frame of remapped.slice(pageIndex+1,endIndex))await f.send(frame);
    assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),1);
    await f.send({type:'replay_end',selectionRequestId:'late-other-request'});
    assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),1);
    await f.send(remapped[endIndex]);await f.page.getByText('Current inventory progress',{exact:true}).waitFor();
    await f.page.getByText('Choose inventory',{exact:true}).waitFor();assert.equal(await f.page.getByRole('status',{name:'Loading session'}).count(),0);
  });

  await t.test('deleting selected pending row sends delete and leaves load pending', async t => {
    const f = await fixture(t), { page } = f;
    await f.select(ids.a); await f.open(); await f.clear();
    await page.locator(`[data-session-id="${ids.a}"]`).getByRole('button', { name: 'Delete session' }).click();
    const deletes = (await f.outgoing()).filter(x => x.type === 'deleteSession');
    await page.keyboard.press('Escape');
    const evidence = { case: 'pending-delete-ui', deletes, loading: await page.getByRole('status', { name: 'Loading session' }).count() };
    console.log(JSON.stringify(evidence)); fs.writeFileSync(path.join(dir, 'pending-delete-ui.json'), JSON.stringify(evidence, null, 2));
    assert.equal(deletes.length, 1); assert.equal(deletes[0].id, ids.a);
    assert.equal(evidence.loading, 1, 'characterization: delete currently does not retire pending selected load');
  });
});
