const { test } = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const { EscalationCorrelations } = require(path.join(process.env.ARGUS_TEST_OUT, 'backend/agentEscalationCorrelation'));
function fixture() {
  const make = (id, role) => ({ id, role, company: 'inventory', goal: 'stock', providerId: 'claude', workspace: 'D:/synthetic' });
  return { company: 'inventory', origin: 'worker', worker: 'worker', orchestrator: 'task', super: 'super', workerEdge: 'w', superEdge: 's',
    graph: { storeId: 'store', storeRevision: 1, nodes: [make('worker','work'),make('task','orchestrator'),make('super','orchestrator')], edges: [{id:'w',from:'task',to:'worker',kind:'delegates'},{id:'s',from:'super',to:'task',kind:'delegates'}] },
    registration: { company: 'inventory', sessionId: 'super' },
    authority: { worker: {}, super: {} }, interaction: { session: {}, incarnation: {}, id: 'question', kind: 'question', pending: true } };
}
test('exact trusted observation revalidates without granting control', () => {
  const contract = new EscalationCorrelations(), observation = fixture(), handle = contract.capture(observation);
  assert.equal(contract.verify(handle, observation), true);
  assert.deepEqual(Object.keys(handle), []);
  assert.throws(() => contract.verify({}, observation), /escalation_invalid_handle/);
});
test('wrong origin, changed recipients, authority or pending interaction refuse', () => {
  for (const change of [
    o => { o.origin='other'; }, o => { o.worker='other'; }, o => { o.orchestrator='other'; }, o => { o.super='other'; },
    o => { o.company='other'; }, o => { o.registration.sessionId='other'; }, o => { o.graph.storeRevision++; },
    o => { o.graph.edges[0].from='super'; }, o => { o.graph.edges[1].kind='peer'; }, o => { o.graph.nodes[0].company='other'; },
    o => { o.authority.worker={}; }, o => { o.authority.super={}; }, o => { o.interaction.id='next'; },
    o => { o.interaction.pending=false; }, o => { o.interaction.kind='approval'; }, o => { o.interaction.incarnation={}; }, o => { o.interaction.session={}; },
    o => { o.graph.nodes[0].workspace='D:/elsewhere'; }, o => { o.graph.nodes[1].providerId='codex'; },
  ]) {
    const contract = new EscalationCorrelations(), current = fixture(), handle = contract.capture(current); change(current);
    assert.throws(() => contract.verify(handle,current), /escalation_/, change.toString());
  }
});
test('untrusted initial structure, missing evidence and duplicate identities refuse', () => {
  for (const change of [o=>{o.origin='other';},o=>{o.graph.edges=[];},o=>{o.registration=null;},o=>{o.authority.worker=null;},o=>{o.interaction.pending=false;},o=>{o.graph.nodes.push({...o.graph.nodes[0]});},o=>{o.graph.edges.push({...o.graph.edges[0]});}]) {
    const current=fixture(); change(current); assert.throws(()=>new EscalationCorrelations().capture(current), /escalation_/);
  }
});
test('a real disposable graph and pending session refuse changed links and answered requests', t => {
  const fs=require('node:fs'),dir=fs.mkdtempSync(path.join(process.env.TEMP,'escalation-contract-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {AgentGraph}=require(path.join(process.env.ARGUS_TEST_OUT,'backend/agentGraph')),{createSessionState}=require(path.join(process.env.ARGUS_TEST_OUT,'backend/sessionState'));
  const graph=new AgentGraph(path.join(dir,'graph.sqlite')), base=fixture();
  graph.putNodes(base.graph.nodes.map(node=>({...node,title:node.id,createdAt:1,updatedAt:1})));
  graph.registerSuper('inventory','super','claude','D:/synthetic');graph.link('super','task','delegates');graph.link('task','worker','delegates');
  const state=createSessionState('D:/synthetic');state.sessionId='worker';state.interaction={id:'question',kind:'question',title:'Choose'};
  const workerAuthority={},superAuthority={},current=()=>{const snapshot=graph.snapshot({projectSuper:true});return {...base,graph:snapshot,workerEdge:snapshot.edges.find(edge=>edge.to==='worker').id,superEdge:snapshot.edges.find(edge=>edge.to==='task').id,authority:{worker:workerAuthority,super:superAuthority},interaction:{session:state,incarnation:state.interaction,id:state.interaction?.id,kind:state.interaction?.kind,pending:!!state.interaction}}};
  const contract=new EscalationCorrelations(),handle=contract.capture(current());assert.equal(contract.verify(handle,current()),true);
  const stale=current();graph.unlink('task','worker','delegates');assert.throws(()=>contract.verify(handle,{...stale,graph:graph.snapshot({projectSuper:true})}),/escalation_/);
  graph.link('task','worker','delegates');const next=contract.capture(current());state.interaction=null;assert.throws(()=>contract.verify(next,current()),/escalation_/);
});
