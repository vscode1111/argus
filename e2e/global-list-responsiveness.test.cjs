const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');

test('global metadata yields between records and keeps task-linked older rows',{timeout:60000},async t=>{
  const repo=path.resolve(__dirname,'..'),parent=path.join(repo,'tmp');fs.mkdirSync(parent,{recursive:true});
  const dir=fs.mkdtempSync(path.join(parent,'global-responsive-')),out=path.join(dir,'out');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const build=spawnSync(process.execPath,[path.join(repo,'node_modules/typescript/bin/tsc'),'--outDir',out],{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(build.status,0,build.stderr||build.stdout);
  const originalHome=os.homedir;os.homedir=()=>dir;t.after(()=>{os.homedir=originalHome;});
  const workspace=path.join(dir,'inventory');fs.mkdirSync(workspace);
  const project=path.join(dir,'.claude','projects',path.resolve(workspace).replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(project,{recursive:true});
  const ids=[];for(let i=0;i<205;i++){
    const id=`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;ids.push(id);
    const file=path.join(project,id+'.jsonl');fs.writeFileSync(file,JSON.stringify({type:'user',cwd:workspace,message:{content:'inventory '.repeat(2000)}})+'\n');
    const stamp=new Date(Date.UTC(2020,0,1,0,0,i));fs.utimesSync(file,stamp,stamp);
  }
  const sessions=require(path.join(out,'backend/sessions'));
  const read=fs.readFileSync;let reads=0,atYield=-1;
  fs.readFileSync=function(file,...args){if(typeof file==='string'&&file.startsWith(project)&&file.endsWith('.jsonl')){reads++;if(reads===2)setImmediate(()=>{atYield=reads;});}return read.call(this,file,...args);};
  t.after(()=>{fs.readFileSync=read;});
  const rows=await sessions.listAllSessions(new Set(['claude:'+ids[0]]));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rows.length,201);assert.ok(rows.some(row=>row.id==='claude:'+ids[0]));
  assert.ok(atYield>=2&&atYield<reads,`queued event ran after ${atYield}/${reads} reads`);
  assert.deepEqual(rows.slice(0,200).map(row=>row.id),ids.slice(5).reverse().map(id=>'claude:'+id));
  const again=await sessions.listAllSessions(new Set([ids[0]]));assert.deepEqual(again,rows);
});
