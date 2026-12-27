import type { Database } from './agentGraph';

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string, options?: { readOnly: boolean }) => Database };

/**
 * Settings shared by the small local ledgers that must survive a crash: foreign keys on,
 * a five second wait for a competing writer, and a full fsync per commit. Each store
 * keeps its own transaction shape; only the connection policy is common.
 */
export const DURABLE_LEDGER_PRAGMAS = 'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL';

/** Opens the file for one action and always closes it, so no handle outlives the call. `readOnly` never creates a missing file. */
export function withDurableLedger<T>(file: string, action: (db: Database) => T, { failFast = false, readOnly = false } = {}): T {
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec(failFast ? 'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL' : DURABLE_LEDGER_PRAGMAS);
    return action(db);
  } finally { db.close(); }
}

/** BEGIN IMMEDIATE takes the write lock up front: every read in `action` is current. */
export function inImmediateTransaction<T>(db: Database, action: (db: Database) => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = action(db); db.exec('COMMIT'); return result; } catch (error) { try { db.exec('ROLLBACK'); } catch { /* Preserve the primary error. */ } throw error; }
}
