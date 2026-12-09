const { spawn, fork } = require('node:child_process');
if (process.argv[2] !== 'owner') {
  const owner = fork(__filename, ['owner'], { stdio: ['ignore', 1, 2, 3, 'ipc'], windowsHide: true });
  require('node:fs').closeSync(3);
  process.send({ owner: owner.pid });
  owner.on('message', message => process.send(message));
  process.on('message', message => { if (message.killOwner) owner.kill(); else owner.send(message); });
  setInterval(() => {}, 1000);
  return;
}
process.once('message', ({ helper, fixture, identity }) => {
  const child = spawn(helper, [process.execPath, fixture], {
    windowsHide: true, detached: true,
    stdio: ['pipe', 1, 2, 3],
    env: { ...process.env, ARGUS_SUPERVISOR_EVIDENCE_FD: '3', ARGUS_SUPERVISOR_OWNER: identity },
  });
  require('node:fs').closeSync(3);
  process.send({ pid: child.pid });
  process.on('message', message => { if (message.input) child.stdin.write(message.input); });
  child.on('exit', (code, signal) => process.send?.({ code, signal }));
});
setInterval(() => {}, 1000);
