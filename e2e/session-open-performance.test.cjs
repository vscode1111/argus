const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawnSync}=require('node:child_process'),{performance}=require('node:perf_hooks');

test('measure disposable provider opening phases serially',{skip:process.platform!=='win32',timeout:60000},async t=>{
  const repo=path.resolve(__dirname,'..'),root=path.join(repo,'tmp');fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'history-perf-')),out=path.join(dir,'out'),launcher=path.join(dir,'provider.exe'),children=new Set();
  t.after(async()=>{const deadline=Date.now()+10000;for(const proc of children)while(proc.exitCode===null&&proc.signalCode===null){assert.ok(Date.now()<deadline,'synthetic provider did not exit');await new Promise(r=>setTimeout(r,25));}fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  for(const [cmd,args] of [[process.execPath,[path.join(repo,'node_modules/typescript/bin/tsc'),'--outDir',out]],['gcc',['-O2','-municode',path.join(repo,'e2e/fixtures/claude-supervisor-launcher.c'),'-o',launcher]]]){const r=spawnSync(cmd,args,{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr||r.stdout);}
  const keys=['ARGUS_CONFIG','ARGUS_CODEX_BIN','ARGUS_CODEX_SUPERVISOR','ARGUS_USAGE_POLL','ARGUS_MODEL_REFRESH','CLAUDE_FIXTURE_NODE','CLAUDE_FIXTURE_SCRIPT','CODEX_HOME'];const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));const homedir=os.homedir;os.homedir=()=>dir;
  Object.assign(process.env,{ARGUS_CONFIG:path.join(dir,'settings.json'),ARGUS_CODEX_BIN:launcher,ARGUS_USAGE_POLL:'0',ARGUS_MODEL_REFRESH:'0',CLAUDE_FIXTURE_NODE:process.execPath,CLAUDE_FIXTURE_SCRIPT:path.join(repo,'e2e/fixtures/history-performance-provider.cjs'),CODEX_HOME:path.join(dir,'provider')});delete process.env.ARGUS_CODEX_SUPERVISOR;fs.writeFileSync(process.env.ARGUS_CONFIG,'{}');
  t.after(()=>{os.homedir=homedir;for(const k of keys)if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];});
  const {AppServerRpc}=require(path.join(out,'backend/providers/rpc')),{saveSession,defaultSelection}=require(path.join(out,'backend/providers/store'));
  const {loadSessionHistory}=require(path.join(out,'backend/sessionHistory')),{sendInitialPage}=require(path.join(out,'backend/sessionPages'));
  const originalStart=AppServerRpc.prototype.start,originalRequest=AppServerRpc.prototype.request;let phases;
  AppServerRpc.prototype.start=async function(...args){const begin=performance.now();try{return await originalStart.apply(this,args);}finally{if(this.proc)children.add(this.proc);phases.start+=performance.now()-begin;}};
  AppServerRpc.prototype.request=async function(...args){const begin=performance.now();try{return await originalRequest.apply(this,args);}finally{if(args[0]!=='initialize'){phases.rpc+=performance.now()-begin;phases.calls++;}}};
  t.after(()=>{AppServerRpc.prototype.start=originalStart;AppServerRpc.prototype.request=originalRequest;});
  for(const kind of ['inactive','tool-heavy','active']){
    const id='codex:'+kind;saveSession({id,cwd:dir,title:'Inventory',updatedAt:1,selection:defaultSelection('codex')});
    for(let run=1;run<=3;run++){
      phases={start:0,rpc:0,calls:0};const begin=performance.now(),history=await loadSessionHistory(id,dir),loaded=performance.now();let frame='';
      sendInitialPage({send:value=>{frame=value;}},id,history.messages,history.source);const sent=performance.now(),body=JSON.parse(frame);
      console.log(JSON.stringify({kind,run,readerStartupMs:Math.round(phases.start),historyRpcMs:Math.round(phases.rpc),historyCalls:phases.calls,normalizationAndOtherMs:Math.round(loaded-begin-phases.start-phases.rpc),pageAndSerializeMs:Math.round(sent-loaded),messages:body.messages.length,bytes:Buffer.byteLength(frame)}));
      assert.ok(body.messages.length>0);
    }
  }
  const {getOrCreateChannel,destroyChannel}=require(path.join(out,'backend/channel')),{handleResumeSession}=require(path.join(out,'backend/session'));
  for(const kind of ['inactive','tool-heavy','active']){
    const id='codex:'+kind,channel=getOrCreateChannel(dir);let firstAt,firstBytes=0,firstMessages=0;
    const ws={readyState:1,send(raw){const frame=JSON.parse(raw);if(frame.type==='sessionLoaded'&&firstAt===undefined){firstAt=performance.now();firstBytes=Buffer.byteLength(raw);firstMessages=frame.messages.length;}}};
    try{
      if(kind==='active'){
        const streamer={readyState:1,send(){}};channel.addClient(streamer,true);const live=channel.getClientState(streamer);live.sessionId=id;live.runtime={active:true,activeTurnId:'turn'};live.sendLog=()=>{};
        live.broadcast(JSON.stringify({type:'message',message:{id:'live-input',role:'user',content:'Inspect inventory'}}));live.broadcast(JSON.stringify({type:'thinking_start'}));live.broadcast(JSON.stringify({type:'text_chunk',text:'Live progress'}));
      }
      channel.addClient(ws,true);const state=channel.getClientState(ws);state.sendLog=()=>{};
      phases={start:0,rpc:0,calls:0};const started=performance.now();await handleResumeSession(state,ws,channel,id);const done=performance.now();
      assert.ok(firstAt!==undefined,'initial replay frame required');
      console.log(JSON.stringify({kind,case:'actual-resume',admissionToFrameMs:Math.round(firstAt-started),readerStartupMs:Math.round(phases.start),historyRpcMs:Math.round(phases.rpc),historyCalls:phases.calls,mergeAndOtherMs:Math.round(done-started-phases.start-phases.rpc),messages:firstMessages,bytes:firstBytes}));
    }finally{destroyChannel(dir);}
  }
});
