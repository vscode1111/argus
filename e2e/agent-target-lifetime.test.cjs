const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{EventEmitter}=require('node:events');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'inventory-target-'));
Object.assign(process.env,{ARGUS_CONFIG:path.join(dir,'config.json'),ARGUS_GRAPH_DB:path.join(dir,'graph.sqlite'),ARGUS_STATS_DB:path.join(dir,'stats.sqlite'),ARGUS_STATS_FILE:path.join(dir,'stats.jsonl'),ARGUS_ENTRY_GRACE_MS:'10',ARGUS_USAGE_POLL:'0',ARGUS_MODEL_REFRESH:'0'});
const channel=require('../out/backend/channel'),commands=require('../out/backend/agentCommands'),live=require('../out/backend/agentGraphLive');
const workspaces=[];
function fixture(){const workspace=path.join(dir,String(workspaces.length));workspaces.push(workspace);const ch=channel.getOrCreateChannel(workspace,0),ws=new EventEmitter();ws.readyState=1;ws.send=()=>{};ch.addClient(ws,true);const state=ch.getClientState(ws);state.sessionId='inventory-'+workspaces.length;let cancelled=0;state.runtime={active:false,dispose(){}};state.errorRetry={pending:false,cancel(){cancelled++;}};state.watchdog={state:{active:true},interval:setInterval(()=>{},99999)};return {ch,ws,state,cancelled:()=>cancelled};}
after(()=>{commands.disposeAgentCommands();for(const w of workspaces){for(const s of channel.listAgentStates().filter(s=>s.workspaceDir===w))clearInterval(s.watchdog?.interval);channel.destroyChannel(w);}fs.rmSync(dir,{recursive:true,force:true});});
test('retain cancels pending release and old copied callbacks cannot finish renewed lease',()=>{const f=fixture(),lease=channel.acquireSessionEntry(f.state.workspaceDir,f.state.sessionId,0);f.state.runtime.active=true;assert.equal(lease.release(),false);assert.equal(lease.retain(),true);f.state.runtime.active=false;live.notifyAgentGraph(f.state,{type:'done'});f.ch.removeClient(f.ws);assert.equal(f.cancelled(),0);assert.equal(lease.release(),true);assert.equal(lease.retain(),false);assert.equal(f.cancelled(),1);});
test('strict expected-existing acquisition refuses missing or rebound entry without creation',()=>{const f=fixture(),before=channel.listAgentStates().length;assert.throws(()=>channel.acquireSessionEntry(f.state.workspaceDir,'missing',0,undefined,f.state));assert.equal(channel.listAgentStates().length,before);});
for(const pending of [false,true])test(`captured borrowers preserve overlap/reopen pending=${pending}`,()=>{const f=fixture(),a=commands.borrowSessionEntry(f.state,{});f.state.runtime.active=pending;const b=pending?undefined:commands.borrowSessionEntry(f.state,{});a();a();const reopened=b??commands.borrowSessionEntry(f.state,{});f.state.runtime.active=false;live.notifyAgentGraph(f.state,{type:'done'});f.ch.removeClient(f.ws);assert.equal(f.cancelled(),0);f.state.runtime.active=true;reopened();assert.equal(f.cancelled(),0);f.state.runtime.active=false;live.notifyAgentGraph(f.state,{type:'done'});assert.equal(f.cancelled(),1);});
test('command borrowers and independent delivery lease dispose in either order',()=>{for(const commandFirst of [false,true]){const f=fixture(),release=commands.borrowSessionEntry(f.state,{}),delivery=channel.acquireSessionEntry(f.state.workspaceDir,f.state.sessionId,0);f.ch.removeClient(f.ws);if(commandFirst)release();else delivery.release(true);assert.equal(f.cancelled(),0);if(commandFirst)delivery.release(true);else release();assert.equal(f.cancelled(),1);}});
for(const kind of ['question','background','retry'])test(`headless ${kind} retention and repeated reopen have bounded acquisition count`,()=>{
 const f=fixture();if(kind==='question')f.state.interaction={id:'section',kind:'question',title:'Choose section'};if(kind==='background')f.state.pendingBgTasks.set('inventory-check',Date.now());if(kind==='retry')f.state.errorRetry.pending=true;
 let changes=0;const off=channel.onDispatchOwnership(()=>changes++);const a=commands.borrowSessionEntry(f.state,{});a();f.ch.removeClient(f.ws);
 for(let i=0;i<20;i++){const release=commands.borrowSessionEntry(f.state,{});release();release();}
 assert.equal(changes,1);assert.equal(f.cancelled(),0);f.state.interaction=null;f.state.pendingBgTasks.clear();f.state.errorRetry.pending=false;live.notifyAgentGraph(f.state,{type:'done'});assert.equal(changes,2);assert.equal(f.cancelled(),1);off();
});
test('finished records exclude late old release and absent-state borrowing',()=>{const f=fixture(),old=commands.borrowSessionEntry(f.state,{});old();const next=commands.borrowSessionEntry(f.state,{});old();f.ch.removeClient(f.ws);assert.equal(f.cancelled(),0);next();assert.equal(f.cancelled(),1);channel.destroyChannel(f.state.workspaceDir);assert.throws(()=>commands.borrowSessionEntry(f.state,{}));});
test('actual controller reservation releases only its borrow while dashboard remains',async()=>{
 const f=fixture(),{AgentGraph}=require('../out/backend/agentGraph'),store=new AgentGraph(path.join(dir,'reservation.sqlite'));
 store.putNodes([{id:f.state.sessionId,title:'Receiving',providerId:'claude',role:'work',workspace:f.state.workspaceDir,company:'inventory',goal:'receiving',createdAt:1,updatedAt:1}]);
 store.updateScope('inventory','receiving',{version:1,goal:{title:'Receiving',status:'active',profile:'normal',profileRevision:1,createdAt:1,updatedAt:1},reviewCycles:[],workers:{work:{role:'work',providerId:'claude',title:'Receiving',workspace:f.state.workspaceDir,model:'',effort:'',profile:'normal',sessionId:f.state.sessionId}}},0);
 let changes=0;const off=channel.onDispatchOwnership(()=>changes++),release=commands.borrowSessionEntry(f.state,{});
 const frames=[];f.ws.send=raw=>frames.push(JSON.parse(raw));
 await commands.handleAgentCommand(f.ws,f.ch,{type:'reserveAgentTurn',requestId:'reserve',company:'inventory',goal:'receiving',key:'work'},store,()=>{});
 assert.equal(frames.at(-1).ok,true);
 await commands.handleAgentCommand(f.ws,f.ch,{type:'releaseAgentTurn',requestId:'release'},store,()=>{});assert.equal(frames.at(-1).ok,true);assert.equal(changes,1);f.ch.removeClient(f.ws);assert.equal(f.cancelled(),0);release();assert.equal(f.cancelled(),1);off();
});

