const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { spawnSync } = require('node:child_process');

test('native supervisor accepts only canonical unsigned decimal identities', { skip: process.platform !== 'win32', timeout: 30000 }, t => {
  const repo=path.resolve(__dirname,'..'),parent=path.join(repo,'tmp');fs.mkdirSync(parent,{recursive:true});
  const dir=fs.mkdtempSync(path.join(parent,'identity-grammar-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const helper=path.join(dir,'supervisor.exe');
  const build=spawnSync('gcc',['-Wall','-Wextra','-Wconversion','-Werror','-O2','-municode',path.join(repo,'src/backend/native/argus-supervisor.c'),'-o',helper],{encoding:'utf8',windowsHide:true});
  assert.equal(build.status,0,build.stderr);
  const capture=spawnSync(helper,['--argus-owner-identity-v1'],{encoding:'utf8',windowsHide:true});assert.equal(capture.status,0,capture.stderr);
  const identity=capture.stdout.trim(),[pid,ticks]=identity.split(':');assert.equal(Number(pid),process.pid);
  const probe=value=>spawnSync(helper,['--argus-owner-dead-v1',value],{encoding:'utf8',windowsHide:true});
  assert.notEqual(probe(identity).status,0,'live owner must not be declared dead');
  assert.equal(probe(pid+':'+(BigInt(ticks)+1n)).status,0,'different creation time identifies another incarnation');
  for(const value of ['+'+pid+':1','-'+pid+':1',pid+':-1',pid+':+1','0'+pid+':1',pid+':01',' '+pid+':1',pid+': 1',pid+':1 ',pid+':1x','0:1',pid+':0','4294967296:1',pid+':18446744073709551616']){
    assert.notEqual(probe(value).status,0,`must reject ${JSON.stringify(value)}`);
  }
  const env={...process.env,ARGUS_SUPERVISOR_OWNER:identity,ARGUS_SUPERVISOR_EVIDENCE_FD:'3'};delete env.ARGUS_SUPERVISOR_OBSERVED_OWNER;
  const options={encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe','pipe'],env};
  assert.equal(spawnSync(helper,[process.execPath,'-e','process.exit(0)'],options).status,0,'canonical owner launches normally');
  assert.notEqual(spawnSync(helper,[process.execPath,'-e','process.exit(0)'],{...options,env:{...env,ARGUS_SUPERVISOR_OWNER:'+'+identity}}).status,0,'signed owner must be rejected');
});
