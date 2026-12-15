// delivery-spawn fakes the provider processes and replaces every provider's history reads with
// cwd-blind fakes. Keep the real Codex history methods, so the ownership check in codex.ts runs;
// their RPC still goes to the fake app-server process that delivery-spawn starts.
const codex = require('../../out/backend/providers/registry').provider('codex');
const real = { load: codex.load, loadPage: codex.loadPage, withHistoryReader: codex.withHistoryReader };
require('./delivery-spawn.cjs');
Object.assign(codex, real);
