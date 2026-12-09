const cp=require('node:child_process'),fs=require('node:fs');
const spawn=cp.spawn;
cp.spawn=(...args)=>{
  const child=spawn(...args);
  fs.writeFileSync(process.env.ROLLBACK_HELPER_PID,String(child.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
  return child;
};
require(process.env.ROLLBACK_MODULE).observeDurableLaunch(JSON.parse(process.argv[2])).catch(error=>{console.error(error);process.exitCode=1;});
