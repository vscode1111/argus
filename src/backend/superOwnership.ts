import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { sessionId } from './agentGraphValidation';
import type { Database } from './agentGraph';

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => Database };

export interface SuperOwner { sessionId: string; generation: string; owner: string; active: boolean }

// This is a trust boundary, not a PID or timeout check. A future implementation must
// fence legacy hosts and prove the complete prior writer tree is quiescent.
export type VerifySuperQuiescence = (session: string, previous: Readonly<SuperOwner> | undefined) => boolean;

/** Session-scoped ownership accepts either slot, while a contradictory registration proves neither. */
export function hasSuperSessionRegistration(db: Database, company: string, id: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='graph_super_registration_ordinary'").get()) {
    return !!db.prepare('SELECT 1 FROM graph_super_registration WHERE company=? AND sessionId=?').get(company, id);
  }
  const rows = db.prepare(`SELECT company FROM graph_super_registration WHERE sessionId=?
    UNION ALL SELECT company FROM graph_super_registration_ordinary WHERE sessionId=?`).all(id, id) as { company: string }[];
  return rows.length === 1 && rows[0].company === company;
}

export class SuperOwnership {
  constructor(private readonly file: string, private readonly verify?: VerifySuperQuiescence) {
    this.db(db => db.exec(`CREATE TABLE IF NOT EXISTS super_session_ownership (
      sessionId TEXT PRIMARY KEY, generation TEXT NOT NULL, owner TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1))
    )`));
  }

  private db<T>(action: (db: Database) => T): T {
    const db = new DatabaseSync(this.file);
    try { db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL'); return action(db); }
    finally { db.close(); }
  }

  private transaction<T>(action: (db: Database) => T): T {
    return this.db(db => {
      db.exec('BEGIN IMMEDIATE');
      try { const result = action(db); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    });
  }

  private previous(db: Database, id: string): SuperOwner | undefined {
    const row = db.prepare('SELECT sessionId, generation, owner, active FROM super_session_ownership WHERE sessionId=?').get(id) as (Omit<SuperOwner, 'active'> & { active: number }) | undefined;
    return row && { ...row, active: row.active === 1 };
  }

  private inventoried(db: Database, id: string, generation: string): boolean {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='supervisor_durable_inventory'").get()) return false;
    return !!db.prepare('SELECT 1 FROM supervisor_durable_inventory WHERE sessionId=? AND generation=?').get(id, generation);
  }

  isInventoried(owned: Readonly<SuperOwner>): boolean {
    return this.db(db => this.inventoried(db, sessionId(owned.sessionId), owned.generation));
  }
  matchesFile(file: string): boolean { return realpathSync(this.file) === realpathSync(file); }

  private verified(id: string, previous: SuperOwner | undefined): boolean {
    try { return this.verify?.(id, previous && Object.freeze({ ...previous })) === true; }
    catch { return false; }
  }

  acquire(company: string, session: string, owner: string): SuperOwner | undefined {
    const id = sessionId(session);
    if (!owner || !company) return undefined;
    return this.transaction(db => {
      if (!hasSuperSessionRegistration(db, company, id)) return undefined;
      const previous = this.previous(db, id);
      if (previous && this.inventoried(db, id, previous.generation)) return undefined;
      if (!this.verified(id, previous)) return undefined;
      const next = { sessionId: id, generation: randomUUID(), owner, active: true };
      db.prepare(`INSERT INTO super_session_ownership VALUES (?, ?, ?, 1)
        ON CONFLICT(sessionId) DO UPDATE SET generation=excluded.generation, owner=excluded.owner, active=1`)
        .run(id, next.generation, owner);
      return next;
    });
  }

  isActive(owned: Readonly<SuperOwner>): boolean {
    const id = sessionId(owned.sessionId);
    return this.db(db => !!db.prepare('SELECT 1 FROM super_session_ownership WHERE sessionId=? AND generation=? AND owner=? AND active=1')
      .get(id, owned.generation, owned.owner));
  }

  release(owned: SuperOwner): boolean {
    const id = sessionId(owned.sessionId);
    return this.transaction(db => {
      const current = this.previous(db, id);
      if (current && this.inventoried(db, id, current.generation)) return false;
      if (!current || !current.active || current.generation !== owned.generation || current.owner !== owned.owner || !this.verified(id, current)) return false;
      db.prepare('UPDATE super_session_ownership SET active=0 WHERE sessionId=? AND generation=? AND owner=?')
        .run(id, current.generation, current.owner);
      return true;
    });
  }
}
