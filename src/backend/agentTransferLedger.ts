import type { Database } from './agentGraph';

type Kind = 'question' | 'error' | 'end' | 'tool_failure';
interface Event { id: string; worker: string; turn: string; kind: Kind; questionId?: string }
interface Route { id: string; scope: string; worker: string; recipient: string; generation: string; questions: boolean; errors: boolean; turnEnd: boolean; toolFailure: boolean; stopped: boolean; cooldown: number }
const MAX_EVENTS = 4000, MAX_ROUTES = 4000, MAX_DELIVERIES = 16000;
function fields(value: unknown, allowed: string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw Error('transfer_ledger_invalid_record');
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_:/.-]{1,160}$/.test(value)) throw Error('transfer_ledger_invalid_id');
  return value;
}
function flag(value: unknown): number { if (typeof value !== 'boolean') throw Error('transfer_ledger_invalid_flag'); return Number(value); }
function change(result: unknown): number { return Number((result as { changes: number | bigint }).changes); }

/** Internal synthetic storage only. This does not establish source-event or writer authority. */
export function initializeTransferLedger(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS transfer_report_events (
    id TEXT PRIMARY KEY, worker TEXT NOT NULL, turn_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('question','error','end','tool_failure')), question_id TEXT
  );
  CREATE TABLE IF NOT EXISTS transfer_report_routes (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, worker TEXT NOT NULL, recipient TEXT NOT NULL, generation TEXT NOT NULL,
    questions INTEGER NOT NULL CHECK(questions IN (0,1)), errors INTEGER NOT NULL CHECK(errors IN (0,1)),
    turn_end INTEGER NOT NULL CHECK(turn_end IN (0,1)), tool_failure INTEGER NOT NULL CHECK(tool_failure IN (0,1)),
    stopped INTEGER NOT NULL CHECK(stopped IN (0,1)), cooldown INTEGER NOT NULL CHECK(cooldown>=0),
    UNIQUE(scope, worker, recipient)
  );
  CREATE TABLE IF NOT EXISTS transfer_report_deliveries (
    event_id TEXT NOT NULL REFERENCES transfer_report_events(id), route_id TEXT NOT NULL REFERENCES transfer_report_routes(id),
    recipient TEXT NOT NULL, generation TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','admitted_uncertain','resolved')),
    PRIMARY KEY(event_id,route_id)
  );`);
}

/** One synchronous SQLite write transaction; no provider call belongs in the callback. */
export function withTransferLedger<T>(db: Database, action: (tx: TransferLedgerTransaction) => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = transferLedgerInTransaction(db, action); db.exec('COMMIT'); return result;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** Caller owns the write transaction and must roll back on any failure. */
export function transferLedgerInTransaction<T>(db: Database, action: (tx: TransferLedgerTransaction) => T): T {
  const tx = new TransferLedgerTransaction(db);
  try {
    const result = action(tx);
    if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as { then?: unknown }).then === 'function') throw Error('transfer_ledger_async_transaction');
    return result;
  } finally { tx.close(); }
}

class TransferLedgerTransaction {
  private active = true;
  constructor(private readonly db: Database) {}
  close() { this.active = false; }
  private check() { if (!this.active) throw Error('transfer_ledger_transaction_closed'); }
  createRoute(route: Route): void {
    this.check();
    fields(route, ['id', 'scope', 'worker', 'recipient', 'generation', 'questions', 'errors', 'turnEnd', 'toolFailure', 'stopped', 'cooldown']);
    if (!Number.isSafeInteger(route.cooldown) || route.cooldown < 0) throw Error('transfer_ledger_invalid_cooldown');
    const count = this.db.prepare('SELECT count(*) AS n FROM transfer_report_routes').get() as { n: number };
    if (count.n >= MAX_ROUTES) throw Error('transfer_ledger_capacity');
    this.db.prepare('INSERT INTO transfer_report_routes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id(route.id), id(route.scope), id(route.worker), id(route.recipient), id(route.generation), flag(route.questions), flag(route.errors), flag(route.turnEnd), flag(route.toolFailure), flag(route.stopped), route.cooldown);
  }
  record(event: Event): boolean {
    this.check(); fields(event, ['id', 'worker', 'turn', 'kind', 'questionId']); const eventId = id(event.id), worker = id(event.worker), turn = id(event.turn);
    if (!['question', 'error', 'end', 'tool_failure'].includes(event.kind)) throw Error('transfer_ledger_invalid_kind');
    const question = event.kind === 'question' ? id(event.questionId) : null;
    if (event.kind !== 'question' && event.questionId !== undefined) throw Error('transfer_ledger_invalid_question');
    const old = this.db.prepare('SELECT worker, turn_id, kind, question_id FROM transfer_report_events WHERE id=?').get(eventId) as { worker: string; turn_id: string; kind: string; question_id: string | null } | undefined;
    if (old) { if (old.worker !== worker || old.turn_id !== turn || old.kind !== event.kind || old.question_id !== question) throw Error('transfer_ledger_event_conflict'); return false; }
    const events = this.db.prepare('SELECT count(*) AS n FROM transfer_report_events').get() as { n: number };
    if (events.n >= MAX_EVENTS) throw Error('transfer_ledger_capacity');
    const routes = this.db.prepare('SELECT id,recipient,generation,questions,errors,turn_end,tool_failure FROM transfer_report_routes WHERE worker=? AND stopped=0').all(worker) as { id: string; recipient: string; generation: string; questions: number; errors: number; turn_end: number; tool_failure: number }[];
    const eligible = routes.filter(route => event.kind === 'question' ? route.questions : event.kind === 'error' ? route.errors : event.kind === 'end' ? route.turn_end : route.tool_failure);
    const deliveries = this.db.prepare('SELECT count(*) AS n FROM transfer_report_deliveries').get() as { n: number };
    if (deliveries.n + eligible.length > MAX_DELIVERIES) throw Error('transfer_ledger_capacity');
    this.db.prepare('INSERT INTO transfer_report_events VALUES (?,?,?,?,?)').run(eventId, worker, turn, event.kind, question);
    for (const route of eligible) this.db.prepare("INSERT INTO transfer_report_deliveries VALUES (?,?,?,?,'pending')").run(eventId, route.id, route.recipient, route.generation);
    return true;
  }
  cutover(routeId: string, oldGeneration: string, oldRecipient: string, newGeneration: string, newRecipient: string): void {
    this.check(); [routeId, oldGeneration, oldRecipient, newGeneration, newRecipient].forEach(id);
    if (oldGeneration === newGeneration) throw Error('transfer_ledger_invalid_generation');
    const bad = this.db.prepare("SELECT 1 FROM transfer_report_deliveries WHERE route_id=? AND state='pending' AND (recipient<>? OR generation<>?) LIMIT 1").get(routeId, oldRecipient, oldGeneration);
    if (bad) throw Error('transfer_ledger_inconsistent_pending');
    const updated = this.db.prepare('UPDATE transfer_report_routes SET generation=?,recipient=? WHERE id=? AND generation=? AND recipient=?').run(newGeneration, newRecipient, routeId, oldGeneration, oldRecipient);
    if (change(updated) !== 1) throw Error('transfer_ledger_stale_route');
    this.db.prepare("UPDATE transfer_report_deliveries SET generation=?,recipient=? WHERE route_id=? AND state='pending' AND generation=? AND recipient=?").run(newGeneration, newRecipient, routeId, oldGeneration, oldRecipient);
  }
  admit(eventId: string, routeId: string, generation: string, recipient: string): boolean {
    this.check(); [eventId, routeId, generation, recipient].forEach(id);
    const result = this.db.prepare(`UPDATE transfer_report_deliveries SET state='admitted_uncertain'
      WHERE event_id=? AND route_id=? AND generation=? AND recipient=? AND state='pending'
      AND EXISTS (SELECT 1 FROM transfer_report_routes WHERE id=? AND generation=? AND recipient=? AND stopped=0)`)
      .run(eventId, routeId, generation, recipient, routeId, generation, recipient);
    return change(result) === 1;
  }
  resolveQuestion(worker: string, questionId: string): void {
    this.check(); id(worker); id(questionId);
    this.db.prepare(`UPDATE transfer_report_deliveries SET state='resolved' WHERE state='pending' AND event_id IN
      (SELECT id FROM transfer_report_events WHERE worker=? AND kind='question' AND question_id=?)`).run(worker, questionId);
  }
}
