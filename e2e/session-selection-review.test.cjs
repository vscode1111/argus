// Actual dispatcher, registry and channel. History and provider execution are private controlled fixtures.
const {test,after}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{EventEmitter}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises');
const {spawnSync}=require('node:child_process');
const repo=path.resolve(__dirname,'..'),root=path.join(repo,'tmp');fs.mkdirSync(root,{recursive:true});
const dir=fs.mkdtempSync(path.join(root,'selection-review-')),out=path.join(dir,'out'),home=path.join(dir,'home');
const build=spawnSync(process.execPath,[path.join(repo,'node_modules/typescript/bin/tsc'),'--outDir',out],{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(build.status,0,build.stderr||build.stdout);
fs.mkdirSync(home);os.homedir=()=>home;os.tmpdir=()=>dir;
for(const key of Object.keys(process.env))if(key.startsWith('ARGUS_'))delete process.env[key];
Object.assign(process.env,{ARGUS_CONFIG:path.join(dir,'settings.json'),ARGUS_GRAPH_DB:path.join(dir,'graph.sqlite'),ARGUS_STATS_DB:path.join(dir,'stats.sqlite'),ARGUS_AUTH_FILE:path.join(dir,'auth.json'),ARGUS_ACCESS_LOG_DB:path.join(dir,'access.sqlite'),ARGUS_ENTRY_GRACE_MS:'10',ARGUS_USAGE_POLL:'0',ARGUS_MODEL_REFRESH:'0'});fs.writeFileSync(process.env.ARGUS_CONFIG,JSON.stringify({watchdogEnabled:false}));
const graphLive=require(path.join(out,'backend/agentGraphLive'));graphLive.notifyAgentGraph=()=>{};
const commands=require(path.join(out,'backend/agentCommands'));commands.handleAgentCommand=async()=>false;commands.cancelAgentClaim=()=>{};
const graphRequests=require(path.join(out,'backend/agentGraphRequests'));graphRequests.handleAgentGraphRequest=async()=>false;
const history=require(path.join(out,'backend/sessionHistory')),registry=require(path.join(out,'backend/providers/registry')),channels=require(path.join(out,'backend/channel'));
const {noteClientConnect}=require(path.join(out,'backend/clients'));
const originalLoad=history.loadSessionHistory,originals=[];const waiters=[],actions=[],removed=[];let currentFixture;
history.loadSessionHistory=(id,cwd)=>new Promise((resolve,reject)=>waiters.push({id,cwd,resolve,reject,settled:false}));
for(const p of registry.providers()){
  originals.push([p,p.createSession,p.list,p.remove,p.validate]);
  p.createSession=state=>({active:false,send:async input=>actions.push({type:'send',id:state.sessionId,workspace:state.workspaceDir,text:input.text}),stop:async()=>actions.push({type:'stop',id:state.sessionId,workspace:state.workspaceDir}),respond:id=>actions.push({type:'respond',id:state.sessionId,question:id}),dispose(){}});
  p.list=async()=>p.descriptor.id==='claude'?[...currentFixture.catalog.keys()].map(id=>({id,title:'Inventory',updatedAt:1})):[];
  p.remove=async(id,cwd)=>{currentFixture.catalog.delete(id);removed.push({id,cwd});};p.validate=async()=>{};
}
const sessionPath=path.join(out,'backend/session.js');const sessionModule=require(sessionPath);
const {attachClientHandlers,handleResumeSession}=sessionModule;
const A='claude:11111111-1111-4111-8111-111111111111',B='claude:22222222-2222-4222-8222-222222222222',OLD='claude:33333333-3333-4333-8333-333333333333';
const message=id=>({id,role:'assistant',content:'Inventory '+id});
async function until(check,label,ms=3000){const end=Date.now()+ms;while(!check()){assert.ok(Date.now()<end,label);await pause(5);}}
const tick=()=>pause(10);
let number=0;
function fixture(t){const workspace=path.join(dir,'workspace-'+(++number));fs.mkdirSync(workspace);const channel=channels.getOrCreateChannel(workspace),sockets=[];
  const f={workspace,channel,catalog:new Map([[A,1],[B,1],[OLD,1]]),waiterStart:waiters.length,actionStart:actions.length,workspaces:new Set([workspace])};currentFixture=f;
  f.socket=(ch=channel,options={})=>{const ws=new EventEmitter();ws.readyState=1;ws.bufferedAmount=0;ws.frames=[];ws.send=raw=>{if(ws.readyState!==1)throw Error('closed socket');ws.frames.push(JSON.parse(raw));};ws.close=()=>{ws.readyState=3;ws.emit('close');};noteClientConnect(ws,{headers:{origin:'http://127.0.0.1'},socket:{remoteAddress:'127.0.0.1'}},{browser:true});attachClientHandlers(ws,ch,'',{fresh:true,...options});sockets.push([ws,ch]);f.workspaces.add(ch.getClientState(ws).workspaceDir);return ws;};
  f.ws=f.socket();f.state=channel.getClientState(f.ws);f.state.sessionId=OLD;f.state.cliDone=true;
  f.requests=()=>waiters.slice(f.waiterStart);f.effects=()=>actions.slice(f.actionStart);f.send=(value,ws=f.ws)=>ws.emit('message',Buffer.from(JSON.stringify(value)));
  f.resolve=(index,id)=>{const waiter=f.requests()[index];assert.ok(waiter,'missing deferred history request '+index);waiter.settled=true;waiter.resolve({messages:[message(id||'page-'+index)]});};
  t.after(async()=>{for(const [ws]of sockets)if(ws.readyState===1)ws.close();for(const s of channels.listAgentStates().filter(s=>f.workspaces.has(s.workspaceDir))){clearInterval(s.watchdog?.interval);clearTimeout(s.staleTimer);s.errorRetry?.cancel(true);s.runtime?.dispose();s.runtime=undefined;}await tick();for(const value of f.workspaces)channels.destroyChannel(value);});return f;}
after(()=>{history.loadSessionHistory=originalLoad;for(const[p,create,list,remove,validate]of originals){p.createSession=create;p.list=list;p.remove=remove;p.validate=validate;}graphRequests.agentGraphService().dispose();require(path.join(out,'backend/sessionStats')).closeStatsDatabase();fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});});

