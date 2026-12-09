import { randomUUID } from 'node:crypto';
import type { Database } from './agentGraph';
import { transferLedgerInTransaction } from './agentTransferLedger';

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => Database };
type Provider = 'claude' | 'codex';
type Outcome = 'success' | 'error' | 'interrupted';
interface TerminalRoute { scope: string; recipient: string; generation: string }
export interface TurnAttempt { storeId: string; worker: string; provider: Provider; attemptId: string; correlation: string }
type Row = { store_id: string; worker: string; provider: string; correlation: string; state: string; outcome: string | null };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function check(attempt: TurnAttempt): void {
  if (!attempt || typeof attempt !== 'object' || Object.keys(attempt).sort().join(',') !== 'attemptId,correlation,provider,storeId,worker' ||
      typeof attempt.storeId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(attempt.storeId) ||
      !['claude','codex'].includes(attempt.provider) || typeof attempt.worker !== 'string' ||
      !new RegExp(`^${attempt.provider}:[A-Za-z0-9_-]{1,140}$`).test(attempt.worker) ||
      typeof attempt.attemptId !== 'string' || !uuid.test(attempt.attemptId) || typeof attempt.correlation !== 'string' || !uuid.test(attempt.correlation)) throw Error('turn_attempt_invalid_identity');
}

