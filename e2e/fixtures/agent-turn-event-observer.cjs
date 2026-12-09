const path=require('node:path');
const out=process.env.ARGUS_TEST_OUT;
require(path.join(out,'backend/providers/registry'));
const {createSessionState}=require(path.join(out,'backend/sessionState'));
const {SessionJournal}=require(path.join(out,'backend/sessionJournal'));
const events=[];const state=createSessionState('D:/synthetic');state.sessionId=process.argv[2]==='codex'?'codex:synthetic-thread':'claude:synthetic-session';state.broadcast=value=>events.push(JSON.parse(value));state.sendLog=()=>{};state.resetStaleTimer=()=>{};state.watchdog={state:{active:true,retrying:false}};
if(process.argv[2]==='codex'){
 const {CodexSession}=require(path.join(out,'backend/providers/codex'));const rpc={dispose(){}};const runtime=new CodexSession(state,rpc);runtime.threadId='synthetic-thread';
 for(const turnId of ['turn-one','turn-two']){runtime.busy=true;runtime.turnId=turnId;const event={threadId:'synthetic-thread',turn:{id:turnId,status:'completed'}};rpc.onMessage('turn/completed',event);rpc.onMessage('turn/completed',event);}
 runtime.dispose();
}else{
 const {handleCliEvent}=require(path.join(out,'backend/cliHandler'));
 for(const uuid of ['result-one','result-two']){state.cliDone=false;const event={type:'result',subtype:'success',uuid,session_id:'synthetic-session'};handleCliEvent(state,event);handleCliEvent(state,event);}
}
const done=events.filter(event=>event.type==='done');const journal=new SessionJournal(),owner={};journal.observe(owner,state.sessionId,{type:'thinking_start'});journal.observe(owner,state.sessionId,done[0]);const journalId=journal.read(state.sessionId).events.find(event=>event.kind==='end').turnId;
process.stdout.write(JSON.stringify({done,journalId}));