test('direct concurrent A-B-A history completions attach only the last requested A',async t=>{
  const f=fixture(t),pending=[A,B,A].map(id=>handleResumeSession(f.state,f.ws,f.channel,id));assert.equal(f.requests().length,3);
  f.resolve(2,'latest-A');await pending[2];f.resolve(1,'late-B');f.resolve(0,'old-A');await Promise.all(pending);
  assert.equal(f.channel.getClientState(f.ws).sessionId,A);assert.deepEqual(f.ws.frames.filter(x=>x.type==='sessionLoaded').map(x=>x.messages.map(m=>m.id)),[['latest-A']]);
});

test('actual A-B-A dispatcher serializes reads and routes queued send and stop to final A',async t=>{
  const f=fixture(t);for(const [index,id] of [A,B,A].entries())f.send({type:'resumeSession',id,selectionRequestId:String(index+1)});
  await until(()=>f.requests().length===1,'first history read');await tick();assert.equal(f.requests().length,1);assert.equal(f.effects().length,0);
  f.resolve(0,'first-A');await until(()=>f.requests().length===2,'second history read');assert.equal(f.requests()[1].id,B);assert.equal(f.effects().length,0);
  f.resolve(1,'middle-B');await until(()=>f.requests().length===3,'third history read');assert.equal(f.requests()[2].id,A);assert.equal(f.effects().length,0);assert.equal(f.channel.getClientState(f.ws).sessionId,B);f.send({type:'send',text:'Inspect final inventory'});f.send({type:'stop'});await tick();assert.equal(f.effects().length,0,'actions arriving while the last A waits remain queued');
  f.resolve(2,'final-A');await until(()=>f.effects().some(x=>x.type==='stop'),'queued control completion');assert.deepEqual(f.effects().map(x=>[x.type,x.id]),[['send',A],['stop',A]]);
  assert.deepEqual(f.ws.frames.filter(x=>x.type==='sessionLoaded').map(x=>x.id),[A,B,A]);assert.deepEqual(f.ws.frames.filter(x=>x.type==='sessionLoaded').map(x=>x.selectionRequestId),['1','2','3']);
});

