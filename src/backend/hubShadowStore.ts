import { inImmediateTransaction, withDurableLedger } from './durableSqlite';
import type { Database } from './agentGraph';

// Durable ledger of the shadow observations Argus sends to the Hub (design S2): the exact arguments of each
// `shadow.observe` (so a replay is byte-identical, also after a restart), whether the Hub has answered, and whether the
// end of an admitted send is still owed. One row per detached operation; it never holds a secret.
export type ShadowState = 'new' | 'observed' | 'failed';
export interface ShadowRow {
  opKey: string; company: string; args: string; argusOutcome: 'admitted' | 'refused' | 'unknown'; state: ShadowState; failure?: string;
  binding?: string; turnId?: string; pendingUpdate?: string; endState?: 'terminal' | 'abandoned'; endOutcome?: string; ended: boolean; attempts: number; createdAt: number;
}
type Raw = { op_key: string; company: string; args: string; argus_outcome: ShadowRow['argusOutcome']; state: ShadowState; failure: string | null;
  created_at: number; binding: string | null; turn_id: string | null; pending_update: string | null; end_state: ShadowRow['endState'] | null; end_outcome: string | null; ended: number; attempts: number };
const SCHEMA_VERSION = 2;
const KEY = /^[\x21-\x7e]{1,200}$/;
const fromRaw = (row: Raw): ShadowRow => ({ opKey: row.op_key, company: row.company, args: row.args, argusOutcome: row.argus_outcome, state: row.state,
  ended: row.ended === 1, attempts: row.attempts, createdAt: row.created_at, ...(row.failure && { failure: row.failure }), ...(row.turn_id && { turnId: row.turn_id }),
  ...(row.pending_update && { pendingUpdate: row.pending_update }), ...(row.end_state && { endState: row.end_state }),
  ...(row.end_outcome && { endOutcome: row.end_outcome }), ...(row.binding && { binding: row.binding }) });

export class HubShadowStore {
  constructor(readonly file: string) {
    this.tx(db => {
      const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (![0, 1, SCHEMA_VERSION].includes(version)) throw Error('hub_shadow_schema_unsupported');
      db.exec(`CREATE TABLE IF NOT EXISTS shadow_ops (
        op_key TEXT PRIMARY KEY, company TEXT NOT NULL, args TEXT NOT NULL,
        argus_outcome TEXT NOT NULL CHECK(argus_outcome IN ('admitted','refused','unknown')),
        state TEXT NOT NULL CHECK(state IN ('new','observed','failed')), failure TEXT, turn_id TEXT, pending_update TEXT,
        end_state TEXT CHECK(end_state IS NULL OR end_state IN ('terminal','abandoned')), end_outcome TEXT,
        ended INTEGER NOT NULL DEFAULT 0 CHECK(ended IN (0,1)), attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, binding TEXT)`);
      if (version === 1) db.exec('ALTER TABLE shadow_ops ADD COLUMN binding TEXT');
      db.exec(`CREATE TABLE IF NOT EXISTS shadow_attempts (
        id INTEGER PRIMARY KEY, op_key TEXT, reason TEXT, at INTEGER NOT NULL)`);
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    });
  }
  private tx<T>(action: (db: Database) => T): T { return this.read(db => inImmediateTransaction(db, action)); }
  private read<T>(action: (db: Database) => T): T { return withDurableLedger(this.file, action, { failFast: true }); }

  recordSkip(reason: string, opKey?: string): void {
    this.tx(db => db.prepare('INSERT INTO shadow_attempts(op_key,reason,at) VALUES(?,?,?)').run(opKey ?? null, reason, Date.now()));
  }

  /** A repeated request is counted separately from the unique observation it reuses. */
  coverage(since: number): { disposition: string; count: number }[] {
    const rows = this.read(db => db.prepare(`SELECT COALESCE(a.reason, o.failure, o.state, 'shadow_missing_evidence') AS disposition,
      COUNT(*) AS count FROM shadow_attempts a LEFT JOIN shadow_ops o ON o.op_key=a.op_key
      WHERE a.at >= ? GROUP BY disposition ORDER BY disposition`).all(since)) as { disposition: string; count: number }[];
    return rows.map(row => ({ ...row }));
  }

