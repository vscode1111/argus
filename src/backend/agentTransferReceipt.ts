import { createHash } from 'crypto';
import type { Database } from './agentGraph';
import { bounded, integer, name } from './agentGraphValidation';

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => Database };
const LIMIT = 4096;
export interface TransferReceiptRequest {
  operationId: string; storeId: string; storeRevision: number; company: string; goal: string; scopeRevision: number; requestJson: string;
}

/** Internal transaction scaffold only. Its caller must establish operator and delivery authority before use. */
export function withTransferReceipt(file: string, request: TransferReceiptRequest, apply: (db: Database) => unknown): { replayed: boolean; result: unknown } {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    try { const result = transferReceiptInTransaction(db, request, apply); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

/** Caller owns the write transaction and must roll back on any failure. */
export function transferReceiptInTransaction(db: Database, request: TransferReceiptRequest, apply: (db: Database) => unknown): { replayed: boolean; result: unknown } {
  const operationId = bounded(request.operationId, 128), storeId = bounded(request.storeId, 128), company = name(request.company), goal = name(request.goal);
  if (!/^[A-Za-z0-9_-]+$/.test(operationId)) throw Error('graph_transfer_invalid_operation');
  const storeRevision = integer(request.storeRevision), scopeRevision = integer(request.scopeRevision);
  const requestJson = bounded(request.requestJson, 65536);
  const parsed: unknown = JSON.parse(requestJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('graph_transfer_invalid_request');
  const binding = JSON.stringify({ version: 1, storeId, storeRevision, company, goal, scopeRevision, requestJson });
  const digest = createHash('sha256').update(binding).digest('hex');
      const meta = db.prepare('SELECT store_id, revision FROM graph_meta WHERE singleton=1').get() as { store_id: string; revision: number } | undefined;
      if (!meta || meta.store_id !== storeId) throw Error('graph_transfer_store_conflict');
      db.exec(`CREATE TABLE IF NOT EXISTS graph_transfer_receipts (
        operation_id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version=1), binding TEXT NOT NULL,
        digest TEXT NOT NULL, result TEXT NOT NULL
      )`);
      const existing = db.prepare('SELECT version, binding, digest, result FROM graph_transfer_receipts WHERE operation_id=?').get(operationId) as { version: number; binding: string; digest: string; result: string } | undefined;
      if (existing) {
        if (existing.version !== 1 || existing.binding !== binding || existing.digest !== digest) throw Error('graph_transfer_receipt_mismatch');
        const result: unknown = JSON.parse(existing.result); return { replayed: true, result };
      }
      if (meta.revision !== storeRevision) throw Error('graph_transfer_revision_conflict');
      const row = db.prepare('SELECT payload FROM graph_scopes WHERE company=? AND goal=?').get(company, goal) as { payload: string } | undefined;
      if (!row || JSON.parse(row.payload).revision !== scopeRevision) throw Error('graph_transfer_scope_conflict');
      const count = db.prepare('SELECT count(*) AS count FROM graph_transfer_receipts').get() as { count: number };
      if (count.count >= LIMIT) throw Error('graph_transfer_receipt_capacity');
      const value = apply(db);
      if (value && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function') throw Error('graph_transfer_async_transaction');
      const resultJson = JSON.stringify(value);
      if (typeof resultJson !== 'string' || Buffer.byteLength(resultJson) > 65536) throw Error('graph_transfer_invalid_result');
      const result: unknown = JSON.parse(resultJson);
      db.prepare('INSERT INTO graph_transfer_receipts VALUES(?,1,?,?,?)').run(operationId, binding, digest, resultJson);
      return { replayed: false, result };
}
