const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
if (process.argv[2] === 'leaf') { setInterval(() => {}, 1000); return; }
const leaf = spawn(process.execPath, [__filename, 'leaf'], { stdio: 'ignore', windowsHide: true });
fs.appendFileSync(process.env.DURABLE_PROVIDER_PROCESSES, JSON.stringify({ root: process.pid, leaf: leaf.pid }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'turn/start') fs.appendFileSync(process.env.DURABLE_PROVIDER_WRITES, JSON.stringify(m.params.input) + '\n');
  const result = m.method === 'thread/resume' ? { thread: { id: m.params.threadId } } : m.method === 'turn/start' ? { turn: { id: 'turn' } } : {};
  process.stdout.write(JSON.stringify({ id: m.id, result }) + '\n');
  if (m.method === 'turn/start') setTimeout(() => process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: m.params.threadId, turn: { id: 'turn', status: 'completed' } } }) + '\n'), 10);
});
// Keep the synthetic root alive after the backend's input pipe closes.
if (process.env.DURABLE_EXIT_ON_EOF === '1') process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
