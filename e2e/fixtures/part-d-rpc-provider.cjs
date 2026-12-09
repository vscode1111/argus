const readline = require('node:readline');
const { randomUUID } = require('node:crypto');
const threadId = randomUUID(); let turn = 0;
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const notify = (method, params) => emit({ method, params: { threadId, ...params } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') emit({ id, result: {} });
  else if (method === 'model/list') emit({ id, result: { data: [{ id:'fixture-model', model:'fixture-model', displayName:'Fixture model', isDefault:true, supportedReasoningEfforts:[], inputModalities:['text'] }] } });
  else if (method === 'thread/start' || method === 'thread/resume') emit({ id, result: { thread: { id: threadId } } });
  else if (method === 'turn/start') {
    const turnId = `turn-${++turn}`; emit({ id, result: { turn: { id: turnId } } });
    notify('turn/started', { turn: { id: turnId } });
    if (turn === 1) notify('item/completed', { turnId, item: { id: 'question', type: 'agentMessage', text: 'Choose section', delivery: 'async', questions: [{ title: 'Section', options: ['North', 'South'] }] } });
    notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
  } else if (id !== undefined && method) emit({ id, result: {} });
});
