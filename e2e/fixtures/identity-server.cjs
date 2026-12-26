const fs = require('node:fs');
const path = require('node:path');

require('./runtime-home.cjs')(process.env.ARGUS_TEST_RUNTIME_HOME || path.dirname(process.env.ARGUS_GRAPH_DB));
process.env.ARGUS_USAGE_POLL = '0';
process.env.ARGUS_MODEL_REFRESH = '0';
const { startServer } = require(path.resolve(__dirname, '../../out/backend/index.js'));
const owner = process.env.ARGUS_TEST_DETACHED_OWNER === '1';
Promise.resolve().then(() => startServer({ port: 0, exclusiveGraphLease: process.env.ARGUS_TEST_EXCLUSIVE === '1', detachedOwner: owner })).then(server => {
  fs.writeFileSync(process.argv[2], JSON.stringify({ port: server.port, nonce: server.nonce, pid: process.pid }));
  if (process.env.ARGUS_HUB_INTERLOCK_DB) {
    const { hubInterlock } = require('../../out/backend/hubInterlock');
    void hubInterlock().recoverPilotAtStartup?.().catch(error => process.send?.({ type: 'pilotRecoveryPending', reason: error.message }));
  }
}).catch(error => { process.send?.({ type: 'startupRefusal', reason: error.message }); process.exitCode = 1; });
