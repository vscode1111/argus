import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Receipt } from './hubAdapter';
interface ReceiptDatabase {
  exec(sql: string): void;
  prepare(sql: string): { run(...args: (string | number | null)[]): { changes: number }; get(...args: (string | number)[]): unknown; all(...args: (string | number)[]): unknown[] };
  close(): void;
}
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string | URL, options: { readOnly: boolean }) => ReceiptDatabase };
const incarnation = randomUUID();
export type NativeOutcome = 'success' | 'error' | 'interrupted';
export interface RelayAudit {
  id: string; sender: string; target: string; workspace: string; digest: string;
  graphProof: string; expiresAt: number; createdAt: number;
  offlineScope?: { company: string; goal: string };
}
interface Row {
  operation: string; session: string; binding: string; digest: string; boot: string;
  status: 'prepared' | 'dispatch-unknown' | 'admitted' | 'terminal' | 'refused';
  revision: number; native: string | null; outcome: NativeOutcome | null;
  hub_receipt?: string | null;
}

function readHubReceipt(stored: string): Receipt {
  return JSON.parse(stored, (key, value) => key === 'outcome' && value === 'owner_lost' ? 'interrupted' : value);
}

export interface IdleRequest {
  operation: string; session: string; company: string; goal: string; key: string;
  owner: string; stop: number; expires: number; text: string; revision: number;
  binding: string; digest: string; predecessor: string | null | undefined;
  /** How the entry routed this row (SP-S7.3): under the pilot's ordinary proof, or as before with no Hub authority. */
  route: 'legacy' | 'ordinary'; proof?: string;
  /** The company mode generation the proof was taken under: queued ordinary rows of an earlier generation are settled at enqueue. */
  generation?: number;
}
type IdleSummaryRow = Pick<IdleRequest, 'operation' | 'session' | 'company' | 'goal' | 'key' | 'owner' | 'stop' | 'expires' | 'revision' | 'binding'>
  & { route: 'legacy' | 'ordinary' | null; route_proof: string | null };

export interface IdleRow extends Omit<IdleRequest, 'route' | 'proof'> {
  parent: string | null;
  outcome: 'success' | 'error' | 'interrupted' | null;
  /** Null: written before routes were recorded. It never counts as proved under a Hub route. */
  route: 'legacy' | 'ordinary' | null; route_proof: string | null;
}
type PendingIdleRow = IdleRow & { hasUnresolvedDispatch: 0 | 1 };
const unresolvedDispatchStatus = "status IN ('dispatch-unknown','admitted')";
const idleSelect = `SELECT q.*, r.binding, r.digest, r.revision,
  CASE WHEN p.status='refused' OR prior.state IN ('cancelled','expired') THEN 'error'
    WHEN p.status='terminal' AND p.outcome<>'success' THEN p.outcome ELSE q.evidence END AS outcome
  FROM detached_idle q JOIN detached_send_v1 r ON r.operation=q.operation
  LEFT JOIN detached_send_v1 p ON p.operation=q.parent LEFT JOIN detached_idle prior ON prior.operation=q.parent`;

