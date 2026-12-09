const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const {withTransferAuthority}=require(path.join(process.env.ARGUS_TEST_OUT,'backend/agentTransferAuthority'));
const db=new DatabaseSync(process.argv[2]); db.exec('PRAGMA busy_timeout=5000');
const claim={storeId:'store-a',company:'company',goal:'goal',responsibility:'worker',owner:'old',generation:1,scopeRevision:2};
try { withTransferAuthority(db,claim,tx=>{ if(process.argv[3]) { process.stdout.write('held\n'); const deadline=Date.now()+5000; while(!fs.existsSync(process.argv[3])) { if(Date.now()>deadline) throw Error('gate timeout'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10); } } db.prepare('INSERT INTO effects VALUES(?)').run('written'); tx.advance('new'); }); process.stdout.write('committed\n'); }
catch(e){ process.stderr.write(String(e)); process.exitCode=1; } finally { db.close(); }
