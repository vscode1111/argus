const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const original = os.userInfo;
const realHome = fs.realpathSync.native(original().homedir);

function auditLocks(home = realHome) {
  const lockDir = path.join(home, '.argus', 'graph-runtime-locks');
  const names = () => {
    try { return fs.readdirSync(lockDir); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const before = new Set(names());
  return () => {
    const after = names();
    const added = after.filter(name => !before.has(name));
    if (added.length) throw Error(`Unexpected graph-runtime lock files: ${added.join(', ')}`);
    return { before: before.size, after: after.length };
  };
}

function redirect(home, { pinAgy = true } = {}) {
  if (!home || !path.isAbsolute(home)) throw Error('A disposable runtime home is required');
  const target = fs.realpathSync.native(home);
  const relative = path.relative(path.join(realHome, '.argus'), target);
  if (!path.relative(realHome, target) || !(path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)))
    throw Error('The runtime home must not be the real profile or inside its .argus directory');
  const previous = os.userInfo;
  const previousAgy = process.env.ARGUS_AGY_BIN;
  if (pinAgy) process.env.ARGUS_AGY_BIN = path.join(target, 'absent-agy.exe');
  os.userInfo = (...args) => ({ ...original(...args), homedir: target });
  if (os.userInfo().homedir !== target) throw Error('Runtime home redirect failed');
  return () => {
    os.userInfo = previous;
    if (previousAgy === undefined) delete process.env.ARGUS_AGY_BIN;
    else process.env.ARGUS_AGY_BIN = previousAgy;
  };
}

const preload = path.join(__dirname, 'private-runtime-home.cjs').replaceAll('\\', '/');
module.exports = redirect;
module.exports.auditLocks = auditLocks;
module.exports.env = (home, env) => ({ ...env, ARGUS_TEST_RUNTIME_HOME: home,
  NODE_OPTIONS: [env.NODE_OPTIONS, `--require="${preload}"`].filter(Boolean).join(' ') });

