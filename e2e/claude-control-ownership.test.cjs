// Review-only actual adapter/parser checks with synthetic child streams, not native lifetime proof.
const {test,after}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const {randomUUID}=require('node:crypto'),{EventEmitter}=require('node:events'),{PassThrough,Writable}=require('node:stream');
const out=path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname,'../out'));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'argus-claude-guard-'));
const data=fs.mkdtempSync(path.join(root,'adapter-guard-')),home=path.join(data,'home');fs.mkdirSync(home);
const originalHomedir=os.homedir,originalTmpdir=os.tmpdir;
os.homedir=()=>home;os.tmpdir=()=>data;
for(const key of Object.keys(process.env))if(key.startsWith('ARGUS_'))delete process.env[key];
Object.assign(process.env,{ARGUS_CONFIG:path.join(data,'config.json'),ARGUS_GRAPH_DB:path.join(data,'graph.sqlite'),ARGUS_STATS_DB:path.join(data,'stats.sqlite'),ARGUS_ACCESS_LOG_DB:path.join(data,'access.sqlite'),ARGUS_AUTH_FILE:path.join(data,'auth.json'),ARGUS_USAGE_POLL:'0',ARGUS_MODEL_REFRESH:'0',ARGUS_CLAUDE_SUPERVISOR:process.execPath,CODEX_HOME:path.join(home,'provider')});
fs.writeFileSync(process.env.ARGUS_CONFIG,'{}');const cmd=path.join(data,'inventory fixture.cmd');fs.writeFileSync(cmd,'@exit /b 0\r\n');
const originalSpawn=cp.spawn,originalExec=cp.execFileSync,children=[];
cp.execFileSync=(binary,args)=>{
  if(binary==='where')return cmd+'\r\n';
  if(binary==='taskkill')return '';
  if(binary===process.execPath&&args[0]==='--argus-owner-identity-v1')return process.pid+':1234567890\r\n';
  throw Error('Unexpected process execution in synthetic adapter test');
};
cp.spawn=(binary,args,options)=>{
  assert.equal(binary,process.execPath);const observed=/supervisorDurableEvidence\.js$/.test(args[0]);
  const child=new EventEmitter();child.pid=9000000+children.length;child.killed=false;child.frames=[];
  child.stdin=new Writable({write(chunk,_encoding,callback){child.frames.push(JSON.parse(String(chunk)));callback();}});
  child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdio=[child.stdin,child.stdout,child.stderr];
  child.kill=()=>{child.killed=true;child.emit('exit',null);child.emit('close',null);return true;};
  child.request=observed?JSON.parse(args[1]):undefined;child.launchKind=observed?'durable-observer':'unbound-wrapper';children.push(child);return child;
};
const {DatabaseSync}=require('node:sqlite');
const {AgentGraph}=require(path.join(out,'backend/agentGraph'));
const {SuperRuntimeOwnership}=require(path.join(out,'backend/superRuntimeOwnership'));
const {createSessionState}=require(path.join(out,'backend/sessionState'));
const {createClaudeSession}=require(path.join(out,'backend/providers/claude'));
const {SupervisorEvidence}=require(path.join(out,'backend/supervisorEvidence'));
const {DurableSupervisorEvidence}=require(path.join(out,'backend/durableSupervisorEvidence'));
const {SuperOwnership}=require(path.join(out,'backend/superOwnership'));
const registry=require(path.join(out,'backend/providers/registry'));
const graph=new AgentGraph(process.env.ARGUS_GRAPH_DB),authority=new SuperRuntimeOwnership(graph,()=>true);
registry.installRuntimeOwnership(authority);
after(()=>{cp.spawn=originalSpawn;cp.execFileSync=originalExec;os.homedir=originalHomedir;os.tmpdir=originalTmpdir;fs.rmSync(root,{recursive:true,force:true});});
function fixture(){
  const id='claude:'+randomUUID(),node={id,company:'inventory-'+children.length+'-'+randomUUID().slice(0,8),providerId:'claude',role:'coordinator',workspace:data,title:'Inventory',goal:'stock',createdAt:1,updatedAt:1};
  graph.putNodes([node]);graph.registerSuper(node.company,id,'claude',data);
  const state=createSessionState(data),events=[];state.sessionId=id;state.selection.providerId='claude';state.cliDone=true;state.sendLog=()=>{};state.broadcast=raw=>events.push(JSON.parse(raw));state.resetStaleTimer=()=>{};state.watchdog={state:{}};
  const runtime=registry.runtime(state),binding=authority.binding(node);return{node,state,events,runtime,binding};
}
function sql(statement,...args){const db=new DatabaseSync(graph.file);try{db.prepare(statement).run(...args);}finally{db.close();}}
function emit(child,event){child.stdout.write(JSON.stringify(event)+'\n');}
const input={questions:[{question:'Inventory section',header:'Section',options:[{label:'Stock'},{label:'Orders'}]}]};
function question(f,id='question-one'){
  emit(f.state.currentProc,{type:'assistant',message:{content:[{type:'tool_use',id,name:'AskUserQuestion',input}]}});
  assert.ok(f.state.pendingAskTools.has(id));return id;
}
function control(f,id){emit(f.state.currentProc,{type:'control_request',request_id:'request-'+id,request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',tool_use_id:id,input}});}

test('owned reusable process and ordinary question reply retain exact binding',{timeout:10000},async()=>{
  const f=fixture();await f.runtime.send({text:'Inspect inventory'});const child=f.state.currentProc;
  emit(child,{type:'result',subtype:'success',result:'Ready'});await f.runtime.send({text:'Inspect again'});assert.equal(f.state.currentProc,child);assert.equal(children.filter(c=>c.request?.sessionId===f.node.id).length,1);
  const id=question(f);control(f,id);const before=child.frames.length;f.runtime.respond(id,{'Inventory section':'Stock'});
  assert.equal(child.frames.length,before+1);assert.equal(child.frames.at(-1).type,'control_response');assert.equal(child.frames.at(-1).response.response.behavior,'allow');
});

test('stale reuse, injection and current question answers write no native frame',{timeout:10000},async()=>{
  const f=fixture();await f.runtime.send({text:'Inspect inventory'});const child=f.state.currentProc,id=question(f),before=child.frames.length;
  sql('UPDATE super_session_ownership SET generation=? WHERE sessionId=?','stale-generation',f.node.id);
  await assert.rejects(f.runtime.send({text:'Rejected injection'}),/ownership unavailable/);
  f.state.cliDone=true;await assert.rejects(f.runtime.send({text:'Rejected reuse'}),/ownership unavailable/);
  f.state.cliDone=false;assert.throws(()=>f.runtime.respond(id,{'Inventory section':'Stock'}),/ownership unavailable/);
  assert.equal(child.frames.length,before);
});

test('inventoried state rejects memory and foreign-database evidence before spawn',{timeout:10000},async()=>{
  const f=fixture(),before=children.length;
  const foreignFile=path.join(data,'foreign.sqlite'),foreign=new SuperOwnership(foreignFile,()=>true);
  for(const evidence of [new SupervisorEvidence(f.binding.owner),new DurableSupervisorEvidence(foreignFile,f.binding.owner)]){
    const state=createSessionState(data);state.sessionId=f.node.id;state.selection.providerId='claude';state.sendLog=()=>{};state.broadcast=()=>{};state.resetStaleTimer=()=>{};state.watchdog={state:{}};
    const runtime=createClaudeSession(state,{owner:f.binding.owner,store:f.binding.store,evidence});
    await assert.rejects(runtime.send({text:'Refused input'}),/ownership unavailable/);
  }
  assert.equal(children.length,before);assert.equal(foreign.matchesFile(foreignFile),true);
});

test('registry refuses reuse after registration moves to another session',{timeout:10000},async()=>{
  const f=fixture();await f.runtime.send({text:'Inspect inventory'});const replacement='claude:'+randomUUID();
  graph.putNodes([{...f.node,id:replacement}]);graph.registerSuper(f.node.company,replacement,'claude',data);
  assert.throws(()=>registry.runtime(f.state),/not_eligible/);
});

test('cached early question reply is rechecked when its request arrives',{timeout:10000},async()=>{
  const f=fixture();await f.runtime.send({text:'Inspect inventory'});const child=f.state.currentProc,id=question(f);
  f.runtime.respond(id,{'Inventory section':'Stock'});assert.ok(f.state.askReplies.has(id));const before=child.frames.length;
  // This directly changes private test state to exercise the guard. It does not
  // establish that a lawful quiescence-verified takeover leaves an old writer alive.
  sql('UPDATE super_session_ownership SET generation=? WHERE sessionId=?','stale-generation',f.node.id);
  control(f,id);
  console.log(JSON.stringify({case:'cached-early-question',nativeFramesBefore:before,nativeFramesAfter:child.frames.length,lastNativeType:child.frames.at(-1).type,cachedReplyRetained:f.state.askReplies.has(id)}));
  assert.equal(child.frames.length,before,'a cached answer must not be delivered after ownership becomes stale');
  assert.ok(f.state.askReplies.has(id),'the cached answer must remain pending');
  emit(child,{type:'control_request',request_id:'deny',request:{subtype:'can_use_tool',tool_name:'Bash',tool_use_id:'other'}});
  assert.equal(child.frames.length,before,'parser denial must also be fenced');
});

test('registration refuses an existing unowned process instead of adopting it',{timeout:10000},async()=>{
  const id='claude:'+randomUUID(),node={id,company:'unbound-inventory',providerId:'claude',role:'coordinator',workspace:data,title:'Inventory',goal:'stock',createdAt:1,updatedAt:1};
  graph.putNodes([node]);
  const state=createSessionState(data);state.sessionId=id;state.selection.providerId='claude';state.cliDone=true;state.sendLog=()=>{};state.broadcast=()=>{};state.resetStaleTimer=()=>{};state.watchdog={state:{}};
  const unbound=registry.runtime(state);await unbound.send({text:'Inspect inventory'});const child=state.currentProc;
  assert.equal(child.launchKind,'unbound-wrapper');assert.equal(unbound.active,true);
  graph.registerSuper(node.company,id,'claude',data);const before=children.length,frames=child.frames.length;
  assert.throws(()=>registry.runtime(state),/super_session_unprotected_runtime/);
  assert.equal(state.currentProc,child);assert.equal(children.length,before);assert.equal(child.frames.length,frames);
  emit(child,{type:'result',subtype:'success',result:'Ready'});
  assert.throws(()=>registry.runtime(state),/super_session_unprotected_runtime/);
  const db=new DatabaseSync(graph.file);try{assert.equal(db.prepare('SELECT count(*) AS n FROM super_session_ownership WHERE sessionId=?').get(id).n,0);}finally{db.close();}
});


test('cached early answer is delivered once for the same generation',{timeout:10000},async()=>{
  const f=fixture();await f.runtime.send({text:'Inspect inventory'});const child=f.state.currentProc,id=question(f);
  f.runtime.respond(id,{'Inventory section':'Stock'});assert.ok(f.state.askReplies.has(id));const before=child.frames.length;
  control(f,id);await new Promise(setImmediate);assert.equal(child.frames.length,before+1);assert.equal(child.frames.at(-1).type,'control_response');
  assert.equal(child.frames.at(-1).response.response.behavior,'allow');assert.equal(f.state.askReplies.has(id),false);
});
test('unbound process preserves deferred answer behavior',{timeout:10000},async()=>{
  const state=createSessionState(data);state.sessionId='claude:'+randomUUID();state.selection.providerId='claude';state.cliDone=true;
  state.sendLog=()=>{};state.broadcast=()=>{};state.resetStaleTimer=()=>{};state.watchdog={state:{}};
  const f={state,runtime:registry.runtime(state)};await f.runtime.send({text:'Inspect inventory'});
  const child=state.currentProc,id=question(f);f.runtime.respond(id,{'Inventory section':'Stock'});
  const before=child.frames.length;control(f,id);await new Promise(setImmediate);assert.equal(child.frames.length,before+1);
  assert.equal(child.frames.at(-1).response.response.behavior,'allow');assert.equal(state.askReplies.has(id),false);
});

test('a delayed stdin failure retains the cached reply without a blind retry',{timeout:10000},async()=>{
  const f=fixture();await f.runtime.send({text:'Inspect inventory'});const child=f.state.currentProc,id=question(f);
  f.runtime.respond(id,{'Inventory section':'Stock'});
  let writes=0;const failed=new Writable({write(_chunk,_encoding,callback){writes++;setImmediate(()=>callback(Error('Synthetic pipe failure')));}});
  const errored=new Promise(resolve=>failed.once('error',resolve));failed.on('error',()=>{});child.stdin=failed;
  control(f,id);control(f,id);await errored;await new Promise(setImmediate);
  assert.equal(writes,1);assert.ok(f.state.askReplies.has(id));
});

test('a replacement during one stdout chunk never receives its predecessor response',{timeout:10000},async()=>{
  const f=fixture();await f.runtime.send({text:'Inspect inventory'});const old=f.state.currentProc;
  const broadcast=f.state.broadcast;let replacement;
  f.state.broadcast=raw=>{broadcast(raw);if(!replacement&&JSON.parse(raw).type==='done'){
    f.state.selection.model='inventory-reentrant';
    require(path.join(out,'backend/providers/claudeExecution')).handleSend(f.state,{text:'Replacement input',_silent:true},undefined,f.binding);
    replacement=f.state.currentProc;
  }};
  const result={type:'result',subtype:'success',result:'Ready'},request={type:'control_request',request_id:'old-request',request:{subtype:'can_use_tool',tool_name:'Bash',tool_use_id:'old-tool'}};
  old.stdout.write(JSON.stringify(result)+'\n'+JSON.stringify(request)+'\n');
  assert.ok(replacement);assert.notEqual(replacement,old);assert.deepEqual(replacement.frames.map(frame=>frame.type),['user']);
});
