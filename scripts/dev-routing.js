'use strict';

const { health, readInfo } = require('./daemon-status.js');

function hasDevelopmentOverrides() {
  return Boolean(process.env.ARGUS_CONFIG || process.env.ARGUS_GRAPH_DB);
}

async function findDevelopmentDaemonPort() {
  const info = readInfo();
  if (!info || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535
    || !Number.isInteger(info.pid) || info.pid < 1) return undefined;

  const status = await health(info.port);
  if (status?.pid === info.pid) return info.port;

  // A busy daemon can still own native writers while its health endpoint stalls.
  try { process.kill(info.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return undefined; }
  throw new Error('The registered Argus daemon did not answer. Try again when it is ready, or use yarn dev --standalone for isolated backend work.');
}

module.exports = { findDevelopmentDaemonPort, hasDevelopmentOverrides };
