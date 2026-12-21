const { setTimeout: delay } = require('node:timers/promises');

async function verifyProviderExit(pids, probe = pid => process.kill(pid, 0), timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (const pid of pids) {
    for (;;) {
      try {
        probe(pid);
      } catch (error) {
        if (error.code === 'ESRCH') break;
        throw error;
      }
      if (Date.now() >= deadline) throw Error(`Fixture provider process ${pid} did not exit`);
      await delay(25);
    }
  }
}

async function retireAndClean(runtimes, pids, clean, verifyExit = verifyProviderExit) {
  const errors = [];
  for (const runtime of runtimes) {
    if (runtime.pid) pids.add(runtime.pid);
    try { runtime.dispose(); } catch (error) { errors.push(error); }
  }
  try { await verifyExit(pids); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Provider retirement failed');
  await clean();
}

function trackFixtureServer(server) {
  const sockets = new Set();
  server.httpServer.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return async () => {
    const closed = new Promise(resolve => server.httpServer.once('close', resolve));
    server.close();
    // HTTP close helpers do not destroy upgraded WebSocket connections.
    for (const socket of sockets) socket.destroy();
    await closed;
  };
}

module.exports = { retireAndClean, verifyProviderExit, trackFixtureServer };
