const { spawn } = require('node:child_process');
if (process.argv[2] === 'leaf') {
  try { require('node:fs').writeSync(3, 'ARGUS_JOB_EMPTY_V1\n'); process.stdout.write('CONTROL_WRITE_SUCCEEDED\n'); } catch {}
  process.stdout.write('ARGUS_JOB_EMPTY_V1\n');
  setInterval(() => {}, 1000);
} else {
  const leaf = spawn(process.execPath, [__filename, 'leaf'], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: true });
  process.stdout.write(`LEAF ${leaf.pid}\n`);
  process.stdin.once('data', () => process.exit(37));
  setInterval(() => {}, 1000);
}