// Provision once, before committing the graph seal. Normal receipt access uses mode=rw.
export function provisionDetachedReceipts(file: string, ledgerId: string): void {
  closeSync(openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file, { readOnly: false });
  try {
    db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
      CREATE TABLE detached_ledger (id TEXT PRIMARY KEY);
      CREATE TABLE detached_send_v1 (
        operation TEXT PRIMARY KEY, session TEXT NOT NULL, binding TEXT NOT NULL, digest TEXT NOT NULL,
        revision INTEGER NOT NULL, boot TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('prepared','dispatch-unknown','admitted','terminal','refused')),
        native TEXT, outcome TEXT CHECK(outcome IN ('success','error','interrupted')),
        CHECK((status IN ('admitted','terminal')) = (native IS NOT NULL)),
        CHECK((status='terminal') = (outcome IS NOT NULL))
      );
      CREATE UNIQUE INDEX detached_open_session ON detached_send_v1(session)
        WHERE ${unresolvedDispatchStatus};`);
    db.prepare('INSERT INTO detached_ledger VALUES (?)').run(ledgerId);
    db.exec('COMMIT');
  } finally { db.close(); }
}

// Separate from graph snapshots. Pending A3 payloads are cleared at cancellation, expiry or write intent.
export class DetachedReceipts {
  private readonly writeUri: URL;
  idleEnabled = false;

  constructor(private readonly file: string, private readonly ledgerId: string, private readonly verifyFiles: () => boolean) {
    this.writeUri = pathToFileURL(file);
    this.writeUri.search = 'mode=rw';
  }

  available(): boolean {
    return this.checkLedger('read');
  }

  recoverAtStartup(): boolean {
    // Reading through a non-creating, writable connection lets SQLite roll back
    // a hot journal. Request-time availability checks remain read-only.
    return this.checkLedger('recovery');
  }

  private checkLedger(mode: 'read' | 'recovery'): boolean {
    try {
      return this.database(db => !!db.prepare(`SELECT 1 FROM sqlite_schema WHERE
        name='detached_open_session' AND type='index' AND tbl_name='detached_send_v1'`).get(), mode);
    } catch { return false; }
  }

  private database<T>(action: (db: ReceiptDatabase) => T, mode: 'read' | 'write' | 'terminal' | 'recovery' | 'queue' = 'write'): T {
    if (!this.verifyFiles()) throw Error('detached_owner_unavailable');
    const db = new DatabaseSync(mode === 'read' ? this.file : this.writeUri, { readOnly: mode === 'read' });
    try {
      if (mode === 'recovery' && !this.verifyFiles()) throw Error('detached_owner_unavailable');
      db.exec(mode === 'write' ? 'PRAGMA busy_timeout=1000' : 'PRAGMA busy_timeout=0');
      if (mode === 'write' || mode === 'terminal' || mode === 'queue') db.exec('PRAGMA synchronous=FULL');
      const id = db.prepare('SELECT id FROM detached_ledger').get() as { id: string } | undefined;
      if (id?.id !== this.ledgerId || !this.verifyFiles()) throw Error('detached_owner_unavailable');
      return action(db);
    } finally { db.close(); }
  }

  enableIdle(): void {
    try {
      this.database(db => {
      db.exec(`CREATE TABLE IF NOT EXISTS detached_idle (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, operation TEXT UNIQUE NOT NULL,
        session TEXT NOT NULL, company TEXT NOT NULL, goal TEXT NOT NULL, key TEXT NOT NULL,
        owner TEXT NOT NULL, stop INTEGER NOT NULL, expires INTEGER NOT NULL,
        text TEXT, bytes INTEGER NOT NULL, predecessor TEXT, parent TEXT, evidence TEXT,
        state TEXT NOT NULL CHECK(state IN ('queued','dispatched','cancelled','expired')),
        route TEXT CHECK(route IN ('legacy','ordinary')), route_proof TEXT,
        CHECK((state='queued')=(text IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS detached_idle_native ON detached_send_v1(session,native) WHERE status='terminal';
      CREATE INDEX IF NOT EXISTS detached_idle_target ON detached_idle(session,seq) WHERE state='queued';`);
      // A table from an earlier build gets the route columns; its rows keep them null, which is never a proved route.
      const columns = (db.prepare('PRAGMA table_info(detached_idle)').all() as { name: string }[]).map(column => column.name);
      if (!columns.includes('route')) db.exec("ALTER TABLE detached_idle ADD COLUMN route TEXT CHECK(route IN ('legacy','ordinary'))");
      if (!columns.includes('route_proof')) db.exec('ALTER TABLE detached_idle ADD COLUMN route_proof TEXT');
      }, 'queue');
      this.idleEnabled = true;
    } catch { /* Unavailable A3 schema leaves A4 usable. */ }
  }

  private queueTransaction<T>(action: (db: ReceiptDatabase) => T): T {
    return this.database(db => {
      db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
      try {
        const result = action(db);
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }, 'queue');
  }

  enqueueIdle(row: IdleRequest, limits: readonly number[]): boolean {
    return this.queueTransaction(db => {
      if (db.prepare('SELECT 1 FROM detached_send_v1 WHERE operation=?').get(row.operation)) return false;
      if (row.predecessor === undefined) throw Error('idle_predecessor_unproven');
      this.expireIdleRows(db);
      // A row whose proof is of an earlier mode generation can never dispatch; a new row must not chain to it, because its
      // expiry or cancellation would cancel the successor.
      if (row.route === 'ordinary' && row.generation !== undefined) {
        db.prepare(`UPDATE detached_idle SET state='cancelled',text=NULL,bytes=0 WHERE session=? AND state='queued' AND route='ordinary'
          AND COALESCE(json_extract(route_proof,'$.generation'),-1)<>?`).run(row.session, row.generation);
      }
      const usage = db.prepare(`SELECT count(*) AS total, coalesce(sum(bytes),0) AS bytes,
        coalesce(sum(session=?),0) AS target, coalesce(sum(CASE WHEN session=? THEN bytes ELSE 0 END),0) AS targetBytes,
        coalesce(sum(company=?),0) AS company, coalesce(sum(CASE WHEN company=? THEN bytes ELSE 0 END),0) AS companyBytes
        FROM detached_idle WHERE state='queued'`).get(row.session, row.session, row.company, row.company) as Record<string, number>;
      const bytes = Buffer.byteLength(row.text);
      const amounts = [usage.target+1, usage.targetBytes+bytes, usage.company+1, usage.companyBytes+bytes, usage.total+1, usage.bytes+bytes];
      if (amounts.some((amount, i) => amount > limits[i])) throw Error('idle_queue_full');
      const tail = db.prepare("SELECT operation FROM detached_idle WHERE session=? AND state='queued' ORDER BY seq DESC LIMIT 1")
        .get(row.session) as { operation: string } | undefined;
      db.prepare("INSERT INTO detached_send_v1 (operation,session,binding,digest,revision,boot,status) VALUES (?,?,?,?,?,?,'prepared')")
        .run(row.operation, row.session, row.binding, row.digest, row.revision, incarnation);
      db.prepare(`INSERT INTO detached_idle (operation,session,company,goal,key,owner,stop,expires,text,bytes,predecessor,parent,evidence,state,route,route_proof)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`).run(row.operation, row.session, row.company, row.goal, row.key, row.owner,
        row.stop, row.expires, row.text, bytes, tail ? null : row.predecessor, tail?.operation ?? null,
        !tail && !row.predecessor ? 'success' : null, row.route, row.route === 'ordinary' ? row.proof ?? null : null);
      return true;
    });
  }

  private expireIdleRows(db: ReceiptDatabase): void {
    db.prepare("UPDATE detached_idle SET state='expired',text=NULL,bytes=0 WHERE state='queued' AND expires<=?").run(Date.now());
  }

  expireIdle(): void {
    this.queueTransaction(db => this.expireIdleRows(db));
  }

  pendingIdle(): PendingIdleRow[] {
    return this.database(db => db.prepare(`SELECT pending.*, EXISTS (
      SELECT 1 FROM detached_send_v1 WHERE session=pending.session AND ${unresolvedDispatchStatus}
    ) AS hasUnresolvedDispatch FROM (${idleSelect} WHERE q.state='queued') pending ORDER BY pending.seq`).all() as PendingIdleRow[], 'read');
  }

  idleSummary(owner: string, company: string, goal: string, key: string): IdleSummaryRow[] {
    return this.database(db => db.prepare(`SELECT q.operation, q.session, q.company, q.goal, q.key, q.owner,
      q.stop, q.expires, r.revision, r.binding, q.route, q.route_proof FROM detached_idle q
      JOIN detached_send_v1 r ON r.operation=q.operation
      WHERE q.owner=? AND q.company=? AND (?='' OR q.goal=?) AND (?='' OR q.key=?)
        AND q.state='queued' AND q.expires>? ORDER BY q.seq`)
      .all(owner, company, goal, goal, key, key, Date.now()) as IdleSummaryRow[], 'read');
  }

  /**
   * Cancels a queued row. With `match` (SP-S7.3) the cancellation is one statement conditioned on the receipt the caller verified
   * and on the route and proof it read, so a row that is not that receipt's own, or changed since, is left untouched.
   */
  cancelIdle(operation: string, match?: { session: string; binding: string; digest: string; route: string | null; proof: string | null }): void {
    this.queueTransaction(db => {
      if (!match) {
        db.prepare("UPDATE detached_idle SET state='cancelled',text=NULL,bytes=0 WHERE operation=? AND state='queued'").run(operation);
        return;
      }
      db.prepare(`UPDATE detached_idle SET state='cancelled',text=NULL,bytes=0 WHERE operation=? AND state='queued'
        AND session=? AND route IS ? AND route_proof IS ?
        AND EXISTS (SELECT 1 FROM detached_send_v1 r WHERE r.operation=detached_idle.operation AND r.session=? AND r.binding=? AND r.digest=?)`)
        .run(operation, match.session, match.route, match.proof, match.session, match.binding, match.digest);
    });
  }

  /** Queued rows enqueued under an ordinary proof. A build from before routes existed would arm and dispatch them without it. */
  ordinaryQueued(): number {
    return this.database(db => this.ordinaryCount(db), 'read');
  }

  /**
   * The durable count, read from the table itself and not from whether this handle enabled the queue: a table that cannot
   * hold an ordinary row (absent, or without route columns) counts 0 in a ledger that could be read; an unreadable ledger throws.
   */
  private ordinaryCount(db: ReceiptDatabase): number {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='detached_idle'").get()) return 0;
    if (!(db.prepare('PRAGMA table_info(detached_idle)').all() as { name: string }[]).some(column => column.name === 'route')) return 0;
    return Number((db.prepare("SELECT count(*) AS n FROM detached_idle WHERE state='queued' AND route='ordinary'").get() as { n: number }).n);
  }

  /** Cancels every queued ordinary row, so that no reader of this ledger that ignores the recorded proof can dispatch one. */
  settleOrdinaryIdle(): number {
    return this.queueTransaction(db => {
      if (this.ordinaryCount(db) === 0) return 0;
      // The receipts of those rows are proven unwritten, so the drain inventory does not count them as open sends; the public
      // disposition stays the queue's ('cancelled').
      db.prepare(`UPDATE detached_send_v1 SET status='refused' WHERE status='prepared' AND operation IN
        (SELECT operation FROM detached_idle WHERE state='queued' AND route='ordinary')`).run();
      return Number(db.prepare("UPDATE detached_idle SET state='cancelled',text=NULL,bytes=0 WHERE state='queued' AND route='ordinary'").run().changes);
    });
  }

  idleTerminal(session: string, turn: string, outcome: NativeOutcome): void {
    this.database(db => db.prepare(`UPDATE detached_idle SET evidence=? WHERE session=? AND state='queued' AND evidence IS NULL
      AND (predecessor=? OR parent IN (SELECT operation FROM detached_send_v1
        WHERE session=? AND native=? AND status='terminal'))`).run(outcome, session, turn, session, turn), 'queue');
  }

  idleBeforeWrite(operation: string): void {
    this.queueTransaction(db => {
      const head = db.prepare(idleSelect + ` WHERE q.operation=? AND q.state='queued' AND q.expires>?
        AND NOT EXISTS (SELECT 1 FROM detached_idle earlier WHERE earlier.session=q.session AND earlier.state='queued' AND earlier.seq<q.seq)`)
        .get(operation, Date.now()) as IdleRow | undefined;
      if (head?.outcome !== 'success') throw Error('idle_queue_not_ready');
      const changed = db.prepare(`UPDATE OR IGNORE detached_send_v1 SET status='dispatch-unknown',boot=?
        WHERE operation=? AND status='prepared'`).run(incarnation, operation).changes;
      if (changed !== 1) throw Error('receipt_unresolved_dispatch');
      db.prepare("UPDATE detached_idle SET state='dispatched',text=NULL,bytes=0 WHERE operation=?").run(operation);
    });
  }

  claim(operation: string, session: string, binding: string, digest: string, revision: number) {
    return this.database(db => db.prepare(`INSERT INTO detached_send_v1
      (operation,session,binding,digest,revision,boot,status) VALUES (?,?,?,?,?,?,'prepared')
      ON CONFLICT(operation) DO NOTHING`).run(operation, session, binding, digest, revision, incarnation).changes === 1);
  }

  preserveHubReceipt(receipt: Receipt, session: string, binding: string, revision: number, digest?: string, existingOnly = false): void {
    this.database(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const ownerSettled = this.isOwnerSettled(db, receipt.operationId);
        if (ownerSettled && receipt.status !== 'terminal') return db.exec('COMMIT');
        if (!(db.prepare('PRAGMA table_info(detached_send_v1)').all() as { name: string }[]).some(c => c.name === 'hub_receipt')) {
          db.exec('ALTER TABLE detached_send_v1 ADD COLUMN hub_receipt TEXT');
        }
        const row = db.prepare('SELECT * FROM detached_send_v1 WHERE operation=?').get(receipt.operationId) as Row | undefined;
        const previousOutcome = row?.hub_receipt ? readHubReceipt(row.hub_receipt).outcome : row?.outcome;
        if (existingOnly && (!row || !digest) || row && (row.session !== session || row.binding !== binding || digest && row.digest !== digest
          || row.native && row.native !== receipt.turnId
          || row.status === 'terminal' && (receipt.status !== 'terminal'
            || (!ownerSettled || row.hub_receipt) && receipt.outcome !== previousOutcome))) {
          throw Error('receipt_hub_conflict');
        }
        const status = receipt.status === 'terminal' || receipt.status === 'admitted' ? receipt.status : 'dispatch-unknown';
        const outcome = status === 'terminal' && ['success', 'interrupted'].includes(receipt.outcome ?? '') ? receipt.outcome!
          : status === 'terminal' ? 'error' : null;
        db.prepare(`INSERT INTO detached_send_v1(operation,session,binding,digest,revision,boot,status,native,outcome,hub_receipt)
          VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(operation) DO UPDATE SET status=excluded.status,native=excluded.native,
          outcome=excluded.outcome,hub_receipt=excluded.hub_receipt`).run(receipt.operationId, session, binding,
          digest ?? '', revision, incarnation, status, status === 'dispatch-unknown' ? null : receipt.turnId!, outcome, JSON.stringify(receipt));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
  }

  /**
   * What the ledger stored for an operation (SP-S7.3): its session and binding, whether the Hub route wrote its receipt,
   * and for a queued row the route and proof recorded at enqueue. Read only; undefined when the operation is unknown.
   */
  provenance(operation: string): { session: string; binding: string; hub: boolean; route?: string | null; proof?: string | null } | undefined {
    return this.database(db => {
      const row = db.prepare('SELECT * FROM detached_send_v1 WHERE operation=?').get(operation) as Row | undefined;
      if (!row) return undefined;
      const idle = this.idleEnabled
        ? db.prepare('SELECT route, route_proof FROM detached_idle WHERE operation=?').get(operation) as { route: string | null; route_proof: string | null } | undefined
        : undefined;
      return { session: row.session, binding: row.binding, hub: !!row.hub_receipt,
        ...(idle && { route: idle.route, proof: idle.route_proof }) };
    }, 'read');
  }

  lookup(operation: string, binding: string, digest?: string) {
    return this.database(db => {
      const row = db.prepare('SELECT * FROM detached_send_v1 WHERE operation=?').get(operation) as Row | undefined;
      if (!row || row.binding !== binding) throw Error('receipt_unavailable');
      if (digest !== undefined && row.digest !== digest) throw Error('receipt_payload_conflict');
      if (row.hub_receipt) return { version: 1, sessionId: row.session,
        ...(this.isOwnerSettled(db, operation) && this.settledReceipt(row)), ...readHubReceipt(row.hub_receipt) } as
        { version: number; sessionId: string; operationId: string; status: string; turnId?: string; outcome?: string };
      if (row.status === 'terminal' && this.isOwnerSettled(db, operation)) return this.settledReceipt(row);
      const idle = this.idleEnabled
        ? db.prepare('SELECT state FROM detached_idle WHERE operation=?').get(operation) as { state: string } | undefined
        : undefined;
      const pending = idle && idle.state !== 'dispatched' ? idle.state : undefined;
      const status = pending ?? (row.boot !== incarnation && row.status === 'prepared' ? 'not-dispatched'
        : row.boot !== incarnation && row.status === 'admitted' ? 'outcome-unknown' : row.status);
      return this.localReceipt(row, status);
    }, 'read');
  }

  private localReceipt(row: Row, status: string = row.status) {
    return { version: 1, operationId: row.operation, sessionId: row.session, assignmentRevision: row.revision,
      status, turnId: row.native || null, outcome: row.outcome };
  }

  private settledReceipt(row: Row) {
    return { ...this.localReceipt(row), ownerSettled: true as const };
  }

  private isOwnerSettled(db: ReceiptDatabase, operation: string): boolean {
    return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='detached_owner_settlement'").get()
      && !!db.prepare('SELECT 1 FROM detached_owner_settlement WHERE operation=?').get(operation);
  }

  private settlementCandidate(db: ReceiptDatabase, operation: string) {
    const row = db.prepare('SELECT * FROM detached_send_v1 WHERE operation=?').get(operation) as Row | undefined;
    if (!row) throw Error('detached_settle_not_found');
    if (row.status !== 'admitted' && row.status !== 'dispatch-unknown') throw Error('detached_settle_status');
    if (row.boot === incarnation) throw Error('detached_settle_current_boot');
    if (row.hub_receipt != null) throw Error('detached_settle_hub_receipt');
    return row;
  }

  staleSettlementCandidate(operation: string) {
    return this.database(db => this.settlementCandidate(db, operation), 'read');
  }

  settleStale(expected: Row, quote: string, quoteDate: string, checkTarget: () => void) {
    return this.database(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const operation = expected.operation;
        const row = this.settlementCandidate(db, operation);
        if (row.session !== expected.session || row.boot !== expected.boot || row.status !== expected.status
          || row.native !== expected.native || row.binding !== expected.binding || row.digest !== expected.digest
          || row.revision !== expected.revision) throw Error('detached_settle_row_changed');
        checkTarget();
        db.exec(`CREATE TABLE IF NOT EXISTS detached_owner_settlement (
          operation TEXT PRIMARY KEY, previous_status TEXT NOT NULL, native TEXT,
          quote TEXT NOT NULL, quote_date TEXT NOT NULL, settled_at INTEGER NOT NULL
        )`);
        db.prepare('INSERT INTO detached_owner_settlement VALUES (?,?,?,?,?,?)')
          .run(operation, row.status, row.native, quote, quoteDate, Date.now());
        // Terminal rows need a non-null native field. An empty value records the lack of native proof.
        db.prepare("UPDATE detached_send_v1 SET status='terminal',native=COALESCE(native,''),outcome='interrupted' WHERE operation=?")
          .run(operation);
        db.exec('COMMIT');
        return this.settledReceipt({ ...row, status: 'terminal', outcome: 'interrupted' });
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
  }

  beforeWrite(operation: string) {
    this.database(db => {
      const changed = db.prepare(`UPDATE OR IGNORE detached_send_v1 SET status='dispatch-unknown'
        WHERE operation=? AND boot=? AND status='prepared'`).run(operation, incarnation).changes;
      if (changed !== 1) throw Error('receipt_unresolved_dispatch');
    });
  }

  enableRelay(): void {
    this.queueTransaction(db => {
      db.exec(`CREATE TABLE IF NOT EXISTS detached_relay (
      id TEXT PRIMARY KEY, request TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK(disposition IN ('pending','cancelled','rejected','refused','approved','expired')),
      actor TEXT, enrollment TEXT, decided_at INTEGER, native_operation TEXT
      )`);
      if (!(db.prepare('PRAGMA table_info(detached_relay)').all() as { name: string }[])
        .some(column => column.name === 'native_operation')) {
        // Only an approved legacy row with matching native proof belongs to relay.
        db.exec(`ALTER TABLE detached_relay ADD COLUMN native_operation TEXT;
          UPDATE detached_relay SET native_operation=id WHERE disposition='approved' AND EXISTS (
            SELECT 1 FROM detached_send_v1 r WHERE r.operation=detached_relay.id
            AND r.session=json_extract(request,'$.target') AND r.binding=json_extract(request,'$.graphProof')
            AND r.digest=json_extract(request,'$.digest') AND r.status IN ('dispatch-unknown','admitted','terminal')
          );
          UPDATE detached_send_v1 SET operation='relay:' || operation WHERE operation IN (
            SELECT native_operation FROM detached_relay WHERE native_operation IS NOT NULL
          );
          UPDATE detached_relay SET native_operation='relay:' || native_operation WHERE native_operation IS NOT NULL`);
      }
    });
  }

  proposeRelay(request: RelayAudit) {
    return this.database(db => {
      const saved = db.prepare(`INSERT INTO detached_relay(id,request,disposition)
        SELECT ?,?,'pending' WHERE (SELECT count(*) FROM detached_relay)<16384
        ON CONFLICT(id) DO NOTHING`).run(request.id, JSON.stringify(request)).changes;
      if (saved !== 1) throw Error('graph_relay_capacity');
    });
  }

  relayReceipt(id: string) {
    return this.database(db => {
      const row = db.prepare(`SELECT a.request,a.disposition,
        CASE WHEN r.status='admitted' AND r.boot<>? THEN 'outcome-unknown' ELSE r.status END AS native
        FROM detached_relay a LEFT JOIN detached_send_v1 r ON a.disposition='approved'
          AND r.operation=a.native_operation AND r.session=json_extract(a.request,'$.target')
          AND r.binding=json_extract(a.request,'$.graphProof') AND r.digest=json_extract(a.request,'$.digest')
        WHERE a.id=?`).get(incarnation, id) as
        { request: string; disposition: string; native: string | null } | undefined;
      if (row) return { request: JSON.parse(row.request) as RelayAudit, disposition: row.disposition, native: row.native };
    }, 'read');
  }

  hasQueuedTarget(session: string): boolean {
    return this.idleEnabled && this.database(db =>
      !!db.prepare("SELECT 1 FROM detached_idle WHERE session=? AND state='queued' AND expires>?").get(session, Date.now()), 'read');
  }

  hasUnresolvedDispatch(session: string): boolean {
    return this.database(db => !!db.prepare(`SELECT 1 FROM detached_send_v1 WHERE session=? AND ${unresolvedDispatchStatus}`).get(session), 'read');
  }

  decideRelay(id: string, disposition: 'cancelled' | 'rejected' | 'refused' | 'expired', actor?: string, enrollment?: string): boolean {
    return this.database(db => db.prepare(`UPDATE detached_relay SET disposition=?,actor=?,enrollment=?,decided_at=?
      WHERE id=? AND disposition='pending'`).run(disposition, actor ?? null, enrollment ?? null, Date.now(), id).changes === 1);
  }

  admitRelay(request: RelayAudit, actor: string, enrollment: string, admits: () => boolean) {
    return this.queueTransaction(db => {
      // The colon is outside the wire grammar for A3 and A4 operation IDs.
      const operation = 'relay:' + request.id;
      if (!admits() || Date.now() >= request.expiresAt) throw Error('graph_relay_expired');
      if (db.prepare(`UPDATE detached_relay SET disposition='approved',actor=?,enrollment=?,decided_at=?,native_operation=?
          WHERE id=? AND disposition='pending' AND request=?`).run(actor, enrollment, Date.now(), operation, request.id, JSON.stringify(request)).changes !== 1) {
        throw Error('graph_relay_unavailable');
      }
      db.prepare(`INSERT INTO detached_send_v1(operation,session,binding,digest,revision,boot,status)
        VALUES (?,?,?,?,0,?,'dispatch-unknown')`).run(operation, request.target, request.graphProof, request.digest, incarnation);
      return operation;
    });
  }

  refuse(operation: string, expected: 'prepared' | 'dispatch-unknown' = 'prepared') {
    this.database(db => db.prepare(`UPDATE detached_send_v1 SET status='refused'
      WHERE operation=? AND boot=? AND status=?`).run(operation, incarnation, expected));
  }

  revokeUnwritten(operation: string) {
    this.database(db => db.prepare(`UPDATE detached_send_v1 SET status='refused'
      WHERE operation=? AND boot=? AND status IN ('prepared','dispatch-unknown')`).run(operation, incarnation));
  }

  accepted(operation: string, native: string) {
    if (!native || native.length > 160) throw Error('receipt_native_proof_missing');
    this.database(db => {
      if (db.prepare(`UPDATE detached_send_v1 SET native=?,status='admitted'
        WHERE operation=? AND boot=? AND status='dispatch-unknown'`).run(native, operation, incarnation).changes !== 1) {
        throw Error('receipt_admission_conflict');
      }
    });
  }

  terminal(operation: string, native: string, outcome: NativeOutcome) {
    this.database(db => {
      if (db.prepare(`UPDATE detached_send_v1 SET outcome=?,status='terminal'
        WHERE operation=? AND boot=? AND native=? AND (status='admitted' OR (status='terminal' AND outcome=?))`).run(outcome, operation, incarnation, native, outcome).changes !== 1) {
        throw Error('receipt_terminal_conflict');
      }
    }, 'terminal');
  }
}
