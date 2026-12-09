import type { Database } from './agentGraph';

export interface TransferAuthorityClaim {
  storeId: string; company: string; goal: string; responsibility: string; owner: string; generation: number; scopeRevision: number;
}

/** Explicit internal setup only; existing graph writers do not participate in this fence. */
export function initializeTransferAuthority(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS graph_transfer_authority (
    company TEXT NOT NULL, goal TEXT NOT NULL, responsibility TEXT NOT NULL,
    owner TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation > 0),
    PRIMARY KEY(company, goal, responsibility)
  )`);
}

function identity(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_:/.-]{1,160}$/.test(value)) throw Error('transfer_authority_invalid_identity');
}

/** Trusted synchronous storage-only callback; the comparison and writes share one SQLite transaction. */
export function withTransferAuthority<T>(db: Database, claim: TransferAuthorityClaim, action: (tx: { advance(owner: string): number }) => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = transferAuthorityInTransaction(db, claim, action); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** Caller owns the write transaction and must roll back on any failure. */
export function transferAuthorityInTransaction<T>(db: Database, claim: TransferAuthorityClaim, action: (tx: { advance(owner: string): number }) => T): T {
  [claim.storeId, claim.company, claim.goal, claim.responsibility, claim.owner].forEach(identity);
  if (!Number.isSafeInteger(claim.generation) || claim.generation < 1 || !Number.isSafeInteger(claim.scopeRevision) || claim.scopeRevision < 0) throw Error('transfer_authority_invalid_revision');
  let active = true;
  try {
    const meta = db.prepare('SELECT store_id FROM graph_meta WHERE singleton=1').get() as { store_id: string } | undefined;
    if (!meta || meta.store_id !== claim.storeId) throw Error('transfer_authority_store_conflict');
    const scope = db.prepare('SELECT payload FROM graph_scopes WHERE company=? AND goal=?').get(claim.company, claim.goal) as { payload: string } | undefined;
    if (!scope || JSON.parse(scope.payload).revision !== claim.scopeRevision) throw Error('transfer_authority_scope_conflict');
    const row = db.prepare('SELECT owner, generation FROM graph_transfer_authority WHERE company=? AND goal=? AND responsibility=?').get(claim.company, claim.goal, claim.responsibility) as { owner: string; generation: number } | undefined;
    if (!row || row.owner !== claim.owner || row.generation !== claim.generation) throw Error('transfer_authority_stale');
    const tx = { advance(owner: string): number {
      if (!active) throw Error('transfer_authority_closed');
      identity(owner);
      if (claim.generation >= Number.MAX_SAFE_INTEGER) throw Error('transfer_authority_generation_exhausted');
      const changed = db.prepare('UPDATE graph_transfer_authority SET owner=?, generation=generation+1 WHERE company=? AND goal=? AND responsibility=? AND owner=? AND generation=?').run(owner, claim.company, claim.goal, claim.responsibility, claim.owner, claim.generation) as { changes: number | bigint };
      if (Number(changed.changes) !== 1) throw Error('transfer_authority_stale');
      return claim.generation + 1;
    } };
    const result = action(tx);
    if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as { then?: unknown }).then === 'function') throw Error('transfer_authority_async_transaction');
    return result;
  } finally { active = false; }
}
