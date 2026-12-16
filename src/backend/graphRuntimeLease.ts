import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Database } from './agentGraph';
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string, options?: { readOnly: boolean }) => Database };
const detachedLockIds = new WeakMap<object, () => string | undefined>();
export function detachedLockFile(lease: object): string | undefined { return detachedLockIds.get(lease)?.(); }

const leases = new WeakMap<object, () => boolean>();

export function validProtectedGraphLease(lease: object, file: string): boolean {
  try { return leases.get(lease)?.() === true && fs.realpathSync(file) === fs.realpathSync((lease as { canonical: string }).canonical); }
  catch { return false; }
}

export interface GraphRuntimeLease {
  canonical: string;
  dev: bigint;
  ino: bigint;
  close(): void;
  protect(prepare?: (graph: Database, lockFile: string | undefined) => boolean): boolean;
}

/** Participating backends hold a shared or exclusive rollback-journal lock for their lifetime. */
export function acquireGraphRuntimeLease(file: string, protectedMode: boolean, deferProtection = false): GraphRuntimeLease {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'a');
  fs.closeSync(fd);
  const canonical = fs.realpathSync(file);
  const identity = fs.statSync(canonical, { bigint: true });
  if (identity.nlink !== 1n) throw Error('graph_runtime_hardlinks_unsupported');
  if (identity.dev === 0n || identity.ino === 0n) throw Error('graph_runtime_identity_unavailable');
  const lockDir = path.join(os.userInfo().homedir, '.argus', 'graph-runtime-locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(lockDir, `${identity.dev.toString(16)}-${identity.ino.toString(16)}.sqlite`);
  fs.closeSync(fs.openSync(lockFile, 'a'));
  const lockIdentity = () => {
    const stat = fs.statSync(lockFile, { bigint: true });
    if (!stat.isFile() || !stat.dev || !stat.ino) return undefined;
    return JSON.stringify([fs.realpathSync.native(lockFile), String(stat.dev), String(stat.ino)]);
  };
  const originalLock = protectedMode ? lockIdentity() : undefined;
  const db = new DatabaseSync(lockFile);
  try {
    db.exec('PRAGMA busy_timeout=0');
    const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    if (journal.journal_mode.toLowerCase() !== 'delete') throw Error('graph_runtime_journal_unsupported');
    db.exec('CREATE TABLE IF NOT EXISTS runtime_lock (id INTEGER PRIMARY KEY CHECK(id=1))');
    if (protectedMode) {
      db.exec('BEGIN EXCLUSIVE');
    } else {
      db.exec('BEGIN');
    }
    // The SELECT is required to acquire a rollback-journal shared lock in ordinary mode.
    db.prepare('SELECT id FROM runtime_lock').all();
    let closed = false;
    let protectedReady = false;
    const currentLockFile = () => originalLock && originalLock === lockIdentity() ? fs.realpathSync.native(lockFile) : undefined;
    const protect: GraphRuntimeLease['protect'] = prepare => {
      if (closed || !protectedMode) throw Error('graph_runtime_lease_unavailable');
      const current = fs.statSync(canonical, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino || current.nlink !== 1n) throw Error('graph_runtime_store_mismatch');
      const graph = new DatabaseSync(canonical);
      try {
        graph.exec('BEGIN IMMEDIATE');
        try {
          if (prepare && !prepare(graph, currentLockFile())
            && !graph.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_runtime_mode'").get()) {
            graph.exec('ROLLBACK');
            return false;
          }
          graph.exec('CREATE TABLE IF NOT EXISTS graph_runtime_mode (id INTEGER PRIMARY KEY CHECK(id=1), protected INTEGER NOT NULL CHECK(protected=1)); INSERT OR IGNORE INTO graph_runtime_mode VALUES (1,1)');
          const rows = graph.prepare('SELECT id, protected FROM graph_runtime_mode').all() as { id: number; protected: number }[];
          if (rows.length !== 1 || rows[0].id !== 1 || rows[0].protected !== 1) throw Error('graph_runtime_mode_invalid');
          graph.exec('COMMIT');
          protectedReady = true;
          return true;
        } catch (error) { graph.exec('ROLLBACK'); throw error; }
      } finally { graph.close(); }
    };
    if (protectedMode) {
      if (!deferProtection) protect();
    } else {
      const graph = new DatabaseSync(canonical, { readOnly: true });
      try {
        const table = graph.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_runtime_mode'").get();
        if (table) {
          const rows = graph.prepare('SELECT id, protected FROM graph_runtime_mode').all() as { id: number; protected: number }[];
          if (rows.length !== 1 || rows[0].id !== 1 || rows[0].protected !== 1) throw Error('graph_runtime_mode_invalid');
          throw Error('graph_runtime_protected');
        }
      } finally { graph.close(); }
    }
    const lease = { canonical, dev: identity.dev, ino: identity.ino, protect, close() { if (!closed) { closed = true; db.exec('ROLLBACK'); db.close(); } } };
    detachedLockIds.set(lease, () => !closed && protectedReady ? currentLockFile() : undefined);
    leases.set(lease, () => {
      const current = fs.statSync(canonical, { bigint: true });
      return !closed && protectedReady && current.dev === identity.dev && current.ino === identity.ino && current.nlink === 1n;
    });
    return lease;
  } catch (error) {
    try { db.close(); } catch { /* Preserve the original refusal. */ }
    if ((error as { errcode?: number }).errcode === 5) throw Error('graph_runtime_busy');
    throw error;
  }
}
