// The downgrade gate of the daemon scripts (SP-S7.3): a daemon may be stopped for a replacement that might not know the
// ordinary queue proof only when its health reports zero queued ordinary rows. A positive count, an unknown one, or no answer
// at all refuses. A health reply with no detached section (a daemon without the detached owner) or without the field (a
// build from before it) has no queue to protect and passes.
'use strict';

/** The reason to refuse, or undefined when the stop may go on. */
function ordinaryQueueRefusal(health) {
  const queued = health?.detached?.ordinaryQueued;
  if (queued === 'unknown') return 'The ordinary queue state is unknown. Settle it (legacy transition) before replacing the daemon.';
  if (typeof queued === 'number' && queued > 0) return 'Ordinary queued rows remain. Settle them before replacing the daemon.';
  return undefined;
}

/** Reads the serving daemon's health; an unreachable or malformed answer is a refusal, not a pass. */
async function ordinaryQueueGate(port, fetchHealth = defaultFetch) {
  let health;
  try { health = await fetchHealth(port); } catch { return 'The daemon health could not be read, so its ordinary queue is unknown.'; }
  return ordinaryQueueRefusal(health);
}

async function defaultFetch(port) {
  const reply = await fetch(`http://127.0.0.1:${port}/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  if (!reply.ok) throw Error('health');
  return reply.json();
}

module.exports = { ordinaryQueueRefusal, ordinaryQueueGate };