function cleanupFixture(t, mockIntervals = false) {
  const grace = process.env.ARGUS_ENTRY_GRACE_MS;
  const cap = process.env.ARGUS_BG_KEEPALIVE_MS;
  process.env.ARGUS_ENTRY_GRACE_MS = '10';
  process.env.ARGUS_BG_KEEPALIVE_MS = '35';
  t.after(() => {
    process.env.ARGUS_ENTRY_GRACE_MS = grace;
    if (cap === undefined) delete process.env.ARGUS_BG_KEEPALIVE_MS;
    else process.env.ARGUS_BG_KEEPALIVE_MS = cap;
  });
  const apis = ['Date', 'setTimeout'];
  if (mockIntervals) apis.push('setInterval');
  t.mock.timers.enable({ apis, now: 1000 });
  const entry = fixture();
  const kills = [];
  const proc = { pid: 991703, kill: () => kills.push(991703) };
  const cp = require('node:child_process');
  t.mock.method(cp, 'execFileSync', (program, args) => {
    assert.equal(program, 'taskkill');
    assert.deepEqual(args, ['/T', '/F', '/PID', String(proc.pid)]);
    kills.push(proc.pid);
  });
  entry.state.currentProc = proc;
  entry.state.cliDone = true;
  return {
    ...entry,
    proc,
    kills,
    tick: ms => t.mock.timers.tick(ms),
    present: () => channel.listAgentStates().includes(entry.state),
    leave: () => entry.ch.removeClient(entry.ws),
    addTask: () => entry.state.pendingBgTasks.set('stock-check', Date.now()),
  };
}

test('cleanup: plain idle entry is evicted and its process killed at the grace deadline', t => {
  const f = cleanupFixture(t);
  f.leave();
  f.tick(9);
  assert.equal(f.present(), true);
  assert.deepEqual(f.kills, []);
  f.tick(1);
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
});

