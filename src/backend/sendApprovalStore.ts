import { randomBytes, type KeyObject } from 'node:crypto';
import { SEND_APPROVAL_KIND, type AttestedSendApproval } from '../shared/sendApproval';
import { verifyHubPreview } from '../shared/sendApprovalProtocol';
import { canonicalRequestId, digest, GRANT_TTL_MS, signGrant } from './sendApprovalGrant';

type SqlValue = string | number | null;
interface Database {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...values: SqlValue[]): { changes: number | bigint };
    get(...values: SqlValue[]): Record<string, SqlValue> | undefined;
    all(...values: SqlValue[]): Record<string, SqlValue>[];
  };
}
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => Database };

const REQUEST_TTL_MS = 600_000;
const MAX_PENDING = 25;
const SCHEMA_VERSION = 1;

function migrate(db: Database): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== 0 && version !== SCHEMA_VERSION) throw Error('Unsupported send approvals schema version');
    if (version === 0) {
      const legacy = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'send_approvals'").get();
      if (legacy) db.exec('ALTER TABLE send_approvals RENAME TO send_approvals_v0');
      db.exec(`
        CREATE TABLE send_approvals (
          id TEXT PRIMARY KEY, preview TEXT, digest TEXT NOT NULL, receipt TEXT UNIQUE,
          deadline INTEGER NOT NULL, decision TEXT CHECK (decision IN ('send', 'reject', 'expired')),
          issued_at INTEGER, grant_json TEXT
        );
      `);
      if (legacy) db.exec(`
        INSERT INTO send_approvals (id, preview, digest, receipt, deadline, decision, issued_at, grant_json)
          SELECT id, preview, digest, receipt, deadline, decision, issued_at, grant_json FROM send_approvals_v0;
        DROP TABLE send_approvals_v0;
      `);
      db.exec(`
        CREATE INDEX send_approval_pending ON send_approvals(deadline) WHERE decision IS NULL;
        CREATE INDEX send_approval_receipt_expiry ON send_approvals(issued_at)
          WHERE decision IN ('send', 'reject') AND receipt IS NOT NULL;
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class SendApprovalStore {
  private readonly db: Database;

  constructor(file: string, private readonly key: KeyObject, private readonly hubKey: KeyObject,
    private readonly now: () => number) {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
      migrate(db);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  submit(attested: AttestedSendApproval) {
    const now = this.now();
    const { request } = attested;
    const id = canonicalRequestId(request.requestId)!;
    const receipt = randomBytes(32).toString('hex');
    this.prune(now);
    const result = this.db.prepare(`
      INSERT INTO send_approvals (id, preview, digest, receipt, deadline)
      SELECT ?, ?, ?, ?, ? WHERE
        (SELECT COUNT(*) FROM send_approvals WHERE decision IS NULL AND deadline > ?) < ?
      ON CONFLICT(id) DO NOTHING
    `).run(id, JSON.stringify(attested), request.previewDigest, digest(receipt), now + REQUEST_TTL_MS, now, MAX_PENDING);
    if (result.changes === 1) return { receipt };
    return { error: this.db.prepare('SELECT 1 FROM send_approvals WHERE id = ?').get(id) ? 'duplicate' : 'queue-full' };
  }

  watch() {
    const now = this.now();
    this.prune(now);
    return this.db.prepare(`
      SELECT preview FROM send_approvals WHERE decision IS NULL AND deadline > ? AND preview IS NOT NULL ORDER BY deadline, id
    `).all(now).flatMap(row => {
      const attested = verifyHubPreview(JSON.parse(String(row.preview)), this.hubKey);
      return attested ? [attested.request] : [];
    });
  }

  pending(requestId: string, previewDigest: string, now = this.now()) {
    const id = canonicalRequestId(requestId)!;
    this.db.prepare(`
      UPDATE send_approvals SET decision = 'expired', preview = NULL, receipt = NULL
      WHERE id = ? AND decision IS NULL AND deadline <= ?
    `).run(id, now);
    const row = this.db.prepare(`
      SELECT preview FROM send_approvals WHERE id = ? AND digest = ? AND decision IS NULL AND deadline > ? AND preview IS NOT NULL
    `).get(id, previewDigest, now);
    if (!row) return;
    const request = verifyHubPreview(JSON.parse(String(row.preview)), this.hubKey)?.request;
    if (request?.requestId === requestId && request.previewDigest === previewDigest) return request;
  }

  decide(requestId: string, previewDigest: string, decision: 'send' | 'reject', envelopeHash: string) {
    const now = this.now();
    const request = this.pending(requestId, previewDigest, now);
    if (!request || digest(JSON.stringify(request.envelope)) !== envelopeHash
      || decision === 'send' && request.envelope.checks.some(check => check.result === 'unsupported')) return false;
    // Legacy rows without authenticated preview provenance are ineligible for redemption.
    const grant = decision === 'send' ? JSON.stringify({ grant: signGrant(this.key, request, now) }) : null;
    return this.db.prepare(`
      UPDATE send_approvals SET decision = ?, issued_at = ?,
        preview = NULL, grant_json = ?
      WHERE id = ? AND digest = ? AND decision IS NULL AND deadline > ?
    `).run(decision, now, grant, canonicalRequestId(requestId)!, previewDigest, now).changes === 1;
  }

  result(receipt: string) {
    const now = this.now();
    const receiptHash = digest(receipt);
    const row = this.db.prepare('SELECT decision, deadline, issued_at, grant_json FROM send_approvals WHERE receipt = ?').get(receiptHash);
    if (!row) return { status: 'unavailable' };
    if (!row.decision && Number(row.deadline) <= now) {
      this.db.prepare(`UPDATE send_approvals SET decision = 'expired', preview = NULL, receipt = NULL
        WHERE receipt = ? AND decision IS NULL AND deadline <= ?`).run(receiptHash, now);
      return { status: 'unavailable' };
    }
    if (!row.decision) return { status: 'pending' };
    const issuedAt = Number(row.issued_at);
    if (now >= issuedAt + GRANT_TTL_MS) {
      this.db.prepare(`UPDATE send_approvals SET grant_json = NULL, receipt = NULL
        WHERE receipt = ? AND decision IN ('send', 'reject') AND issued_at <= ?`).run(receiptHash, now - GRANT_TTL_MS);
      return { status: 'unavailable' };
    }
    if (now < issuedAt) return { status: 'unavailable' };
    if (row.decision === 'reject') return { status: 'rejected' };
    const grant = JSON.parse(String(row.grant_json))?.grant;
    if (!grant) return { status: 'unavailable' };
    const spent = this.db.prepare(`
      UPDATE send_approvals SET grant_json = NULL, receipt = NULL WHERE receipt = ?
    `).run(receiptHash);
    return spent.changes === 1 ? { status: 'approved', kind: SEND_APPROVAL_KIND, grant } : { status: 'unavailable' };
  }

  private prune(now: number) {
    this.db.prepare(`
      UPDATE send_approvals SET decision = 'expired', preview = NULL, receipt = NULL WHERE decision IS NULL AND deadline <= ?
    `).run(now);
    this.db.prepare(`
      UPDATE send_approvals SET grant_json = NULL, receipt = NULL
      WHERE decision IN ('send', 'reject') AND receipt IS NOT NULL AND issued_at <= ?
    `).run(now - GRANT_TTL_MS);
  }

  close() {
    this.db.close();
  }
}
