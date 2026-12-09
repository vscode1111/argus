const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
  const msg=JSON.parse(line);if(msg.id===undefined)return;
  let result={};
  if(msg.method==='thread/turns/list')result={data:[{id:'turn',status:msg.params.threadId==='active'?'inProgress':'completed'}],nextCursor:null};
  if(msg.method==='thread/items/list'){
    const page=Number(msg.params.cursor||0),heavy=msg.params.threadId==='tool-heavy';
    result={data:Array.from({length:heavy?20:5},(_,i)=>({item:heavy?{id:`item-${page}-${i}`,type:'commandExecution',command:'inspect stock',status:'completed',aggregatedOutput:'stock\n'.repeat(300)}:{id:`item-${page}-${i}`,type:'agentMessage',text:'Inventory updated'}})),nextCursor:page<4?String(page+1):null};
  }
  process.stdout.write(JSON.stringify({id:msg.id,result})+'\n');
});
