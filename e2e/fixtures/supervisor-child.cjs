const { spawn } = require('node:child_process');
if (process.argv[2] === 'leaf') {
  setInterval(() => {}, 1000);
} else {
  const child = spawn(process.execPath, [__filename, 'leaf'], { stdio: 'ignore', windowsHide: true });
  process.stdout.write(`LAUNCHER ${process.pid}\n`);
  process.stdout.write(`LEAF ${child.pid}\n`);
  process.stderr.write('fixture stderr\n');
  process.stdin.once('data', data => {
    process.stdout.write(`INPUT ${data.toString().trim()}\n`);
    if (process.argv[2] === 'normal') process.exit(0);
  });
  setInterval(() => {}, 1000);
}