test('queued New Session waits for history but following input targets the fresh entry',async t=>{
  const f=fixture(t);f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'history pending');f.send({type:'newSession'});f.send({type:'send',text:'Fresh inventory request'});await tick();assert.equal(f.channel.getClientState(f.ws),f.state);assert.equal(f.effects().length,0);
  f.resolve(0,'old-selection');await until(()=>f.effects().length===1,'fresh input');assert.equal(f.channel.getClientState(f.ws).sessionId,undefined);assert.equal(f.effects()[0].id,undefined);
  const loaded=f.ws.frames.findIndex(x=>x.type==='sessionLoaded'),clear=f.ws.frames.findIndex(x=>x.type==='clear');assert.ok(loaded>=0&&clear>loaded);console.log(JSON.stringify({case:'pending-load-then-new',oldReplayBeforeClear:true,newEntryInputHasNoOldSession:true,scope:'serialized delay, not misrouted provider input'}));
});

test('disconnect prevents a pending resume from attaching or sending its old page',async t=>{
  const f=fixture(t);f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'history pending');f.ws.close();f.resolve(0,'disconnected-history');await tick();const ids=channels.listAgentStates().filter(s=>s.workspaceDir===f.workspace).map(s=>s.sessionId);assert.ok(!ids.includes(A));assert.equal(f.ws.frames.filter(x=>x.type==='sessionLoaded').length,0);
});

test('workspace reconnect keeps new socket actions in the new workspace despite old late history',async t=>{
  const f=fixture(t);f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'old workspace history');f.ws.close();const workspace=path.join(dir,'replacement-workspace-'+number);fs.mkdirSync(workspace);const channel=channels.getOrCreateChannel(workspace),ws=f.socket(channel);f.send({type:'resumeSession',id:B},ws);await until(()=>f.requests().length===2,'new workspace history');f.resolve(1,'workspace-B');await until(()=>ws.frames.some(x=>x.type==='sessionLoaded'),'new workspace replay');f.resolve(0,'workspace-old-A');await tick();f.send({type:'send',text:'Inspect replacement workspace'},ws);await until(()=>f.effects().length===1,'new workspace input');assert.equal(f.effects()[0].workspace,workspace);assert.equal(f.effects()[0].id,B);assert.equal(f.ws.frames.filter(x=>x.type==='sessionLoaded').length,0);
});

test('queued stale manual refresh is rejected against the confirmed current session',async t=>{
  const f=fixture(t);f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'history pending');f.send({type:'refreshSession',id:OLD});f.resolve(0,'confirmed-A');await until(()=>f.ws.frames.some(x=>x.type==='sessionRefreshRejected'),'stale refresh rejection');assert.equal(f.requests().length,1);assert.equal(f.channel.getClientState(f.ws).sessionId,A);assert.deepEqual(f.ws.frames.find(x=>x.type==='sessionRefreshRejected'),{type:'sessionRefreshRejected',requestedId:OLD,currentId:A});
});