/** Isolated synthetic state model. The caller must own and fence the real provider boundary. */
export class TurnAttemptStore {
  constructor(private readonly file: string) {
    this.database(db => db.exec(`CREATE TABLE IF NOT EXISTS turn_attempts (
      attempt_id TEXT PRIMARY KEY, store_id TEXT NOT NULL, worker TEXT NOT NULL, provider TEXT NOT NULL,
      correlation TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK(state IN ('prepared','admitted_uncertain','terminal')),
      outcome TEXT CHECK(outcome IN ('success','error','interrupted')),
      CHECK((state='terminal' AND outcome IS NOT NULL) OR (state<>'terminal' AND outcome IS NULL))
    ); CREATE UNIQUE INDEX IF NOT EXISTS turn_attempt_one_open ON turn_attempts(store_id,worker) WHERE state IN ('prepared','admitted_uncertain');
    CREATE TABLE IF NOT EXISTS turn_attempt_report_ingress (
      attempt_id TEXT PRIMARY KEY REFERENCES turn_attempts(attempt_id), event_id TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL, recipient TEXT NOT NULL, generation TEXT NOT NULL, route_id TEXT NOT NULL
    );`));
  }
  private database<T>(action: (db: Database) => T): T {
    const db = new DatabaseSync(this.file);
    try { db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL'); return action(db); } finally { db.close(); }
  }
  private transaction<T>(action: (db: Database) => T): T {
    return this.database(db => { db.exec('BEGIN IMMEDIATE'); try { const result = action(db); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } });
  }
  reserve(storeId: string, worker: string, provider: Provider): TurnAttempt {
    const attempt = { storeId, worker, provider, attemptId: randomUUID(), correlation: randomUUID() }; check(attempt);
    return this.transaction(db => {
      if (db.prepare("SELECT 1 FROM turn_attempts WHERE store_id=? AND worker=? AND state IN ('prepared','admitted_uncertain')").get(storeId, worker)) throw Error('turn_attempt_open');
      db.prepare("INSERT INTO turn_attempts VALUES(?,?,?,?,?,'prepared',NULL)").run(attempt.attemptId, storeId, worker, provider, attempt.correlation);
      return attempt;
    });
  }
  private exact(db: Database, attempt: TurnAttempt): Row {
    check(attempt);
    const row = db.prepare('SELECT store_id,worker,provider,correlation,state,outcome FROM turn_attempts WHERE attempt_id=?').get(attempt.attemptId) as Row | undefined;
    if (!row || row.store_id !== attempt.storeId || row.worker !== attempt.worker || row.provider !== attempt.provider || row.correlation !== attempt.correlation) throw Error('turn_attempt_correlation_unknown');
    return row;
  }
  /** Commit before the synthetic native submission; never re-admit an uncertain attempt. */
  admit(attempt: TurnAttempt): boolean {
    return this.transaction(db => { const row = this.exact(db, attempt); if (row.state !== 'prepared') return false;
      db.prepare("UPDATE turn_attempts SET state='admitted_uncertain' WHERE attempt_id=? AND state='prepared'").run(attempt.attemptId); return true; });
  }
  terminal(attempt: TurnAttempt, outcome: Outcome): { eventId: string; replayed: boolean } {
    if (!['success','error','interrupted'].includes(outcome)) throw Error('turn_attempt_invalid_outcome');
    return this.transaction(db => this.terminalInTransaction(db, attempt, outcome));
  }
  private terminalInTransaction(db: Database, attempt: TurnAttempt, outcome: Outcome): { eventId: string; replayed: boolean } {
      const row = this.exact(db, attempt), eventId = `turn-end-v1:${attempt.attemptId}`;
      if (row.state === 'terminal') { if (row.outcome !== outcome) throw Error('turn_attempt_terminal_conflict'); return { eventId, replayed: true }; }
      if (row.state !== 'admitted_uncertain') throw Error('turn_attempt_not_admitted');
      db.prepare("UPDATE turn_attempts SET state='terminal',outcome=? WHERE attempt_id=? AND state='admitted_uncertain'").run(outcome, attempt.attemptId);
      return { eventId, replayed: false };
  }
  /** Synthetic-only ingress; caller must establish native correlation and writer authority separately. */
  terminalReport(attempt: TurnAttempt, outcome: Outcome, route: TerminalRoute, fault?: 'after-terminal' | 'after-report'): { eventId: string; replayed: boolean } {
    if (!['success','error','interrupted'].includes(outcome)) throw Error('turn_attempt_invalid_outcome');
    if (!route || typeof route !== 'object' || Object.keys(route).sort().join(',') !== 'generation,recipient,scope' ||
      ![route.scope, route.recipient, route.generation].every(value => typeof value === 'string' && /^[A-Za-z0-9_:/.-]{1,160}$/.test(value))) throw Error('turn_attempt_invalid_route');
    if (fault !== undefined && fault !== 'after-terminal' && fault !== 'after-report') throw Error('turn_attempt_invalid_fault');
    return this.transaction(db => {
      const meta = db.prepare('SELECT store_id FROM graph_meta WHERE singleton=1').get() as { store_id: string } | undefined;
      if (!meta || meta.store_id !== attempt.storeId) throw Error('turn_attempt_store_conflict');
      const result = this.terminalInTransaction(db, attempt, outcome);
      const previous = db.prepare('SELECT event_id,scope,recipient,generation,route_id FROM turn_attempt_report_ingress WHERE attempt_id=?').get(attempt.attemptId) as { event_id: string; scope: string; recipient: string; generation: string; route_id: string } | undefined;
      if (result.replayed) {
        if (!previous || previous.event_id !== result.eventId || previous.scope !== route.scope || previous.recipient !== route.recipient || previous.generation !== route.generation) throw Error('turn_attempt_ingress_conflict');
        const event = db.prepare('SELECT worker,turn_id,kind,question_id FROM transfer_report_events WHERE id=?').get(result.eventId) as { worker: string; turn_id: string; kind: string; question_id: string | null } | undefined;
        if (!event || event.worker !== attempt.worker || event.turn_id !== attempt.attemptId || event.kind !== 'end' || event.question_id !== null || !db.prepare('SELECT 1 FROM transfer_report_deliveries WHERE event_id=? AND route_id=?').get(result.eventId, previous.route_id)) throw Error('turn_attempt_ingress_incomplete');
        return result;
      }
      if (previous) throw Error('turn_attempt_ingress_conflict');
      if (fault === 'after-terminal') throw Error('turn_attempt_injected_failure');
      const routes = db.prepare('SELECT id,scope,recipient,generation,stopped,turn_end FROM transfer_report_routes WHERE worker=?').all(attempt.worker) as { id: string; scope: string; recipient: string; generation: string; stopped: number; turn_end: number }[];
      if (routes.length !== 1 || routes[0].scope !== route.scope || routes[0].recipient !== route.recipient || routes[0].generation !== route.generation || routes[0].stopped !== 0 || routes[0].turn_end !== 1) throw Error('turn_attempt_route_ambiguous');
      const added = transferLedgerInTransaction(db, ledger => ledger.record({ id: result.eventId, worker: attempt.worker, turn: attempt.attemptId, kind: 'end' }));
      if (!added || !db.prepare('SELECT 1 FROM transfer_report_deliveries WHERE event_id=? AND route_id=?').get(result.eventId, routes[0].id)) throw Error('turn_attempt_ingress_conflict');
      db.prepare('INSERT INTO turn_attempt_report_ingress VALUES(?,?,?,?,?,?)').run(attempt.attemptId, result.eventId, route.scope, route.recipient, route.generation, routes[0].id);
      if (fault === 'after-report') throw Error('turn_attempt_injected_failure');
      return result;
    });
  }
}
