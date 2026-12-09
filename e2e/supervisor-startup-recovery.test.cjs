const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { spawnSync, fork } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

test('startup recovery requires exact dead incarnation and complete admitted inventory', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'startup-recovery-'));
  const children=[];
  t.after(async () => { for(const child of children) if(child.exitCode===null && child.signalCode===null) { const exited=once(child,'exit');child.kill();await exited; } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const out = path.join(dir, 'out'), helper = path.join(dir, 'supervisor.exe');
  for (const [cmd,args] of [[process.execPath,[path.join(repo,'node_modules/typescript/bin/tsc'),'--outDir',out]],['gcc',['-O2','-municode',path.join(repo,'src/backend/native/argus-supervisor.c'),'-o',helper]]]) {
    const result=spawnSync(cmd,args,{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(result.status,0,result.stderr||result.stdout);
  }
  const modulePath=path.join(out,'backend/supervisorDurableEvidence.js');
  if (process.env.ARGUS_STARTUP_NEGATIVE === 'zero' || process.env.ARGUS_STARTUP_NEGATIVE === 'complete') {
    const original=fs.readFileSync(modulePath,'utf8'),op=process.env.ARGUS_STARTUP_NEGATIVE==='zero'?'> 0':'= 0';
    const changed=original.replace('AND EXISTS (SELECT 1 FROM supervisor_backend_incarnation b',`AND (SELECT COUNT(*) FROM supervisor_durable_launch l WHERE l.sessionId=supervisor_durable_inventory.sessionId AND l.generation=supervisor_durable_inventory.generation) ${op} AND EXISTS (SELECT 1 FROM supervisor_backend_incarnation b`);
    assert.notEqual(changed,original);fs.writeFileSync(modulePath,changed);
  }
  const api=require(modulePath);
  const setup=async name=>{
    const file=path.join(dir,name+'.sqlite'),db=new DatabaseSync(file);
    db.exec("CREATE TABLE graph_super_registration(company TEXT,sessionId TEXT); INSERT INTO graph_super_registration VALUES ('inventory','session-1'); CREATE TABLE super_session_ownership(sessionId TEXT PRIMARY KEY,generation TEXT,owner TEXT,active INTEGER)");db.close();
    const child=fork(path.join(repo,'e2e/fixtures/inventory-owner-incarnation.cjs'),[],{stdio:['ignore','ignore','pipe','ipc'],windowsHide:true,env:{...process.env,INVENTORY_MODULE:modulePath,INVENTORY_HELPER:helper,INVENTORY_DB:file}});
    children.push(child);
    const [value]=await once(child,'message');assert.ok(value.owner);return {file,child,...value};
  };
  const stop=async f=>{const exited=once(f.child,'exit');f.child.kill();await exited;};
  const zero=await setup('zero');
  assert.equal(api.recoverDeadInventoriedOwner(zero.file,zero.owner,helper),false,'live owner must remain held');
  await stop(zero);
  assert.equal(api.recoverDeadInventoriedOwner(zero.file,zero.owner,helper),true,'dead owner with no launches is recoverable');
  const successor=api.acquireInventoriedOwner(zero.file,'inventory','session-1','successor');assert.ok(successor);
  assert.equal(api.recoverDeadInventoriedOwner(zero.file,zero.owner,helper),false,'stale generation cannot release successor');
  const complete=await setup('complete');
  for(const id of ['one','two'])api.reserveDurableLaunch(complete.file,complete.owner,id);
  const db=new DatabaseSync(complete.file);db.prepare("UPDATE supervisor_durable_launch SET state='complete',evidence=?").run(Buffer.from('ARGUS_JOB_EMPTY_V1\n'));db.close();
  await stop(complete);assert.equal(api.recoverDeadInventoriedOwner(complete.file,complete.owner,helper),true);
  const pending=await setup('pending');api.reserveDurableLaunch(pending.file,pending.owner,'pending');await stop(pending);
  assert.equal(api.recoverDeadInventoriedOwner(pending.file,pending.owner,helper),false,'pending observer remains held');
  const legacy=await setup('legacy');const legacyDb=new DatabaseSync(legacy.file);legacyDb.exec('DELETE FROM supervisor_backend_incarnation');legacyDb.close();await stop(legacy);
  assert.equal(api.recoverDeadInventoriedOwner(legacy.file,legacy.owner,helper),false,'old row without incarnation remains held');
  const bad=await setup('bad-evidence');api.reserveDurableLaunch(bad.file,bad.owner,'bad');
  const badDb=new DatabaseSync(bad.file);badDb.prepare("UPDATE supervisor_durable_launch SET state='complete',evidence=?").run(Buffer.from('wrong'));badDb.close();await stop(bad);
  assert.equal(api.recoverDeadInventoriedOwner(bad.file,bad.owner,helper),false,'malformed proof stays held');
  assert.equal(api.recoverDeadInventoriedOwner(bad.file,bad.owner,path.join(dir,'missing.exe')),false,'missing helper cannot prove death');
  const malformed=await setup('malformed');const malformedDb=new DatabaseSync(malformed.file);malformedDb.prepare('UPDATE supervisor_backend_incarnation SET identity=?').run('unknown');malformedDb.close();await stop(malformed);
  assert.equal(api.recoverDeadInventoriedOwner(malformed.file,malformed.owner,helper),false,'malformed identity stays held');
  const inaccessible=await setup('inaccessible');const inaccessibleDb=new DatabaseSync(inaccessible.file);inaccessibleDb.prepare('UPDATE supervisor_backend_incarnation SET identity=?').run('4:1');inaccessibleDb.close();await stop(inaccessible);
  assert.equal(api.recoverDeadInventoriedOwner(inaccessible.file,inaccessible.owner,helper),false,'unverifiable process stays held');
  const observing=await setup('observing');api.reserveDurableLaunch(observing.file,observing.owner,'observing');
  const observingDb=new DatabaseSync(observing.file);observingDb.exec("UPDATE supervisor_launch_v2 SET phase='intent'; UPDATE supervisor_durable_launch SET state='observing'");observingDb.close();await stop(observing);
  assert.equal(api.recoverDeadInventoriedOwner(observing.file,observing.owner,helper),false,'observing launch stays held');

  await t.test('real Claude adapter recovers zero and completed launches from a fresh backend',async()=>{
    const {AgentGraph}=require(path.join(out,'backend/agentGraph'));
    const script=path.join(dir,'provider.cjs'),cmd=path.join(dir,'provider.cmd');
    fs.writeFileSync(script,`require('node:readline').createInterface({input:process.stdin}).on('line',()=>{process.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'Complete'})+'\\n');setTimeout(()=>process.exit(0),100);});`);
    fs.writeFileSync(cmd,`@"${process.execPath}" "${script}" %*\r\n`);
    for(const mode of ['zero','complete']){
      const home=path.join(dir,'claude-'+mode);fs.mkdirSync(home);const file=path.join(home,'graph.sqlite'),graph=new AgentGraph(file),id='claude:11111111-1111-4111-8111-111111111111';
      graph.putNodes([{id,company:'inventory',providerId:'claude',role:'coordinator',workspace:home,title:'Inventory',goal:'stock',createdAt:1,updatedAt:1}]);graph.registerSuper('inventory',id,'claude',home);
      const config=path.join(home,'config.json');fs.writeFileSync(config,'{}');
      const env={...process.env,HOME:home,USERPROFILE:home,FIXTURE_HOME:home,FIXTURE_OUT:out,FIXTURE_CMD:cmd,ARGUS_CONFIG:config,ARGUS_GRAPH_DB:file,ARGUS_CLAUDE_SUPERVISOR:helper,ARGUS_STATS_DB:path.join(home,'stats.sqlite'),ARGUS_ACCESS_LOG_DB:path.join(home,'access.sqlite'),ARGUS_AUTH_FILE:path.join(home,'auth.json'),ARGUS_USAGE_POLL:'0',ARGUS_MODEL_REFRESH:'0'};
      const launch=()=>{const child=fork(path.join(repo,'e2e/fixtures/claude-startup-incarnation.cjs'),[],{stdio:['ignore','ignore','pipe','ipc'],windowsHide:true,env});children.push(child);return child;};
      const ask=async(child,msg)=>{const reply=once(child,'message');child.send(msg);return (await reply)[0];};
      const first=launch(),created=await ask(first,mode==='zero'?{reserve:true}:{start:true});assert.ifError(created.error);assert.ok(created.owner);
      const row=()=>{const db=new DatabaseSync(file);try{return db.prepare('SELECT state FROM supervisor_durable_launch WHERE sessionId=?').all(id);}finally{db.close();}};
      if(mode==='complete'){const deadline=Date.now()+10000;while(!row().length||row().some(x=>x.state!=='complete')){assert.ok(Date.now()<deadline,'durable proof missing');await new Promise(r=>setTimeout(r,30));}}
      const competing=launch(),live=await ask(competing,{reserve:true});assert.match(live.error,/ownership_unavailable/);await stop({child:competing});
      await stop({child:first});
      const fresh=launch(),next=await ask(fresh,{reserve:true});assert.ifError(next.error);assert.ok(next.owner);assert.notEqual(next.owner.generation,created.owner.generation);
      await stop({child:fresh});
    }
  });
});
