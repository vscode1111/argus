const readline = require('node:readline');
process.stderr.write('fixture diagnostic\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id !== undefined) process.stdout.write(JSON.stringify({ id: message.id, result: message.method === 'probe'
    ? { argv: process.argv.slice(2), cwd: process.cwd(), marker: process.env.SUPERVISOR_FIXTURE_MARKER } : {} }) + '\n');
});
