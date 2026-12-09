const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

test('durable launch inventory seals atomically and survives restart', { timeout: 60000 }, async t => {
  const repo = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(repo, 'tmp', 'inventory-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const out = path.join(dir, 'out');
  const compile = spawnSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--outDir', out], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(compile.status, 0, compile.stderr || compile.stdout);
  const modulePath = path.join(out, 'backend/supervisorDurableEvidence.js');
  if (process.env.ARGUS_INVENTORY_NEGATIVE) {
    const original = fs.readFileSync(modulePath, 'utf8');
    const changed = process.env.ARGUS_INVENTORY_NEGATIVE === 'count'
      ? original.replace('AND i.launchCount=(SELECT COUNT(*) FROM supervisor_durable_launch l WHERE l.sessionId=i.sessionId AND l.generation=i.generation)', 'AND 1=1')
      : original.replaceAll('AND i.sealed=0', 'AND 1=1');
    assert.notEqual(changed, original); fs.writeFileSync(modulePath, changed);
  }
  const api = require(modulePath);
  assert.equal(typeof api.acquireInventoriedOwner, 'function');
  function setup(name) {
    const file = path.join(dir, name + '.sqlite');
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE graph_super_registration(company TEXT, sessionId TEXT); INSERT INTO graph_super_registration VALUES ('fixture','session-1'); CREATE TABLE super_session_ownership(sessionId TEXT PRIMARY KEY, generation TEXT, owner TEXT, active INTEGER)"); db.close();
    const owner = api.acquireInventoriedOwner(file, 'fixture', 'session-1', 'host-a');
    assert.ok(owner); return { file, owner };
  }
  const { file, owner } = setup('main');
  assert.equal(api.verifyDurableInventory(file, owner), false);
  const first = api.reserveDurableLaunch(file, owner, 'launch-1');
  const second = api.reserveDurableLaunch(file, owner, 'launch-2');
  const intentDb = new DatabaseSync(file); intentDb.exec("UPDATE supervisor_launch_v2 SET phase='intent'"); intentDb.close();
  assert.ok(first.token && second.token);
  assert.equal(api.verifyDurableInventory(file, owner), false);
  assert.equal(api.sealDurableInventory(file, owner), true);
  assert.throws(() => api.reserveDurableLaunch(file, owner, 'late'));
  assert.equal(api.verifyDurableInventory(file, owner), false);
  assert.equal(api.releaseInventoriedOwner(file, owner), false);
  const proof = Buffer.from('ARGUS_JOB_EMPTY_V1\n');
  const db = new DatabaseSync(file);
  db.prepare("UPDATE supervisor_durable_launch SET state='complete', evidence=? WHERE launchId=?").run(proof, 'launch-1');
  db.close();
  assert.equal(api.verifyDurableInventory(file, owner), false, 'one missing launch cannot prove the group');
  const db2 = new DatabaseSync(file);
  db2.prepare("UPDATE supervisor_durable_launch SET state='complete', evidence=? WHERE launchId=?").run(Buffer.from('bad'), 'launch-2'); db2.close();
  assert.equal(api.verifyDurableInventory(file, owner), false, 'malformed evidence cannot prove the group');
  const db3 = new DatabaseSync(file);
  db3.prepare('UPDATE supervisor_durable_launch SET evidence=? WHERE launchId=?').run(proof, 'launch-2'); db3.close();
  const restart = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(require(process.argv[1]).verifyDurableInventory(process.argv[2],JSON.parse(process.argv[3]))))', modulePath, file, JSON.stringify(owner)], { encoding: 'utf8', windowsHide: true });
  assert.equal(restart.status, 0, restart.stderr); assert.equal(restart.stdout, 'true');
  const moved = new DatabaseSync(file);
  moved.prepare('UPDATE supervisor_durable_launch SET generation=? WHERE launchId=?').run('stale', 'launch-2'); moved.close();
  assert.equal(api.verifyDurableInventory(file, owner), false, 'a missing inventory member is detected');
  const restored = new DatabaseSync(file);
  restored.prepare('UPDATE supervisor_durable_launch SET generation=? WHERE launchId=?').run(owner.generation, 'launch-2'); restored.close();
  assert.equal(api.verifyDurableInventory(file, owner), true);
  assert.equal(api.verifyDurableInventory(file, { ...owner, generation: 'stale' }), false);
  const db4 = new DatabaseSync(file);
  db4.prepare('UPDATE super_session_ownership SET generation=? WHERE sessionId=?').run('successor', owner.sessionId); db4.close();
  assert.equal(api.verifyDurableInventory(file, owner), false);
  assert.equal(api.sealDurableInventory(file, owner), false);
  assert.equal(api.verifyDurableInventory(file, { ...owner, generation: 'successor' }), false, 'unknown inventory fails closed');
  assert.equal(api.releaseInventoriedOwner(file, { ...owner, generation: 'successor' }), false);

  const handover = setup('handover');
  api.reserveDurableLaunch(handover.file, handover.owner, 'handover-1');
  api.reserveDurableLaunch(handover.file, handover.owner, 'handover-2');
  assert.equal(api.releaseInventoriedOwner(handover.file, handover.owner), false, 'unsealed inventory cannot release');
  assert.equal(api.sealDurableInventory(handover.file, handover.owner), true);
  const done = new DatabaseSync(handover.file);
  done.prepare("UPDATE supervisor_durable_launch SET state='complete', evidence=? WHERE sessionId=? AND generation=?").run(proof, handover.owner.sessionId, handover.owner.generation); done.close();
  assert.equal(api.releaseInventoriedOwner(handover.file, handover.owner), true);
  const next = api.acquireInventoriedOwner(handover.file, 'fixture', 'session-1', 'host-b');
  assert.ok(next); assert.notEqual(next.generation, handover.owner.generation);
  assert.equal(api.releaseInventoriedOwner(handover.file, handover.owner), false, 'stale release cannot affect successor');
  assert.equal(api.verifyDurableInventory(handover.file, next), false);

  await t.test('a sealed sibling can retire only a versioned reservation with no durable launch intent', { skip: process.platform !== 'win32' }, async () => {
    const fixture=setup('sibling-cancel');
    const sibling=api.reserveDurableLaunch(fixture.file,fixture.owner,'sibling');
    const delayed=api.reserveDurableLaunch(fixture.file,fixture.owner,'delayed');
    const db=new DatabaseSync(fixture.file);
    assert.throws(()=>db.prepare("UPDATE supervisor_durable_launch SET state='observing' WHERE launchId=?").run(delayed.launch.launchId),/supervisor_intent_required/,'older observers cannot bypass durable intent');
    db.prepare("UPDATE supervisor_durable_launch SET state='complete',evidence=? WHERE launchId=?").run(proof,sibling.launch.launchId);db.close();
    assert.equal(api.sealDurableInventory(fixture.file,fixture.owner),true);
    assert.equal(api.releaseInventoriedOwner(fixture.file,fixture.owner),true,'unstarted versioned sibling can be cancelled under the seal');
    const next=api.acquireInventoriedOwner(fixture.file,'fixture','session-1','next');assert.ok(next);
    const helper=path.join(dir,'unused-helper.exe');fs.writeFileSync(helper,'fixture');
    await assert.rejects(api.observeDurableLaunch({...delayed.launch,token:delayed.token,database:fixture.file,helper,command:process.execPath,args:[],parentIdentity:'1:1'}),/observer_claim_rejected/);
  });

  await t.test('an observer crash after intent but before spawn remains held', { skip: process.platform !== 'win32' }, async () => {
    const fixture=setup('intent-crash'),reservation=api.reserveDurableLaunch(fixture.file,fixture.owner,'crashed');
    const helper=path.join(dir,'intent-helper.exe');fs.writeFileSync(helper,'fixture');
    const request={...reservation.launch,token:reservation.token,database:fixture.file,helper,command:process.execPath,args:[],parentIdentity:'1:1'};
    const crashed=spawnSync(process.execPath,[path.join(repo,'e2e/fixtures/observer-intent-crash.cjs'),JSON.stringify(request)],{encoding:'utf8',windowsHide:true,env:{...process.env,INTENT_MODULE:modulePath}});
    assert.equal(crashed.status,77,crashed.stderr);
    const db=new DatabaseSync(fixture.file);const row=db.prepare('SELECT phase FROM supervisor_launch_v2 WHERE launchId=?').get('crashed');db.close();assert.equal(row.phase,'intent');
    assert.equal(api.sealDurableInventory(fixture.file,fixture.owner),true);assert.equal(api.releaseInventoriedOwner(fixture.file,fixture.owner),false);
  });

  await t.test('a legacy pending reservation cannot be cancelled', async () => {
    const fixture=setup('legacy-pending');api.reserveDurableLaunch(fixture.file,fixture.owner,'legacy');
    const db=new DatabaseSync(fixture.file);db.exec('DELETE FROM supervisor_launch_v2');db.close();
    assert.equal(api.sealDurableInventory(fixture.file,fixture.owner),true);assert.equal(api.releaseInventoriedOwner(fixture.file,fixture.owner),false);
  });

  await t.test('a mismatched version marker cannot authorize cancellation', async () => {
    const fixture=setup('mismatched-marker');api.reserveDurableLaunch(fixture.file,fixture.owner,'mismatch');
    const db=new DatabaseSync(fixture.file);db.prepare('UPDATE supervisor_launch_v2 SET tokenHash=? WHERE launchId=?').run('wrong','mismatch');db.close();
    assert.equal(api.sealDurableInventory(fixture.file,fixture.owner),true);assert.equal(api.releaseInventoriedOwner(fixture.file,fixture.owner),false);
  });

  await t.test('cancel and release roll back together on storage failure', async () => {
    const fixture=setup('cancel-rollback');api.reserveDurableLaunch(fixture.file,fixture.owner,'delayed');
    assert.equal(api.sealDurableInventory(fixture.file,fixture.owner),true);
    const db=new DatabaseSync(fixture.file);db.exec("CREATE TRIGGER reject_release BEFORE UPDATE OF active ON super_session_ownership WHEN NEW.active=0 BEGIN SELECT RAISE(ABORT,'synthetic release failure'); END");db.close();
    assert.throws(()=>api.releaseInventoriedOwner(fixture.file,fixture.owner),/synthetic release failure/);
    const check=new DatabaseSync(fixture.file);assert.equal(check.prepare('SELECT phase FROM supervisor_launch_v2 WHERE launchId=?').get('delayed').phase,'reserved');assert.equal(check.prepare('SELECT active FROM super_session_ownership WHERE sessionId=?').get('session-1').active,1);check.exec('DROP TRIGGER reject_release');check.close();
    assert.equal(api.releaseInventoriedOwner(fixture.file,fixture.owner),true);
  });

  await t.test('a real sibling observer seals after owner loss and the delayed reservation retires', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
    const fixture=setup('real-sibling'),running=api.reserveDurableLaunch(fixture.file,fixture.owner,'running'),delayed=api.reserveDurableLaunch(fixture.file,fixture.owner,'delayed');
    const helper=path.join(dir,'sibling-helper.exe');
    const build=spawnSync('gcc',['-O2','-municode',path.join(repo,'src/backend/native/argus-supervisor.c'),'-o',helper],{encoding:'utf8',windowsHide:true});assert.equal(build.status,0,build.stderr);
    const backend=fork(path.join(repo,'e2e/fixtures/durable-owner-backend.cjs'),[],{stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
    let output='',errors='',observer;backend.stdout.on('data',x=>output+=x);backend.stderr.on('data',x=>errors+=x);
    const wait=async(fn,label)=>{const end=Date.now()+10000;while(!fn()){assert.ok(Date.now()<end,`${label}: ${errors}`);await new Promise(r=>setTimeout(r,20));}};
    try {
      const ticks=spawnSync('powershell.exe',['-NoProfile','-Command',`([Diagnostics.Process]::GetProcessById(${backend.pid})).StartTime.ToFileTimeUtc()`],{encoding:'utf8',windowsHide:true});assert.equal(ticks.status,0,ticks.stderr);
      const message=new Promise(resolve=>backend.once('message',resolve));
      backend.send({observer:modulePath,config:{...running.launch,token:running.token,database:fixture.file,helper,command:process.execPath,args:[path.join(repo,'e2e/fixtures/supervisor-evidence-child.cjs')],parentIdentity:`${backend.pid}:${ticks.stdout.trim()}`,sealOnOwnerLoss:true}});
      observer=(await message).observer;await wait(()=>/LEAF \d+/.test(output),'provider did not start');
      backend.kill();
      await wait(()=>{const db=new DatabaseSync(fixture.file);try{const i=db.prepare('SELECT sealed FROM supervisor_durable_inventory WHERE sessionId=? AND generation=?').get(fixture.owner.sessionId,fixture.owner.generation);const l=db.prepare('SELECT state FROM supervisor_durable_launch WHERE launchId=?').get('running');return i.sealed===1&&l.state==='complete';}finally{db.close();}},'sibling did not seal and complete');
      assert.equal(api.releaseInventoriedOwner(fixture.file,fixture.owner),true,'only delayed unstarted sibling is cancelled');
      await assert.rejects(api.observeDurableLaunch({...delayed.launch,token:delayed.token,database:fixture.file,helper,command:process.execPath,args:[],parentIdentity:'1:1'}),/observer_claim_rejected/);
      assert.ok(api.acquireInventoriedOwner(fixture.file,'fixture','session-1','next'));
    } finally { if(backend.exitCode===null&&backend.signalCode===null)backend.kill();if(observer){try{process.kill(observer);}catch(e){if(e.code!=='ESRCH')throw e;}} }
  });

  const worker = path.join(dir, 'race.cjs');
  fs.writeFileSync(worker, `const a=require(process.argv[2]); const o=JSON.parse(process.argv[4]); process.send('ready'); process.on('message',()=>{try{const v=process.argv[5]==='seal'?a.sealDurableInventory(process.argv[3],o):!!a.reserveDurableLaunch(process.argv[3],o,'race');process.send({ok:v});}catch(e){process.send({ok:false});}});`);
  for (let i = 0; i < 6; i++) {
    const fixture = setup('race-' + i);
    const children = ['seal', 'launch'].map(action => fork(worker, [modulePath, fixture.file, JSON.stringify(fixture.owner), action], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true }));
    try {
      await Promise.all(children.map(child => new Promise(resolve => child.once('message', resolve))));
      const results = children.map(child => new Promise(resolve => child.once('message', resolve)));
      children.forEach(child => child.send('go'));
      const [sealed, launched] = await Promise.all(results);
      assert.equal(sealed.ok, true);
      assert.throws(() => api.reserveDurableLaunch(fixture.file, fixture.owner, 'after-seal'));
      assert.equal(api.verifyDurableInventory(fixture.file, fixture.owner), !launched.ok);
    } finally { children.forEach(child => { if (child.connected) child.disconnect(); }); }
  }
  await t.test('sealing waits for an observer already crossing the spawn boundary', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
    const fixture = setup('spawn-race'), reservation = api.reserveDurableLaunch(fixture.file, fixture.owner, 'spawn-race');
    const helper = path.join(dir, 'supervisor.exe');
    const build = spawnSync('gcc', ['-O2', '-municode', path.join(repo, 'src/backend/native/argus-supervisor.c'), '-o', helper], { encoding: 'utf8', windowsHide: true });
    assert.equal(build.status, 0, build.stderr);
    const marker = path.join(dir, 'spawn-entered');
    const wrapper = path.join(dir, 'observer.cjs');
    fs.writeFileSync(wrapper, `const c=require('node:child_process'),fs=require('node:fs'),spawn=c.spawn;c.spawn=(...a)=>{fs.writeFileSync(process.env.RACE_MARKER,'entered');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1200);return spawn(...a)};require(process.env.RACE_MODULE).observeDurableLaunch(JSON.parse(process.argv[2])).catch(e=>{console.error(e);process.exitCode=1});`);
    const backend = fork(path.join(__dirname, 'fixtures/durable-owner-backend.cjs'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, env: { ...process.env, RACE_MARKER: marker, RACE_MODULE: modulePath } });
    let output = '', errors = '', observer, sealer;
    backend.stdout.on('data', chunk => { output += chunk; }); backend.stderr.on('data', chunk => { errors += chunk; });
    backend.on('message', message => { observer = message.observer; });
    const wait = async (fn, why) => { const end = Date.now() + 10000; while (!fn()) { assert.ok(Date.now() < end, `${why}: ${output} ${errors}`); await new Promise(r => setTimeout(r, 20)); } };
    try {
      const ticks = spawnSync('powershell.exe', ['-NoProfile', '-Command', `([Diagnostics.Process]::GetProcessById(${backend.pid})).StartTime.ToFileTimeUtc()`], { encoding: 'utf8', windowsHide: true });
      assert.equal(ticks.status, 0, ticks.stderr);
      backend.send({ observer: wrapper, config: { ...reservation.launch, token: reservation.token, database: fixture.file, helper,
        command: process.execPath, args: [path.join(repo, 'e2e/fixtures/supervisor-evidence-child.cjs')], parentIdentity: `${backend.pid}:${ticks.stdout.trim()}` } });
      await wait(() => fs.existsSync(marker), 'observer did not reach spawn');
      sealer = fork(worker, [modulePath, fixture.file, JSON.stringify(fixture.owner), 'seal'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
      await new Promise(resolve => sealer.once('message', resolve));
      let sealed = false;
      const finished = new Promise(resolve => sealer.once('message', message => { sealed = true; resolve(message); }));
      sealer.send('go'); await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(sealed, false, 'seal must wait while spawn is inside its admission transaction');
      assert.equal((await finished).ok, true);
      await wait(() => /LEAF \d+/.test(output), 'provider did not start');
      assert.equal(api.verifyDurableInventory(fixture.file, fixture.owner), false);
      backend.kill();
      await wait(() => api.verifyDurableInventory(fixture.file, fixture.owner), 'evidence did not complete');
    } finally {
      if (backend.exitCode === null && backend.signalCode === null) backend.kill();
      if (observer) { try { process.kill(observer); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      if (sealer?.connected) sealer.disconnect();
    }
  });
  await t.test('a reservation cannot start its observer after sealing', { skip: process.platform !== 'win32', timeout: 10000 }, async () => {
    const fixture = setup('seal-first'), reservation = api.reserveDurableLaunch(fixture.file, fixture.owner, 'held-launch');
    const helper = path.join(dir, 'late-supervisor.exe');
    const build = spawnSync('gcc', ['-O2', '-municode', path.join(repo, 'src/backend/native/argus-supervisor.c'), '-o', helper], { encoding: 'utf8', windowsHide: true });
    assert.equal(build.status, 0, build.stderr);
    assert.equal(api.sealDurableInventory(fixture.file, fixture.owner), true);
    const config = { ...reservation.launch, token: reservation.token, database: fixture.file, helper,
      command: process.execPath, args: ['-e', 'process.stdout.write("UNSAFE")'], parentIdentity: '1:1' };
    const attempted = spawnSync(process.execPath, [modulePath, JSON.stringify(config)], { encoding: 'utf8', windowsHide: true });
    assert.notEqual(attempted.status, 0); assert.match(attempted.stderr, /observer_claim_rejected/);
    assert.equal(attempted.stdout, '');
    assert.equal(api.verifyDurableInventory(fixture.file, fixture.owner), false);
  });
});
