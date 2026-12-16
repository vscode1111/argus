const os = require('node:os');
const path = require('node:path');

if (!process.env.ARGUS_GRAPH_DB) throw Error('Private test graph path is required');
const original = os.userInfo;
os.userInfo = (...args) => ({ ...original(...args), homedir: process.env.ARGUS_TEST_RUNTIME_HOME || path.dirname(process.env.ARGUS_GRAPH_DB) });
