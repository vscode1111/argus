const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {fork,spawnSync}=require('node:child_process'),{once}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises'),{DatabaseSync}=require('node:sqlite');

test('observer death during the spawn transaction can roll a started launch back to pending',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const repo=path.resolve(__dirname,'..'),parent=path.join(repo,'tmp');fs.mkdirSync(parent,{recursive:true});
  const dir=fs.mkdtempSync(path.join(parent,'pending-ambiguity-')),out=path.join(dir,'out'),helper=path.join(dir,'supervisor.exe');
  let backend,observer,helperPid,providerPid,safe=true;
  const alive=pid=>{try{process.kill(pid,0);return true;}catch(e){if(e.code==='ESRCH')return false;throw e;}};
  const wait=async(fn,label)=>{const end=Date.now()+10000;while(!fn()){assert.ok(Date.now()<end,label);await pause(25);}};
  t.after(async()=>{
    for(const pid of [observer,helperPid,providerPid,backend?.pid])if(pid&&alive(pid)){try{process.kill(pid);}catch(e){if(e.code!=='ESRCH')throw e;}}
    try{await wait(()=>[observer,helperPid,providerPid,backend?.pid].filter(Boolean).every(pid=>!alive(pid)),'synthetic process cleanup');}catch(e){safe=false;throw e;}
    if(safe)fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  });
  for(const [cmd,args] of [[process.execPath,[path.join(repo,'node_modules/typescript/bin/tsc'),'--outDir',out]],['gcc',['-O2','-municode',path.join(repo,'src/backend/native/argus-supervisor.c'),'-o',helper]]]){
    const r=spawnSync(cmd,args,{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr||r.stdout);
  }
  const modulePath=path.join(out,'backend/supervisorDurableEvidence.js');
  const api=require(modulePath),file=path.join(dir,'state.sqlite');
  const db=new DatabaseSync(file);db.exec("CREATE TABLE graph_super_registration(company TEXT,sessionId TEXT); INSERT INTO graph_super_registration VALUES ('inventory','session-1'); CREATE TABLE super_session_ownership(sessionId TEXT PRIMARY KEY,generation TEXT,owner TEXT,active INTEGER)");db.close();
  const owner=api.acquireInventoriedOwner(file,'inventory','session-1','backend'),reservation=api.reserveDurableLaunch(file,owner,'pending-launch');
  const marker=path.join(dir,'provider.pid'),helperMarker=path.join(dir,'helper.pid');
  backend=fork(path.join(repo,'e2e/fixtures/durable-owner-backend.cjs'),[],{windowsHide:true,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,ROLLBACK_MODULE:modulePath,ROLLBACK_HELPER_PID:helperMarker,ROLLBACK_PROVIDER_PID:marker}});
  backend.stderr.resume();
  const ticks=spawnSync('powershell.exe',['-NoProfile','-Command',`([Diagnostics.Process]::GetProcessById(${backend.pid})).StartTime.ToFileTimeUtc()`],{encoding:'utf8',windowsHide:true});assert.equal(ticks.status,0,ticks.stderr);
  const ready=once(backend,'message');backend.send({observer:path.join(repo,'e2e/fixtures/observer-spawn-rollback.cjs'),config:{...reservation.launch,token:reservation.token,database:file,helper,command:process.execPath,args:['-e','require("node:fs").writeFileSync(process.env.ROLLBACK_PROVIDER_PID,String(process.pid));setInterval(()=>{},1000)'],parentIdentity:`${backend.pid}:${ticks.stdout.trim()}`}});
  observer=(await ready)[0].observer;
  await wait(()=>fs.existsSync(marker)&&fs.existsSync(helperMarker),'native provider did not enter while observer held transaction');
  helperPid=Number(fs.readFileSync(helperMarker,'utf8'));providerPid=Number(fs.readFileSync(marker,'utf8'));
  assert.equal(alive(providerPid),true);process.kill(observer);
  await wait(()=>!alive(observer),'observer did not exit');
  const snapshot=new DatabaseSync(file);const row=snapshot.prepare('SELECT state,evidence FROM supervisor_durable_launch WHERE launchId=?').get('pending-launch');snapshot.close();
  console.log(JSON.stringify({state:row.state,backendAlive:alive(backend.pid),helperAlive:alive(helperPid),providerAlive:alive(providerPid)}));
  assert.equal(row.state,'pending');assert.equal(row.evidence,null);
  const phaseDb=new DatabaseSync(file);const phase=phaseDb.prepare('SELECT phase FROM supervisor_launch_v2 WHERE launchId=?').get('pending-launch');
  assert.equal(phase.phase,'intent','intent must survive rollback after native spawn');
  if(process.env.ARGUS_PENDING_NEGATIVE==='1')phaseDb.prepare("UPDATE supervisor_launch_v2 SET phase='reserved' WHERE launchId=?").run('pending-launch');
  phaseDb.close();
  assert.equal(api.sealDurableInventory(file,owner),true);assert.equal(api.releaseInventoriedOwner(file,owner),false,'ambiguous pending row must remain held');
  console.log(JSON.stringify({observerDiedBeforeCommit:true,storedState:row.state,nativeWriterStarted:true,nativeWriterAliveAfterRollback:alive(providerPid),sealed:true,released:false}));
});
