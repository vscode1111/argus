const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(process.env.ARGUS_TEST_ROOT);
const { privateQuestionServer } = require(path.join(root, 'e2e/fixtures/private-question-server.cjs'));
const verifyRestart = require(path.join(root, 'e2e/fixtures/part-d-stats-restart.cjs'));
test('native question response rejects a different attached session and accepts the exact target', { timeout: 20000 }, async t => {
  const server = await privateQuestionServer(); t.after(() => server.close());
  const a = await server.connect(), b = await server.connect(path.join(server.dir, 'second'));
  a.send({ type: 'send', text: 'Choose a section' }); b.send({ type: 'send', text: 'Choose a section' });
  const aid = (await a.wait(m => m.type === 'sessionId')).id, bid = (await b.wait(m => m.type === 'sessionId')).id;
  const questionA = (await a.wait(m => m.type === 'interaction' && m.request)).request;
  const questionB = (await b.wait(m => m.type === 'interaction' && m.request)).request;
  assert.notEqual(aid, bid);
  b.send({ type:'toolAnswer', id:questionB.id, answers:{'Choose features':'Search'}, expectedSessionId:aid, expectedWorkspace:path.join(server.dir, 'second') });
  await b.wait(m => m.type === 'providerNotice' && m.error === true);
  assert.equal(a.frames.some(m => m.type === 'done'), false); assert.equal(b.frames.some(m => m.type === 'done'), false);
  b.send({ type:'toolAnswer', id:questionB.id, answers:{'Choose features':'Search'}, expectedSessionId:bid, expectedWorkspace:path.join(server.dir, 'second') });
  await b.wait(m => m.type === 'done'); assert.equal(a.frames.some(m => m.type === 'done'), false);
  a.send({ type:'toolAnswer', id:questionA.id, answers:{'Choose features':'Sort'}, expectedSessionId:aid, expectedWorkspace:server.dir });
  await a.wait(m => m.type === 'done');
  a.send({ type:'getSessionStats', id:aid }); const before=(await a.wait(m => m.type === 'sessionStats' && m.id === aid)).requests; assert.equal(before.length,1);
  const count=a.frames.length; a.send({type:'resumeSession',id:aid,selectionRequestId:'replay-check'});
  const until=Date.now()+5000; while (!a.frames.slice(count).some(m=>m.type==='sessionLoaded' && m.id===aid)) { assert.ok(Date.now()<until, 'resume completed'); await new Promise(resolve=>setTimeout(resolve,10)); }
  const next=a.frames.length; a.send({type:'getSessionStats',id:aid}); while (!a.frames.slice(next).some(m=>m.type==='sessionStats'&&m.id===aid)) { assert.ok(Date.now()<until, 'stats returned'); await new Promise(resolve=>setTimeout(resolve,10)); }
  const after=a.frames.slice(next).find(m=>m.type==='sessionStats'&&m.id===aid).requests; assert.deepEqual(after,before); server.verifySpawn(); await verifyRestart(server,root,aid,after);
});
