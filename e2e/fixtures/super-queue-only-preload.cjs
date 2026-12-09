const fs = require('node:fs'), path = require('node:path');
require(path.join(process.env.QUEUE_TEST_OUT, 'backend/index'));
const session = require(path.join(process.env.QUEUE_TEST_OUT, 'backend/session'));
const original = session.startGraphDelivery;
session.startGraphDelivery = (...args) => {
  fs.writeFileSync(process.env.QUEUE_TEST_REPORT, JSON.stringify({ dispatch: args[2], intake: args[4], authority: !!args[3] }));
  return original(...args);
};
