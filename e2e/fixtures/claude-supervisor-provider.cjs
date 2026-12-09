const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
process.stderr.write('fixture diagnostic\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const input = JSON.parse(line);
  fs.writeFileSync(process.env.CLAUDE_FIXTURE_RESULT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), marker: process.env.CLAUDE_FIXTURE_MARKER, proxy: process.env.HTTP_PROXY, input, pid: process.pid, leaf: leaf.pid }));
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-1111-4111-8111-111111111111' }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'Complete', num_turns: 1 }) + '\n');
});
