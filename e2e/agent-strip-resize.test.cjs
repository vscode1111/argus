const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..'), req = createRequire(path.join(repo, 'package.json'));
test('agent strip resizes with keyboard and pointer while preserving transcript space', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-strip-'));
  const { createServer } = await import(pathToFileURL(req.resolve('vite')).href);
  const react = (await import(pathToFileURL(req.resolve('@vitejs/plugin-react')).href)).default;
  const privateModules = path.resolve(process.env.ARGUS_PRIVATE_NODE_MODULES || path.join(repo, 'node_modules'));
  const server = await createServer({ configFile: false, root: path.join(repo, 'webview'), plugins: [react()], resolve: { alias: { '@xyflow/react': path.join(privateModules, '@xyflow/react'), elkjs: path.join(privateModules, 'elkjs') } }, cacheDir: path.join(dir, 'vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen(); const port = server.httpServer.address().port;
  const browser = await req('@playwright/test').chromium.launch({ executablePath: process.env.ARGUS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  t.after(async () => { await browser.close(); await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 620, height: 768 } });
  await page.addInitScript(() => { window.__outgoing = []; const dispatch = window.dispatchEvent.bind(window); window.dispatchEvent = event => event.data?.type === 'ws_status' && !event.data.connected ? true : dispatch(event); let factory; Object.defineProperty(window, 'acquireVsCodeApi', { configurable: true, set(value) { factory = value; }, get() { return () => { const api = factory(); return { ...api, postMessage(value) { window.__outgoing.push(value); if (value.type === 'getAgentGraph' || value.type === 'resumeSession') return; return api.postMessage(value); } }; }; } }); });
  await page.route('**/*', route => new URL(route.request().url()).port === String(port) ? route.continue() : route.abort());
  await page.routeWebSocket(/\/agent(?:\?|$)/, () => {});
  await page.goto(`http://127.0.0.1:${port}/?mock=1`); await page.getByPlaceholder('Ask Argus').waitFor();
  const emit = value => page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), value);
  await emit({ type: 'ws_status', connected: true });
  await page.waitForFunction(() => window.__outgoing.some(x => x.type === 'getAgentGraph'));
  const request = await page.evaluate(() => window.__outgoing.filter(x => x.type === 'getAgentGraph').at(-1));
  const node = (id, role) => ({ id, title: id, role, providerId: 'claude', workspace: 'D:/inventory', company: 'inventory', goal: 'stock', createdAt: 1, updatedAt: 1, live: true, status: 'idle' });
  await emit({ type: 'workspaceInfo', path: 'D:/inventory' });
  await emit({ type: 'sessionLoaded', id: 'parent', messages: [] });
  await emit({ type: 'agentGraph', requestId: request.requestId, ok: true, snapshot: { storeId: 'inventory', storeRevision: 1, revision: { epoch: 'inventory', seq: 1 }, nodes: [node('parent', 'orchestrator'), ...Array.from({length: 12}, (_, i) => ({...node('worker'+i, 'work'), ...(i === 0 ? {status:'needs-input', pendingInteraction:{kind:'question',title:'Private question'}} : {})}))], edges: Array.from({length: 12}, (_, i) => ({id:'edge'+i, from:'parent', to:'worker'+i, kind:'delegates'})), scopes: [] } });
  await page.getByRole('button', { name: /^Agents, / }).click();
  const handle = page.getByRole('separator', { name: 'Resize agent area' }); await handle.waitFor({ timeout: 2500 });
  const composerHandle = page.getByTestId('composer-resize-handle');
  const assertDividerMatchesComposer = async () => {
    const composerBorder = await composerHandle.evaluate(el => getComputedStyle(el).borderTop);
    const divider = await handle.evaluate(el => {
      const panel = el.closest('section');
      const panelBox = panel.getBoundingClientRect();
      const handleBox = el.getBoundingClientRect();
      return {
        line: getComputedStyle(el).borderBottom,
        panelBorder: getComputedStyle(panel).borderBottomWidth,
        legacyGrip: getComputedStyle(el, '::after').content,
        fillsPanelWidth: handleBox.left === panelBox.left && handleBox.right === panelBox.right,
        atPanelBottom: handleBox.bottom === panelBox.bottom,
      };
    });
    assert.match(composerBorder, /^1px solid /);
    assert.equal(divider.line, composerBorder);
    assert.equal(divider.panelBorder, '0px');
    assert.equal(divider.legacyGrip, 'none');
    assert.ok(divider.fillsPanelWidth);
    assert.ok(divider.atPanelBottom);
  };
  await assertDividerMatchesComposer();

  const list = page.getByTestId('agent-children');
  const panel = page.getByRole('region', { name: 'Linked sessions' });
  const compactHeight = await panel.evaluate(el => el.getBoundingClientRect().height);
  assert.equal(compactHeight, 52);
  const cardGap = await list.evaluate(el => el.getBoundingClientRect().bottom - el.firstElementChild.getBoundingClientRect().bottom);
  assert.ok(cardGap >= 0 && cardGap <= 2, 'the first row fits without unused space below it');
  const before = await list.evaluate(el => el.clientHeight);
  await handle.focus();
  await page.keyboard.press('ArrowUp');
  assert.equal(await handle.getAttribute('aria-valuemin'), String(before));
  assert.equal(await panel.evaluate(el => el.getBoundingClientRect().height), compactHeight);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(v => document.querySelector('[data-testid="agent-children"]').clientHeight > v, before);
  const afterKey = await list.evaluate(el => el.clientHeight); assert.ok(afterKey > before);
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Resize agent area"]').getAttribute('aria-valuenow')) === document.querySelector('[data-testid="agent-children"]').clientHeight);
  await composerHandle.hover();
  const composerHoverBorder = await composerHandle.evaluate(el => getComputedStyle(el).borderTopColor);
  const box = await handle.boundingBox();
  const dragX = box.x + 4;
  const dragY = box.y - 2;
  await page.mouse.move(dragX, dragY);
  assert.equal(await handle.evaluate(el => getComputedStyle(el).borderBottomColor), composerHoverBorder);
  await page.mouse.down();
  await page.mouse.move(dragX, dragY + 60);
  await page.mouse.up();
  assert.ok(await list.evaluate(el => el.clientHeight) > afterKey); assert.ok(await page.getByPlaceholder('Ask Argus').isVisible());
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Resize agent area"]').getAttribute('aria-valuenow')) === document.querySelector('[data-testid="agent-children"]').clientHeight);
  const card=page.getByRole('button',{name:/worker0/}); assert.equal(await card.getByText('Private question').count(),0); assert.equal(await card.getByRole('img',{name:'Answer a question'}).count(),1); assert.equal(await card.getByText('Totals unavailable').count(),1);
  await card.hover(); const tooltip=page.getByRole('tooltip'); await tooltip.waitFor(); assert.equal(await tooltip.textContent(),'Answer a question');
  await page.mouse.move(0,0); await card.focus(); await tooltip.waitFor(); assert.equal(await tooltip.textContent(),'Answer a question');
  const rect=await tooltip.boundingBox(); assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 620);
  const artifacts = path.join(repo, '!notes/tasks/orchestrator-part-d/.temp'); fs.mkdirSync(artifacts, { recursive: true });
  await page.screenshot({ path: path.join(artifacts, 'part-d-strip-checkpoint.png') });
  await page.evaluate(() => {
    window.__realDateNow = Date.now;
    window.__realPerformanceNow = performance.now;
    window.__totalsClock = performance.now();
    Date.now = () => window.__realDateNow() + 60_000;
    performance.now = () => window.__totalsClock;
  });
  await emit({type:'agentGraph',baseRevision:{epoch:'inventory',seq:1},revision:{epoch:'inventory',seq:2},upsert:{nodes:[{...node('worker0','work'),status:'needs-input',pendingInteraction:{kind:'approval',title:'Private approval'},sessionTotals:{requests:2,durationMs:29_000,running:true,sampledAt:Date.now()}}],edges:[],scopes:[]},remove:{nodes:[],edges:[],scopes:[]}});
  await card.getByRole('img', { name: 'Review an approval' }).waitFor();
  assert.equal(await card.getByText('Private approval').count(), 0);
  await card.getByText('2 | 0m', { exact: true }).waitFor();
  const wrappedTitle = 'Review inventory counts before updating warehouse records';
  await emit({
    type: 'agentGraph',
    baseRevision: { epoch: 'inventory', seq: 2 },
    revision: { epoch: 'inventory', seq: 3 },
    upsert: { nodes: [{ ...node('worker1', 'work'), title: wrappedTitle }], edges: [], scopes: [] },
    remove: { nodes: [], edges: [], scopes: [] },
  });
  const wrappedCard = list.getByRole('button', { name: new RegExp(wrappedTitle) });
  const shortTitleBox = await card.getByText('worker0', { exact: true }).boundingBox();
  const wrappedTitleBox = await wrappedCard.getByText(wrappedTitle, { exact: true }).boundingBox();
  assert.ok(wrappedTitleBox.height > shortTitleBox.height, 'the neighboring title wraps');
  assert.equal(wrappedTitleBox.y, shortTitleBox.y, 'titles stay aligned at the top');
  const shortTotals = await card.getByText('2 | 0m', { exact: true }).boundingBox();
  const wrappedTotals = await wrappedCard.getByText('Totals unavailable').boundingBox();
  assert.equal(shortTotals.y, wrappedTotals.y, 'totals align at the bottom of the card row');
  await page.evaluate(() => {
    Date.now = () => window.__realDateNow() - 60_000;
    window.__totalsClock += 1000;
  });
  await card.getByText('2 | 1m', { exact: true }).waitFor();
  await page.evaluate(() => {
    Date.now = window.__realDateNow;
    performance.now = window.__realPerformanceNow;
  });
  await page.screenshot({ path: path.join(artifacts, 'part-d-recorded-totals.png') });
  await emit({type:'agentGraph',baseRevision:{epoch:'inventory',seq:3},revision:{epoch:'inventory',seq:4},upsert:{nodes:[node('worker0','work'),node('worker1','work')],edges:[],scopes:[]},remove:{nodes:[],edges:[],scopes:[]}});
  await page.waitForFunction(() => !document.querySelector('[aria-label="Review an approval"]'));
  await page.setViewportSize({width:320,height:400}); await handle.scrollIntoViewIfNeeded(); assert.ok(await handle.isVisible());
  await page.mouse.move(0, 0);
  await assertDividerMatchesComposer();
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Resize agent area"]').getAttribute('aria-valuemax')) === 180 && Number(document.querySelector('[aria-label="Resize agent area"]').getAttribute('aria-valuenow')) === document.querySelector('[data-testid="agent-children"]').clientHeight);
  await card.click({trial:true}); await page.getByRole('button',{name:'Send',exact:true}).click({trial:true});
  const transcript = await page.getByTestId('transcript-area').first().boundingBox(); assert.ok(transcript.height >= 96); assert.ok(await page.getByPlaceholder('Ask Argus').isVisible());
  await emit({type:'interaction',request:{id:'question-one',kind:'question',async:true,title:'Choose stock',questions:[{id:'choice',question:'Select a section',options:['North','South']}]}});
  await page.getByRole('dialog').waitFor(); await page.waitForFunction(()=>document.activeElement?.getAttribute('type')==='radio'); await handle.focus(); assert.equal(await handle.evaluate(el=>el===document.activeElement),true, 'question must not block the strip');
  await page.screenshot({ path: path.join(artifacts, 'part-d-question-checkpoint.png') });
  await page.setViewportSize({width:1024,height:768}); await page.screenshot({ path: path.join(artifacts, 'part-d-question-tablet.png') });
  await card.click(); await page.waitForFunction(() => window.__outgoing.some(x=>x.type==='resumeSession' && x.id==='worker0'));
  assert.equal(await page.getByRole('dialog').count(),0, 'pending question is hidden during selection');
  const selected=await page.evaluate(()=>window.__outgoing.filter(x=>x.type==='resumeSession'&&x.id==='worker0').at(-1));
  await emit({type:'sessionLoaded',id:'worker0',selectionRequestId:selected.selectionRequestId,messages:[]}); await page.waitForFunction(()=>!document.querySelector('[role="dialog"]'));
  await page.getByRole('group',{name:'Parent sessions'}).getByRole('button',{name:/parent/}).click();
  await page.waitForFunction(()=>window.__outgoing.some(x=>x.type==='resumeSession'&&x.id==='parent'));
  const back=await page.evaluate(()=>window.__outgoing.filter(x=>x.type==='resumeSession'&&x.id==='parent').at(-1));
  await emit({type:'replay_start',selectionRequestId:back.selectionRequestId}); await emit({type:'sessionLoaded',id:'parent',selectionRequestId:back.selectionRequestId,messages:[]});
  await emit({type:'interaction',request:{id:'question-one',kind:'question',async:true,title:'Choose stock',questions:[{id:'choice',question:'Select a section',options:['North','South']}]}}); await emit({type:'replay_end',selectionRequestId:back.selectionRequestId});
  await page.getByRole('radio',{name:'North'}).check(); await page.getByRole('button',{name:'Submit answers'}).click();
  const sent=await page.evaluate(()=>window.__outgoing.filter(x=>x.type==='send').at(-1)); assert.equal(sent.expectedSessionId,'parent'); assert.equal(sent.expectedWorkspace,'D:/inventory'); assert.equal(sent.expectedInteractionId,'question-one');
  await emit({type:'interaction',request:{id:'approval-one',kind:'approval',title:'Review operation',options:['accept','decline']}});
  await page.getByRole('button',{name:'Allow once'}).click(); const approval=await page.evaluate(()=>window.__outgoing.filter(x=>x.type==='providerResponse').at(-1));
  assert.equal(approval.id,'approval-one'); assert.equal(approval.expectedSessionId,'parent'); assert.equal(approval.expectedWorkspace,'D:/inventory');
  await emit({type:'clear'}); await emit({type:'sessionLoaded',id:'parent',messages:[]}); await emit({type:'thinking_start'}); await emit({type:'tool_start',call:{id:'tool-question',name:'AskUserQuestion',input:{questions:[{question:'Choose section',header:'Section',options:[{label:'Stock'}]}]}}});
  await page.getByRole('radio',{name:'Stock'}).check(); await page.getByRole('button',{name:'Submit answers'}).click();
  const tool=await page.evaluate(()=>window.__outgoing.filter(x=>x.type==='toolAnswer').at(-1)); assert.equal(tool.id,'tool-question'); assert.equal(tool.expectedSessionId,'parent'); assert.equal(tool.expectedWorkspace,'D:/inventory');
});
