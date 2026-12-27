const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const trace = process.argv[2];
const pipe = process.argv[3], barrier = process.argv[4];
const worker = pipe ? require('node:net').connect(pipe) : spawn(process.execPath, [path.join(__dirname, 'delivery-provider.cjs'), 'rpc'], {
  detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  env: { ...process.env, ARGUS_TEST_FORWARD_HEARTBEAT: trace },
});
if (!pipe) fs.writeFileSync(trace + '.pids', JSON.stringify({ launcher: process.pid, worker: worker.pid }));
let awaitedReply;
if (barrier) {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.method === 'turn/start' && request.params.input?.some(part => part.text?.includes(barrier))) awaitedReply = request.id;
    worker.write(line + '\n');
  });
} else process.stdin.pipe(worker.stdin);
readline.createInterface({ input: pipe ? worker : worker.stdout }).on('line', line => {
  const reply = JSON.parse(line);
  if (reply.result?.turn?.id && (!barrier || reply.id === awaitedReply)) process.stdout.write(line + '\n', () => process.exit(0));
  else process.stdout.write(line + '\n');
});
