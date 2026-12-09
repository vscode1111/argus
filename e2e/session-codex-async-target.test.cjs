const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(process.env.ARGUS_TEST_ROOT);
const { privateQuestionServer } = require(path.join(root, 'e2e/fixtures/private-question-server.cjs'));
const verifyRestart = require(path.join(root, 'e2e/fixtures/part-d-stats-restart.cjs'));
test('async native question rejects a stale ID and delivers the exact answer to its session', { timeout: 20000 }, async t => {
  const server = await privateQuestionServer({ providerPreload:path.join(root, 'e2e/fixtures/part-d-rpc-spawn.cjs') }); t.after(() => server.close());
  const client = await server.connect(); client.send({ type:'switchProvider', providerId:'codex' });
  await client.wait(m=>m.type==='providerSelection'&&m.providerId==='codex'); client.send({type:'switchModel',providerId:'codex',model:'fixture-model'});
  await client.wait(m=>m.type==='providerSelection'&&m.providerId==='codex'&&m.model==='fixture-model'); client.send({type:'send',text:'Inspect stock'});
  let session, question; try { session=(await client.wait(m=>m.type==='sessionId')).id; question=(await client.wait(m=>m.type==='interaction'&&m.request?.async)).request; }
  catch (error) { console.log(JSON.stringify({ errors: client.frames.filter(m=>m.type==='error').map(m=>({ hints:['blocked','process','session','workspace','provider','model','trust','configuration','thread','start','sandbox','denied','shell','route','path'].filter(word=>String(m.text).toLowerCase().includes(word)), textLength:String(m.text).length })) })); throw error; }
  await client.wait(m=>m.type==='done'); const before=client.frames.filter(m=>m.type==='thinking_start').length;
  client.send({type:'send',text:'Wrong answer',expectedSessionId:session,expectedWorkspace:server.dir,expectedInteractionId:'outdated'});
  await new Promise(resolve=>setTimeout(resolve,200)); assert.equal(client.frames.filter(m=>m.type==='thinking_start').length,before);
  const frameCount=client.frames.length; client.send({type:'send',text:'North',expectedSessionId:session,expectedWorkspace:server.dir,expectedInteractionId:question.id});
  const until=Date.now()+5000; while(!client.frames.slice(frameCount).some(m=>m.type==='done')) { assert.ok(Date.now()<until,'answer turn finished'); await new Promise(resolve=>setTimeout(resolve,10)); }
  assert.ok(client.frames.slice(frameCount).some(m=>m.type==='interaction_resolved'&&m.id===question.id));
  client.send({type:'getSessionStats',id:session}); const records=(await client.wait(m=>m.type==='sessionStats'&&m.id===session)).requests; assert.equal(records.length,2);
  const replayStart=client.frames.length; client.send({type:'resumeSession',id:session,selectionRequestId:'replay-check'});
  while(!client.frames.slice(replayStart).some(m=>m.type==='sessionLoaded'&&m.id===session)) { assert.ok(Date.now()<until,'replay completed'); await new Promise(resolve=>setTimeout(resolve,10)); }
  const statsStart=client.frames.length; client.send({type:'getSessionStats',id:session});
  while(!client.frames.slice(statsStart).some(m=>m.type==='sessionStats'&&m.id===session)) { assert.ok(Date.now()<until,'stats returned'); await new Promise(resolve=>setTimeout(resolve,10)); }
  assert.deepEqual(client.frames.slice(statsStart).find(m=>m.type==='sessionStats'&&m.id===session).requests,records); await verifyRestart(server,root,session,records);
});