test('cleanup: background work keeps the entry and its process available to a rejoining client', t => {
  const f = cleanupFixture(t);
  f.addTask();
  f.leave();
  f.tick(10);
  assert.equal(f.present(), true);
  assert.equal(f.state.currentProc, f.proc);
  assert.deepEqual(f.kills, []);

  const reconnect = new EventEmitter();
  reconnect.readyState = 1;
  reconnect.send = () => {};
  assert.equal(f.ch.addClient(reconnect, true, f.state.sessionId), true);
  assert.equal(f.ch.getClientState(reconnect), f.state);
  f.tick(20);
  f.ch.removeClient(reconnect);
  f.tick(10);
  assert.equal(f.present(), true, 'rejoining starts a fresh headless interval');
  assert.deepEqual(f.kills, []);
});

test('cleanup: the next grace check evicts the entry after its last background task completes', t => {
  const f = cleanupFixture(t);
  f.addTask();
  f.leave();
  f.tick(10);
  assert.equal(f.present(), true);
  f.state.pendingBgTasks.clear();
  f.tick(9);
  assert.deepEqual(f.kills, []);
  f.tick(1);
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
});

test('cleanup: a background task alone cannot keep a headless process past the cap', t => {
  const f = cleanupFixture(t);
  f.addTask();
  f.leave();
  for (const elapsed of [10, 20, 30, 34]) {
    f.tick(elapsed - (Date.now() - 1000));
    assert.equal(f.present(), true);
    assert.deepEqual(f.kills, []);
  }
  f.tick(1);
  assert.equal(f.state.pendingBgTasks.size, 1);
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
  f.tick(60);
  assert.deepEqual(f.kills, [f.proc.pid]);
});

test('cleanup: a pending interaction keeps the process past the background cap', t => {
  const f = cleanupFixture(t);
  f.addTask();
  f.state.interaction = { id: 'section', kind: 'question', title: 'Choose section' };
  f.leave();
  for (let i = 0; i < 5; i++) f.tick(10);
  assert.equal(f.present(), true);
  assert.deepEqual(f.kills, []);
  f.state.interaction = null;
  f.tick(10);
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
});

test('cleanup: a scheduled retry can run before the entry is reclaimed', t => {
  const f = cleanupFixture(t);
  const retry = f.state.errorRetry;
  retry.pending = true;
  t.mock.method(retry, 'cancel', () => { retry.pending = false; });
  f.leave();
  f.tick(10);
  assert.equal(retry.pending, true);
  assert.equal(f.present(), true);
  assert.deepEqual(f.kills, []);
  retry.pending = false;
  f.tick(10);
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
});

for (const route of ['release before disconnect', 'release after disconnect', 'borrower release']) {
  test(`correction: background expiry settles ${route}`, t => {
    const f = cleanupFixture(t);
    f.addTask();
    const lease = route === 'borrower release' ? undefined : channel.acquireSessionEntry(f.state.workspaceDir, f.state.sessionId, 0);
    const release = route === 'borrower release'
      ? commands.borrowSessionEntry(f.state, {})
      : lease.release;
    t.after(() => { if (lease) lease.release(true); else commands.disposeAgentCommands(); });
    if (route === 'release after disconnect') f.leave();
    release();
    if (route !== 'release after disconnect') f.leave();
    for (const elapsed of [10, 10, 10, 4]) f.tick(elapsed);
    assert.equal(f.present(), true);
    assert.deepEqual(f.kills, []);
    f.tick(1);
    assert.equal(f.present(), false);
    assert.equal(channel.hasDispatchOwnership(), false);
    assert.deepEqual(f.kills, [f.proc.pid]);
  });
}

test('correction: reacquiring a waiting lease protects the active borrower at expiry', t => {
  const f = cleanupFixture(t);
  f.addTask();
  const lease = channel.acquireSessionEntry(f.state.workspaceDir, f.state.sessionId, 0);
  t.after(() => lease.release(true));
  assert.equal(lease.release(), false);
  f.leave();
  f.tick(10);
  assert.equal(lease.retain(), true);
  for (let i = 0; i < 5; i++) f.tick(10);
  assert.equal(f.present(), true);
  assert.equal(channel.hasDispatchOwnership(), true);
  assert.deepEqual(f.kills, []);
  assert.equal(lease.release(), false);
  f.tick(10);
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
});

