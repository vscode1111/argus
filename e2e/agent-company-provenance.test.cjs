const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{EventEmitter}=require('node:events'),{Readable}=require('node:stream');
const scratch=fs.mkdtempSync(path.join(process.env.TEMP,'company-provenance-store-'));process.env.ARGUS_GRAPH_DB=path.join(scratch,'graph.sqlite');after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
const out=process.env.ARGUS_TEST_OUT;
const {AgentGraph}=require(path.join(out,'backend/agentGraph')),{getOrCreateChannel,destroyChannel}=require(path.join(out,'backend/channel'));
const {handleAgentCommand}=require(path.join(out,'backend/agentCommands')),{findScopeCaller}=require(path.join(out,'backend/agentIdentity')),{createSuperNotify}=require(path.join(out,'backend/superNotify'));

test('scope bearer identifies current local session, while registration follows graph company and can be replaced',async t=>{
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'company-provenance-')),channel=getOrCreateChannel(dir),graph=new AgentGraph(path.join(dir,'graph.sqlite')),sockets=[];
 t.after(()=>{for(const socket of sockets)channel.removeClient(socket);destroyChannel(dir);fs.rmSync(dir,{recursive:true,force:true});});
 const state=id=>{const socket=new EventEmitter();socket.readyState=1;socket.send=()=>{};sockets.push(socket);channel.addClient(socket,true,undefined,id);const value=channel.getClientState(socket);value.sessionId=id;value.selection.providerId='claude';return value;};
 const first=state('first'),second=state('second');const node=s=>({id:s.sessionId,role:'orchestrator',company:'inventory',goal:'stock',providerId:'claude',workspace:dir,title:'',createdAt:1,updatedAt:1});graph.putNodes([node(first),node(second)]);
 const reply=[];const ws=new EventEmitter();ws.readyState=1;ws.send=raw=>reply.push(JSON.parse(raw));
 const register=(session,company,token=session.agentScopeToken)=>handleAgentCommand(ws,channel,{type:'registerAgentSuper',requestId:'request',company,agentToken:token},graph,()=>{});
 assert.equal(findScopeCaller(first.agentScopeToken),first);await register(first,'other');assert.equal(reply.at(-1).ok,false);assert.equal(graph.superTargets().size,0);
 await register(first,'inventory');assert.equal(reply.at(-1).ok,true);assert.equal(graph.superTargets().get('inventory').id,'first');
 await register(second,'inventory');assert.equal(reply.at(-1).ok,true);assert.equal(graph.superTargets().get('inventory').id,'second');assert.equal(findScopeCaller(first.agentScopeToken),first);
 const prior=second.agentScopeToken;second.sessionId='replacement';assert.equal(findScopeCaller(prior),undefined);assert.equal(findScopeCaller(second.agentScopeToken),second);assert.equal(graph.superTargets().get('inventory').id,'second');
});
test('nonce-authenticated notification intake treats company as request routing data',async()=>{
 const batches=[],handler=createSuperNotify('fixture-nonce',()=>({acceptSuper(batch){batches.push(batch);return {receipt:{queued:true}};}}));
 async function send(company,nonce){const body=JSON.stringify({company,batchId:'batch',items:[{id:'event',source:'local',kind:'mention',summary:'Synthetic event',created:'2026-01-01T00:00:00Z'}]});const req=Readable.from([Buffer.from(body)]);req.socket={remoteAddress:'127.0.0.1'};req.method='POST';req.headers={host:'127.0.0.1','x-argus-nonce':nonce};let status;const res={destroyed:false,writeHead(value){status=value;},end(){}};await handler(req,res);return status;}
 assert.equal(await send('inventory','invalid'),401);assert.equal(batches.length,0);
 assert.equal(await send('inventory','fixture-nonce'),202);assert.equal(await send('other','fixture-nonce'),202);assert.deepEqual(batches.map(batch=>batch.company),['inventory','other']);
});
test('scope endpoint verifies graph membership for the token but does not attest external company enrollment',t=>{
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'scope-provenance-')),channel=getOrCreateChannel(dir),socket=new EventEmitter();socket.readyState=1;socket.send=()=>{};channel.addClient(socket,true,undefined,'scope');const worker=channel.getClientState(socket);worker.sessionId='worker';worker.selection.providerId='claude';
 const {agentGraphService}=require(path.join(out,'backend/agentGraphRequests')),{serveAgentScope}=require(path.join(out,'backend/agentIdentity')),service=agentGraphService(),graph=service.store;
 t.after(()=>{channel.removeClient(socket);destroyChannel(dir);service.dispose();fs.rmSync(dir,{recursive:true,force:true});});
 const binding={role:'work',providerId:'claude',workspace:dir,title:'',profile:'normal',model:'',effort:'',sessionId:null},doc={version:1,goal:{title:'Stock',status:'active',profile:'normal',profileRevision:1,createdAt:1,updatedAt:1},reviewCycles:[],workers:{work:binding}};
 const scope=graph.updateScope('claimed-company','stock',doc,0),node=(id,role)=>({id,role,company:'claimed-company',goal:'stock',providerId:'claude',workspace:dir,title:'',createdAt:1,updatedAt:1});graph.bindWorker('claimed-company','stock','work',node('parent','orchestrator'),node('worker','work'),scope.revision);
 const lookup=token=>{let status,body;const req={method:'GET',url:'/agent/scope',headers:{host:'127.0.0.1',authorization:`Bearer ${token}`},socket:{remoteAddress:'127.0.0.1'}},res={writeHead(code){status=code;},end(value){body=JSON.parse(value);},setHeader(){}};serveAgentScope(req,res);return {status,body};};
 const token=worker.agentScopeToken,result=lookup(token);assert.equal(result.status,200);assert.equal(result.body.status,'verified');assert.equal(result.body.company,'claimed-company');assert.equal(result.body.sessionId,'worker');
 worker.sessionId='replacement';assert.equal(lookup(token).status,401);assert.equal(lookup(worker.agentScopeToken).body.status,'unknown');
});