test('active replay keeps exact live state, one stored message copy and current question',async t=>{
  const f=fixture(t),watcher=f.socket(),active=f.channel.getClientState(watcher);active.sessionId=A;active.cliDone=false;active.runtime={active:true,dispose(){}};active.liveInputTokens=7;active.completedOutputTokens=3;active.liveOutputChars=8;active.interaction={id:'inventory-question',kind:'question',title:'Choose inventory',questions:[]};
  active.broadcast(JSON.stringify({type:'message',message:{id:'same-user',role:'user',content:'Inventory input'}}));active.broadcast(JSON.stringify({type:'thinking_start'}));active.broadcast(JSON.stringify({type:'text_chunk',text:'Current inventory'}));f.ws.frames.length=0;
  f.send({type:'resumeSession',id:A,selectionRequestId:'live-request'});await until(()=>f.requests().length===1,'active history');const waiter=f.requests()[0];waiter.settled=true;waiter.resolve({messages:[{id:'earlier',role:'assistant',content:'Earlier inventory'},{id:'same-user',role:'user',content:'Inventory input'}]});await until(()=>f.ws.frames.some(x=>x.type==='sessionLoaded'),'live merged replay');assert.equal(f.channel.getClientState(f.ws),active);
  const loaded=f.ws.frames.find(x=>x.type==='sessionLoaded');assert.equal(loaded.selectionRequestId,'live-request');assert.equal(loaded.messages.filter(x=>x.id==='same-user').length,1);assert.equal(f.ws.frames.filter(x=>x.type==='text_chunk'&&x.text==='Current inventory').length,1);assert.equal(f.ws.frames.filter(x=>x.type==='interaction'&&x.request.id==='inventory-question').length,1);assert.ok(f.ws.frames.some(x=>x.type==='token_update'&&x.inputTokens===7&&x.outputTokens===5));
  assert.equal(f.ws.frames.find(x=>x.type==='replay_start').selectionRequestId,'live-request');assert.equal(f.ws.frames.find(x=>x.type==='replay_end').selectionRequestId,'live-request');
});

test('legacy live replay keeps untagged markers and page',async t=>{
  const f=fixture(t),watcher=f.socket(),active=f.channel.getClientState(watcher);active.sessionId=A;active.cliDone=false;active.runtime={active:true,dispose(){}};
  active.broadcast(JSON.stringify({type:'thinking_start'}));f.ws.frames.length=0;f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'legacy history');f.resolve(0,'legacy');
  await until(()=>f.ws.frames.some(x=>x.type==='replay_end'),'legacy replay end');
  for(const type of ['replay_start','sessionLoaded','replay_end'])assert.equal(Object.hasOwn(f.ws.frames.find(x=>x.type===type),'selectionRequestId'),false);
});

for(const tagged of [true,false])test(`current active refresh has complete ${tagged?'tagged':'legacy'} replay`,async t=>{
  const f=fixture(t),active=f.state,selection={providerId:'claude',model:'standard',effort:'',thinking:false};
  require(path.join(out,'backend/providers/store')).saveSession({id:OLD,cwd:f.workspace,title:'Inventory',updatedAt:1,selection});
  active.selection=selection;active.sessionId=OLD;active.cliDone=false;let disposed=0;
  const runtime={active:true,dispose(){disposed++;}};active.runtime=runtime;
  active.interaction={id:'inventory-question',kind:'question',title:'Choose inventory',questions:[]};
  active.broadcast(JSON.stringify({type:'thinking_start'}));active.broadcast(JSON.stringify({type:'text_chunk',text:'Current inventory progress'}));
  f.ws.frames.length=0;f.send({type:'refreshSession',id:OLD,...(tagged?{selectionRequestId:'refresh-request'}:{})});
  await until(()=>f.requests().length===1,'refresh history');f.resolve(0,'refresh-history');await until(()=>f.ws.frames.some(x=>x.type==='replay_end'),'refresh end');
  const frames=f.ws.frames.filter(x=>['replay_start','sessionLoaded','thinking_start','text_chunk','interaction','replay_end'].includes(x.type));
  if(tagged&&process.env.REPLAY_TEST_CAPTURE)fs.writeFileSync(process.env.REPLAY_TEST_CAPTURE,JSON.stringify(frames));
  assert.equal(f.channel.getClientState(f.ws),active);assert.equal(active.runtime,runtime);assert.equal(disposed,0);
  const expected=tagged?[['replay_start','refresh-request'],['sessionLoaded','refresh-request'],['replay_end','refresh-request']]:[['sessionLoaded',undefined],['replay_start',undefined],['replay_end',undefined]];
  assert.deepEqual(frames.filter(x=>['replay_start','sessionLoaded','replay_end'].includes(x.type)).map(x=>[x.type,x.selectionRequestId]),expected);
  assert.equal(frames.filter(x=>x.type==='text_chunk'&&x.text==='Current inventory progress').length,1);
  assert.equal(frames.filter(x=>x.type==='interaction'&&x.request.id==='inventory-question').length,1);
});

