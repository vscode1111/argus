const { execFileSync } = require('node:child_process');
const api = require(process.env.INVENTORY_MODULE);
const identity = execFileSync(process.env.INVENTORY_HELPER, ['--argus-owner-identity-v1'], { encoding: 'utf8', windowsHide: true }).trim();
const owner = api.acquireInventoriedOwner(process.env.INVENTORY_DB, 'inventory', 'session-1', 'fixture-owner', identity);
process.send({ owner, identity });
process.on('message', () => {});
