const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{EventEmitter}=require('node:events');
const out=process.env.ARGUS_TEST_OUT;
const {AgentGraph}=require(path.join(out,'backend/agentGraph'));
const {getOrCreateChannel,destroyChannel}=require(path.join(out,'backend/channel'));
const {authorizeAgent,handleAgentCommand}=require(path.join(out,'backend/agentCommands'));

test('direct worker authority does not travel across a grandparent edge',t=>{
  const dir=fs.mkdtempSync(path.join(process.env.TEMP,'super-admission-')),channel=getOrCreateChannel(dir),graph=new AgentGraph(path.join(dir,'graph.sqlite'));
  const sockets=[],states=['super','task','worker','foreign','wrong-role'].map(id=>{const ws=new EventEmitter();ws.readyState=1;ws.send=()=>{};sockets.push(ws);channel.addClient(ws,true,undefined,id);const s=channel.getClientState(ws);s.sessionId=id;s.selection.providerId='claude';return s;});
  t.after(()=>{for(const ws of sockets)channel.removeClient(ws);destroyChannel(dir);fs.rmSync(dir,{recursive:true,force:true});});
  const [root,task,worker,foreign,wrongRole]=states, make=(state,role,company='inventory')=>({id:state.sessionId,providerId:'claude',workspace:dir,role,company,goal:'stock',title:role,createdAt:1,updatedAt:1});
  graph.putNodes([make(root,'orchestrator'),make(task,'orchestrator'),make(worker,'work'),make(foreign,'work','other'),make(wrongRole,'work')]);
  graph.registerSuper('inventory',root.sessionId,'claude',dir);graph.link(root.sessionId,task.sessionId,'delegates');graph.link(task.sessionId,worker.sessionId,'delegates');
  assert.doesNotThrow(()=>authorizeAgent(graph,task.agentToken,worker,worker.sessionId));
  assert.doesNotThrow(()=>authorizeAgent(graph,root.agentToken,task,task.sessionId));
  assert.throws(()=>authorizeAgent(graph,root.agentToken,worker,worker.sessionId),/agent_forbidden/);
  assert.throws(()=>authorizeAgent(graph,root.agentToken,foreign,foreign.sessionId),/agent_forbidden/);
  assert.throws(()=>authorizeAgent(graph,wrongRole.agentToken,worker,worker.sessionId),/agent_forbidden/);
  // A trusted graph writer can create links that the current control guard treats as grants.
  graph.link(root.sessionId,foreign.sessionId,'delegates');graph.link(wrongRole.sessionId,worker.sessionId,'delegates');
  assert.doesNotThrow(()=>authorizeAgent(graph,root.agentToken,foreign,foreign.sessionId));
  assert.doesNotThrow(()=>authorizeAgent(graph,wrongRole.agentToken,worker,worker.sessionId));
});

test('fresh task orchestration requires the scope credential and registration while ordinary worker admission is unchanged',async t=>{
  const dir=fs.mkdtempSync(path.join(process.env.TEMP,'super-reservation-')),channel=getOrCreateChannel(dir),graph=new AgentGraph(path.join(dir,'graph.sqlite')),callerSocket=new EventEmitter();callerSocket.readyState=1;callerSocket.send=()=>{};channel.addClient(callerSocket,true,undefined,'caller');const caller=channel.getClientState(callerSocket);caller.sessionId='foreign-caller';caller.selection.providerId='claude';
  t.after(()=>{channel.removeClient(callerSocket);destroyChannel(dir);fs.rmSync(dir,{recursive:true,force:true});});
  graph.putNodes([{id:caller.sessionId,providerId:'claude',workspace:dir,role:'work',company:'other',goal:'other',title:'caller',createdAt:1,updatedAt:1}]);
  graph.updateScope('inventory','stock',{version:1,goal:{title:'Stock',status:'active',profile:'normal',profileRevision:1,createdAt:1,updatedAt:1},reviewCycles:[],workers:{}},0);
  const ws=new EventEmitter();ws.readyState=1;const frames=[];ws.send=value=>frames.push(JSON.parse(value));let moves=0;const syntheticChannel={getClientState:()=>caller,moveToNewSession:()=>{moves++;throw Error('synthetic_new_entry_boundary');}};
  const worker=role=>({role,providerId:'claude',workspace:dir,title:'Child',profile:'normal',model:'',effort:'',sessionId:null});
  const send=(role,scopeToken)=>handleAgentCommand(ws,syntheticChannel,{type:'reserveAgentTurn',requestId:'request',company:'inventory',goal:'stock',key:'work',fresh:true,worker:worker(role),agentToken:caller.agentToken,scopeToken},graph,()=>{});
  await send('orchestrator');assert.equal(moves,0);assert.equal(frames.at(-1).error.code,'graph_task_scope_credential_required');
  await send('orchestrator',caller.agentScopeToken);assert.equal(moves,0);assert.equal(frames.at(-1).error.code,'graph_task_super_required');
  await send('work');assert.equal(moves,1);assert.equal(frames.at(-1).error.code,'synthetic_new_entry_boundary');
  assert.equal(graph.readScope('inventory','stock').data.workers.work,undefined);
});
