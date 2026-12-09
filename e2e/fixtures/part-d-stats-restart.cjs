const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process'), assert = require('node:assert/strict');
const { WebSocket } = require('ws');
module.exports = async function verifyRestart(server, root, sessionId, expected) {
  assert.ok(Number.isSafeInteger(server.info.pid) && server.info.pid > 0);
  process.kill(server.info.pid, 0);
  if (process.platform === 'win32') {
    try { cp.execFileSync('taskkill', ['/T', '/F', '/PID', String(server.info.pid)], { windowsHide:true, stdio:'ignore' }); }
    catch (error) { try { process.kill(server.info.pid, 0); } catch (probe) { if (probe.code === 'ESRCH') return await restart(); throw probe; } throw error; }
  }
  else process.kill(server.info.pid);
  return await restart();
  async function restart() {
  const discovery = path.join(server.dir, 'restart-discovery.json');
  const env = { ...process.env, ARGUS_CONFIG:server.config, ARGUS_AUTH_FILE:path.join(server.dir,'auth.json'), ARGUS_STATS_FILE:path.join(server.dir,'stats.jsonl'), ARGUS_STATS_DB:path.join(server.dir,'stats.sqlite'), ARGUS_GRAPH_DB:path.join(server.dir,'graph.sqlite'), ARGUS_DAEMON_FILE:discovery, ARGUS_ORCHESTRATOR_RUNS:path.join(server.dir,'runs'), ARGUS_USAGE_POLL:'0', ARGUS_MODEL_REFRESH:'0' };
  const child = cp.spawn(process.execPath, [path.join(root,'e2e/fixtures/identity-server.cjs'),discovery], { cwd:root, env, windowsHide:true, stdio:'ignore' });
  let socket; try {
    const until=Date.now()+6000; while(!fs.existsSync(discovery)) { assert.ok(Date.now()<until && child.exitCode===null,'private restarted backend started'); await new Promise(resolve=>setTimeout(resolve,20)); }
    const info=JSON.parse(fs.readFileSync(discovery,'utf8')); assert.equal(info.pid,child.pid);
    const query=new URLSearchParams({dir:server.dir,nonce:info.nonce,client:'browser'});
    socket=new WebSocket('ws://127.0.0.1:'+info.port+'/agent?'+query,{headers:{Origin:'http://127.0.0.1:'+info.port}});
    await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject)});
    const response=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('private stats timed out')),4000);socket.on('message',value=>{const message=JSON.parse(String(value));if(message.type==='sessionStats'&&message.id===sessionId){clearTimeout(timer);resolve(message.requests)}})});
    socket.send(JSON.stringify({type:'getSessionStats',id:sessionId})); assert.deepEqual(await response,expected);
  } finally {
    socket?.terminate(); if(child.exitCode===null && child.signalCode===null) child.kill();
    await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else {child.once('exit',resolve);setTimeout(resolve,3000)}});
    assert.ok(child.exitCode!==null || child.signalCode!==null, 'private restarted backend exited');
  }
  }
};
