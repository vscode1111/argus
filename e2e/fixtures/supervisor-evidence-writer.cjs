const fs = require('node:fs');
const marker = 'ARGUS_JOB_EMPTY_V1\n';
const mode = process.argv[2];
if (mode === 'stdout') process.stdout.write(marker);
if (mode === 'valid') fs.writeSync(3, marker);
if (mode === 'trailing') fs.writeSync(3, marker + 'extra');
if (mode === 'duplicate') fs.writeSync(3, marker + marker);
if (mode === 'truncated') fs.writeSync(3, marker.slice(0, -1));
if (mode === 'binary') fs.writeSync(3, Buffer.from([0xff, 0x00]));
if (mode === 'open') {
  fs.writeSync(3, marker);
  process.stdout.write('READY\n');
  process.stdin.once('data', () => process.exit(0));
}
if (mode === 'partial') {
  fs.writeSync(3, marker.slice(0, 6));
  setTimeout(() => { fs.writeSync(3, marker.slice(6)); process.exit(0); }, 100);
} else if (mode !== 'open') process.exit(0);
