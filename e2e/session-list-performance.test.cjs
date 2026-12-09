const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process'),{performance}=require('node:perf_hooks');

test('session metadata stays current across serial workspace and global lists',{timeout:60000},async t=>{
  const repo=path.resolve(__dirname,'..'),parent=path.join(repo,'tmp');fs.mkdirSync(parent,{recursive:true});
  const dir=fs.mkdtempSync(path.join(parent,'session-list-perf-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const out=path.join(dir,'out'),build=spawnSync(process.execPath,[path.join(repo,'node_modules/typescript/bin/tsc'),'--outDir',out],{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(build.status,0,build.stderr||build.stdout);
  if(process.env.ARGUS_LIST_NEGATIVE==='1'){
    const file=path.join(out,'backend/sessions.js'),original=fs.readFileSync(file,'utf8'),changed=original.replace('cached?.version === version','false');
    assert.notEqual(changed,original);fs.writeFileSync(file,changed);
  }
  if(process.env.ARGUS_LIST_CTIME_NEGATIVE==='1'){
    const file=path.join(out,'backend/sessions.js'),original=fs.readFileSync(file,'utf8'),changed=original.replace(':${stat.ctimeMs}','');
    assert.notEqual(changed,original);fs.writeFileSync(file,changed);
  }
  const home=path.join(dir,'home'),workspace=path.join(dir,'inventory');fs.mkdirSync(workspace,{recursive:true});
  const project=path.join(home,'.claude','projects',path.resolve(workspace).replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(project,{recursive:true});
  const cwdRecord=JSON.stringify({type:'user',cwd:workspace,message:{content:'inventory\n'.repeat(8000)}})+'\n';
  const ids=[];for(let i=0;i<120;i++){const id=`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;ids.push(id);fs.writeFileSync(path.join(project,id+'.jsonl'),cwdRecord+JSON.stringify({type:'last-prompt',lastPrompt:`Inventory ${i}`})+'\n');}
  const codexHome=path.join(home,'provider'),codexIds=[];
  for(let i=0;i<60;i++){const id=`10000000-0000-4000-8000-${String(i).padStart(12,'0')}`,folder=path.join(codexHome,'sessions','2026','12',String(i%6+1).padStart(2,'0'));fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,`rollout-2026-12-01-${id}.jsonl`),JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Inspect stock'}]}})+'\n');codexIds.push('codex:'+id);}
  const originalCodexHome=process.env.CODEX_HOME;process.env.CODEX_HOME=codexHome;t.after(()=>{if(originalCodexHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=originalCodexHome;});
  const originalHome=os.homedir;os.homedir=()=>home;t.after(()=>{os.homedir=originalHome;});
  const sessions=require(path.join(out,'backend/sessions.js'));
  const reads=fs.readFileSync,stats=fs.statSync,dirs=fs.readdirSync;let transcriptReads=0,readMs=0,statMs=0,enumerationMs=0;
  fs.readFileSync=function(file,...args){const start=performance.now();try{if(typeof file==='string'&&file.startsWith(project)&&file.endsWith('.jsonl'))transcriptReads++;return reads.call(this,file,...args);}finally{readMs+=performance.now()-start;}};
  fs.statSync=function(...args){const start=performance.now();try{return stats.apply(this,args);}finally{statMs+=performance.now()-start;}};
  fs.readdirSync=function(...args){const start=performance.now();try{return dirs.apply(this,args);}finally{enumerationMs+=performance.now()-start;}};
  t.after(()=>{fs.readFileSync=reads;fs.statSync=stats;fs.readdirSync=dirs;});
  const measure=async(name,fn)=>{const before={transcriptReads,readMs,statMs,enumerationMs},start=performance.now(),rows=await fn(),metadata=performance.now()-start,serialized=performance.now(),bytes=Buffer.byteLength(JSON.stringify(rows)),serialize=performance.now()-serialized;const read=readMs-before.readMs,stat=statMs-before.statMs,enumeration=enumerationMs-before.enumerationMs;console.log(JSON.stringify({name,rows:rows.length,totalMs:Math.round(metadata),readMs:Math.round(read),statMs:Math.round(stat),enumerationMs:Math.round(enumeration),parseMergeAndYieldMs:Math.round(metadata-read-stat-enumeration),serializeMs:Math.round(serialize),bytes,transcriptReads:transcriptReads-before.transcriptReads}));return rows;};
  const first=await measure('workspace-cold',()=>sessions.listSessions(workspace));
  const second=await measure('workspace-warm',()=>sessions.listSessions(workspace));assert.deepEqual(second,first);
  const global=await measure('global-cold-after-workspace',()=>sessions.listAllSessions());assert.equal(global.length,120);
  await measure('global-warm',()=>sessions.listAllSessions());
  for(const label of ['codex-cold','codex-warm']){const start=performance.now(),rows=codexIds.map(id=>sessions.codexSessionMeta(id)),after=performance.now();const merged=global.concat(rows.map((meta,index)=>({id:codexIds[index],...meta})));const bytes=Buffer.byteLength(JSON.stringify(merged));console.log(JSON.stringify({name:label,records:rows.length,metadataMs:Math.round(after-start),mergeAndSerializeMs:Math.round(performance.now()-after),bytes}));}
  const {loadSessionHistory}=require(path.join(out,'backend/sessionHistory.js')),{sendInitialPage}=require(path.join(out,'backend/sessionPages.js'));
  for(let run=0;run<3;run++){
    const start=performance.now(),history=await loadSessionHistory('claude:'+ids[1],workspace),loaded=performance.now();let frame='';
    sendInitialPage({send:value=>{frame=value;}},'claude:'+ids[1],history.messages,history.source);const serialized=performance.now();
    console.log(JSON.stringify({name:'synthetic-claude-open',run:run+1,historyAndNormalizationMs:Math.round(loaded-start),pageAndSerializeMs:Math.round(serialized-loaded),messages:history.messages.length,bytes:Buffer.byteLength(frame)}));
  }
  const target=path.join(project,ids[0]+'.jsonl');fs.appendFileSync(target,JSON.stringify({type:'custom-title',customTitle:'Stock update'})+'\n');
  assert.equal(sessions.listSessions(workspace).find(row=>row.id.endsWith(ids[0])).title,'Stock update');
  const fixed=new Date('2020-01-01T00:00:00Z');fs.utimesSync(target,fixed,fixed);sessions.listSessions(workspace);
  const beforeReplace=fs.statSync(target),replacement=fs.readFileSync(target,'utf8').replace('Stock update','Fresh update');
  await new Promise(resolve=>setTimeout(resolve,15));fs.writeFileSync(target,replacement);fs.utimesSync(target,fixed,fixed);
  const afterReplace=fs.statSync(target);assert.equal(afterReplace.mtimeMs,beforeReplace.mtimeMs);assert.equal(afterReplace.size,beforeReplace.size);assert.equal(afterReplace.ino,beforeReplace.ino);assert.equal(afterReplace.dev,beforeReplace.dev);assert.notEqual(afterReplace.ctimeMs,beforeReplace.ctimeMs);
  assert.equal(sessions.listSessions(workspace).find(row=>row.id.endsWith(ids[0])).title,'Fresh update','same-size replacement with restored mtime must invalidate');
  fs.unlinkSync(target);assert.equal(sessions.listSessions(workspace).some(row=>row.id.endsWith(ids[0])),false);
  assert.ok(transcriptReads<500,'unchanged transcripts should not be reread for every list');
  const renamed='20000000-0000-4000-8000-000000000001';fs.renameSync(path.join(project,ids[1]+'.jsonl'),path.join(project,renamed+'.jsonl'));
  const renamedRows=sessions.listSessions(workspace);assert.ok(renamedRows.some(row=>row.id.endsWith(renamed)));assert.ok(!renamedRows.some(row=>row.id.endsWith(ids[1])));
  for(let i=120;i<215;i++){const id=`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;fs.writeFileSync(path.join(project,id+'.jsonl'),JSON.stringify({type:'user',cwd:workspace,message:{content:'stock'}})+'\n');}
  const old=path.join(project,renamed+'.jsonl'),past=new Date('2020-01-01T00:00:00Z');fs.utimesSync(old,past,past);
  const withLinked=await sessions.listAllSessions(new Set(['claude:'+renamed]));assert.equal(withLinked.length,201);assert.ok(withLinked.some(row=>row.id.endsWith(renamed)),'task-linked old session remains visible beyond the global cap');
});
