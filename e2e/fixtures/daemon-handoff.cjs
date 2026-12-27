const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
const daemon = [...process.execArgv, process.argv[1]];

// Keep the real daemon restart path, but route its replacement launch to the fixture owner.
childProcess.spawn = function (command, args, options) {
  if (command === process.execPath && options?.env?.ARGUS_DAEMON_FORCE_START === '1' &&
      Array.isArray(args) && args.length === daemon.length && args.every((arg, i) => arg === daemon[i])) {
    process.send({ type: 'fixture-daemon-handoff', env: options.env });
    return { unref() {} };
  }
  return spawn.apply(this, arguments);
};
