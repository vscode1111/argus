const { spawn } = require('node:child_process');
process.on('message', request => {
  const observer = spawn(process.execPath, [request.observer, JSON.stringify(request.config)], {
    detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
  });
  process.send({ observer: observer.pid });
  observer.on('exit', (code, signal) => { if (process.connected) process.send({ observerExit: code, signal }); });
  observer.unref();
});
setInterval(() => {}, 1000);
