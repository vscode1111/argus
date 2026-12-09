const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const out=process.env.ARGUS_TEST_OUT;
const {AgentGraph}=require(path.join(out,'backend/agentGraph'));
const {withTransferReceipt,transferReceiptInTransaction}=require(path.join(out,'backend/agentTransferReceipt'));
const {initializeTransferAuthority,withTransferAuthority,transferAuthorityInTransaction}=require(path.join(out,'backend/agentTransferAuthority'));
const {initializeTransferLedger,withTransferLedger,transferLedgerInTransaction}=require(path.join(out,'backend/agentTransferLedger'));
const {previewTransfer}=require(path.join(out,'backend/agentTransferPreview'));
const source='claude:11111111-1111-4111-8111-111111111111',target='codex:22222222-2222-4222-8222-222222222222',work='claude:33333333-3333-4333-8333-333333333333',review='claude:44444444-4444-4444-8444-444444444444';
const node=(id,role,providerId='claude')=>({id,role,providerId,workspace:'D:/inventory',company:'inventory',goal:'stock',title:role,createdAt:1,updatedAt:1});
const binding=(id,role)=>({sessionId:id,role,providerId:'claude',workspace:'D:/inventory',title:role,profile:'normal',model:'',effort:''});
function fixture(t,selection){
 const dir=fs.mkdtempSync(path.join(process.env.TEMP,'composition-')),file=path.join(dir,'graph.sqlite'),graph=new AgentGraph(file),db=new DatabaseSync(file);
 t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true})});
 graph.putNodes([node(source,'orchestrator'),node(target,'orchestrator','codex'),node(work,'work'),node(review,'review')]);
 const data={version:1,goal:{title:'Inventory',status:'active',profile:'normal',profileRevision:1,createdAt:1,updatedAt:1},reviewCycles:[],orchestratorConfiguration:{sessionId:source},workers:{work:binding(work,'work'),review:binding(review,'review')}};
 graph.updateScope('inventory','stock',data,0);graph.link(source,work,'delegates');graph.link(source,review,'reviews');
 const snapshot=graph.snapshot(),scope=snapshot.scopes[0];initializeTransferAuthority(db);initializeTransferLedger(db);
 db.prepare('INSERT INTO graph_transfer_authority VALUES(?,?,?,?,?)').run('inventory','stock','worker',source,1);
 withTransferLedger(db,tx=>{tx.createRoute({id:'route',scope:'inventory/stock',worker:'worker',recipient:source,generation:'g1',questions:true,errors:true,turnEnd:true,toolFailure:false,stopped:false,cooldown:0});tx.record({id:'uncertain',worker:'worker',turn:'one',kind:'end'});tx.record({id:'pending',worker:'worker',turn:'two',kind:'end'});assert.equal(tx.admit('uncertain','route','g1',source),true)});
 const request={operationId:'operation-1',storeId:snapshot.storeId,storeRevision:snapshot.storeRevision,company:'inventory',goal:'stock',scopeRevision:scope.revision,requestJson:JSON.stringify({selection})};
 const claim={storeId:snapshot.storeId,company:'inventory',goal:'stock',responsibility:'worker',owner:source,generation:1,scopeRevision:scope.revision};
 const state=()=>({graph:graph.snapshot(),authority:{...db.prepare('SELECT owner,generation FROM graph_transfer_authority').get()},routes:db.prepare('SELECT * FROM transfer_report_routes').all().map(x=>({...x})),deliveries:db.prepare('SELECT * FROM transfer_report_deliveries ORDER BY event_id').all().map(x=>({...x})),receiptTable:!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_transfer_receipts'").get()});
 return {graph,db,file,request,claim,state};
}
for(const selection of ['work','all'])test(`${selection}: real graph and existing helpers cannot compose with receipt transaction`,t=>{
 const {graph,db,file,request,claim,state}=fixture(t,selection),before=state();
 assert.deepEqual(before.deliveries.map(x=>[x.event_id,x.recipient,x.state]),[['pending',source,'pending'],['uncertain',source,'admitted_uncertain']]);
 let called=false;assert.throws(()=>withTransferAuthority(db,{...claim,owner:target},()=>{called=true}),/transfer_authority_stale/);assert.equal(called,false);assert.deepEqual(state(),before);
 assert.throws(()=>withTransferReceipt(file,request,db=>withTransferAuthority(db,claim,()=>null)),/transaction within a transaction/i);assert.deepEqual(state(),before);
 assert.throws(()=>withTransferReceipt(file,request,db=>withTransferLedger(db,()=>null)),/transaction within a transaction/i);assert.deepEqual(state(),before);
 // link opens its own connection and waits on the receipt's write lock: it is a real graph method, not a SQL stand-in.
 assert.throws(()=>withTransferReceipt(file,request,()=>graph.link(target,work,'delegates')),/database is locked/i);assert.deepEqual(state(),before);
 // Receipt replay is verified independently; this does not represent a committed transfer.
 const first=withTransferReceipt(file,request,()=>({selection}));assert.equal(first.replayed,false);
 const replay=withTransferReceipt(file,request,()=>{throw Error('replay executed')});assert.deepEqual(replay,{replayed:true,result:{selection}});
 const edge=graph.link(target,work,'delegates');assert.equal(edge.from,target);assert.equal(edge.to,work);
});
for(const selection of ['work','all'])test(`${selection}: graph, authority, ledger and receipt share commit and publication`,t=>{
 const {graph,db,request,state}=fixture(t,selection);db.prepare('UPDATE graph_transfer_authority SET responsibility=?').run(work);db.prepare('INSERT INTO graph_transfer_authority VALUES(?,?,?,?,?)').run('inventory','stock',review,source,1);db.prepare('UPDATE transfer_report_routes SET worker=?,generation=?').run(work,'1');db.prepare('UPDATE transfer_report_events SET worker=?').run(work);db.prepare('UPDATE transfer_report_deliveries SET generation=?').run('1');withTransferLedger(db,tx=>{tx.createRoute({id:'route-review',scope:'inventory/stock',worker:review,recipient:source,generation:'1',questions:true,errors:true,turnEnd:true,toolFailure:false,stopped:false,cooldown:0});tx.record({id:'review-pending',worker:review,turn:'three',kind:'end'});});const before=state();let notifications=0;graph.onChange(()=>{notifications++;assert.equal(state().graph.storeRevision,before.graph.storeRevision+1)});
 const input={company:'inventory',goal:'stock',source:{id:source,providerId:'claude',workspace:'D:/inventory'},target:{id:target,providerId:'codex',workspace:'D:/inventory'},selection,storeId:request.storeId,storeRevision:request.storeRevision,scopeRevision:request.scopeRevision};
 const plan=previewTransfer(graph.transferSnapshot(),input),responsibilities=(selection==='all'?[work,review]:[work]).map(workerId=>({workerId,generation:1})),receipt={...request,requestJson:JSON.stringify({input,digest:plan.digest,responsibilities})};
 assert.throws(()=>graph.transferTransaction(input,plan.digest,{...receipt,requestJson:'{}'},responsibilities),/receipt_mismatch/);const wrongDigest='0'.repeat(64);assert.throws(()=>graph.transferTransaction(input,wrongDigest,{...receipt,requestJson:JSON.stringify({input,digest:wrongDigest,responsibilities})},responsibilities),/preview_mismatch/);assert.deepEqual(state(),before);
 function run(fail){return graph.transferTransaction(input,plan.digest,receipt,responsibilities,fail?'after-persist':undefined);}
 assert.throws(()=>run(true),/injected_failure/);assert.deepEqual(state(),before);assert.equal(notifications,0);
 const first=run();assert.equal(first.replayed,false);assert.equal(notifications,1);const after=state();assert.equal(after.graph.storeRevision,before.graph.storeRevision+1);
 assert.equal(after.graph.scopes[0].revision,before.graph.scopes[0].revision+(selection==='all'?1:0));assert.equal(after.graph.scopes[0].data.orchestratorConfiguration.sessionId,selection==='all'?target:source);
 assert.deepEqual(after.graph.scopes[0].data.workers,before.graph.scopes[0].data.workers);
 assert.equal(after.graph.edges.some(e=>e.from===source&&e.to===work),false);assert.equal(after.graph.edges.some(e=>e.from===target&&e.to===work),true);
 assert.equal(after.graph.edges.some(e=>e.from===target&&e.to===review),selection==='all');assert.equal(after.graph.edges.some(e=>e.from===source&&e.to===review),selection!=='all');
 for(const old of before.graph.edges.filter(e=>e.from===source&&(selection==='all'||e.to===work))){const moved=after.graph.edges.find(e=>e.from===target&&e.to===old.to&&e.kind===old.kind);for(const key of ['createdAt','push','forward','reverse'])assert.deepEqual(moved[key],old[key]);}
 assert.deepEqual(after.deliveries.map(x=>[x.event_id,x.recipient,x.state]),[['pending',target,'pending'],['review-pending',selection==='all'?target:source,'pending'],['uncertain',source,'admitted_uncertain']]);
 const replay=graph.transferTransaction(input,plan.digest,receipt,responsibilities);assert.deepEqual(replay,{replayed:true,result:first.result});assert.equal(notifications,1);assert.deepEqual(state(),after);
 const reopened=new AgentGraph(graph.file);assert.deepEqual(reopened.transferTransaction(input,plan.digest,receipt,responsibilities),replay);assert.deepEqual(state(),after);
});
for(const selection of ['work','all'])test(`${selection}: receipt, authority and ledger compose and roll back in one owned transaction`,t=>{
 const {db,request,claim,state}=fixture(t,selection),before=state();
 function run(fail){db.exec('BEGIN IMMEDIATE');try{const result=transferReceiptInTransaction(db,request,()=>transferAuthorityInTransaction(db,claim,authority=>{authority.advance(target);if(fail==='authority')throw Error('injected authority');transferLedgerInTransaction(db,ledger=>ledger.cutover('route','g1',source,'g2',target));if(fail==='ledger')throw Error('injected ledger');return {selection};}));if(fail==='receipt')throw Error('injected receipt');db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}
 for(const stage of ['authority','ledger','receipt']){assert.throws(()=>run(stage),/injected/);assert.deepEqual(state(),before);}
 assert.deepEqual(run(),{replayed:false,result:{selection}});
 const after=state();assert.deepEqual(after.graph,before.graph);assert.deepEqual(after.authority,{owner:target,generation:2});
 assert.deepEqual(after.deliveries.map(x=>[x.event_id,x.recipient,x.generation,x.state]),[['pending',target,'g2','pending'],['uncertain',source,'g1','admitted_uncertain']]);
 assert.deepEqual(run(),{replayed:true,result:{selection}});assert.deepEqual(state(),after);
 assert.throws(()=>withTransferAuthority(db,claim,()=>{}),/transfer_authority_stale/);
});
test('composed transfer refuses unrelated or missing responsibility rows without partial effects',t=>{
 for(const defect of ['cross-scope','wrong-worker','wrong-event-worker','wrong-owner','wrong-recipient','wrong-authority-scope','missing-route','missing-authority','generation','inconsistent-pending','existing-target','extra','duplicate']){
  const {graph,db,request,state}=fixture(t,'work');db.prepare('UPDATE graph_transfer_authority SET responsibility=?').run(work);db.prepare('UPDATE transfer_report_routes SET worker=?,generation=?').run(work,'1');db.prepare('UPDATE transfer_report_events SET worker=?').run(work);db.prepare('UPDATE transfer_report_deliveries SET generation=?').run('1');
  const input={company:'inventory',goal:'stock',source:{id:source,providerId:'claude',workspace:'D:/inventory'},target:{id:target,providerId:'codex',workspace:'D:/inventory'},selection:'work',storeId:request.storeId,storeRevision:request.storeRevision,scopeRevision:request.scopeRevision};
  const digest=previewTransfer(graph.transferSnapshot(),input).digest,responsibilities=[{workerId:work,generation:1}];
  if(defect==='cross-scope')db.prepare('UPDATE transfer_report_routes SET scope=?').run('other/stock');
  if(defect==='wrong-worker')db.prepare('UPDATE transfer_report_routes SET worker=?').run(review);
  if(defect==='wrong-event-worker')db.prepare('UPDATE transfer_report_events SET worker=?').run(review);
  if(defect==='wrong-owner')db.prepare('UPDATE graph_transfer_authority SET owner=?').run(target);
  if(defect==='wrong-recipient')db.prepare('UPDATE transfer_report_routes SET recipient=?').run(target);
  if(defect==='wrong-authority-scope')db.prepare('UPDATE graph_transfer_authority SET goal=?').run('other');
  if(defect==='missing-route'){db.exec('DELETE FROM transfer_report_deliveries; DELETE FROM transfer_report_routes');}
  if(defect==='missing-authority')db.exec('DELETE FROM graph_transfer_authority');
  if(defect==='generation')db.prepare('UPDATE transfer_report_routes SET generation=?').run('9');
  if(defect==='inconsistent-pending')db.prepare("UPDATE transfer_report_deliveries SET recipient=? WHERE state='pending'").run(target);
  if(defect==='existing-target')db.prepare('INSERT INTO transfer_report_routes SELECT ?,scope,worker,?,generation,questions,errors,turn_end,tool_failure,stopped,cooldown FROM transfer_report_routes').run('target-route',target);
  if(defect==='extra')responsibilities.push({workerId:review,generation:1});
  if(defect==='duplicate')responsibilities.push({workerId:work,generation:1});
  const receipt={...request,requestJson:JSON.stringify({input,digest,responsibilities})},before={graph:graph.snapshot(),rows:db.prepare('SELECT * FROM graph_transfer_authority').all(),routes:db.prepare('SELECT * FROM transfer_report_routes').all(),deliveries:db.prepare('SELECT * FROM transfer_report_deliveries').all()};
  assert.throws(()=>graph.transferTransaction(input,digest,receipt,responsibilities),undefined,defect);
  assert.deepEqual({graph:graph.snapshot(),rows:db.prepare('SELECT * FROM graph_transfer_authority').all(),routes:db.prepare('SELECT * FROM transfer_report_routes').all(),deliveries:db.prepare('SELECT * FROM transfer_report_deliveries').all()},before,defect);
 }
});
test('full-goal mismatch after the first worker rolls back its authority and pending route',t=>{
 const {graph,db,request}=fixture(t,'all');db.prepare('UPDATE graph_transfer_authority SET responsibility=?').run(work);db.prepare('INSERT INTO graph_transfer_authority VALUES(?,?,?,?,?)').run('inventory','stock',review,source,1);db.prepare('UPDATE transfer_report_routes SET worker=?,generation=?').run(work,'1');db.prepare('UPDATE transfer_report_events SET worker=?').run(work);db.prepare('UPDATE transfer_report_deliveries SET generation=?').run('1');
 const input={company:'inventory',goal:'stock',source:{id:source,providerId:'claude',workspace:'D:/inventory'},target:{id:target,providerId:'codex',workspace:'D:/inventory'},selection:'all',storeId:request.storeId,storeRevision:request.storeRevision,scopeRevision:request.scopeRevision},digest=previewTransfer(graph.transferSnapshot(),input).digest,responsibilities=[{workerId:work,generation:1},{workerId:review,generation:1}],receipt={...request,requestJson:JSON.stringify({input,digest,responsibilities})};
 const read=()=>({graph:graph.snapshot(),authority:db.prepare('SELECT * FROM graph_transfer_authority ORDER BY responsibility').all(),routes:db.prepare('SELECT * FROM transfer_report_routes').all(),deliveries:db.prepare('SELECT * FROM transfer_report_deliveries').all(),receipt:!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_transfer_receipts'").get()});const before=read();assert.throws(()=>graph.transferTransaction(input,digest,receipt,responsibilities),/route_mismatch/);assert.deepEqual(read(),before);
});
test('composed transfer refuses arbitrary caller storage callbacks',t=>{
 const {graph,db,request}=fixture(t,'work');const input={company:'inventory',goal:'stock',source:{id:source,providerId:'claude',workspace:'D:/inventory'},target:{id:target,providerId:'codex',workspace:'D:/inventory'},selection:'work',storeId:request.storeId,storeRevision:request.storeRevision,scopeRevision:request.scopeRevision};const digest=previewTransfer(graph.transferSnapshot(),input).digest,receipt={...request,requestJson:JSON.stringify({input,digest})},before=graph.snapshot();
 assert.throws(()=>graph.transferTransaction(input,digest,receipt,tx=>tx.exec("UPDATE transfer_report_routes SET recipient='unrelated'")));assert.deepEqual(graph.snapshot(),before);assert.equal(db.prepare('SELECT recipient FROM transfer_report_routes').get().recipient,source);
});
test('fresh preview binds graph notification policy to the ledger before cutover',t=>{
 for(const variant of ['disabled-mismatch','questions','errors','turnEnd','toolFailure','enabled','disabled','milestone-enabled','stopped']){
  const {graph,db,state}=fixture(t,'work');db.prepare('UPDATE graph_transfer_authority SET responsibility=?').run(work);db.prepare('UPDATE transfer_report_routes SET worker=?,generation=?,tool_failure=0').run(work,'1');db.prepare('UPDATE transfer_report_events SET worker=?').run(work);db.prepare('UPDATE transfer_report_deliveries SET generation=?').run('1');
  const enabled={questions:true,errors:true,turnEnd:true,milestones:variant==='milestone-enabled'?['tool-failure']:[]},disabled={questions:false,errors:false,turnEnd:false,milestones:[]},policy=variant==='disabled-mismatch'||variant==='disabled'?disabled:enabled;
  graph.configurePush(source,work,'delegates',policy,graph.snapshot().storeRevision);
  if(variant==='disabled')db.prepare('UPDATE transfer_report_routes SET questions=0,errors=0,turn_end=0').run();
  if(variant==='questions')db.prepare('UPDATE transfer_report_routes SET questions=0').run();
  if(variant==='errors')db.prepare('UPDATE transfer_report_routes SET errors=0').run();
  if(variant==='turnEnd')db.prepare('UPDATE transfer_report_routes SET turn_end=0').run();
  if(variant==='toolFailure')db.prepare('UPDATE transfer_report_routes SET tool_failure=1').run();
  if(variant==='milestone-enabled')db.prepare('UPDATE transfer_report_routes SET tool_failure=1,cooldown=123').run();
  if(variant==='stopped')db.prepare('UPDATE transfer_report_routes SET stopped=1,cooldown=123').run();
  const snapshot=graph.snapshot(),input={company:'inventory',goal:'stock',source:{id:source,providerId:'claude',workspace:'D:/inventory'},target:{id:target,providerId:'codex',workspace:'D:/inventory'},selection:'work',storeId:snapshot.storeId,storeRevision:snapshot.storeRevision,scopeRevision:snapshot.scopes[0].revision};
  const digest=previewTransfer(graph.transferSnapshot(),input).digest,responsibilities=[{workerId:work,generation:1}],receipt={operationId:'policy-operation',storeId:input.storeId,storeRevision:input.storeRevision,company:input.company,goal:input.goal,scopeRevision:input.scopeRevision,requestJson:JSON.stringify({input,digest,responsibilities})};
  const before=state();let published=0;graph.onChange(()=>published++);
  if(!['enabled','disabled','milestone-enabled','stopped'].includes(variant)){assert.throws(()=>graph.transferTransaction(input,digest,receipt,responsibilities),/graph_transfer_policy_mismatch/,variant);assert.deepEqual(state(),before,variant);assert.equal(published,0,variant);}
  else {graph.transferTransaction(input,digest,receipt,responsibilities);assert.equal(published,1);withTransferLedger(db,tx=>tx.record({id:'new-end',worker:work,turn:'new',kind:'end'}));assert.equal(db.prepare("SELECT count(*) AS n FROM transfer_report_deliveries WHERE event_id='new-end'").get().n,['disabled','stopped'].includes(variant)?0:1);if(variant==='milestone-enabled'||variant==='stopped')assert.equal(db.prepare('SELECT cooldown FROM transfer_report_routes').get().cooldown,123);if(variant==='stopped')assert.equal(db.prepare('SELECT stopped FROM transfer_report_routes').get().stopped,1);}
 }
});
test('later worker policy mismatch rolls back earlier cutover and does not publish',t=>{
 const {graph,db,request,state}=fixture(t,'all');db.prepare('UPDATE graph_transfer_authority SET responsibility=?').run(work);db.prepare('INSERT INTO graph_transfer_authority VALUES(?,?,?,?,?)').run('inventory','stock',review,source,1);db.prepare('UPDATE transfer_report_routes SET worker=?,generation=?').run(work,'1');db.prepare('UPDATE transfer_report_events SET worker=?').run(work);db.prepare('UPDATE transfer_report_deliveries SET generation=?').run('1');withTransferLedger(db,tx=>tx.createRoute({id:'route-review',scope:'inventory/stock',worker:review,recipient:source,generation:'1',questions:true,errors:true,turnEnd:true,toolFailure:false,stopped:false,cooldown:0}));
 graph.configurePush(source,review,'reviews',{questions:false,errors:false,turnEnd:false,milestones:[]},graph.snapshot().storeRevision);const snapshot=graph.snapshot(),input={company:'inventory',goal:'stock',source:{id:source,providerId:'claude',workspace:'D:/inventory'},target:{id:target,providerId:'codex',workspace:'D:/inventory'},selection:'all',storeId:snapshot.storeId,storeRevision:snapshot.storeRevision,scopeRevision:snapshot.scopes[0].revision},digest=previewTransfer(graph.transferSnapshot(),input).digest,responsibilities=[{workerId:work,generation:1},{workerId:review,generation:1}],receipt={...request,storeRevision:input.storeRevision,requestJson:JSON.stringify({input,digest,responsibilities})};
 const read=()=>({state:state(),authority:db.prepare('SELECT * FROM graph_transfer_authority ORDER BY responsibility').all(),events:db.prepare('SELECT * FROM transfer_report_events').all()}),before=read();let published=0;graph.onChange(()=>published++);assert.throws(()=>graph.transferTransaction(input,digest,receipt,responsibilities),/graph_transfer_policy_mismatch/);assert.deepEqual(read(),before);assert.equal(published,0);
});
test('parallel edges with different policies refuse rather than invent aggregation',t=>{
 const {graph,db,request,state}=fixture(t,'work');db.prepare('UPDATE graph_transfer_authority SET responsibility=?').run(work);db.prepare('UPDATE transfer_report_routes SET worker=?,generation=?').run(work,'1');db.prepare('UPDATE transfer_report_events SET worker=?').run(work);db.prepare('UPDATE transfer_report_deliveries SET generation=?').run('1');graph.link(source,work,'reviews');graph.configurePush(source,work,'reviews',{questions:false,errors:true,turnEnd:true,milestones:[]},graph.snapshot().storeRevision);
 const snapshot=graph.snapshot(),input={company:'inventory',goal:'stock',source:{id:source,providerId:'claude',workspace:'D:/inventory'},target:{id:target,providerId:'codex',workspace:'D:/inventory'},selection:'work',storeId:snapshot.storeId,storeRevision:snapshot.storeRevision,scopeRevision:snapshot.scopes[0].revision},digest=previewTransfer(graph.transferSnapshot(),input).digest,responsibilities=[{workerId:work,generation:1}],receipt={...request,storeRevision:input.storeRevision,requestJson:JSON.stringify({input,digest,responsibilities})},before=state();let published=0;graph.onChange(()=>published++);assert.throws(()=>graph.transferTransaction(input,digest,receipt,responsibilities),/graph_transfer_policy_mismatch/);assert.deepEqual(state(),before);assert.equal(published,0);
});
