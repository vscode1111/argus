const cp=require('node:child_process');
cp.spawn=()=>process.exit(77);
require(process.env.INTENT_MODULE).observeDurableLaunch(JSON.parse(process.argv[2])).catch(error=>{console.error(error);process.exitCode=1;});
