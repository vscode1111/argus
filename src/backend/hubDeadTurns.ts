import type { ChildProcess } from 'child_process';
import type { HubInterlockStore } from './hubInterlockStore';
import { findProviderProcess, processTable, sameProcess, type ProcessTable, type ProviderProcess } from './processes';

/** A turn whose daemon is gone while the provider process that runs it is not. */
export interface PreviousTurn extends ProviderProcess { opKey: string }

export type ReadProcesses = () => Promise<ProcessTable | undefined>;

// The caller is about to write the turn, and starting the process listing blocks the event loop for a moment, so the first
// attempt waits. The CLI also appears under its shell only after the spawn; a loaded machine can need the later attempts.
const IDENTIFY_DELAYS_MS = [500, 1_000, 3_000, 10_000];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms).unref());
const known = new WeakMap<ChildProcess, ProviderProcess>();

/**
 * Records which process runs a dispatched turn, so that a later daemon can tell whether the turn may still be running.
 * The daemon itself holds only the launcher, usually a shell whose end proves nothing about the CLI below it.
 * For Codex the process passed in is the session's long-lived app-server, not a per-turn CLI: after a daemon crash the
 * row stays "running" for as long as that app-server lives, and "Stop previous turn" ends the whole app-server (the
 * thread can be resumed). This relies on the app-server exiting on stdin EOF once the old daemon is gone, the same path
 * as the graceful stop in providers/rpc.ts (`this.proc.stdin.end()`).
 */
export async function recordTurnProcess(store: HubInterlockStore, opKey: string, proc: ChildProcess,
  read: ReadProcesses = processTable, delays = IDENTIFY_DELAYS_MS): Promise<void> {
  for (const delay of delays) {
    await pause(known.has(proc) ? 0 : delay);
    if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      const state = store.journal(opKey)?.state;
      if (state !== 'intent' && state !== 'admitted') return;
      let provider = known.get(proc);
      if (!provider) {
        const table = await read();
        provider = table && findProviderProcess(table, proc.pid);
        // An exit during the read frees the launcher's PID, so what was found below it may be unrelated.
        if (proc.exitCode !== null || proc.signalCode !== null) return;
      }
      if (!provider) continue;
      known.set(proc, provider);
      store.recordProvider(opKey, provider);
      return;
    } catch { /* Try again; without a record the row keeps its fence, as before. */ }
  }
}

/**
 * Finishes the rows of a daemon that is gone once the recorded provider process is gone too. Returns the turns that may
 * still run. A row with no recorded process, or an unreadable process list, is left alone.
 */
// A refused send is often retried at once; a few seconds of reuse spares a full process listing per retry. Recording a
// turn's process still reads fresh, and a kill clears the cache.
const RECOVERY_SAMPLE_MAX_AGE_MS = 3_000;

export async function recoverDeadTurns(store: HubInterlockStore, company: string | undefined,
  read: ReadProcesses = () => processTable(RECOVERY_SAMPLE_MAX_AGE_MS)): Promise<PreviousTurn[]> {
  const rows = store.foreignDispatches(company);
  if (!rows.length) return [];
  const table = await read();
  if (!table) return [];

  const running: PreviousTurn[] = [];
  for (const row of rows) {
    const owner = table.all.get(row.ownerPid);
    // A process created after the row only reuses the PID of the daemon that wrote it. An unreadable start time proves nothing.
    if (owner && (owner.startedAt <= row.createdAt || owner.startedAt === table.at)) continue;
    if (sameProcess(table, row.provider)) running.push({ opKey: row.opKey, ...row.provider });
    else store.finishDeadDispatch(row.opKey, row.ownerInstance, row.provider);
  }
  return running;
}