test('correction: background deadline is checked after another blocker settles', t => {
  const f = cleanupFixture(t);
  f.addTask();
  f.state.interaction = { id: 'section', kind: 'question', title: 'Choose section' };
  f.leave();
  for (let i = 0; i < 3; i++) f.tick(10);
  f.tick(1);
  f.state.interaction = null;
  f.tick(4);
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
});

for (const source of ['error pattern', 'watchdog', 'watchdog with released lease']) {
  test(`retry settlement: rejected ${source} unblocks delivery and expiry without a completion`, t => checkRetrySettlement(t, source));
}

async function checkRetrySettlement(t, source) {
  const watchdog = source !== 'error pattern';
  const f = cleanupFixture(t, watchdog);
  const { attachClientHandlers } = require('../out/backend/session');
  const { AgentGraph } = require('../out/backend/agentGraph');
  const { AgentDelivery } = require('../out/backend/agentDelivery');
  const { checkAdmission } = require('../out/backend/providers/types');
  const { duringGraphAdmission, fenceGraph, resumeGraph } = require('../out/backend/graphDrain');
  const config = process.env.ARGUS_CONFIG;
  fs.writeFileSync(config, JSON.stringify({ errorRetryPatterns: 'inventory service unavailable', errorRetryDelay: 1,
    watchdogEnabled: true, watchdogTimeout: 1, watchdogAutoRetries: 1, watchdogRetryDelay: 1 }));
  t.after(() => fs.unlinkSync(config));
  clearInterval(f.state.watchdog.interval);
  attachClientHandlers(f.ws, f.ch, '');
  f.addTask();
  const frames = [];
  const off = live.onAgentGraphChange((state, event) => {
    if (state === f.state && event) frames.push(event);
  });
  t.after(off);
  const child = fixture();
  const graph = new AgentGraph(path.join(dir, 'retry-delivery.sqlite'));
  const node = (entry, role) => ({
    id: entry.state.sessionId, company: 'inventory', goal: 'stock', title: 'Stock count',
    workspace: entry.state.workspaceDir, role, providerId: 'claude', createdAt: 1, updatedAt: 1,
  });
  graph.link(f.state.sessionId, child.state.sessionId, 'delegates', [node(f, 'coordinator'), node(child, 'work')]);
  let attempts = 0;
  let nativeAttempts = 0;
  let submissions = 0;
  f.state.runtime.send = async () => {
    attempts++;
    if (watchdog) return duringGraphAdmission(async () => { nativeAttempts++; });
    throw Error('Fixture rejected retry preparation');
  };
  const delivery = new AgentDelivery(graph, {
    states: () => [f.state, child.state],
    acquire: () => ({ state: f.state, release: () => true }),
    async send(_state, _input, admission) {
      checkAdmission(admission, true);
      submissions++;
    },
  }, { coalesce: 0 });
  t.after(() => delivery.dispose());

  f.state.lastMessage = { text: 'Check stock', mode: 'edit' };
  if (watchdog) {
    const { attachProcHandlers } = require('../out/backend/cliHandler');
    const proc = Object.assign(new EventEmitter(), f.proc, {
      stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(),
    });
    f.state.selection.providerId = 'claude';
    f.state.currentProc = proc;
    f.state.cliDone = false;
    attachProcHandlers(f.state, proc);
    f.state.watchdog.state.active = true;
    f.state.watchdog.state.lastEventTime = Date.now();
    f.tick(5000);
    assert.equal(f.state.watchdog.state.retrying, true);
    assert.deepEqual(f.kills, [f.proc.pid]);
    proc.emit('close', null);
    assert.equal(f.state.currentProc, undefined);
    if (source === 'watchdog with released lease') {
      const lease = channel.acquireSessionEntry(f.state.workspaceDir, f.state.sessionId, 0);
      t.after(() => lease.release(true));
      assert.equal(lease.release(), false);
    }
  } else f.state.broadcast(JSON.stringify({ type: 'error', text: 'inventory service unavailable' }));
  assert.equal(live.agentRetryPending(f.state), true);
  delivery.observe(child.state, { type: 'done' });
  await delivery.flush();
  assert.equal(submissions, 0);

  f.ws.emit('close');
  if (watchdog) fenceGraph();
  t.after(resumeGraph);
  for (let i = 0; i < 100; i++) f.tick(10);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(nativeAttempts, 0);
  assert.equal(f.state.errorRetry.pending, false);
  assert.equal(f.state.watchdog.state.retryTimer, null);
  assert.equal(f.state.watchdog.state.retrying, false);
  resumeGraph();
  assert.equal(live.agentRetryPending(f.state), false);
  assert.equal(frames.some(event => event.type === 'done'), false);
  await delivery.flush();
  assert.equal(submissions, 1);
  await delivery.flush();
  assert.equal(submissions, 1);
  f.tick(10);
  // A watchdog close already retired the original process.
  assert.equal(f.present(), false);
  assert.deepEqual(f.kills, [f.proc.pid]);
}

