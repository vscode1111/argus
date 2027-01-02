import { randomUUID } from 'crypto';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import type { Database } from './agentGraph';
import { inImmediateTransaction, withDurableLedger } from './durableSqlite';
import type { ProviderProcess } from './processes';

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string, options: { readOnly: boolean }) => Database };

// Durable local half of the Hub-centric interlock (design "Identity, pending transitions
// and cancellation" and "Admission phases"). Nothing here talks to the Hub: the store
// records only what Argus itself must remember across a crash, so that a lost reply or a
// restart can never turn into a second native write.

export type IdentityState = 'plain' | 'pending' | 'managed' | 'unknown';
export type TransitionKind = 'adopt' | 'import' | 'release' | 'launch';
/** The evidence behind an owner import: an exact-thread Codex idle read, or the Claude provider facts plus acknowledgement. */
export type ImportProof = 'codex-thread-idle' | 'local-idle';
/**
 * The authority an owner import was read under: this store's ID (durable and in the marker), whether it is lost, and
 * the owner's exit row that applies when it is. Every identity write of that import requires the same authority.
 */
export type ImportAuthority = { storeId: string; lost: boolean; exitId?: number };
/** One authority: the same store and the same owner exit row. `lost` is implied, since only a lost authority has an exit. */
export function sameImportAuthority(a: ImportAuthority, b: ImportAuthority): boolean {
  return a.storeId === b.storeId && a.exitId === b.exitId;
}
const LOST_WITHOUT_EXIT = 'The ledger records a store loss with no owner exit for this company: run exit-lost-state, then import';
const LOST_IN_HANDLE_ONLY = 'This daemon opened the store as lost, but the ledger at its path records no loss, so exit-lost-state '
  + 'cannot apply: restart the daemon, then read status and the ledger before importing';
const NOT_THIS_STORE = 'The ledger at this path is not the store this daemon opened: restart the daemon, then read status and the '
  + 'ledger before importing. A pending import then needs a fresh idle proof, which a restarted daemon can make only for a target '
  + 'that ends a turn in it; when none can, settle-import returns the import to its prior state once the Hub is in shadow. If '
  + 'this daemon\'s own ledger and marker are put back instead, its recorded proof counts again';
const AUTHORITY_CHANGED = 'The store\'s loss or owner exit changed while the import ran: read status and the ledger, then import again '
  + 'with a fresh idle proof; a Claude super needs --acknowledge-local-idle again. When no fresh proof can be made, settle-import '
  + 'returns a pending import to its prior state once the Hub is in shadow';
const refusal = (code: string, cause: string) => Object.assign(Error(code), { details: { cause } });
export type CompanyMode = 'legacy' | 'frozen' | 'hub';
export interface ApprovedSelection { providerId: string; model: string; effort: string; thinking: boolean }
export type NodeRole = 'super' | 'orchestrator' | 'work' | 'review';
/** Where a managed session sits in its company's tree (design "Entity model", Node and Binding). A super has no team. */
export interface NodeBinding { team?: string; nodeKey: string; role: NodeRole; workspace: string; focus?: string; parent?: string }
export interface ManagedBinding { bindingGeneration: number; selection?: ApprovedSelection; mode?: string; node?: NodeBinding }
/** A managed identity joined with its node: the lookup record the adapter and the interlock read. */
export interface ManagedNode { identity: IdentityRecord; company: string; node: NodeBinding }
const ROLES: readonly string[] = ['super', 'orchestrator', 'work', 'review'];
export interface IdentityRecord {
  key: string;
  state: IdentityState;
  /** Advances on every write; reclassification compares it, so it never acts on a stale read. */
  version: number;
  priorState?: 'plain' | 'managed' | 'unknown';
  transitionId?: string;
  transitionKind?: TransitionKind;
  company?: string;
  bindingGeneration?: number;
  selection?: ApprovedSelection;
  mode?: string;
  launchId?: string;
  hidden: boolean;
}
class JournalRefusal extends Error {}

export type JournalState = 'reserved' | 'unknown' | 'intent' | 'admitted' | 'terminal' | 'abandoned' | 'acknowledged';
export interface JournalRecord {
  opKey: string; identityKey: string; digest: string; state: JournalState; units: number; version: number;
  nativeTurn?: string; outcome?: string; ownerPid: number; ownerInstance: string;
}
/** The process and interlock instance that reserved an operation. Recovery never touches a live owner's rows. */
export interface JournalOwner { pid: number; instance: string }
/** An intent or admitted row written by another daemon process, with the provider process recorded for it. */
export interface ForeignDispatch { opKey: string; ownerPid: number; ownerInstance: string; createdAt: number; provider: ProviderProcess }
export interface PilotReservation { company: string; generation: number; identity: IdentityRecord; caller?: IdentityRecord; cancellation?: number }
export interface LegacyRecovery { operationId: string; binding: string; revision: number; digest: string }
export interface OutstandingOperation { operationKey: string; sessionId: string; state: JournalState; operationId?: string }
export interface ExistingDisposition { state: string; version?: number; nativeTurn?: string; outcome?: string }
/** Outcome of an intent or admitted row whose provider process is gone (recoverDeadDispatches, finishDeadDispatch). */
export const OWNER_LOST = 'owner_lost';
/**
 * Runs inside the intent transaction, after the write lock is held, with the identity
 * record and cancellation generation of the journal row's own identity, and the number of
 * other operations of that identity that may have written. A code refuses.
 */
export type IntentGuard = (identity: IdentityRecord | undefined, cancellation: number, otherDispatches: number,
  authority: { mode: CompanyMode; generation: number } | undefined) => string | undefined;
export type IntentResult = { won: true } | { won: false; code: string; disposition?: JournalRecord };

// Intent, admitted and terminal: the three records an operation may still need to write
// after admission. They are reserved before the Hub is asked, so a terminal write always
// has room (design "Journal capacity").
export const UNITS_PER_OPERATION = 3;
export interface CapacityTicket { opKey: string; launchId: string; principal: string; units: number; digest?: string; expiresAt: number; ownerPid?: number; ownerInstance?: string }
export const DEFAULT_JOURNAL_UNITS = 3 * 512;
const SCHEMA_VERSION = 1;
const KEY = /^[A-Za-z0-9_:.-]{1,200}$/;
function key(value: string, label: string): string {
  if (typeof value !== 'string' || !KEY.test(value)) throw Error(`hub_interlock_invalid_${label}`);
  return value;
}

type IdentityRow = {
  key: string; state: IdentityState; version: number; prior_state: string | null; transition_id: string | null;
  transition_kind: string | null; company: string | null; binding_generation: number | null; selection: string | null;
  mode: string | null; launch_id: string | null; hidden: number;
};
type JournalRow = {
  op_key: string; identity_key: string; digest: string; state: JournalState; units: number; native_turn: string | null;
  outcome: string | null; version: number; owner_pid: number; owner_instance: string;
};

function identityFromRow(row: IdentityRow): IdentityRecord {
  return { key: row.key, state: row.state, version: row.version, hidden: row.hidden === 1,
    ...(row.prior_state && { priorState: row.prior_state as IdentityRecord['priorState'] }),
    ...(row.transition_id && { transitionId: row.transition_id }),
    ...(row.transition_kind && { transitionKind: row.transition_kind as TransitionKind }),
    ...(row.company && { company: row.company }),
    ...(row.binding_generation !== null && { bindingGeneration: row.binding_generation }),
    ...(row.selection && { selection: JSON.parse(row.selection) as ApprovedSelection }),
    ...(row.mode && { mode: row.mode }),
    ...(row.launch_id && { launchId: row.launch_id }) };
}
function journalFromRow(row: JournalRow): JournalRecord {
  return { opKey: row.op_key, identityKey: row.identity_key, digest: row.digest, state: row.state, units: row.units,
    version: row.version, ownerPid: row.owner_pid, ownerInstance: row.owner_instance,
    ...(row.native_turn && { nativeTurn: row.native_turn }), ...(row.outcome && { outcome: row.outcome }) };
}
function selectIdentity(db: Database, identityKey: string): IdentityRecord | undefined {
  const row = db.prepare('SELECT * FROM hub_identity WHERE key=?').get(key(identityKey, 'identity')) as IdentityRow | undefined;
  return row && identityFromRow(row);
}
/**
 * The identity scope an owner import started from, recorded with its pending row (A8-a merge fix 5): the prior state, its
 * company or an explicit absence (NULL), and whether the prior record carried the retained fence. The pending row's own
 * company is the importing company, so a rollback restores the scope from here. Created on first use.
 */
