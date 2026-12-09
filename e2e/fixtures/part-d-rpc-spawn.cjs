const cp = require('node:child_process'), path = require('node:path');
const spawn = cp.spawn;
cp.spawn = (binary, args, options) => {
  if (args?.[0] === 'app-server') return spawn(process.execPath, [path.join(__dirname, 'part-d-rpc-provider.cjs')], { ...options, shell: false });
  if (/\b(?:codex|claude)(?:\.exe|\.cmd)?\b/i.test([binary, ...(args || [])].join(' '))) throw Error('unexpected provider launch blocked');
  return spawn(binary, args, options);
};
