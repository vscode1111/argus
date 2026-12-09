const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');

test('late session loads cannot reattach an older selection',{timeout:30000},async t=>{
  const repo=path.resolve(__dirname,'..'),root=path.join(repo,'tmp');fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'switch-order-')),out=path.join(dir,'out');t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const build=spawnSync(process.execPath,[path.join(repo,'node_modules/typescript/bin/tsc'),'--outDir',out],{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(build.status,0,build.stderr||build.stdout);
  const history=require(path.join(out,'backend/sessionHistory')),original=history.loadSessionHistory,waiters=[];
  history.loadSessionHistory=(id)=>new Promise(resolve=>waiters.push({id,resolve}));t.after(()=>{history.loadSessionHistory=original;});
  const {handleResumeSession}=require(path.join(out,'backend/session'));
  const frames=[],attached=[],ws={readyState:1,send:value=>frames.push(JSON.parse(value))};
  const live={selection:{providerId:'claude',model:'',effort:'',thinking:true},sendLog:()=>{}};
  const channel={attachToLiveSession(_ws,id){attached.push(id);return live;},replayHistory(){}};
  const state={workspaceDir:dir};
  const requests=['A','B','A'].map(id=>handleResumeSession(state,ws,channel,id));
  waiters[2].resolve({messages:[]});await requests[2];
  waiters[1].resolve({messages:[]});waiters[0].resolve({messages:[]});await Promise.all(requests);
  assert.deepEqual(attached,['A']);assert.equal(frames.length,1);
});
