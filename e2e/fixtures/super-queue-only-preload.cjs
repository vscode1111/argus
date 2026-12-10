const fs = require('node:fs'), path = require('node:path');
require('node:os').userInfo = () => ({ homedir: path.dirname(process.env.ARGUS_CONFIG) });
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = (binary, args, options) => {
  const child = spawn(binary, args, options);
  if (!args?.includes('--input-format') || !args.includes('--resume')) return child;
  const session = args[args.indexOf('--resume') + 1];
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (data, ...rest) => {
    const accepted = write(data, ...rest);
    let value;
    try { value = JSON.parse(String(data)); } catch { return accepted; }
    if (value.type === 'user' && value.message?.content?.some(part => part.type === 'text' && /hub: 1 new items for inventory/.test(part.text))) {
      process.send?.({ type: 'nativeNotice', session });
    }
    return accepted;
  };
  return child;
};
require(path.join(process.env.QUEUE_TEST_OUT, 'backend/index'));
const session = require(path.join(process.env.QUEUE_TEST_OUT, 'backend/session'));
const original = session.startGraphDelivery;
session.startGraphDelivery = (...args) => {
  fs.writeFileSync(process.env.QUEUE_TEST_REPORT, JSON.stringify({ dispatch: args[2], intake: args[4], authority: !!args[3] }));
  return original(...args);
};
