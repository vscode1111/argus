// delivery-spawn replaces provider history reads with cwd-blind fakes. Put back the
// Codex ownership guard (codex.ts load/loadPage/withHistoryReader) in front of them,
// so reopening a session from the wrong workspace fails the way the real provider does.
require('./delivery-spawn.cjs');
const { sessionRecord } = require('../../out/backend/providers/store');
const codex = require('../../out/backend/providers/registry').providers().find(p => p.descriptor.id === 'codex');
for (const name of ['load', 'loadPage', 'withHistoryReader']) {
  const fake = codex[name];
  codex[name] = async (id, cwd, ...rest) => {
    if (!sessionRecord(id, cwd)) throw new Error('Conversation does not belong to this workspace');
    return fake(id, cwd, ...rest);
  };
}