type ImportPrior = { state: 'plain' | 'unknown'; company?: string; fenced: boolean };
function insertImportPrior(db: Database, record: IdentityRecord, transitionId: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS hub_import_prior (
    identity_key TEXT NOT NULL, transition_id TEXT NOT NULL, prior_state TEXT NOT NULL CHECK(prior_state IN ('plain','unknown')),
    prior_company TEXT, fenced INTEGER NOT NULL CHECK(fenced IN (0,1)), PRIMARY KEY (identity_key, transition_id)
  )`);
  db.prepare('INSERT INTO hub_import_prior VALUES (?,?,?,?,?)')
    .run(record.key, transitionId, record.state, record.company ?? null, record.priorState !== undefined ? 1 : 0);
}
function selectImportPrior(db: Database, identityKey: string, transitionId: string): ImportPrior | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_import_prior'").get()) return undefined;
  const row = db.prepare('SELECT prior_state, prior_company, fenced FROM hub_import_prior WHERE identity_key=? AND transition_id=?')
    .get(identityKey, transitionId) as { prior_state: 'plain' | 'unknown'; prior_company: string | null; fenced: number } | undefined;
  return row && { state: row.prior_state, ...(row.prior_company !== null && { company: row.prior_company }), fenced: row.fenced === 1 };
}
// Created on first use, like hub_owner_settlement: an import proof never changes the schema version.
const PROOF_AUTHORITY_COLUMNS = [['store_id', 'TEXT'], ['lost', 'INTEGER'], ['exit_id', 'INTEGER']] as const;
function proofAuthorityColumns(db: Database): Set<string> {
  return new Set((db.prepare('PRAGMA table_info(hub_import_proof)').all() as { name: string }[]).map(column => column.name));
}
/**
 * The proof row of an import and the authority it was taken under. A fresh proof for the same pending transition
 * replaces the row. A table from a build before the authority columns gains them; its rows carry no authority.
 */
function insertImportProof(db: Database, identityKey: string, transitionId: string, proof: ImportProof, authority: ImportAuthority): void {
  db.exec(`CREATE TABLE IF NOT EXISTS hub_import_proof (
    identity_key TEXT NOT NULL, transition_id TEXT NOT NULL, proof TEXT NOT NULL CHECK (proof IN ('codex-thread-idle','local-idle')),
    recorded_at INTEGER NOT NULL, store_id TEXT, lost INTEGER, exit_id INTEGER, PRIMARY KEY (identity_key, transition_id)
  )`);
  const columns = proofAuthorityColumns(db);
  for (const [name, type] of PROOF_AUTHORITY_COLUMNS) if (!columns.has(name)) db.exec(`ALTER TABLE hub_import_proof ADD COLUMN ${name} ${type}`);
  db.prepare(`INSERT INTO hub_import_proof (identity_key, transition_id, proof, recorded_at, store_id, lost, exit_id) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT (identity_key, transition_id) DO UPDATE SET proof=excluded.proof, recorded_at=excluded.recorded_at,
      store_id=excluded.store_id, lost=excluded.lost, exit_id=excluded.exit_id`)
    .run(identityKey, transitionId, proof, Date.now(), authority.storeId, authority.lost ? 1 : 0, authority.exitId ?? null);
}
function selectTicket(db: Database, opKey: string): CapacityTicket | undefined {
  const row = db.prepare('SELECT * FROM hub_capacity_ticket WHERE op_key=?').get(opKey) as
    { op_key: string; launch_id: string; principal: string; units: number; digest: string | null; expires_at: number;
      owner_pid: number | null; owner_instance: string | null } | undefined;
  return row && { opKey: row.op_key, launchId: row.launch_id, principal: row.principal, units: row.units, expiresAt: row.expires_at,
    ...(row.owner_pid !== null && { ownerPid: row.owner_pid }), ...(row.owner_instance !== null && { ownerInstance: row.owner_instance }),
    ...(row.digest !== null && { digest: row.digest }) };
}
function selectJournal(db: Database, opKey: string): JournalRecord | undefined {
  const row = db.prepare('SELECT * FROM hub_dispatch_journal WHERE op_key=?').get(key(opKey, 'operation')) as JournalRow | undefined;
  return row && journalFromRow(row);
}
function selectCancellation(db: Database, identityKey: string): number {
  const row = db.prepare('SELECT generation FROM hub_cancellation WHERE key=?').get(key(identityKey, 'identity')) as
    { generation: number } | undefined;
  return row?.generation ?? 0;
}

type BindingRow = { identity_key: string; company: string; team: string; node_key: string; role: NodeRole; workspace: string; focus: string | null; parent: string | null };
function nodeFromRow(row: BindingRow): NodeBinding {
  return { nodeKey: row.node_key, role: row.role, workspace: row.workspace,
    ...(row.team && { team: row.team }), ...(row.focus && { focus: row.focus }), ...(row.parent && { parent: row.parent }) };
}
type ManagedRow = IdentityRow & BindingRow;
const managedBindings = `SELECT i.*,b.identity_key,b.team,b.node_key,b.role,b.workspace,b.focus,b.parent FROM hub_binding b
  JOIN hub_identity i ON i.key=b.identity_key AND i.company=b.company AND i.state='managed'
  JOIN hub_binding_verified v ON v.identity_key=b.identity_key AND v.generation=i.binding_generation`;
const unconfirmedDisposition = `EXISTS (
  SELECT 1 FROM hub_existing_disposition e WHERE e.op_key=j.op_key AND json_extract(e.disposition,'$.state')<>'abandoned'
  AND NOT EXISTS (SELECT 1 FROM hub_legacy_fence f WHERE f.op_key=j.op_key AND f.confirmed=1))`;
function managedFromRow(row: ManagedRow): ManagedNode {
  return { identity: identityFromRow(row), company: row.company, node: nodeFromRow(row) };
}
function checkedNode(node: NodeBinding): NodeBinding {
  if (!ROLES.includes(node.role)) throw Error('hub_interlock_invalid_role');
  if ((node.role === 'super') !== (node.team === undefined)) throw Error('hub_interlock_invalid_team');
  key(node.nodeKey, 'node'); if (node.parent !== undefined) key(node.parent, 'node'); if (node.team !== undefined) key(node.team, 'team');
  if (typeof node.workspace !== 'string' || !node.workspace) throw Error('hub_interlock_invalid_workspace');
  return node;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS hub_meta (
    id INTEGER PRIMARY KEY CHECK(id = 1), store_id TEXT NOT NULL, lost_state INTEGER NOT NULL CHECK(lost_state IN (0,1))
  );
  CREATE TABLE IF NOT EXISTS hub_identity (
    key TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK(state IN ('plain','pending','managed','unknown')),
    version INTEGER NOT NULL CHECK(version >= 1),
    prior_state TEXT CHECK(prior_state IS NULL OR prior_state IN ('plain','managed','unknown')),
    transition_id TEXT,
    transition_kind TEXT CHECK(transition_kind IS NULL OR transition_kind IN ('adopt','import','release','launch')),
    company TEXT, binding_generation INTEGER, selection TEXT, mode TEXT, launch_id TEXT,
    hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)),
    updated_at INTEGER NOT NULL,
    CHECK((state = 'pending') = (transition_id IS NOT NULL AND transition_kind IS NOT NULL))
  );
  CREATE TABLE IF NOT EXISTS hub_binding (
    identity_key TEXT PRIMARY KEY REFERENCES hub_identity(key),
    company TEXT NOT NULL, team TEXT NOT NULL, node_key TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('super','orchestrator','work','review')),
    workspace TEXT NOT NULL, focus TEXT, parent TEXT,
    UNIQUE(company, team, node_key)
  );
  CREATE TRIGGER IF NOT EXISTS hub_retire_binding_on_plain
    AFTER UPDATE OF state ON hub_identity
    WHEN NEW.state='plain'
    BEGIN DELETE FROM hub_binding WHERE identity_key=NEW.key; END;
  CREATE TABLE IF NOT EXISTS hub_binding_verified (identity_key TEXT PRIMARY KEY, generation INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS hub_forget_deleted_binding AFTER DELETE ON hub_binding
    BEGIN DELETE FROM hub_binding_verified WHERE identity_key=OLD.identity_key; END;
  CREATE TABLE IF NOT EXISTS hub_cancellation (key TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation >= 0));
  CREATE TABLE IF NOT EXISTS hub_company_authority (
    company TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('legacy','frozen','hub')), generation INTEGER NOT NULL,
    transition_id TEXT
  );
  CREATE TABLE IF NOT EXISTS hub_dispatch_journal (
    op_key TEXT PRIMARY KEY, identity_key TEXT NOT NULL, digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','unknown','intent','admitted','terminal','abandoned','acknowledged')),
    units INTEGER NOT NULL CHECK(units >= 0), native_turn TEXT, outcome TEXT,
    version INTEGER NOT NULL CHECK(version >= 1), owner_pid INTEGER NOT NULL, owner_instance TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hub_dispatch_intent (
    op_key TEXT PRIMARY KEY REFERENCES hub_dispatch_journal(op_key), cancel_generation INTEGER NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hub_dispatch_provider (
    op_key TEXT PRIMARY KEY REFERENCES hub_dispatch_journal(op_key), pid INTEGER NOT NULL, started_at INTEGER NOT NULL, name TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hub_existing_disposition (
    op_key TEXT PRIMARY KEY REFERENCES hub_dispatch_journal(op_key), disposition TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hub_journal_company (op_key TEXT PRIMARY KEY REFERENCES hub_dispatch_journal(op_key), company TEXT NOT NULL);
  -- A1: room for one operation's three records, held before the Hub is asked; the digest is sealed once, when the input exists.
  CREATE TABLE IF NOT EXISTS hub_capacity_ticket (op_key TEXT PRIMARY KEY, launch_id TEXT NOT NULL, principal TEXT NOT NULL,
    units INTEGER NOT NULL, digest TEXT, expires_at REAL NOT NULL, owner_pid INTEGER, owner_instance TEXT);
  CREATE TABLE IF NOT EXISTS hub_legacy_fence (op_key TEXT PRIMARY KEY REFERENCES hub_dispatch_journal(op_key),
    digest TEXT, confirmed INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS hub_legacy_recovery (op_key TEXT PRIMARY KEY REFERENCES hub_dispatch_journal(op_key), context TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS hub_pin_journal_company AFTER INSERT ON hub_dispatch_journal
    BEGIN INSERT INTO hub_journal_company SELECT NEW.op_key,company FROM hub_identity WHERE key=NEW.identity_key AND company IS NOT NULL; END;`;

type StoreMeta = { store_id: string; lost_state: number };
function readStoreMarker(file: string): string | undefined {
  try { return fs.readFileSync(file + '.store-id', 'utf8').trim() || undefined; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
/** The owner's exit row of `company` from the current lost state, read in the ledger `db` has open. */
function liveLostStateExit(db: Database, company: string): number | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_lost_state_exit'").get()) return undefined;
  return (db.prepare('SELECT id FROM hub_lost_state_exit WHERE company=? AND superseded=0 ORDER BY id DESC LIMIT 1')
    .get(company) as { id: number } | undefined)?.id;
}
function storeIdentityLost(marker: string | undefined, row: StoreMeta | undefined): boolean {
  return row?.lost_state === 1 || marker !== undefined && marker !== row?.store_id;
}

/** Cold startup evidence. Refuse an unsupported journal mode without opening SQLite. */
export function hasDurableHubAuthority(file: string): boolean {
  const marker = readStoreMarker(file);
  let fd: number;
  try { fd = fs.openSync(file, 'r'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return storeIdentityLost(marker, undefined);
    throw error;
  }
  try {
    // SQLite header bytes 18 and 19 encode the write and read format versions.
    const versions = Buffer.alloc(2);
    if (fs.readSync(fd, versions, 0, 2, 18) !== 2 || versions[0] !== 1 || versions[1] !== 1)
      throw Error('hub_interlock_journal_unavailable');
  } finally { fs.closeSync(fd); }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT store_id, lost_state FROM hub_meta WHERE id=1').get() as StoreMeta | undefined;
    return storeIdentityLost(marker, row) || !!db.prepare("SELECT 1 FROM hub_company_authority WHERE mode <> 'legacy' LIMIT 1").get();
  }
  finally { db.close(); }
}

type Parked = { retry?: () => void; timer?: NodeJS.Timeout };
type PendingTransition = Parked & { admission: boolean };
/** A parked retained write retries on its own this often; an attempt is fail-fast, so it costs about a millisecond. */
const PARKED_RETRY_MS = 1000;

export class HubInterlockStore {
  private readonly supervised = new Map<string, () => boolean>();
  private readonly providerWatches = new Map<string, () => void>();
  private readonly providerEnds = new Map<string, Parked & { result: boolean }>();
  private readonly pendingTransitions = new Map<string, PendingTransition>();
  private retryingWrite = false;
  private readonly pendingTurns = new Map<string, string>();

  supervise(opKey: string, active: () => boolean): void { if (!this.providerEnds.has(opKey)) this.supervised.set(opKey, active); }
  endSupervision(opKey: string): void { this.supervised.delete(opKey); }
  isSupervised(opKey: string): boolean {
    if (this.supervised.get(opKey)?.()) return true;
    this.endSupervision(opKey);
    return false;
  }
  /** The store was recreated, or replaced, after it once existed: missing company rows fail closed. */
  readonly lostState: boolean;
  readonly storeId: string;
  private readonly markerFile: string;

  /** The one wall clock of every ticket time, the same clock the journal rows use; tests may replace it. */
  clock: () => number = Date.now;
  /** Companies configured for Hub mode. A row that carries no company is settled only while at most one is (A-REC M1); the interlock sets it. */
  companyCount: () => number = () => 1;

  constructor(readonly file: string, private readonly capacityUnits = DEFAULT_JOURNAL_UNITS) {
    this.markerFile = file + '.store-id';
    const marker = this.readMarker();
    const meta = this.transaction(db => this.openSchema(db, marker));
    this.storeId = meta.storeId;
    this.lostState = meta.lostState;
    if (marker !== meta.storeId) fs.writeFileSync(this.markerFile, meta.storeId + '\n', { mode: 0o600 });
  }

  private readMarker(): string | undefined {
    return readStoreMarker(this.file);
  }
  // A marker beside the file records which store this was. A fresh store found next to an
  // old marker, or a store whose ID differs from it, means local state was lost or
  // replaced: that is recorded inside the store and cleared only by an owner.
  private openSchema(db: Database, marker: string | undefined): { storeId: string; lostState: boolean } {
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version !== 0 && version !== SCHEMA_VERSION) throw Error('hub_interlock_schema_unsupported');
    const recoveryExisted = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_legacy_recovery'").get();
    db.exec(SCHEMA);
    const ticketColumns = new Set((db.prepare('PRAGMA table_info(hub_capacity_ticket)').all() as { name: string }[]).map(column => column.name));
    if (!ticketColumns.has('owner_pid')) db.exec('ALTER TABLE hub_capacity_ticket ADD COLUMN owner_pid INTEGER');
    if (!ticketColumns.has('owner_instance')) db.exec('ALTER TABLE hub_capacity_ticket ADD COLUMN owner_instance TEXT');
    if (!recoveryExisted) db.exec(`UPDATE hub_legacy_fence SET confirmed=0 WHERE op_key IN
      (SELECT op_key FROM hub_existing_disposition WHERE json_extract(disposition,'$.state')='terminal')`);
    db.exec(`INSERT OR IGNORE INTO hub_journal_company SELECT j.op_key,i.company FROM hub_dispatch_journal j
      JOIN hub_identity i ON i.key=j.identity_key WHERE i.company IS NOT NULL AND j.state<>'acknowledged'
        AND (i.version<7 OR j.created_at>i.updated_at)`);
    // The earliest release and re-adoption is version 7. Prior to that, an
    // attached row could not have survived a release into a later generation.
    db.exec(`INSERT OR IGNORE INTO hub_binding_verified
      SELECT b.identity_key,i.binding_generation FROM hub_binding b JOIN hub_identity i ON i.key=b.identity_key
      WHERE i.company=b.company AND i.binding_generation IS NOT NULL AND
        (i.state='managed' AND i.version<7 OR i.state='pending' AND i.prior_state='managed' AND i.version<8)`);
    db.exec(`DELETE FROM hub_dispatch_provider WHERE op_key NOT IN
      (SELECT op_key FROM hub_dispatch_journal WHERE state IN ('intent','admitted'))`);
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    const row = db.prepare('SELECT store_id, lost_state FROM hub_meta WHERE id=1').get() as StoreMeta | undefined;
    const lostState = storeIdentityLost(marker, row);
    // A marker that names another store is a new loss: an earlier owner exit no longer applies, and stays readable.
    if (row && marker !== undefined && marker !== row.store_id && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_lost_state_exit'").get())
      db.exec('UPDATE hub_lost_state_exit SET superseded=1');
    if (!row) {
      const storeId = randomUUID();
      db.prepare('INSERT INTO hub_meta VALUES(1,?,?)').run(storeId, lostState ? 1 : 0);
      return { storeId, lostState };
    }
    if (lostState && row.lost_state === 0) {
      db.prepare('UPDATE hub_meta SET lost_state=1 WHERE id=1').run();
    }
    return { storeId: row.store_id, lostState };
  }

  private database<T>(action: (db: Database) => T): T { return withDurableLedger(this.file, action, { failFast: this.retryingWrite }); }
  /** SP-S7.3: reads inside `action` wait for no competing writer, so a held lock is an unavailable store at once, not after five seconds. */
  failFastReads<T>(action: () => T): T {
    const previous = this.retryingWrite;
    this.retryingWrite = true;
    try { return action(); } finally { this.retryingWrite = previous; }
  }
  private attemptWrite<T>(attempt: number, write: () => T): T {
    const previous = this.retryingWrite;
    this.retryingWrite = previous || attempt > 0;
    try { return write(); } finally { this.retryingWrite = previous; }
  }
  private transaction<T>(action: (db: Database) => T): T { return this.database(db => inImmediateTransaction(db, action)); }
  /** A read that never creates a missing ledger: a missing file at the path is not this store. */
  private read<T>(action: (db: Database) => T, failFast = this.retryingWrite): T {
    try { return withDurableLedger(this.file, action, { failFast, readOnly: true }); } catch (error) {
      if (!fs.existsSync(this.file)) throw refusal('hub_store_authority_changed', NOT_THIS_STORE);
      throw error;
    }
  }

  // --- identity records ---------------------------------------------------------------
  identity(identityKey: string): IdentityRecord | undefined { return this.database(db => selectIdentity(db, identityKey)); }
  /**
   * What an owner import reads before its proof: the identity record and the authority it is read under, in one read.
   * Throws the refusal when the ledger at this path is not this store or is lost with no owner exit for the company.
   */
  importSnapshot(identityKey: string, company: string): { record?: IdentityRecord; authority: ImportAuthority } {
    return this.read(db => ({ authority: this.importAuthorityNow(db, company), record: selectIdentity(db, identityKey) }));
  }
  /**
   * The import authority the ledger `db` has open states now. Its durable store ID and the marker must be this store's.
   * A lost store needs the owner's live exit for the company; lost means this handle opened lost, or the ledger has
   * recorded a loss since, through another handle that found a foreign marker (the checks of lostStateExited).
   */
  private importAuthorityNow(db: Database, company: string): ImportAuthority {
    const meta = db.prepare('SELECT store_id, lost_state FROM hub_meta WHERE id=1').get() as StoreMeta | undefined;
    if (meta?.store_id !== this.storeId || readStoreMarker(this.file) !== this.storeId) throw refusal('hub_store_authority_changed', NOT_THIS_STORE);
    const lost = this.lostState || meta.lost_state === 1;
    const exitId = lost ? liveLostStateExit(db, company) : undefined;
    // Only a ledger that records the loss can take an owner exit; a loss known to this handle alone needs a restart.
    if (lost && exitId === undefined) throw refusal('hub_identity_unavailable', meta.lost_state === 1 ? LOST_WITHOUT_EXIT : LOST_IN_HANDLE_ONLY);
    return { storeId: meta.store_id, lost, ...(exitId !== undefined && { exitId }) };
  }
  /**
   * Inside every transaction that writes identity state for an owner import: the authority it was read under still
   * holds. The same store and the same exit row; a loss and a new exit in between is another authority. Declared
   * residual: restoring any copy of this ledger with the same store ID, lost flag and exit, including an older copy,
   * while imports can be in flight is an operator recovery boundary; such a copy cannot be told apart here.
   */
  private requireImportAuthority(db: Database, company: string, authority: ImportAuthority): void {
    if (!sameImportAuthority(this.importAuthorityNow(db, company), authority)) throw refusal('hub_store_authority_changed', AUTHORITY_CHANGED);
  }
  /**
   * Immediately before reconcile asks the Hub: the authority the import was read under still holds and the pending
   * transition is the one this command proved. Read-only; the apply checks the authority again in its transaction.
   * Returns the checked pending record: the Hub request is built from it, not from a later read.
   */
  checkImportBeforeHub(identityKey: string, transitionId: string, company: string, authority: ImportAuthority): IdentityRecord {
    return this.read(db => {
      this.requireImportAuthority(db, company, authority);
      const current = selectIdentity(db, identityKey);
      if (current?.state !== 'pending' || current.transitionKind !== 'import' || current.transitionId !== transitionId) throw Error('hub_identity_changed');
      return current;
    });
  }

  /** The local exception requires a current store, an unbound identity and its recorded company authority. */
  unboundAuthority(identityKey: string, company: string): { storeId: string; version: number; mode: CompanyMode; generation: number } | undefined {
    if (this.readMarker() !== this.storeId) return undefined;
    return this.database(db => db.prepare(`SELECT m.store_id AS storeId, i.version, a.mode, a.generation
      FROM hub_identity i JOIN hub_company_authority a ON a.company=i.company JOIN hub_meta m ON m.id=1
      WHERE i.key=? AND i.company=? AND i.state='unknown' AND i.hidden=0 AND i.launch_id IS NULL AND i.prior_state IS NULL
        AND m.store_id=? AND m.lost_state=0`).get(identityKey, company, this.storeId)) as
      { storeId: string; version: number; mode: CompanyMode; generation: number } | undefined;
  }

  /**
   * One read of everything the ordinary proof needs from the authority, valid only for the current store: the marker
   * and the durable store ID must still be this store's and the durable lost-state flag clear (as unboundAuthority checks).
   */
  ordinarySnapshot(identityKey: string, company: string): { record?: IdentityRecord; mode: CompanyMode; inFlight: string[];
    /** The store that answered and the company's mode generation, for a proof that is captured and compared later (SP-S7.3). */
    storeId: string; generation: number;
    bindings: { identityKey: string; company: string; team: string }[] } | undefined {
    if (this.readMarker() !== this.storeId) return undefined;
    // Metadata, identity and bindings come from one read transaction, so no peer commit can slip between them.
    // Read-only: a missing file (marker retained) fails to open instead of being created empty.
    return withDurableLedger(this.file, db => {
      db.exec('BEGIN');
      try {
        const meta = db.prepare('SELECT store_id AS storeId, lost_state AS lost FROM hub_meta WHERE id=1').get() as { storeId: string; lost: number } | undefined;
        if (!meta || meta.storeId !== this.storeId || meta.lost !== 0) return undefined;
        const authority = db.prepare('SELECT mode,generation FROM hub_company_authority WHERE company=?').get(key(company, 'company')) as
          { mode: CompanyMode; generation: number } | undefined;
        const mode = authority?.mode ?? 'legacy';
        // Identities of the company whose binding is in flight (adopt or import pending) or missing (managed, no row).
        const inFlight = (db.prepare(`SELECT key FROM hub_identity WHERE company=? AND key<>? AND key NOT LIKE 'launch:%' AND (state='pending' AND transition_kind IN ('adopt','import')
          OR state='managed' AND key NOT IN (SELECT identity_key FROM hub_binding))`).all(key(company, 'company'), key(identityKey, 'identity')) as { key: string }[])
          .map(row => row.key);
        return { record: selectIdentity(db, identityKey), mode, storeId: meta.storeId, generation: authority?.generation ?? 0, inFlight, bindings: db.prepare(
          'SELECT identity_key AS identityKey, company, team FROM hub_binding WHERE company=? OR identity_key=?')
          .all(key(company, 'company'), key(identityKey, 'identity')) as { identityKey: string; company: string; team: string }[] };
      } finally { db.exec('ROLLBACK'); }
    }, { readOnly: true, failFast: this.retryingWrite });
  }

  hiddenKeys(): Set<string> {
    const rows = this.database(db => db.prepare("SELECT key FROM hub_identity WHERE hidden=1 AND key NOT LIKE 'launch:%'").all());
    return new Set((rows as { key: string }[]).map(row => row.key));
  }
  private writeIdentity(db: Database, record: Omit<IdentityRecord, 'version'>, previous?: IdentityRecord): IdentityRecord {
    const version = (previous?.version ?? 0) + 1;
    db.prepare(`INSERT INTO hub_identity(key,state,version,prior_state,transition_id,transition_kind,company,binding_generation,
      selection,mode,launch_id,hidden,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
      state=excluded.state, version=excluded.version, prior_state=excluded.prior_state, transition_id=excluded.transition_id,
      transition_kind=excluded.transition_kind, company=excluded.company, binding_generation=excluded.binding_generation,
      selection=excluded.selection, mode=excluded.mode, launch_id=excluded.launch_id, hidden=excluded.hidden,
      updated_at=excluded.updated_at`).run(record.key, record.state, version, record.priorState ?? null,
      record.transitionId ?? null, record.transitionKind ?? null, record.company ?? null, record.bindingGeneration ?? null,
      record.selection ? JSON.stringify(record.selection) : null, record.mode ?? null, record.launchId ?? null,
      record.hidden ? 1 : 0, Date.now());
    return { ...record, version };
  }
  /**
   * Records a first classification only when no record exists; an existing record of any
   * state is returned unchanged. A later change goes through reclassify().
   */
  recordFirst(identityKey: string, state: 'plain' | 'unknown', company?: string): IdentityRecord {
    return this.transaction(db => selectIdentity(db, identityKey)
      ?? this.writeIdentity(db, { key: identityKey, state, hidden: false, ...(company && { company }) }));
  }
  /**
   * Generation-checked reclassification between plain and unknown (row 24): applied only
   * when the record still has the version the caller classified from.
   */
  reclassify(identityKey: string, expectedVersion: number, state: 'plain' | 'unknown', company?: string): IdentityRecord {
    return this.transaction(db => {
      const current = selectIdentity(db, identityKey);
      if (!current || current.version !== expectedVersion) throw Error('hub_identity_changed');
      if (current.state !== 'plain' && current.state !== 'unknown') throw Error('hub_identity_not_reclassifiable');
      if (state === 'plain' && (current.hidden || current.launchId || current.priorState)) throw Error('hub_identity_owner_resolution_required');
      return this.writeIdentity(db, { key: identityKey, state, hidden: current.hidden,
        ...(current.launchId && { launchId: current.launchId }), ...(company && { company }) }, current);
    });
  }
  /**
   * Persisted before Argus asks the Hub for any transition (rows 2, 5, 21). Adoption and
   * import start from plain or unknown; release starts from managed and only when the
   * identity has no operation still outstanding (row 20); a launch starts from nothing.
   */
  beginTransition(identityKey: string, kind: TransitionKind, transitionId: string, company: string): IdentityRecord {
    return this.transaction(db => this.begin(db, identityKey, kind, transitionId, company));
  }
  private begin(db: Database, identityKey: string, kind: TransitionKind, transitionId: string, company: string): IdentityRecord {
    const current = selectIdentity(db, identityKey);
    if (current?.state === 'pending') throw Error('hub_transition_already_pending');
    const allowed = kind === 'launch' ? !current : kind === 'release' ? current?.state === 'managed'
      : current?.state === 'plain' || current?.state === 'unknown';
    if (!allowed) throw Error('hub_transition_invalid_state');
    // A launched session's first send is journaled under its launch key: both keys count.
    const keys = [identityKey, ...(current?.launchId ? [current.launchId] : [])];
    if (kind === 'release' && keys.some(each => this.outstanding(db, each))) throw Error('hub_transition_outstanding');
    return this.writeIdentity(db, { ...(current ?? { key: identityKey, hidden: false }), state: 'pending',
      priorState: current?.state as IdentityRecord['priorState'], transitionId: key(transitionId, 'transition'),
      transitionKind: kind, company: key(company, 'company'),
      // A fresh launch stays invisible until the Hub binds it (design "Fresh launch").
      hidden: kind === 'launch' || !!current?.hidden }, current);
  }
  /** The S3a Hub decides imports. While frozen, Argus retires its local binding in one transaction. */
  releasePilotBinding(identityKey: string, company: string): IdentityRecord {
    return this.transaction(db => {
      const authority = db.prepare('SELECT mode FROM hub_company_authority WHERE company=?').get(company) as { mode: CompanyMode } | undefined;
      if (authority?.mode !== 'frozen') throw Error('hub_company_transition_invalid');
      const current = selectIdentity(db, identityKey);
      if (current?.state !== 'managed' || current.company !== company || current.launchId) throw Error('hub_transition_invalid_state');
      if (this.outstandingRows(db, company, identityKey).length) throw Error('hub_transition_outstanding');
      const pending = this.begin(db, identityKey, 'release', randomUUID(), company);
      return this.resolveOne(db, pending, 'commit');
    });
  }
  /**
   * Operations of a launch that may have written, or still could: its first-send right is
   * spent by any of them. Proven non-dispatch (abandoned, refused) leaves the right unused.
   */
  launchOperationCount(launchKey: string): number {
    const row = this.database(db => db.prepare(`SELECT COUNT(*) AS n FROM hub_dispatch_journal WHERE identity_key=?
      AND state IN ('reserved','unknown','intent','admitted','terminal')`).get(key(launchKey, 'identity')));
    return (row as { n: number }).n;
  }
  private outstanding(db: Database, identityKey: string): boolean {
    return !!db.prepare(`SELECT 1 FROM hub_dispatch_journal j WHERE identity_key=? AND
      (state IN ('reserved','unknown','intent','admitted') OR ${unconfirmedDisposition})`)
      .get(identityKey);
  }
  outstandingOperations(company: string, identityKey?: string): OutstandingOperation[] {
    return this.read(db => this.outstandingRows(db, key(company, 'company'), identityKey));
  }
  private outstandingRows(db: Database, company: string, identityKey?: string): OutstandingOperation[] {
    const rows = db.prepare(`SELECT j.op_key, j.identity_key, j.state, json_extract(r.context,'$.operationId') AS operation_id
      FROM hub_dispatch_journal j
      LEFT JOIN hub_legacy_recovery r ON r.op_key=j.op_key
      LEFT JOIN hub_journal_company c ON c.op_key=j.op_key
      LEFT JOIN hub_identity i ON i.key=j.identity_key
      WHERE (c.company=? OR (c.company IS NULL AND i.company=?)) AND (? IS NULL OR j.identity_key=?)
        AND (j.state<>'acknowledged' OR ${unconfirmedDisposition}) ORDER BY j.op_key`)
      .all(company, company, identityKey ?? null, identityKey ?? null) as
        { op_key: string; identity_key: string; state: JournalState; operation_id: string | null }[];
    return rows.map(row => ({ operationKey: row.op_key, sessionId: row.identity_key, state: row.state,
      ...(row.operation_id && { operationId: row.operation_id }) }));
  }
  /**
   * A fresh launch reported its native session ID; the session inherits the pending launch,
   * still hidden. One launch binds one session: a second ID for the same launch is refused.
   * A quarantine record of this same pair (below) is upgraded in place.
   */
  bindLaunchSession(launchKey: string, sessionKey: string): IdentityRecord {
    return this.transaction(db => {
      const launch = selectIdentity(db, launchKey);
      if (launch?.state !== 'pending' || launch.transitionKind !== 'launch') throw Error('hub_launch_not_pending');
      const other = db.prepare("SELECT key FROM hub_identity WHERE launch_id=? AND key<>? AND key NOT LIKE 'launch:%'")
        .get(launchKey, key(sessionKey, 'identity'));
      if (other) throw Error('hub_launch_already_bound');
      const existing = selectIdentity(db, sessionKey);
      if (existing && existing.launchId !== launchKey) throw Error('hub_launch_session_conflict');
      if (existing?.state === 'pending') return existing;
      const { version: _version, ...fields } = launch;
      return this.writeIdentity(db, { ...fields, key: sessionKey, launchId: launchKey, hidden: true }, existing);
    });
  }
  /**
   * The bind itself failed: the session is recorded hidden and unknown under its launch, so
   * no other process can classify it plain before a later bind succeeds.
   */
  quarantineLaunchSession(launchKey: string, sessionKey: string): IdentityRecord {
    return this.transaction(db => {
      const existing = selectIdentity(db, sessionKey);
      if (existing) {
        if (existing.launchId !== launchKey) throw Error('hub_launch_session_conflict');
        return existing;
      }
      return this.writeIdentity(db, { key: sessionKey, state: 'unknown', hidden: true, launchId: key(launchKey, 'identity') });
    });
  }
  /**
   * Applies the Hub's single decision for a transition (rows 3, 4, 9, 21). Commit of adopt,
   * import or launch makes the identity managed; commit of release makes it plain. Abort
   * returns adoption and release to the prior state. An aborted launch is not plain: its
   * native session may have run, so it stays hidden and unknown until an owner resolves it.
   */
  /** `importAuthority`: the apply of the Hub's reply to an owner import, under the authority the import was read under. */
  resolveTransition(identityKey: string, transitionId: string, decision: 'commit' | 'abort', managed?: ManagedBinding,
    importAuthority?: { company: string; authority: ImportAuthority }): IdentityRecord {
    return this.transaction(db => {
      if (importAuthority) this.requireImportAuthority(db, importAuthority.company, importAuthority.authority);
      const current = selectIdentity(db, identityKey);
      if (current?.state !== 'pending' || current.transitionId !== transitionId) throw Error('hub_transition_mismatch');
      const resolved = this.resolveOne(db, current, decision, managed);
      // A launch and the session bound to it share one transition: both settle in this transaction.
      const linkedRow = current.key.startsWith('launch:')
        ? db.prepare("SELECT key FROM hub_identity WHERE launch_id=? AND key NOT LIKE 'launch:%'").get(current.key) as { key: string } | undefined
        : current.launchId ? { key: current.launchId } : undefined;
      const linked = linkedRow && selectIdentity(db, linkedRow.key);
      if (linked?.state === 'pending' && linked.transitionId === transitionId) this.resolveOne(db, linked, decision, managed);
      return resolved;
    });
  }
  private resolveOne(db: Database, current: IdentityRecord, decision: 'commit' | 'abort', managed?: ManagedBinding): IdentityRecord {
    const launchId = current.launchId && { launchId: current.launchId };
    if (decision === 'abort' && current.transitionKind === 'launch') {
      return this.writeIdentity(db, { key: current.key, state: 'unknown', hidden: true, company: current.company,
        ...(current.key.startsWith('launch:') ? {} : { launchId: current.launchId }) }, current);
    }
    if (decision === 'abort' && current.transitionKind === 'import') return this.restoreImportPrior(db, current);
    const toManaged = decision === 'commit' ? current.transitionKind !== 'release' : current.priorState === 'managed';
    if (decision === 'commit' && toManaged && (!managed || !Number.isSafeInteger(managed.bindingGeneration))) {
      throw Error('hub_transition_binding_missing');
    }
    const binding = decision === 'commit' ? managed : current;
    const state = toManaged ? 'managed' : decision === 'abort' && current.priorState === 'unknown' ? 'unknown' : 'plain';
    // A rollback keeps the record as hidden as it was; only a commit or an owner reveal shows it.
    const hidden = decision === 'abort' && current.hidden;
    const written = this.writeIdentity(db, { key: current.key, state, hidden, ...launchId,
      ...(state !== 'plain' && { company: current.company }),
      ...(toManaged && { bindingGeneration: binding!.bindingGeneration, selection: binding!.selection, mode: binding!.mode }) },
    current);
    // The node record commits with the identity or not at all. A release that commits retires it.
    if (decision === 'commit' && toManaged && managed?.node && !current.key.startsWith('launch:')) this.writeBinding(db, current.key, current.company!, checkedNode(managed.node));
    if (decision === 'commit' && !toManaged) db.prepare('DELETE FROM hub_binding WHERE identity_key=?').run(current.key);
    return written;
  }
  /**
   * An aborted or settled import returns to the identity it started from: the prior state and its scope, including the
   * absence of a company, never the importing company the pending row carries. A row from a build that recorded no prior
   * scope and started from `unknown` cannot say which company it had: it becomes an unscoped `unknown` that keeps the
   * retained fence (`priorState` on a settled record), so neither the unbound owner route nor a reclassification to plain
   * applies to it. Ordinary Claude records may carry their pilot company even when plain.
   */
  private restoreImportPrior(db: Database, current: IdentityRecord): IdentityRecord {
    const recorded = selectImportPrior(db, current.key, current.transitionId!);
    const prior: ImportPrior = recorded ?? (current.priorState === 'unknown' ? { state: 'unknown', fenced: true } : { state: 'plain', fenced: false });
    const launchId = current.launchId && { launchId: current.launchId };
    return this.writeIdentity(db, { key: current.key, state: prior.state, hidden: current.hidden, ...launchId,
      ...(prior.company && { company: prior.company }),
      ...(prior.state === 'unknown' && prior.fenced && { priorState: 'unknown' as const }) }, current);
  }
  private writeBinding(db: Database, identityKey: string, company: string, node: NodeBinding): void {
    db.prepare(`INSERT INTO hub_binding VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(identity_key) DO UPDATE SET company=excluded.company,
      team=excluded.team, node_key=excluded.node_key, role=excluded.role, workspace=excluded.workspace, focus=excluded.focus, parent=excluded.parent`)
      .run(identityKey, key(company, 'company'), node.team ?? '', node.nodeKey, node.role, node.workspace, node.focus ?? null, node.parent ?? null);
    db.prepare(`INSERT OR REPLACE INTO hub_binding_verified SELECT key,binding_generation FROM hub_identity WHERE key=?`)
      .run(identityKey);
  }
  /** The owner's explicit resolution of an aborted launch (row 9): the session becomes plain and visible. */
  ownerRevealLaunch(identityKey: string, expectedVersion: number): IdentityRecord {
    return this.transaction(db => {
      const current = selectIdentity(db, identityKey);
      if (!current || current.version !== expectedVersion) throw Error('hub_identity_changed');
      if (current.state !== 'unknown' || !current.hidden || !current.launchId) throw Error('hub_identity_not_an_aborted_launch');
      return this.writeIdentity(db, { key: identityKey, state: 'plain', hidden: false, launchId: current.launchId }, current);
    });
  }
  /**
   * The owner's explicit recovery after lost state (design "Identity states"): an unknown,
   * visible session with no launch becomes plain. Evidence is checked by the caller.
   */
  ownerRecoverPlain(identityKey: string, expectedVersion: number): IdentityRecord {
    return this.transaction(db => {
      const current = selectIdentity(db, identityKey);
      if (!current || current.version !== expectedVersion) throw Error('hub_identity_changed');
      if (current.state !== 'unknown' || current.hidden || current.launchId) throw Error('hub_identity_not_recoverable');
      return this.writeIdentity(db, { key: identityKey, state: 'plain', hidden: false }, current);
    });
  }

  // --- node lookup --------------------------------------------------------------------
  /** The managed node of one session, or undefined: the identity record is the authority, not the graph. */
  managedNode(identityKey: string): ManagedNode | undefined {
    return this.database(db => {
      const row = db.prepare(`${managedBindings} WHERE b.identity_key=?`).get(key(identityKey, 'identity')) as ManagedRow | undefined;
      return row && managedFromRow(row);
    });
  }
  /** Team alias and node key to the session that holds the node. A super is looked up with no team. */
  findNode(company: string, team: string | undefined, nodeKey: string): ManagedNode | undefined {
    return this.database(db => {
      const row = db.prepare(`${managedBindings} WHERE b.company=? AND b.team=? AND b.node_key=?`)
        .get(key(company, 'company'), team === undefined ? '' : key(team, 'team'), key(nodeKey, 'node')) as ManagedRow | undefined;
      return row && managedFromRow(row);
    });
  }
  /** Every managed node of a company, in a stable order, for the graph projection. */
  companyNodes(company: string): ManagedNode[] {
    return this.database(db => (db.prepare(`${managedBindings} WHERE b.company=? ORDER BY b.team,b.node_key`)
      .all(key(company, 'company')) as ManagedRow[]).map(managedFromRow));
  }
  /** Include bindings still held during a pending transition. */
  companyBindings(company: string): { identityKey: string; team: string; role: string }[] {
    return this.database(db => db.prepare('SELECT identity_key AS identityKey, team, role FROM hub_binding WHERE company=?')
      .all(key(company, 'company')) as { identityKey: string; team: string; role: string }[]);
  }
  companyTransitions(company: string): IdentityRecord[] {
    return this.read(db => (db.prepare("SELECT * FROM hub_identity WHERE company=? AND state IN ('pending','managed') ORDER BY key")
      .all(key(company, 'company')) as IdentityRow[]).map(identityFromRow));
  }

  // --- company authority --------------------------------------------------------------
  /** No row means legacy, except after lost state, where it fails closed as frozen. */
  companyMode(company: string): { mode: CompanyMode; generation: number; transitionId?: string } {
    const row = this.read(db => db.prepare('SELECT mode,generation,transition_id FROM hub_company_authority WHERE company=?')
      .get(key(company, 'company'))) as { mode: CompanyMode; generation: number; transition_id: string | null } | undefined;
    if (!row) return { mode: this.lostState ? 'frozen' : 'legacy', generation: 0 };
    return { mode: row.mode, generation: row.generation, ...(row.transition_id && { transitionId: row.transition_id }) };
  }
  /**
   * Companies with a recorded authority other than legacy. Only rows count: the fail-closed `frozen` that
   * `companyMode` reports for every company after lost state is not a company entering Hub mode. A row is written
   * only by the owner's transition path, so this list never grows by itself (MC-A1).
   */
  hubAuthorityCompanies(options: { failFast?: boolean } = {}): string[] {
    return this.read(db => (db.prepare("SELECT company FROM hub_company_authority WHERE mode <> 'legacy' ORDER BY company").all() as { company: string }[])
      .map(row => row.company), options.failFast);
  }
  setCompanyMode(company: string, mode: CompanyMode, generation: number, transitionId?: string, expectedGeneration?: number): void {
    if (!['legacy', 'frozen', 'hub'].includes(mode) || !Number.isSafeInteger(generation) || generation < 0) throw Error('hub_company_mode_invalid');
    this.transaction(db => {
      if (expectedGeneration !== undefined) {
        const current = db.prepare('SELECT generation FROM hub_company_authority WHERE company=?').get(company) as { generation: number } | undefined;
        if ((current?.generation ?? 0) !== expectedGeneration) throw Error('hub_company_generation_changed');
      }
      db.prepare(`INSERT INTO hub_company_authority VALUES(?,?,?,?) ON CONFLICT(company) DO UPDATE SET
        mode=excluded.mode, generation=excluded.generation, transition_id=excluded.transition_id`)
        .run(key(company, 'company'), mode, generation, transitionId ?? null);
    });
  }

  // --- cancellation generation --------------------------------------------------------
  cancellation(identityKey: string): number { return this.database(db => selectCancellation(db, identityKey)); }
  /** Stop: advanced at once and durably, with no record of a turn required (row 11). */
  advanceCancellation(...identityKeys: string[]): void {
    this.transaction(db => {
      for (const identityKey of identityKeys) {
        db.prepare('INSERT INTO hub_cancellation VALUES(?,1) ON CONFLICT(key) DO UPDATE SET generation=generation+1')
          .run(key(identityKey, 'identity'));
      }
    });
  }

  // --- dispatch journal ---------------------------------------------------------------
  journal(opKey: string): JournalRecord | undefined { return this.database(db => selectJournal(db, opKey)); }
  confirmLegacyFence(opKey: string, save: (disposition: ExistingDisposition, record: JournalRecord, context?: LegacyRecovery) => boolean): ExistingDisposition {
    return this.transaction(db => {
      const disposition = this.readExisting(db, opKey);
      if (!disposition) throw Error('hub_journal_missing_disposition');
      const record = selectJournal(db, opKey)!;
      const fence = db.prepare('SELECT confirmed FROM hub_legacy_fence WHERE op_key=?').get(opKey) as { confirmed: number } | undefined;
      const context = db.prepare('SELECT context FROM hub_legacy_recovery WHERE op_key=?').get(opKey) as { context: string } | undefined;
      if (!fence?.confirmed && disposition.state !== 'abandoned' && save(disposition, record, context && JSON.parse(context.context))) {
        db.prepare(`INSERT INTO hub_legacy_fence(op_key,confirmed) VALUES(?,1)
          ON CONFLICT(op_key) DO UPDATE SET confirmed=1`).run(opKey);
        if (disposition.state === 'terminal' && record.state === 'terminal') this.advance(db, opKey, ['terminal'], 'acknowledged', { units: 0 });
      }
      return disposition;
    });
  }
  legacyDigest(opKey: string): string | undefined {
    return this.database(db => (db.prepare('SELECT digest FROM hub_legacy_fence WHERE op_key=?')
      .get(key(opKey, 'operation')) as { digest?: string } | undefined)?.digest ?? undefined);
  }
  unsettled(company: string): JournalRecord[] {
    return this.database(db => (db.prepare(`SELECT j.* FROM hub_dispatch_journal j
      JOIN hub_journal_company c ON c.op_key=j.op_key WHERE c.company=? AND (j.state <> 'acknowledged' OR EXISTS (
        SELECT 1 FROM hub_legacy_recovery r LEFT JOIN hub_existing_disposition e ON e.op_key=r.op_key
        JOIN hub_legacy_fence f ON f.op_key=r.op_key WHERE r.op_key=j.op_key AND f.confirmed=0
        AND (j.outcome='owner_lost' OR json_extract(e.disposition,'$.state')='terminal')))
      ORDER BY j.op_key`).all(key(company, 'company')) as JournalRow[]).map(journalFromRow));
  }
  /**
   * A1: a ticket holds room for the operation's records from before the Hub is asked until the journal row takes it over.
   * One ticket per key; it carries no input digest until the final input exists, and the digest is sealed once. A replay returns the
   * stored ticket and never renews an expired one, and an expired ticket no longer holds room.
   */
  openTicket(opKey: string, launchId: string, principal: string, now: number, ttlMs: number,
    owner: JournalOwner = { pid: process.pid, instance: 'store' }): CapacityTicket {
    return this.transaction(db => {
      const row = selectTicket(db, opKey);
      if (row) {
        if (row.launchId !== launchId || row.principal !== principal) throw Error('hub_idempotency_conflict');
        if (row.expiresAt > now) return row;
        // A lapsed ticket that nothing used asks for its room again: the room is re-checked, the sealed digest (if any) stays.
        if (this.heldUnits(db, now, opKey) + UNITS_PER_OPERATION > this.capacityUnits) throw Error('hub_journal_pressure');
        db.prepare('UPDATE hub_capacity_ticket SET expires_at=?, owner_pid=?, owner_instance=? WHERE op_key=?').run(now + ttlMs, owner.pid, owner.instance, opKey);
        return selectTicket(db, opKey)!;
      }
      // The row exists: the replay gets that row's disposition from reserve, so the caller is told to go on without a ticket.
      if (selectJournal(db, opKey)) throw Error('hub_journal_exists');
      if (this.heldUnits(db, now, opKey) + UNITS_PER_OPERATION > this.capacityUnits) throw Error('hub_journal_pressure');
      db.prepare('INSERT INTO hub_capacity_ticket VALUES(?,?,?,?,NULL,?,?,?)').run(opKey, launchId, principal, UNITS_PER_OPERATION, now + ttlMs, owner.pid, owner.instance);
      return selectTicket(db, opKey)!;
    });
  }
  /** Startup: tickets that lapsed, and tickets of a process that is gone, hold no room and are removed. */
  purgeTickets(self: JournalOwner, alive: (pid: number) => boolean, now: number = this.clock()): number {
    return this.transaction(db => {
      const rows = db.prepare('SELECT op_key, expires_at, owner_pid, owner_instance FROM hub_capacity_ticket').all() as
        { op_key: string; expires_at: number; owner_pid: number | null; owner_instance: string | null }[];
      const gone = rows.filter(row => row.expires_at <= now || row.owner_pid !== null && row.owner_instance !== self.instance
        && row.owner_pid !== self.pid && !alive(row.owner_pid));
      for (const row of gone) db.prepare('DELETE FROM hub_capacity_ticket WHERE op_key=?').run(row.op_key);
      return gone.length;
    });
  }
  /**
   * A-REC (A1 residual N3): the scheduled sweep. A ticket of another process that lapsed, or whose process is gone, holds no
   * room and is removed. A lapsed ticket of this process stays, so its own reopening keeps the sealed digest (A1).
   */
  purgeForeignTickets(self: JournalOwner, alive: (pid: number) => boolean): number {
    return this.transaction(db => {
      const now = this.clock();
      const rows = db.prepare('SELECT op_key, expires_at, owner_pid, owner_instance FROM hub_capacity_ticket').all() as
        { op_key: string; expires_at: number; owner_pid: number | null; owner_instance: string | null }[];
      const gone = rows.filter(row => row.owner_instance !== self.instance && row.owner_pid !== self.pid
        && (row.expires_at <= now || row.owner_pid !== null && !alive(row.owner_pid)));
      for (const row of gone) db.prepare('DELETE FROM hub_capacity_ticket WHERE op_key=?').run(row.op_key);
      return gone.length;
    });
  }
  /** Seals the exact final input digest on the ticket: once. A second, different digest is a conflict; the same digest is a replay. */
  sealTicket(opKey: string, digest: string, now: number): CapacityTicket {
    return this.transaction(db => {
      const row = selectTicket(db, opKey);
      if (!row) throw Error('hub_ticket_unknown');
      if (row.expiresAt <= now) throw Error('hub_ticket_expired');
      if (row.digest === undefined) db.prepare('UPDATE hub_capacity_ticket SET digest=? WHERE op_key=?').run(digest, opKey);
      else if (row.digest !== digest) throw Error('hub_idempotency_conflict');
      return selectTicket(db, opKey)!;
    });
  }
  ticketOf(opKey: string): CapacityTicket | undefined { return this.database(db => selectTicket(db, opKey)); }
  releaseTicket(opKey: string): void { this.transaction(db => { db.prepare('DELETE FROM hub_capacity_ticket WHERE op_key=?').run(opKey); }); }
  /** Units held by unfinished journal rows and by live tickets, leaving out one key. */
  private heldUnits(db: Database, now: number, exceptKey: string): number {
    const journal = (db.prepare("SELECT COALESCE(SUM(units),0) AS used FROM hub_dispatch_journal WHERE state <> 'acknowledged'").get() as { used: number }).used;
    const tickets = (db.prepare('SELECT COALESCE(SUM(units),0) AS used FROM hub_capacity_ticket WHERE expires_at > ? AND op_key <> ?')
      .get(now, exceptKey) as { used: number }).used;
    return journal + tickets;
  }
  usedUnits(): number {
    const row = this.database(db => db.prepare("SELECT COALESCE(SUM(units),0) AS used FROM hub_dispatch_journal WHERE state <> 'acknowledged'").get());
    return (row as { used: number }).used;
  }
  /**
   * Reserves room for the operation's remaining records before the Hub is asked. Without
   * room the start is refused locally ("journal pressure"). An existing key is returned
   * unchanged with created false: the same operation is never reserved twice.
   */
  reserve(opKey: string, identityKey: string, digest: string, owner: JournalOwner, legacyDigest?: string,
    authority?: PilotReservation, recovery?: Omit<LegacyRecovery, 'digest'>): { created: boolean; record: JournalRecord } {
    const ticketNow = this.clock();
    return this.transaction(db => {
      const existing = selectJournal(db, opKey);
      if (existing) {
        if (existing.digest !== digest || existing.identityKey !== identityKey) throw Error('hub_idempotency_conflict');
        // Only a request that never reached a Hub may ask for the same right again; every other record is its answer.
        if (existing.state !== 'acknowledged' || existing.outcome !== 'refused:hub_unavailable') return { created: false, record: existing };
      }
      if (authority) {
        if (authority.identity.key !== identityKey) throw Error('hub_identity_changed');
        const refusal = this.pilotRefusal(db, authority);
        if (refusal) throw Error(refusal);
      }
      // A ticket for this key is the room already held: its digest must be sealed and equal, and it is gone once the row exists.
      const ticket = selectTicket(db, opKey);
      if (ticket) {
        if (ticket.digest === undefined) throw Error(ticket.expiresAt <= ticketNow ? 'hub_ticket_expired' : 'hub_ticket_unsealed');
        if (ticket.digest !== digest) throw Error('hub_idempotency_conflict');
      }
      if (this.heldUnits(db, ticketNow, opKey) + UNITS_PER_OPERATION > this.capacityUnits) throw Error('hub_journal_pressure');
      if (ticket) db.prepare('DELETE FROM hub_capacity_ticket WHERE op_key=?').run(opKey);
      const now = Date.now();
      if (existing) {
        db.prepare(`UPDATE hub_dispatch_journal SET state='reserved', units=?, outcome=NULL, owner_pid=?, owner_instance=?,
          version=version+1, updated_at=? WHERE op_key=?`).run(UNITS_PER_OPERATION, owner.pid, owner.instance, now, opKey);
        if (authority) db.prepare('INSERT OR IGNORE INTO hub_journal_company VALUES(?,?)').run(opKey, authority.company);
      } else {
        db.prepare("INSERT INTO hub_dispatch_journal VALUES(?,?,?,'reserved',?,NULL,NULL,1,?,?,?,?)")
          .run(opKey, key(identityKey, 'identity'), digest, UNITS_PER_OPERATION, owner.pid, owner.instance, now, now);
      }
      if (legacyDigest !== undefined) db.prepare('INSERT OR IGNORE INTO hub_legacy_fence(op_key,digest) VALUES(?,?)').run(opKey, legacyDigest);
      if (recovery && legacyDigest !== undefined) db.prepare('INSERT OR IGNORE INTO hub_legacy_recovery VALUES(?,?)')
        .run(opKey, JSON.stringify({ ...recovery, digest: legacyDigest }));
      return { created: true, record: selectJournal(db, opKey)! };
    });
  }
  private pilotRefusal(db: Database, expected: PilotReservation): string | undefined {
    const authority = db.prepare('SELECT mode,generation FROM hub_company_authority WHERE company=?')
      .get(expected.company) as { mode: CompanyMode; generation: number } | undefined;
    if (authority?.mode !== 'hub' || authority.generation !== expected.generation) return 'hub_company_frozen';
    for (const identity of [expected.identity, ...(expected.caller ? [expected.caller] : [])]) {
      const current = selectIdentity(db, identity.key);
      // A1: a fresh launch reserves while its identity is still the pending one of its own transition.
      if (identity.state === 'pending' ? current?.state !== 'pending' || current.transitionId !== identity.transitionId || current.company !== expected.company
        : current?.state !== 'managed' || current.version !== identity.version || current.company !== expected.company
        || current.bindingGeneration !== identity.bindingGeneration) return 'hub_identity_changed';
    }
    if (expected.cancellation !== undefined && selectCancellation(db, expected.identity.key) !== expected.cancellation) return 'hub_cancelled';
  }
  pilotWriteRefusal(expected: PilotReservation): string | undefined {
    return this.database(db => {
      db.exec('BEGIN');
      try { return this.pilotRefusal(db, expected); } finally { db.exec('ROLLBACK'); }
    });
  }
  private advance(db: Database, opKey: string, from: JournalState[], to: JournalState,
    extra: { nativeTurn?: string; outcome?: string; units?: number } = {}): JournalRecord {
    const row = selectJournal(db, opKey);
    if (!row) throw new JournalRefusal('hub_journal_unknown_operation');
    if (!from.includes(row.state)) throw new JournalRefusal(`hub_journal_state_${row.state}`);
    db.prepare(`UPDATE hub_dispatch_journal SET state=?, native_turn=COALESCE(?,native_turn), outcome=COALESCE(?,outcome),
      units=COALESCE(?,units), version=version+1, updated_at=? WHERE op_key=?`)
      .run(to, extra.nativeTurn ?? null, extra.outcome ?? null, extra.units ?? null, Date.now(), opKey);
    // The provider record serves only a turn that may still run; see recordTurnProcess.
    if (to !== 'intent' && to !== 'admitted') db.prepare('DELETE FROM hub_dispatch_provider WHERE op_key=?').run(opKey);
    return selectJournal(db, opKey)!;
  }
  /** The authorization reply was lost or timed out: nothing is written, the Hub is asked later (row 13). */
  markUnknown(opKey: string): JournalRecord { return this.transaction(db => this.advance(db, opKey, ['reserved'], 'unknown')); }
  /** A definite refusal: the Hub never committed, so no fact is owed and the room is returned. */
  markRefused(opKey: string, code: string): JournalRecord {
    return this.transaction(db => this.advance(db, opKey, ['reserved'], 'acknowledged', { outcome: `refused:${code}`.slice(0, 200), units: 0 }));
  }
  /**
   * The one local right to dispatch: a unique insert immediately before the native write
   * (row 8). The guard sees the identity and cancellation of the journal row's own
   * identity, read after the write lock is held, so a Stop or transition that committed
   * first always wins. A loser gets the current disposition.
   */
  claimIntent(opKey: string, guard: IntentGuard, caller?: IdentityRecord): IntentResult {
    return this.transaction(db => {
      const row = selectJournal(db, opKey);
      if (row?.state !== 'reserved') return { won: false as const, code: 'hub_duplicate_operation', disposition: row };
      const others = (db.prepare(`SELECT COUNT(*) AS n FROM hub_dispatch_journal WHERE identity_key=? AND op_key<>?
        AND state IN ('unknown','intent','admitted','terminal')`).get(row.identityKey, opKey) as { n: number }).n;
      const identity = selectIdentity(db, row.identityKey);
      if (caller) {
        const current = selectIdentity(db, caller.key);
        if (current?.state !== 'managed' || current.version !== caller.version || current.company !== caller.company) {
          return { won: false as const, code: 'hub_identity_changed' };
        }
      }
      const authority = identity?.company
        ? db.prepare('SELECT mode,generation FROM hub_company_authority WHERE company=?').get(identity.company) as
          { mode: CompanyMode; generation: number } | undefined
        : undefined;
      const code = guard(identity, selectCancellation(db, row.identityKey), others, authority);
      if (code) return { won: false as const, code };
      db.prepare('INSERT INTO hub_dispatch_intent VALUES(?,?,?)').run(opKey, selectCancellation(db, row.identityKey), Date.now());
      this.advance(db, opKey, ['reserved'], 'intent');
      return { won: true as const };
    });
  }
  /**
   * Proven non-dispatch after the intent: only for the synchronous step between claimIntent
   * and the native write, when a later admission effect refused and nothing was written.
   */
  revokeUnwrittenIntent(opKey: string, reason: string): JournalRecord {
    return this.transaction(db => {
      const removed = db.prepare('DELETE FROM hub_dispatch_intent WHERE op_key=?').run(key(opKey, 'operation')) as { changes: number };
      if (!removed.changes) throw new JournalRefusal('hub_journal_no_intent');
      return this.advance(db, opKey, ['intent'], 'abandoned', { outcome: reason.slice(0, 200) });
    });
  }
  /** Proven non-dispatch. Accepted only while no intent exists for the key (row 18). */
  markAbandoned(opKey: string, reason: string): JournalRecord {
    return this.transaction(db => {
      if (db.prepare('SELECT 1 FROM hub_dispatch_intent WHERE op_key=?').get(key(opKey, 'operation'))) throw new JournalRefusal('hub_journal_intent_exists');
      return this.advance(db, opKey, ['reserved', 'unknown'], 'abandoned', { outcome: reason.slice(0, 200) });
    });
  }
  recordExistingDisposition(opKey: string, disposition: ExistingDisposition): void {
    this.transaction(db => {
      const current = this.readExisting(db, opKey);
      if (current?.state === disposition.state && current.version === disposition.version
        && current.nativeTurn === disposition.nativeTurn && current.outcome === disposition.outcome) return;
      if (current && (current.state === 'terminal' || current.state === 'abandoned'
        || (disposition.version ?? 0) < (current.version ?? 0)
        || current.nativeTurn && disposition.nativeTurn !== current.nativeTurn)) throw new JournalRefusal('hub_journal_disposition_conflict');
      const row = selectJournal(db, opKey);
      if (!row || !['reserved', 'unknown'].includes(row.state)) throw new JournalRefusal('hub_journal_not_reserved');
      db.prepare(`INSERT INTO hub_existing_disposition(op_key,disposition) VALUES(?,?)
        ON CONFLICT(op_key) DO UPDATE SET disposition=excluded.disposition`)
        .run(opKey, JSON.stringify(disposition));
      db.prepare('UPDATE hub_legacy_fence SET confirmed=0 WHERE op_key=?').run(opKey);
      if (disposition.state === 'terminal' || disposition.state === 'abandoned') {
        if (disposition.state === 'terminal' && db.prepare('SELECT 1 FROM hub_legacy_recovery WHERE op_key=?').get(opKey)) {
          this.advance(db, opKey, ['reserved', 'unknown'], 'terminal', { nativeTurn: disposition.nativeTurn, outcome: disposition.outcome });
        } else {
          this.advance(db, opKey, ['reserved', 'unknown'], 'abandoned', { outcome: 'hub_existing_terminal' });
          this.advance(db, opKey, ['abandoned'], 'acknowledged', { units: 0 });
        }
      }
    });
  }
  private readExisting(db: Database, opKey: string): ExistingDisposition | undefined {
    const row = db.prepare('SELECT disposition FROM hub_existing_disposition WHERE op_key=?').get(key(opKey, 'operation')) as { disposition: string } | undefined;
    return row ? JSON.parse(row.disposition) : undefined;
  }
  existingDisposition(opKey: string): ExistingDisposition | undefined {
    return this.database(db => this.readExisting(db, opKey));
  }
  /** Correlated provider evidence that the native turn exists. */
  retainNativeTurn(opKey: string, nativeTurn?: string): void {
    if (nativeTurn) this.pendingTurns.set(opKey, nativeTurn);
  }
  markAdmitted(opKey: string, nativeTurn?: string): JournalRecord {
    const row = this.transaction(db => this.advance(db, opKey, ['intent'], 'admitted', { nativeTurn }));
    this.pendingTurns.delete(opKey);
    return row;
  }
  /** Correlated provider evidence that the native turn ended; a recorded native turn must match. */
  markTerminal(opKey: string, outcome: string, nativeTurn?: string): JournalRecord {
    const admission = this.pendingTransitions.get(opKey);
    const terminal = this.transaction(db => {
      const row = selectJournal(db, opKey);
      if (row?.nativeTurn && nativeTurn !== row.nativeTurn) throw Error('hub_journal_turn_mismatch');
      return this.advance(db, opKey, ['intent', 'admitted'], 'terminal', { outcome, nativeTurn });
    });
    this.providerWatches.get(opKey)?.();
    this.endSupervision(opKey);
    this.retireAdmission(opKey, admission);
    return terminal;
  }

  observeProviderEnd(opKey: string, proc: ChildProcess, proven: () => boolean): void {
    if (this.providerWatches.has(opKey)) return;
    const forget = () => {
      proc.off('close', end);
      this.providerWatches.delete(opKey);
    };
    const end = () => {
      const ended = proven();
      this.persistProviderEnd(opKey, false, () => {
        const admission = this.pendingTransitions.get(opKey);
        this.transaction(db => {
          const row = selectJournal(db, opKey);
          if (row?.state !== 'intent' && row?.state !== 'admitted') return;
          if (ended) this.finishLostDispatch(db, opKey);
          else db.prepare('UPDATE hub_dispatch_journal SET outcome=? WHERE op_key=?')
            .run('provider_launcher_exit_unverified', opKey);
        });
        if (ended) this.retireAdmission(opKey, admission);
      });
    };
    // Close follows stdio delivery, so a correlated terminal frame can settle first.
    this.providerWatches.set(opKey, forget);
    proc.once('close', end);
    const { recordTurnProcess } = require('./hubDeadTurns') as typeof import('./hubDeadTurns');
    void recordTurnProcess(this, opKey, proc);
  }

  recordProviderResult(opKey: string, outcome: string, nativeTurn: string | undefined, report: (row: JournalRecord) => void): void {
    this.persistProviderEnd(opKey, true, () => {
      const row = this.journal(opKey);
      if (row?.state !== 'intent' && row?.state !== 'admitted') return;
      const terminal = this.markTerminal(opKey, outcome, nativeTurn);
      return () => report(terminal);
    });
  }

  private persistProviderEnd(opKey: string, result: boolean, write: () => void | (() => void)): void {
    const previous = this.providerEnds.get(opKey);
    if (previous && (previous.result || !result)) return;
    const evidence: Parked & { result: boolean } = { result };
    this.providerEnds.set(opKey, evidence);
    this.endSupervision(opKey);
    let warned = false;
    const persist = (attempt: number) => {
      if (this.providerEnds.get(opKey) !== evidence) return;
      evidence.retry = undefined;
      clearTimeout(evidence.timer);
      let report;
      try { report = this.attemptWrite(attempt, write); }
      catch {
        this.backoff(attempt, persist, evidence, () => {
          evidence.retry = () => persist(5);
          if (!warned) console.warn('[hub-interlock] Provider end persistence is still pending');
          warned = true;
        });
        return;
      }
      this.providerWatches.get(opKey)?.();
      this.providerEnds.delete(opKey);
      try { report?.(); } catch { /* Durable fact remains available for reconciliation. */ }
    };
    persist(0);
  }

  /**
   * Five quick retries, then the write parks: one more each time a caller asks again (reconcile), and one slow timer
   * per entry so it also lands without a request once the lock clears. Every attempt restarts that timer; the entry
   * identity check stops it once the write commits or is retired. `ready` defers an attempt without spending it.
   */
  private backoff(attempt: number, persist: (attempt: number) => void, parked: Parked, exhausted: () => void,
    ready: () => boolean = () => true): void {
    if (attempt < 5) { setTimeout(() => persist(attempt + 1), 50 * 2 ** attempt).unref(); return; }
    exhausted();
    const wait = () => { parked.timer = setTimeout(() => ready() ? persist(5) : wait(), PARKED_RETRY_MS).unref(); };
    wait();
  }

  /** Keep one transition per key. A parked write gets one attempt per explicit retry and one per slow timer. */
  persistTransition<T>(opKey: string, write: () => T, written?: (value: T) => void, admission = false): T | undefined {
    if (this.pendingTransitions.has(opKey)) return;
    const pending: PendingTransition = { admission };
    this.pendingTransitions.set(opKey, pending);
    const persist = (count: number): T | undefined => {
      if (this.pendingTransitions.get(opKey) !== pending) return;
      pending.retry = undefined;
      clearTimeout(pending.timer);
      let value: T;
      try { value = this.attemptWrite(count, write); }
      catch (error) {
        if (error instanceof JournalRefusal) {
          this.pendingTransitions.delete(opKey);
          if (!count) throw error;
        } else this.backoff(count, persist, pending, () => { pending.retry = () => persist(5); },
          // Like retryTransitions: a pending provider end lands first and retires the admission it supersedes.
          () => this.pendingTransitions.get(opKey) !== pending || !this.providerEnds.has(opKey));
        return;
      }
      this.pendingTransitions.delete(opKey);
      try { written?.(value); } catch { /* The durable row remains available for reconciliation. */ }
      return value;
    };
    return persist(0);
  }

  hasTransition(opKey: string): boolean { return this.pendingTransitions.has(opKey); }
  retryTransitions(opKey?: string): void {
    if (opKey !== undefined) this.pendingTransitions.get(opKey)?.retry?.();
    else for (const [key, pending] of [...this.pendingTransitions]) {
      if (!this.providerEnds.has(key)) pending.retry?.();
    }
  }

  private retireAdmission(opKey: string, admission: PendingTransition | undefined): void {
    this.pendingTurns.delete(opKey);
    if (admission?.admission && this.pendingTransitions.get(opKey) === admission) this.pendingTransitions.delete(opKey);
  }

  providerEndPending(opKey: string): boolean {
    this.providerEnds.get(opKey)?.retry?.();
    return this.providerEnds.has(opKey);
  }

  hasProviderEnd(opKey: string): boolean { return this.providerEnds.has(opKey); }

  /**
   * Owner import (A8-a): the first record when none exists (plain, or unknown for the company after a loss, since an
   * unrecorded session may have been managed), the pending identity and the idle proof behind it, in one transaction,
   * and only while the record still has the version the proof was taken against (0: absent). A version belongs to one
   * ledger: the proof awaited a provider read, so the authority it was read under (importSnapshot) must still hold.
   * Otherwise nothing is written.
   */
  beginImport(identityKey: string, transitionId: string, company: string, expectedVersion: number, proof: ImportProof, authority: ImportAuthority): IdentityRecord {
    return this.transaction(db => {
      this.requireImportAuthority(db, company, authority);
      const current = selectIdentity(db, identityKey);
      if ((current?.version ?? 0) !== expectedVersion) throw Error('hub_identity_changed');
      const prior = current ?? this.writeIdentity(db, authority.lost ? { key: identityKey, state: 'unknown', hidden: false, company } : { key: identityKey, state: 'plain', hidden: false });
      const pending = this.begin(db, identityKey, 'import', transitionId, company);
      insertImportProof(db, identityKey, transitionId, proof, authority);
      insertImportPrior(db, prior, pending.transitionId!);
      return pending;
    });
  }
  /**
   * The proof for an import left pending before proofs were recorded, while that exact pending record is unchanged and
   * under the authority the import was read under: a transition ID names the operation, not the authority to finish it.
   */
  recordImportProof(identityKey: string, transitionId: string, expectedVersion: number, proof: ImportProof, company: string, authority: ImportAuthority): void {
    this.transaction(db => {
      this.requireImportAuthority(db, company, authority);
      const current = selectIdentity(db, identityKey);
      if (current?.state !== 'pending' || current.transitionKind !== 'import' || current.transitionId !== transitionId
        || current.version !== expectedVersion) throw Error('hub_identity_changed');
      insertImportProof(db, identityKey, transitionId, proof, authority);
    });
  }
  /** The proof row of a pending import and the authority it was taken under (none for a row from before the columns). */
  importProof(identityKey: string, transitionId: string): { proof: ImportProof; authority?: ImportAuthority } | undefined {
    return this.database(db => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_import_proof'").get()) return undefined;
      const withAuthority = PROOF_AUTHORITY_COLUMNS.every(([name]) => proofAuthorityColumns(db).has(name));
      const row = db.prepare(`SELECT proof${withAuthority ? ', store_id, lost, exit_id' : ''} FROM hub_import_proof WHERE identity_key=? AND transition_id=?`)
        .get(identityKey, transitionId) as { proof: ImportProof; store_id?: string | null; lost?: number | null; exit_id?: number | null } | undefined;
      if (!row) return undefined;
      return { proof: row.proof, ...(typeof row.store_id === 'string' && { authority: {
        storeId: row.store_id, lost: row.lost === 1, ...(typeof row.exit_id === 'number' && { exitId: row.exit_id }) } }) };
    });
  }

  /**
   * The owner's settlement of a pending import that cannot be proven or reconciled (A8-a merge fix 4): the identity
   * returns to its prior state as an abort would (`unknown` stays `unknown` for the company, SP-A6d), with an audit row,
   * under the authority the command read and only for that exact pending record. Nothing becomes managed, so no idle
   * proof is needed; the operator asks it only after the Hub answered the pilot projection with `pilot_mode_off`.
   */
  ownerSettleImport(identityKey: string, company: string, transitionId: string, expectedVersion: number, authority: ImportAuthority,
    quote: string, date: string): { previous: string; identity: IdentityRecord } {
    return this.transaction(db => {
      this.requireImportAuthority(db, company, authority);
      const current = selectIdentity(db, identityKey);
      if (current?.state !== 'pending' || current.transitionKind !== 'import' || current.company !== company) throw Error('hub_import_not_pending');
      if (current.transitionId !== transitionId || current.version !== expectedVersion) throw Error('hub_identity_changed');
      db.exec(`CREATE TABLE IF NOT EXISTS hub_import_settlement (
        identity_key TEXT NOT NULL, transition_id TEXT NOT NULL, previous_state TEXT NOT NULL, resulting_state TEXT NOT NULL,
        quote TEXT NOT NULL, quote_date TEXT NOT NULL, settled_at INTEGER NOT NULL, PRIMARY KEY (identity_key, transition_id)
      )`);
      const recordedPrior = selectImportPrior(db, current.key, current.transitionId!);
      const previous = JSON.stringify({ state: current.state, priorState: current.priorState, transitionId, version: current.version,
        priorScope: recordedPrior ? { company: recordedPrior.company ?? null, fenced: recordedPrior.fenced } : 'unrecorded',
        storeId: authority.storeId, lost: authority.lost, ...(authority.exitId !== undefined && { exitId: authority.exitId }) });
      const identity = this.resolveOne(db, current, 'abort');
      db.prepare('INSERT INTO hub_import_settlement VALUES (?,?,?,?,?,?,?)')
        .run(identityKey, transitionId, previous, identity.state, quote, date, Date.now());
      return { previous, identity };
    });
  }

  /**
   * A-REC: a row that carries another company is never settled here. A row that carries none (its identity was plain when it was
   * written) is settled after a loss by an owner who has exited this company, and the settlement pins the row to that company.
   */
  settleJournal(company: string, opKey: string, quote: string, date: string): JournalRecord {
    const admission = this.pendingTransitions.get(opKey);
    const settled = this.transaction(db => {
      const row = selectJournal(db, opKey);
      const pinned = db.prepare('SELECT company FROM hub_journal_company WHERE op_key=?').get(opKey) as { company: string } | undefined;
      const meta = db.prepare('SELECT store_id, lost_state FROM hub_meta WHERE id=1').get() as StoreMeta | undefined;
      const adoptable = !pinned && this.companyCount() <= 1 && meta?.store_id === this.storeId && meta.lost_state === 1 && liveLostStateExit(db, company) !== undefined;
      if ((row?.state !== 'intent' && row?.state !== 'admitted') || (pinned ? pinned.company !== company : !adoptable))
        throw Error('hub_journal_settle_unavailable');
      if (!pinned) db.prepare('INSERT INTO hub_journal_company VALUES(?,?)').run(opKey, company);
      if (this.providerEnds.has(opKey)) throw Error('hub_journal_end_pending');
      if (this.providerWatches.has(opKey) || this.isSupervised(opKey)) throw Error('hub_journal_provider_alive');
      db.exec(`CREATE TABLE IF NOT EXISTS hub_owner_settlement (
        op_key TEXT PRIMARY KEY, previous_status TEXT NOT NULL, native_turn TEXT,
        quote TEXT NOT NULL, quote_date TEXT NOT NULL, settled_at INTEGER NOT NULL
      )`);
      db.prepare('INSERT INTO hub_owner_settlement VALUES (?,?,?,?,?,?)')
        .run(opKey, row.state, row.nativeTurn ?? this.pendingTurns.get(opKey) ?? null, quote, date, Date.now());
      return this.finishLostDispatch(db, opKey);
    });
    this.retireAdmission(opKey, admission);
    return settled;
  }

  /** The owner has recorded an exit for this company from the current lost state. */
  lostStateExited(company: string): boolean {
    return this.read(db => {
      // Only this store's own audit counts: a file replaced beneath an open handle carries another store's rows.
      const meta = db.prepare('SELECT store_id FROM hub_meta WHERE id=1').get() as { store_id: string } | undefined;
      return meta?.store_id === this.storeId && readStoreMarker(this.file) === this.storeId && liveLostStateExit(db, company) !== undefined;
    });
  }
  /**
   * The owner's recorded exit of one company from lost state: a recorded authority row for that company (frozen
   * unless the owner asks for legacy) and an audit row, on a store that stays lost. The store-wide flag stays set:
   * other companies keep reading frozen, no unknown session becomes plain and the graph commands stay refused; each
   * of those needs its own owner decision. The marker, the store ID and the durable flag are checked in the
   * transaction, so a second handle or a replaced file refuses. It refuses while a provider watch, a supervised
   * operation or a pending provider end exists. Journal rows that are not acknowledged hold only the legacy target:
   * frozen keeps every fence, and settle-journal is open after it.
   */
  ownerExitLostState(company: string, quote: string, date: string, to: 'frozen' | 'legacy' = 'frozen'): { previous: string; mode: CompanyMode; generation: number } {
    if (to !== 'frozen' && to !== 'legacy') throw Error('hub_company_mode_invalid');
    return this.transaction(db => {
      const meta = db.prepare('SELECT store_id, lost_state FROM hub_meta WHERE id=1').get() as StoreMeta | undefined;
      if (meta?.store_id !== this.storeId || readStoreMarker(this.file) !== this.storeId) throw Error('hub_identity_unavailable');
      db.exec(`CREATE TABLE IF NOT EXISTS hub_lost_state_exit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, company TEXT NOT NULL, previous_state TEXT NOT NULL, resulting_mode TEXT NOT NULL,
        quote TEXT NOT NULL, quote_date TEXT NOT NULL, exited_at INTEGER NOT NULL, superseded INTEGER NOT NULL DEFAULT 0
      )`);
      if (meta.lost_state !== 1) throw Error('hub_lost_state_not_set');
      if (db.prepare('SELECT 1 FROM hub_lost_state_exit WHERE company=? AND superseded=0').get(company)) throw Error('hub_lost_state_already_exited');
      if (this.providerEnds.size) throw Error('hub_lost_state_end_pending');
      if (this.providerWatches.size || [...this.supervised.keys()].some(opKey => this.isSupervised(opKey))) throw Error('hub_lost_state_provider_alive');
      if (to === 'legacy' && (this.outstandingRows(db, key(company, 'company')).length || this.unacknowledged(db))) throw Error('hub_transition_outstanding');
      const row = db.prepare('SELECT mode,generation FROM hub_company_authority WHERE company=?').get(key(company, 'company')) as
        { mode: CompanyMode; generation: number } | undefined;
      if (to === 'legacy' && db.prepare("SELECT 1 FROM hub_identity WHERE company=? AND state IN ('pending','managed')").get(key(company, 'company')))
        throw Error('hub_pilot_bindings_remaining');
      const previous = JSON.stringify({ lostState: true, mode: row?.mode ?? 'frozen', generation: row?.generation ?? 0, recorded: !!row });
      const generation = (row?.generation ?? 0) + 1;
      db.prepare('INSERT INTO hub_lost_state_exit(company,previous_state,resulting_mode,quote,quote_date,exited_at) VALUES (?,?,?,?,?,?)')
        .run(company, previous, to, quote, date, Date.now());
      db.prepare(`INSERT INTO hub_company_authority VALUES(?,?,?,?) ON CONFLICT(company) DO UPDATE SET
        mode=excluded.mode, generation=excluded.generation, transition_id=excluded.transition_id`)
        .run(key(company, 'company'), to, generation, randomUUID());
      return { previous, mode: to, generation };
    });
  }

  /** Journal rows of any company, or of none, that are not acknowledged. */
  unacknowledgedRows(): number { return this.database(db => this.unacknowledged(db)); }
  private unacknowledged(db: Database): number {
    return (db.prepare("SELECT COUNT(*) AS n FROM hub_dispatch_journal WHERE state<>'acknowledged'").get() as { n: number }).n;
  }

  private finishLostDispatch(db: Database, opKey: string): JournalRecord {
    return this.advance(db, opKey, ['intent', 'admitted'], 'terminal', { outcome: OWNER_LOST, nativeTurn: this.pendingTurns.get(opKey) });
  }
  /** The Hub acknowledged the final fact; the room reserved for the operation is returned. */
  acknowledge(opKey: string, recovered?: { nativeTurn?: string; outcome: string }): JournalRecord {
    return this.transaction(db => {
      if (recovered) {
        const row = selectJournal(db, opKey);
        if (row?.outcome !== OWNER_LOST || row.nativeTurn && row.nativeTurn !== recovered.nativeTurn
          || !recovered.nativeTurn && !row.identityKey.startsWith('claude:')
          || !['terminal', 'acknowledged'].includes(row.state)) throw Error('hub_journal_recovery_conflict');
        const marked = recovered.nativeTurn
          ? db.prepare('UPDATE hub_legacy_fence SET confirmed=1 WHERE op_key=? AND confirmed=0').run(opKey) as { changes: number }
          : undefined;
        if (row.state === 'acknowledged' && !marked?.changes) return row;
      }
      return this.advance(db, opKey, recovered ? ['terminal', 'acknowledged'] : ['terminal', 'abandoned'], 'acknowledged', { ...recovered, units: 0 });
    });
  }
  /**
   * A reservation whose owning process is gone, with its authorization possibly in flight,
   * becomes unknown and is never retried (row 13). A second handle, or another instance in
   * a live process, is not evidence of death: those rows are left alone.
   */
  recoverDeadReservations(self: JournalOwner, alive: (pid: number) => boolean): number {
    return this.transaction(db => {
      const rows = db.prepare(`SELECT op_key, owner_pid, owner_instance FROM hub_dispatch_journal WHERE state='reserved'
        AND op_key NOT IN (SELECT op_key FROM hub_existing_disposition)`).all() as
        { op_key: string; owner_pid: number; owner_instance: string }[];
      const dead = rows.filter(row => row.owner_instance !== self.instance && row.owner_pid !== self.pid && !alive(row.owner_pid));
      for (const row of dead) this.advance(db, row.op_key, ['reserved'], 'unknown');
      return dead.length;
    });
  }
  /**
   * An intent or admitted row last written before this host booted. Everything that process started, including a
   * provider launched through a shell, ended with the old boot, so the native turn can no longer run or be finished.
   * The row becomes terminal with outcome `owner_lost`, keeping any recorded native turn; startup reconciliation then
   * reports it to the Hub and returns its room. Without this a power loss leaves the row admitted for good:
   * reconciliation waits for a terminal fact only the dead process could write, and every pilot send and mode
   * transition is refused. A row written in the current boot is left alone even when its process looks dead: a
   * provider started through a shell can outlive a crashed daemon, and finishing its row would free the target while
   * it still runs.
   */
  recoverDeadDispatches(self: JournalOwner, bootedAt: number): number {
    return this.transaction(db => {
      const rows = db.prepare(`SELECT op_key FROM hub_dispatch_journal WHERE state IN ('intent','admitted')
        AND owner_instance<>? AND updated_at<?`).all(self.instance, bootedAt) as { op_key: string }[];
      for (const row of rows) this.finishLostDispatch(db, row.op_key);
      return rows.length;
    });
  }
  /** The provider process that runs this turn; see recordTurnProcess. */
  recordProvider(opKey: string, provider: ProviderProcess): void {
    this.transaction(db => {
      const row = selectJournal(db, opKey);
      if (row?.state !== 'intent' && row?.state !== 'admitted') return;
      db.prepare('INSERT OR REPLACE INTO hub_dispatch_provider VALUES(?,?,?,?)').run(opKey, provider.pid, provider.startedAt, provider.name);
    });
  }
  /** The dispatches of a daemon that is gone: one company's, or (no company named) every company's and those that carry none. */
  foreignDispatches(company?: string): ForeignDispatch[] {
    const startedAt = Date.now() - process.uptime() * 1000;
    const scoped = company === undefined ? null : key(company, 'company');
    return this.database(db => (db.prepare(`SELECT j.op_key, j.owner_pid, j.owner_instance, j.created_at, p.pid, p.started_at, p.name
      FROM hub_dispatch_journal j LEFT JOIN hub_journal_company c ON c.op_key=j.op_key JOIN hub_dispatch_provider p ON p.op_key=j.op_key
      WHERE (? IS NULL OR c.company=?) AND j.state IN ('intent','admitted') AND (j.owner_pid<>? OR j.created_at<?) ORDER BY j.op_key`)
      .all(scoped, scoped, process.pid, startedAt) as { op_key: string; owner_pid: number; owner_instance: string;
        created_at: number; pid: number; started_at: number; name: string }[])
      .map(row => ({ opKey: row.op_key, ownerPid: row.owner_pid, ownerInstance: row.owner_instance, createdAt: row.created_at,
        provider: { pid: row.pid, startedAt: row.started_at, name: row.name } })));
  }
  /**
   * The current-boot counterpart of recoverDeadDispatches: both the daemon that wrote the row and the provider process that
   * ran the turn are gone. The row must still be the one that was checked.
   */
  finishDeadDispatch(opKey: string, ownerInstance: string, provider: ProviderProcess): void {
    this.transaction(db => {
      const row = selectJournal(db, opKey);
      if (row?.state !== 'intent' && row?.state !== 'admitted' || row.ownerInstance !== ownerInstance) return;
      if (!db.prepare('SELECT 1 FROM hub_dispatch_provider WHERE op_key=? AND pid=? AND started_at=?')
        .get(opKey, provider.pid, provider.startedAt)) return;
      this.finishLostDispatch(db, opKey);
    });
  }
  /** The detached send this operation carried, if any. */
  legacyRecovery(opKey: string): LegacyRecovery | undefined {
    return this.database(db => {
      const row = db.prepare('SELECT context FROM hub_legacy_recovery WHERE op_key=?').get(key(opKey, 'operation')) as { context: string } | undefined;
      return row ? JSON.parse(row.context) : undefined;
    });
  }
}
