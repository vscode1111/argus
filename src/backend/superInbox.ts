import { randomUUID } from 'node:crypto';
import { chmodSync, realpathSync } from 'node:fs';
import type { Database } from './agentGraph';
import type { SuperOwner } from './superOwnership';

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => Database };
const INTERVAL_MS = 60_000;
const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export interface SuperNotice { id: string; company: string; text: string }
interface Receipt { sessionId: string; queued: boolean }
interface SavedReceipt { result: string; pendingId: string | null }
interface Batch {
  company: string;
  batchId: string;
  items: { id: string }[];
}

export class SuperInbox {
  private dispatcherLock?: Database;
  constructor(private readonly file: string, private readonly now = () => Date.now()) {
    this.db(db => db.exec(`
      CREATE TABLE IF NOT EXISTS super_pending (
        company TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS super_receipts (
        company TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, result TEXT NOT NULL,
        pendingId TEXT, expiresAt INTEGER, PRIMARY KEY (company, kind, id)
      );
      CREATE INDEX IF NOT EXISTS super_receipt_expiry ON super_receipts(expiresAt) WHERE expiresAt IS NOT NULL;
      CREATE INDEX IF NOT EXISTS super_receipt_pending ON super_receipts(pendingId) WHERE pendingId IS NOT NULL;
      CREATE TABLE IF NOT EXISTS super_cooldowns (company TEXT PRIMARY KEY, admittedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS super_receipt_clock (singleton INTEGER PRIMARY KEY CHECK(singleton=1), observedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS super_pending_deadlines (id TEXT PRIMARY KEY, deadline INTEGER NOT NULL);
    `));
  }
  // A separate lock database keeps the writer lease independent of inbox transactions.
  // SQLite releases it when the connection closes or its process exits.
  tryOwnDispatch(): boolean {
    if (this.dispatcherLock) return true;
    const file = realpathSync(this.file) + '.super-dispatch-lock';
    const lock = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      this.dispatcherLock = lock;
      return true;
    } catch (error) {
      lock.close();
      if ((error as { errcode?: number }).errcode === 5) return false;
      throw error;
    }
  }
  releaseDispatch(): void {
    this.dispatcherLock?.close();
    this.dispatcherLock = undefined;
  }

  private db<T>(read: (db: Database) => T): T {
    const db = new DatabaseSync(this.file);
    try { db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL'); return read(db); }
    finally { db.close(); }
  }

  private transaction<T>(write: (db: Database) => T): T {
    return this.db(db => {
      db.exec('BEGIN IMMEDIATE');
      try { const result = write(db); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    });
  }

  pending(): SuperNotice[] {
    return this.db(db => db.prepare('SELECT company, id, text FROM super_pending ORDER BY rowid').all() as unknown as SuperNotice[]);
  }

  private receiptClock(db: Database, now: number): number {
    const row = db.prepare(`INSERT INTO super_receipt_clock VALUES (1,?) ON CONFLICT(singleton) DO UPDATE
      SET observedAt=max(super_receipt_clock.observedAt,excluded.observedAt) RETURNING observedAt`).get(now) as { observedAt: number };
    return row.observedAt;
  }

  private pinDeadline(db: Database, pendingId: string, deadline: number) {
    db.prepare(`INSERT INTO super_pending_deadlines VALUES (?,?) ON CONFLICT(id) DO UPDATE
      SET deadline=max(super_pending_deadlines.deadline,excluded.deadline)`).run(pendingId, deadline);
  }

  accept<T extends { id: string }>(batch: Batch & { items: T[] }, target: () => Receipt | undefined, format: (items: T[]) => string,
    receiptDeadline?: number) {
    return this.transaction(db => {
      const now = this.now(), { company, batchId } = batch;
      const receiptNow = this.receiptClock(db, now);
      if (receiptDeadline !== undefined && receiptNow >= receiptDeadline) return { error: 'receipt_window_expired', status: 409 };
      db.prepare('DELETE FROM super_receipts WHERE expiresAt <= ?').run(receiptNow);
      db.prepare('DELETE FROM super_cooldowns WHERE admittedAt <= ?').run(now - INTERVAL_MS);
      const lookup = db.prepare('SELECT result, pendingId FROM super_receipts WHERE company=? AND kind=? AND id=?');
      const save = db.prepare('INSERT INTO super_receipts VALUES (?, ?, ?, ?, ?, ?)');
      const prior = lookup.get(company, 'batch', batchId) as SavedReceipt | undefined;
      if (prior) return { receipt: JSON.parse(prior.result) as Receipt };

      const items = new Map<string, T>();
      for (const item of batch.items) if (!items.has(item.id)) items.set(item.id, item);
      let duplicate: SavedReceipt | undefined;
      let pendingId: string | null = null;
      for (const id of items.keys()) {
        const saved = lookup.get(company, 'item', id) as SavedReceipt | undefined;
        if (saved) { duplicate ??= saved; pendingId ??= saved.pendingId; items.delete(id); }
      }
      if (!items.size && duplicate) {
        if (pendingId && receiptDeadline !== undefined) this.pinDeadline(db, pendingId, receiptDeadline);
        save.run(company, 'batch', batchId, duplicate.result, pendingId,
          pendingId ? null : Math.max(receiptNow + RECEIPT_TTL_MS, receiptDeadline ?? 0));
        return { receipt: JSON.parse(duplicate.result) as Receipt };
      }
      const receipt = target();
      if (!receipt) return { error: 'no_super_session', status: 404 };
      const pending = db.prepare('SELECT 1 FROM super_pending WHERE company=?').get(company);
      const last = db.prepare('SELECT admittedAt FROM super_cooldowns WHERE company=?').get(company) as { admittedAt: number } | undefined;
      const remaining = pending ? INTERVAL_MS : (last?.admittedAt ?? -Infinity) + INTERVAL_MS - now;
      if (remaining > 0) return { error: 'rate_limited', status: 429, retryAfter: Math.ceil(remaining / 1000) };
      const id = randomUUID(), result = JSON.stringify(receipt);
      const added = { company, id, text: format([...items.values()]) };
      db.prepare('INSERT INTO super_pending VALUES (?, ?, ?)').run(company, id, added.text);
      if (receiptDeadline !== undefined) this.pinDeadline(db, id, receiptDeadline);
      save.run(company, 'batch', batchId, result, id, null);
      for (const itemId of items.keys()) save.run(company, 'item', itemId, result, id, null);
      return { receipt, added };
    });
  }

  // The native provider cannot atomically acknowledge a SQLite transaction.
  // Claim at its submission boundary and never automatically replay an uncertain call.
  // With supervised dispatch, verify the supplied generation in this transaction.
  admit(notice: SuperNotice, valid: () => boolean, owner?: SuperOwner, veto?: () => void): boolean {
    return this.transaction(db => {
      if (!this.dispatcherLock || !valid()) return false;
      if (owner && !db.prepare('SELECT 1 FROM super_session_ownership WHERE sessionId=? AND generation=? AND owner=? AND active=1')
        .get(owner.sessionId, owner.generation, owner.owner)) return false;
      veto?.();
      const removed = db.prepare('DELETE FROM super_pending WHERE company=? AND id=?').run(notice.company, notice.id) as { changes: number };
      if (!removed.changes) return false;
      const now = this.now();
      const { deadline } = (db.prepare('DELETE FROM super_pending_deadlines WHERE id=? RETURNING deadline').get(notice.id) as { deadline: number } | undefined) ?? { deadline: 0 };
      const expiry = Math.max(this.receiptClock(db, now) + RECEIPT_TTL_MS, deadline);
      db.prepare('UPDATE super_receipts SET pendingId=NULL, expiresAt=? WHERE pendingId=?').run(expiry, notice.id);
      db.prepare('INSERT INTO super_cooldowns VALUES (?, ?) ON CONFLICT(company) DO UPDATE SET admittedAt=excluded.admittedAt')
        .run(notice.company, now);
      return true;
    });
  }
}
