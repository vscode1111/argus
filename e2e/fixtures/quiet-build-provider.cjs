const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const readline = require('node:readline');

const [dir, scenario] = process.argv.slice(2);
if (scenario === 'child') {
  const endpoint = net.createServer(socket => socket.end(String(process.pid)));
  endpoint.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(path.join(dir, 'endpoint'), String(endpoint.address().port));
    const kind = process.argv[4];
    if (kind === 'noise') {
      const interval = setInterval(() => fs.appendFileSync(path.join(dir, 'unrelated.log'), 'building\n'), 250);
      endpoint.once('close', () => clearInterval(interval));
    }
    setTimeout(() => endpoint.close(), kind === 'healthy' ? 32_000 : 45_000);
  });
} else {
  const threadId = `inventory-${path.basename(dir)}`;
  let turnId, child, starts = 0;
  const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
  const event = (method, fields) => ({ method, params: { threadId, turnId, ...fields } });
  const complete = status => send(event('turn/completed', { turn: { id: turnId, status } }));
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: {} });
    if (method === 'thread/start' || method === 'thread/resume') send({ id, result: { thread: { id: threadId } } });
    if (method === 'turn/start') {
      fs.appendFileSync(path.join(dir, 'starts'), JSON.stringify(params.input) + '\n');
      turnId = `inventory-turn-${++starts}`;
      const reply = { id, result: { turn: scenario === 'missing-turn-id' ? {} : { id: turnId } } };
      const item = { id: 'build-item', type: 'commandExecution', command: 'build inventory', status: 'inProgress' };
      const started = event('item/started', { item });
      if (scenario === 'foreign') started.params.turnId = 'old-turn';
      if ((scenario.startsWith('after-relay') && starts <= 2) || (scenario === 'answer' && starts === 1)) {
        send(reply);
        if (scenario === 'answer') send(event('item/completed', { item: { id: 'stock-question', type: 'agentMessage',
          delivery: 'async', questions: [{ title: '@argus-long-build\nSelect a batch', options: ['First batch'] }] } }));
        complete('completed');
        return;
      }
      if (scenario === 'unproven' || scenario === 'after-relay') process.stdout.write(JSON.stringify(started) + '\n' + JSON.stringify(reply) + '\n');
      else process.stdout.write(JSON.stringify(reply) + '\n' + JSON.stringify(started) + '\n');
      if (scenario === 'approval') send({ id: 997, ...event('item/commandExecution/requestApproval', { itemId: item.id, command: item.command, cwd: dir }) });
      if (scenario === 'approval') return;
      child = spawn(process.execPath, [__filename, dir, 'child', scenario === 'after-relay-ack' ? 'healthy' : scenario], { windowsHide: true, stdio: 'ignore' });
      child.once('exit', code => {
        if (code !== 0) return;
        send(event('item/completed', { item: { ...item, status: 'completed', exitCode: code } }));
        complete('completed');
      });
    }
    if (id === 997 && !method) complete('completed');
    if (method === 'turn/steer') fs.appendFileSync(path.join(dir, 'steers'), 'steer\n');
    if (method === 'turn/interrupt') {
      fs.appendFileSync(path.join(dir, 'interrupts'), JSON.stringify(params) + '\n');
      if (scenario === 'terminal-before-interrupt-reply') {
        send(event('turn/completed', { turn: { id: turnId, status: 'failed', error: { message: 'Inventory interrupt refused' } } }));
        return send({ id, error: { code: -32000, message: 'Inventory interrupt refused' } });
      }
      if (scenario === 'reject-stop') return send({ id, error: { code: -32000, message: 'Inventory interrupt refused' } });
      if (scenario === 'silent-stop') return;
      if (scenario === 'late-stop-ack') { setTimeout(() => send({ id, result: {} }), 6500); return; }
      if (scenario !== 'terminal-without-ack') send({ id, result: {} });
      if (scenario === 'ack-without-terminal') return;
      if (child) { child.once('exit', () => complete('interrupted')); child.kill(); }
      else complete('interrupted');
    }
  });
}