for (const route of ['direct', 'borrower', 'reacquired']) {
  test(`deadline: late ${route} release leaves only the remaining background lifetime`, t => {
    const f = cleanupFixture(t);
    f.addTask();
    const lease = route === 'borrower' ? undefined : channel.acquireSessionEntry(f.state.workspaceDir, f.state.sessionId, 0);
    const release = lease?.release ?? commands.borrowSessionEntry(f.state, {});
    t.after(() => { if (lease) lease.release(true); else commands.disposeAgentCommands(); });
    if (route === 'reacquired') {
      assert.equal(lease.release(), false);
      f.leave();
      f.tick(10);
      assert.equal(lease.retain(), true);
      f.tick(24);
    } else {
      f.leave();
      f.tick(34);
    }
    assert.equal(f.present(), true);
    release();
    assert.deepEqual(f.kills, []);
    f.tick(1);
    assert.equal(f.present(), false);
    assert.deepEqual(f.kills, [f.proc.pid]);
  });
}

for (const background of [false, true]) {
  test(`deadline: a late transition to ${background ? 'background work' : 'idle'} uses its own deadline`, t => {
    const f = cleanupFixture(t);
    f.state.interaction = { id: 'section', kind: 'question', title: 'Choose section' };
    f.leave();
    for (let i = 0; i < 3; i++) f.tick(10);
    f.tick(1);
    if (background) f.addTask();
    f.state.interaction = null;
    f.tick(4);
    assert.equal(f.present(), !background);
    if (!background) {
      assert.deepEqual(f.kills, []);
      f.tick(5);
      assert.equal(f.present(), false);
    }
    assert.deepEqual(f.kills, [f.proc.pid]);
  });
}

test('correction: supervised Claude retires normally at background expiry', t => {
  const f = cleanupFixture(t);
  const { AgentGraph } = require('../out/backend/agentGraph');
  const { SuperRuntimeOwnership } = require('../out/backend/superRuntimeOwnership');
  const { SupervisorEvidence } = require('../out/backend/supervisorEvidence');
  const { createClaudeSession } = require('../out/backend/providers/claude');
  f.state.selection.providerId = 'claude';
  const graph = new AgentGraph(path.join(dir, 'retirement.sqlite'));
  const authority = new SuperRuntimeOwnership(graph, () => true);
  const id = f.state.sessionId;
  graph.putNodes([{ id, providerId: 'claude', workspace: f.state.workspaceDir, role: 'coordinator',
    company: 'inventory', goal: 'stock', title: 'Stock count', createdAt: 1, updatedAt: 1 }]);
  graph.registerSuper('inventory', id, 'claude', f.state.workspaceDir);
  const owner = authority.store.acquire('inventory', id, 'fixture-owner');
  assert.ok(owner);
  const evidence = new SupervisorEvidence(owner);
  // Only the process and launch evidence are simulated. Disposal and ownership release are real.
  const binding = {
    owner, store: authority.store, evidence,
    deferDispose: (state, runtime, finish) => authority.deferDisposal(id, state, runtime, finish),
    onDispose: (state, runtime) => authority.requestRetirement(id, state, runtime),
  };
  authority.entries.set(id, { binding });
  let gracefulEnds = 0;
  f.proc.stdin = { end: () => gracefulEnds++ };
  f.state.runtime = createClaudeSession(f.state, binding);
  f.addTask();
  f.leave();
  for (const elapsed of [10, 10, 10, 4]) f.tick(elapsed);
  assert.equal(authority.store.isActive(owner), true);
  assert.equal(gracefulEnds, 0);
  f.tick(1);
  assert.equal(f.present(), false);
  assert.equal(gracefulEnds, 1);
  assert.deepEqual(f.kills, []);
  f.tick(1);
  assert.equal(authority.store.isActive(owner), false);
  assert.equal(evidence.isSealed(), true);
});
