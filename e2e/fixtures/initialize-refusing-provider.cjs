// A provider that answers every request with an error and stays up, so AppServerRpc.start() rejects
// after the supervisor and this process were spawned. Used to exercise teardown after an initialization failure.
const readline = require('node:readline');

readline.createInterface({ input: process.stdin }).on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.id !== undefined) {
    process.stdout.write(JSON.stringify({ id: request.id, error: { code: -32000, message: 'initialization refused' } }) + '\n');
  }
});
setInterval(() => {}, 1 << 30);