  get(opKey: string): ShadowRow | undefined {
    const row = this.read(db => db.prepare('SELECT * FROM shadow_ops WHERE op_key=?').get(opKey) as Raw | undefined);
    return row && fromRaw(row);
  }
  byTurn(turnId: string, sessionId?: string): ShadowRow | undefined {
    const row = this.read(db => db.prepare(`SELECT * FROM shadow_ops WHERE turn_id=? AND ended=0
      AND (? IS NULL OR json_extract(args,'$.identityKey')=?)`).get(turnId, sessionId ?? null, sessionId ?? null) as Raw | undefined);
    return row && fromRaw(row);
  }
  /** First write wins: a second insert for the same operation changes nothing and returns the stored row. */
  insert(opKey: string, company: string, args: string, outcome: ShadowRow['argusOutcome'], turnId?: string, end?: { state: 'terminal'; outcome: string }, binding?: string): ShadowRow {
    if (!KEY.test(opKey)) throw Error('hub_shadow_invalid_key');
    this.tx(db => {
      const at = Date.now();
      const inserted = db.prepare(`INSERT OR IGNORE INTO shadow_ops(op_key,company,args,argus_outcome,state,turn_id,end_state,end_outcome,created_at,updated_at,binding)
        VALUES(?,?,?,?,'new',?,?,?,?,?,?)`).run(opKey, company, args, outcome, turnId ?? null, end?.state ?? null, end?.outcome ?? null, at, at, binding ?? null) as { changes: number };
      db.prepare('INSERT INTO shadow_attempts(op_key,reason,at) VALUES(?,?,?)').run(opKey, inserted.changes ? null : 'shadow_repeated_operation', at);
    });
    return this.get(opKey)!;
  }
  private update(opKey: string, set: string, ...values: (string | number | null)[]): void {
    this.tx(db => db.prepare(`UPDATE shadow_ops SET ${set}, updated_at=? WHERE op_key=?`).run(...values, Date.now(), opKey));
  }
  setState(opKey: string, state: ShadowState, failure?: string): void { this.update(opKey, 'state=?, failure=?', state, failure ?? null); }
  addAttempt(opKey: string): number {
    return this.tx(db => {
      db.prepare('UPDATE shadow_ops SET attempts=attempts+1, updated_at=? WHERE op_key=?').run(Date.now(), opKey);
      return (db.prepare('SELECT attempts FROM shadow_ops WHERE op_key=?').get(opKey) as { attempts: number }).attempts;
    });
  }
  resetAttempts(opKey: string): void { this.update(opKey, 'attempts=0'); }
  setTurn(opKey: string, turnId: string): void { this.update(opKey, 'turn_id=?', turnId); }
  /** An `unknown` observation became definite: the one allowed update, sent later with these exact arguments. */
  setUpdate(opKey: string, update: string, outcome: ShadowRow['argusOutcome']): void {
    this.tx(db => db.prepare(`UPDATE shadow_ops SET pending_update=?, updated_at=? WHERE op_key=? AND argus_outcome='unknown'
      AND pending_update IS NULL AND ?<>'unknown'`).run(update, Date.now(), opKey, outcome));
  }
  applyUpdate(opKey: string, outcome: ShadowRow['argusOutcome']): void {
    this.update(opKey, 'args=pending_update, pending_update=NULL, argus_outcome=?, attempts=0', outcome);
  }
  setEnd(opKey: string, state: 'terminal' | 'abandoned', outcome: string): void {
    this.tx(db => db.prepare('UPDATE shadow_ops SET end_state=COALESCE(end_state,?), end_outcome=COALESCE(end_outcome,?), updated_at=? WHERE op_key=? AND ended=0')
      .run(state, outcome, Date.now(), opKey));
  }
  markEnded(opKey: string): void { this.update(opKey, 'ended=1'); }
  /** Rows that still owe the Hub a call, oldest first. */
  due(limit: number): ShadowRow[] {
    return (this.read(db => db.prepare(`SELECT * FROM shadow_ops WHERE ended=0 AND state<>'failed' AND (state='new' OR pending_update IS NOT NULL
      OR (argus_outcome='admitted' AND end_state IS NOT NULL)) ORDER BY created_at LIMIT ?`).all(limit)) as Raw[]).map(fromRaw);
  }
  /** Settled rows older than the cutoff are dropped; open ones are never touched. */
  prune(before: number): void {
    this.tx(db => {
      db.prepare('DELETE FROM shadow_attempts WHERE at<?').run(before);
      db.prepare("DELETE FROM shadow_ops WHERE updated_at<? AND (ended=1 OR state='failed' OR (argus_outcome='refused' AND state='observed'))").run(before);
    });
  }
}
