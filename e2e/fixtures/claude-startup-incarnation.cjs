const path=require('node:path'),cp=require('node:child_process');
const exec=cp.execFileSync;
cp.execFileSync=(binary,args,options)=>binary==='where'?process.env.FIXTURE_CMD+'\r\n':exec(binary,args,options);
require('node:os').homedir=()=>process.env.FIXTURE_HOME;
const out=process.env.FIXTURE_OUT;
const {AgentGraph}=require(path.join(out,'backend/agentGraph'));
const {SuperRuntimeOwnership}=require(path.join(out,'backend/superRuntimeOwnership'));
const {createSessionState}=require(path.join(out,'backend/sessionState'));
const registry=require(path.join(out,'backend/providers/registry'));
const graph=new AgentGraph(process.env.ARGUS_GRAPH_DB),node=graph.superTargets().get('inventory');
const authority=new SuperRuntimeOwnership(graph,()=>true);registry.installRuntimeOwnership(authority);
const state=createSessionState(process.env.FIXTURE_HOME);state.sessionId=node.id;state.selection.providerId='claude';state.cliDone=true;
state.sendLog=()=>{};state.broadcast=()=>{};state.resetStaleTimer=()=>{};state.watchdog={state:{}};
process.on('message',async msg=>{try{
  if(msg.reserve){registry.runtime(state);process.send({owner:authority.binding(node).owner});}
  if(msg.start){const runtime=registry.runtime(state);await runtime.send({text:'Inspect inventory'});process.send({owner:authority.binding(node).owner});}
}catch(e){process.send({error:String(e.stack||e)});}});