test('successful delete during pending history must not restore deleted routing or accept its next input',async t=>{
  const f=fixture(t);f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'history pending');f.send({type:'deleteSession',id:A});await until(()=>removed.some(x=>x.id===A&&x.cwd===f.workspace),'successful provider deletion');await until(()=>f.ws.frames.some(x=>x.type==='sessionList'),'deletion list reply');assert.equal(f.catalog.has(A),false);
  f.resolve(0,'pre-deletion-snapshot');await tick();f.send({type:'send',text:'Input after deletion'});await pause(100);
  assert.notEqual(f.channel.getClientState(f.ws).sessionId,A,'deleted target must not reattach');assert.equal(f.ws.frames.filter(x=>x.type==='sessionLoaded').length,0);assert.equal(f.effects().length,0);
});

test('another client deleting a pending target invalidates only that target',async t=>{
  const f=fixture(t),other=f.socket();f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'pending history');
  f.send({type:'deleteSession',id:B},other);await until(()=>removed.some(x=>x.id===B&&x.cwd===f.workspace),'other deletion');
  f.resolve(0,'preserved');await until(()=>f.ws.frames.some(x=>x.type==='sessionLoaded'&&x.id===A),'unrelated selection');
  f.send({type:'resumeSession',id:B});await until(()=>f.requests().length===2,'other target pending');
  f.send({type:'deleteSession',id:B},other);await until(()=>removed.filter(x=>x.id===B&&x.cwd===f.workspace).length===2,'pending target deletion');
  f.resolve(1,'deleted');await pause(80);assert.equal(f.channel.getClientState(f.ws).sessionId,A);assert.equal(f.ws.frames.filter(x=>x.type==='sessionLoaded'&&x.id===B).length,0);
});

test('a failed pending resume must not release queued ordinary input into the prior conversation',async t=>{
  const f=fixture(t);f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'requested history pending');f.send({type:'send',text:'Input intended for requested inventory'});f.send({type:'stop'});await tick();assert.equal(f.effects().length,0);
  const waiter=f.requests()[0];waiter.settled=true;waiter.reject(Error('Synthetic requested history unavailable'));await pause(100);assert.ok(f.ws.frames.some(x=>x.type==='providerNotice'&&x.error));
  assert.equal(f.effects().length,0,'failed selection must not retarget queued actions');
  f.send({type:'resumeSession',id:B});await until(()=>f.requests().length===2,'replacement selection');f.resolve(1,'confirmed');await until(()=>f.ws.frames.some(x=>x.type==='sessionLoaded'&&x.id===B),'replacement replay');f.send({type:'send',text:'Confirmed inventory'});await until(()=>f.effects().length===1,'confirmed input');assert.equal(f.effects()[0].id,B);
});

test('failed history does not attach a live target or admit queued input',async t=>{
  const f=fixture(t),watcher=f.socket(),active=f.channel.getClientState(watcher);active.sessionId=A;active.cliDone=false;active.runtime={active:true,dispose(){}};
  f.send({type:'resumeSession',id:A});await until(()=>f.requests().length===1,'live history pending');f.send({type:'send',text:'Pending inventory'});
  f.requests()[0].reject(Error('Synthetic history unavailable'));await pause(100);
  assert.equal(f.channel.getClientState(f.ws).sessionId,OLD);assert.equal(f.effects().length,0);
});
