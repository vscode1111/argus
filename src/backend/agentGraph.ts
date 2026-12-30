import { ownsDetachedStore } from './detachedOwner';
import { persistReviewExtension, previewReviewExtension, REVIEW_EXTENSION_SCHEMA, type ReviewExtensionGrant, type ReviewExtensionPreview, type reviewExtensionRequest } from './reviewExtension';
import { canonicalSessionId } from '../shared/sessionId';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { DEFAULT_REVIEW_CYCLES, graphNode, graphRole, scopeDocument, sessionId, name, integer, kinds, choice, workspaceIdentity, record, fields, bounded, type GraphNode, type ScopeDocument, type EdgeKind, type WorkerBinding } from './agentGraphValidation';
import { previewTransfer, type TransferPreviewRequest, type TransferSnapshot } from './agentTransferPreview';
import { TransferRefusal } from './agentTransferOperator';
import { transferReceiptInTransaction, type TransferReceiptRequest } from './agentTransferReceipt';
import { transferAuthorityInTransaction } from './agentTransferAuthority';
import { transferLedgerInTransaction } from './agentTransferLedger';
import { verifyTargetObservation, type TargetObservation } from './agentTransferTargetProof';
export type { GraphNode, ScopeDocument, EdgeKind } from './agentGraphValidation';
type SQL = string | number | null;
export interface Database { exec(sql: string): void; close(): void; prepare(sql: string): { run(...args: SQL[]): unknown; get(...args: SQL[]): unknown; all(...args: SQL[]): unknown[] } }
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string, options?: { readOnly: boolean }) => Database };
export interface EdgePush { questions: boolean; errors: boolean; turnEnd: boolean; milestones: 'tool-failure'[] }
export interface Exchange { summary: string; time: number; awaitingReply: boolean; questionId?: string }
export const DEFAULT_EDGE_PUSH: EdgePush = { questions: true, errors: true, turnEnd: true, milestones: [] };
export function edgePush(value: unknown = DEFAULT_EDGE_PUSH): EdgePush {
  const v = record(value); fields(v, ['questions', 'errors', 'turnEnd', 'milestones']);
  for (const key of ['questions', 'errors', 'turnEnd']) if (typeof v[key] !== 'boolean') throw Error('invalid_graph_push');
  if (!Array.isArray(v.milestones) || v.milestones.length > 1 || v.milestones.some(m => m !== 'tool-failure')) throw Error('invalid_graph_push');
  return { questions: v.questions as boolean, errors: v.errors as boolean, turnEnd: v.turnEnd as boolean, milestones: [...v.milestones] };
}
export interface GraphEdge { grantId?: string; id: string; from: string; to: string; kind: EdgeKind; createdAt: number; push?: EdgePush; forward: Exchange | null; reverse: Exchange | null }
export interface GraphScope { company: string; goal: string; owned: true; revision: number; receipt: string | null; data: ScopeDocument | null }
export interface StoredGraph { storeId: string; storeRevision: number; nodes: GraphNode[]; edges: GraphEdge[]; scopes: GraphScope[] }
type ScopeAdmission = (scope: GraphScope, graph: StoredGraph, archived: ReadonlySet<string>) => void;
interface SuperRegistration { company: string; sessionId: string }
export type AgentGraphIdentity = Pick<GraphNode, 'id' | 'providerId' | 'workspace'>;
export function ownsTaskScope(scope: GraphScope, graph: StoredGraph, identity: AgentGraphIdentity): boolean {
  const node = graph.nodes.find(candidate => candidate.id === identity.id);
  return !!node && node.role === 'orchestrator' && node.company === scope.company && node.goal === scope.goal &&
    node.providerId === identity.providerId && workspaceIdentity(node.workspace) === workspaceIdentity(identity.workspace) &&
    Object.values(scope.data?.workers ?? {}).some(binding => binding.role === 'orchestrator' && binding.sessionId === node.id &&
      binding.providerId === node.providerId && workspaceIdentity(binding.workspace) === workspaceIdentity(node.workspace)) &&
    graph.edges.some(edge => edge.to === node.id && edge.kind === 'delegates' &&
      graph.nodes.some(parent => parent.id === edge.from && parent.company === scope.company && ['super', 'orchestrator'].includes(parent.role)));
}
function isCompanyCoordinator(graph: StoredGraph, node: GraphNode, company: string): boolean {
  return node.company === company && (node.role === 'orchestrator' || node.role === 'super') &&
    !graph.scopes.some(scope => Object.values(scope.data?.workers ?? {}).some(worker => worker.sessionId === node.id));
}
export interface ArchivedScopeKey { company: string; goal: string; archivedAt: number; archivedBy: string | null }
type ArchivedScopePayload = GraphScope & { coordinatorUnbound?: true };
const SCOPE_LIMIT = 128;
const ARCHIVE_ROW_LIMIT = 1024;
const ARCHIVE_BYTE_LIMIT = 8 * 1024 * 1024;
const EXPERIMENTAL_GATE_TABLES = ['graph_meta', 'graph_nodes', 'graph_edges', 'graph_scopes', 'graph_scope_archive', 'graph_super_registration', 'graph_super_registration_ordinary'];
const EXPERIMENTAL_GATE_DDL = 'CREATE TABLE proof_writer_gate(id INTEGER PRIMARY KEY CHECK(id=1), allowed INTEGER NOT NULL CHECK(allowed IN(0,1)))';
function experimentalTrigger(table: string, verb: string): string {
  return `CREATE TRIGGER proof_${table}_${verb} BEFORE ${verb} ON ${table} WHEN COALESCE((SELECT allowed FROM proof_writer_gate WHERE id=1),0)<>1 BEGIN SELECT RAISE(ABORT,'proof_writer_fenced'); END`;
}
function checkGraphLimits(graph: StoredGraph) {
  if (graph.nodes.length > 1000 || graph.edges.length > 4000 || graph.scopes.length > SCOPE_LIMIT ||
    Buffer.byteLength(JSON.stringify(graph)) > 2 * 1024 * 1024) throw Error('graph_limit');
}
const decode = <T>(rows: unknown[]) => rows.map(row => JSON.parse((row as { payload: string }).payload) as T);
/** Every session-ID field of a stored graph in canonical form (`claude:<uuid>`, src/shared/sessionId.ts). */
export function canonicalGraph(graph: StoredGraph): StoredGraph {
  const c = canonicalSessionId;
  for (const node of graph.nodes) { node.id = c(node.id); node.role = graphRole(node.role); }
  for (const edge of graph.edges) {
    let from = c(edge.from), to = c(edge.to);
    if (edge.kind === 'peer' && from > to) [from, to] = [to, from];
    edge.from = from; edge.to = to; edge.id = JSON.stringify([edge.kind, from, to]);
  }
  for (const scope of graph.scopes) {
    if (!scope.data) continue;
    const data = scope.data as ScopeDocument & { coordinatorConfiguration?: Record<string, unknown> };
    if (data.coordinatorConfiguration !== undefined) {
      if (data.orchestratorConfiguration !== undefined && JSON.stringify(data.orchestratorConfiguration) !== JSON.stringify(data.coordinatorConfiguration)) throw Error('invalid_graph_scope');
      data.orchestratorConfiguration ??= data.coordinatorConfiguration; delete data.coordinatorConfiguration;
    }
    for (const worker of Object.values(scope.data.workers)) { worker.role = graphRole(worker.role); if (worker.sessionId) worker.sessionId = c(worker.sessionId); }
    const config = scope.data.orchestratorConfiguration;
    if (config && typeof config.sessionId === 'string') config.sessionId = c(config.sessionId);
  }
  return graph;
}
export class AgentGraph {
  private listeners = new Set<() => void>();
  private runtimeGuard?: () => void;
  readonly sealedVersion: boolean;
  setRuntimeGuard(guard: () => void): void { this.runtimeGuard = guard; }
  constructor(readonly file: string, private readonly options: { experimentalDisposableWriterGate?: boolean } = {}) {
    this.sealedVersion = ownsDetachedStore(file);
    if (options.experimentalDisposableWriterGate && !fs.statSync(file).isFile()) throw Error('experimental_writer_gate_unavailable');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.database(db => {
      if (this.options.experimentalDisposableWriterGate) { db.exec('BEGIN IMMEDIATE'); try { this.experimentalGate(db, true); } catch (error) { db.exec('ROLLBACK'); throw error; } }
      try {
      db.exec(`CREATE TABLE IF NOT EXISTS graph_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL, store_id TEXT NOT NULL, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS graph_nodes (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS graph_edges (id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE, target TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS graph_scopes (company TEXT NOT NULL, goal TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(company, goal));`);
      db.prepare('INSERT OR IGNORE INTO graph_meta VALUES (1, 1, ?, 0)').run(randomUUID());
      const version = (db.prepare('SELECT schema_version FROM graph_meta').get() as { schema_version: number }).schema_version;
      if (!(this.sealedVersion ? [2, 3, REVIEW_EXTENSION_SCHEMA] : [1]).includes(version)) throw Error('graph_schema_unsupported');
      if (version === REVIEW_EXTENSION_SCHEMA &&
          !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_review_extensions'").get()) {
        throw Error('graph_schema_unsupported');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS graph_edges_source_idx ON graph_edges(source);
        CREATE INDEX IF NOT EXISTS graph_edges_target_idx ON graph_edges(target);
        CREATE TABLE IF NOT EXISTS graph_scope_archive (
          company TEXT NOT NULL, goal TEXT NOT NULL, payload TEXT NOT NULL, archivedAt INTEGER NOT NULL, archivedBy TEXT,
          PRIMARY KEY(company, goal)
        );
        CREATE TABLE IF NOT EXISTS graph_super_registration (
          company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS graph_super_registration_ordinary (
          company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS graph_transfer_enrollment (
          sessionId TEXT PRIMARY KEY
        );`);
      if (this.options.experimentalDisposableWriterGate) { this.experimentalGate(db, false); db.exec('COMMIT'); }
      } catch (error) { if (this.options.experimentalDisposableWriterGate) db.exec('ROLLBACK'); throw error; }
    }); fs.chmodSync(file, 0o600);
  }
  private experimentalGate(db: Database, enable: boolean): void {
    if (!this.options.experimentalDisposableWriterGate) return;
    const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='proof_writer_gate'").get() as { sql: string } | undefined;
    if (table?.sql !== EXPERIMENTAL_GATE_DDL) throw Error('experimental_writer_gate_unavailable');
    for (const name of EXPERIMENTAL_GATE_TABLES) for (const verb of ['INSERT','UPDATE','DELETE']) {
      const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=? AND tbl_name=?").get(`proof_${name}_${verb}`, name) as { sql: string } | undefined;
      if (trigger?.sql !== experimentalTrigger(name, verb)) throw Error('experimental_writer_gate_unavailable');
    }
    const changed = db.prepare('UPDATE proof_writer_gate SET allowed=? WHERE id=1 AND allowed=?').run(Number(enable), Number(!enable)) as { changes: number | bigint };
    if (Number(changed.changes) !== 1) throw Error('experimental_writer_gate_unavailable');
  }
  private database<T>(run: (db: Database) => T, readOnly = false): T {
    this.runtimeGuard?.();
    const db = new DatabaseSync(this.file, { readOnly }); try { db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;'); return run(db); } finally { db.close(); }
  }
  private read(db: Database): StoredGraph {
    const meta = db.prepare('SELECT store_id, revision FROM graph_meta').get() as { store_id: string; revision: number };
    // Records written before Claude IDs carried their `claude:` prefix are read as canonical
    // and rewritten on the next change; see canonicalGraph.
    return canonicalGraph({ storeId: meta.store_id, storeRevision: meta.revision, nodes: decode<GraphNode>(db.prepare('SELECT payload FROM graph_nodes ORDER BY id').all()),
      edges: decode<GraphEdge>(db.prepare('SELECT payload FROM graph_edges ORDER BY id').all()).map(e => ({ ...e, push: edgePush(e.push) })), scopes: decode<GraphScope>(db.prepare('SELECT payload FROM graph_scopes ORDER BY company,goal').all()) });
  }
  snapshot({ readOnly = false, projectSuper = false } = {}): StoredGraph {
    return this.database(db => {
      db.exec('BEGIN');
      try {
        const graph = this.read(db);
        if (projectSuper) this.projectRegistration(db, graph, 'super');
        db.exec('COMMIT'); return graph;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }, readOnly);
  }
  private superRegistrations(db: Database) {
    return db.prepare('SELECT company, sessionId FROM graph_super_registration').all() as SuperRegistration[];
  }
  /**
   * A pilot company's second slot, for an ordinary super beside the pilot super (SP-S7.1a). The Hub reads only
   * `graph_super_registration`, so this slot never changes its super; a binary without it sees no ordinary super.
   */
  private ordinaryRegistrations(db: Database) {
    return db.prepare('SELECT company, sessionId FROM graph_super_registration_ordinary').all() as SuperRegistration[];
  }
  private allSuperRegistrations(db: Database): SuperRegistration[] {
    return [...this.superRegistrations(db), ...this.ordinaryRegistrations(db)];
  }
  private projectRegistration(db: Database, graph: StoredGraph, role: 'super' | 'orchestrator',
    companySlots = this.superRegistrations(db)): StoredGraph {
    const companies = new Map(companySlots.map(row => [row.company, row.sessionId]));
    const ordinary = new Map(this.ordinaryRegistrations(db).map(row => [row.company, row.sessionId]));
    graph.nodes = graph.nodes.map(node => {
      const companySlot = companies.get(node.company) === node.id;
      const ordinarySlot = ordinary.get(node.company) === node.id;
      if ((companySlot || ordinarySlot) && isCompanyCoordinator(graph, node, node.company)) {
        return { ...node, role, ...(!companySlot && role === 'super' && { ordinarySuper: true as const }) };
      }
      return role === 'super' && node.role === 'super' ? { ...node, role: 'other' } : node;
    });
    return graph;
  }
  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private publishChange(onFailure?: () => void): void {
    let failure: unknown;
    let failed = false;
    for (const listener of this.listeners) {
      try { listener(); } catch (error) { if (!failed) { failed = true; failure = error; } }
    }
    if (failed) {
      if (!onFailure) throw failure;
      onFailure();
    }
  }
  private write<T>(run: (graph: StoredGraph, db: Database, markChanged: () => void) => T, beforeCommit?: () => void, afterPersist?: () => void,
    wrapRollback?: (error: unknown) => Error, onPublishFailure?: () => void, onCommitted?: (value: T) => void): T {
    let changed = false;
    const value = this.database(db => {
      db.exec('BEGIN IMMEDIATE');
      let committing = false;
      try {
        this.experimentalGate(db, true);
        const graph = this.read(db), before = JSON.stringify(graph);
        const result = run(graph, db, () => { changed = true; });
        checkGraphLimits(graph);
        const graphChanged = before !== JSON.stringify(graph);
        changed ||= graphChanged;
        beforeCommit?.();
        if (graphChanged) {
          db.exec('DELETE FROM graph_edges; DELETE FROM graph_nodes; DELETE FROM graph_scopes;');
          for (const node of graph.nodes) db.prepare('INSERT INTO graph_nodes VALUES (?,?)').run(node.id, JSON.stringify(node));
          for (const edge of graph.edges) db.prepare('INSERT INTO graph_edges VALUES (?,?,?,?)').run(edge.id, edge.from, edge.to, JSON.stringify(edge));
          for (const scope of graph.scopes) db.prepare('INSERT INTO graph_scopes VALUES (?,?,?)').run(scope.company, scope.goal, JSON.stringify(scope));
        }
        if (changed) db.exec('UPDATE graph_meta SET revision=revision+1');
        afterPersist?.();
        this.experimentalGate(db, false);
        committing = true;
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw !committing && wrapRollback ? wrapRollback(error) : error;
      }
    });
    onCommitted?.(value);
    if (changed) this.publishChange(onPublishFailure);
    return value;
  }
  readTransferReceipt(storeId: string, operationId: string): unknown | null {
    bounded(storeId, 128); bounded(operationId, 128);
    if (!/^[A-Za-z0-9_-]+$/.test(operationId)) throw Error('graph_transfer_invalid_operation');
    return this.database(db => {
      const meta = db.prepare('SELECT store_id FROM graph_meta WHERE singleton=1').get() as { store_id: string } | undefined;
      if (!meta || meta.store_id !== storeId) throw Error('graph_transfer_store_conflict');
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_transfer_receipts'").get()) return null;
      const row = db.prepare('SELECT result FROM graph_transfer_receipts WHERE operation_id=?').get(operationId) as { result: string } | undefined;
      return row ? JSON.parse(row.result) : null;
    }, true);
  }
  /** Internal proof only: responsibilities must match the revalidated worker set; no public route uses this. */
  transferTransaction(input: TransferPreviewRequest, digest: string, receipt: TransferReceiptRequest, responsibilities: { workerId: string; generation: number }[], fault?: 'after-persist', admit?: () => void): { replayed: boolean; result: unknown } {
    if (!Array.isArray(responsibilities) || responsibilities.some(item => !item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'generation,workerId' || typeof item.workerId !== 'string' || !Number.isSafeInteger(item.generation) || item.generation < 1)) throw Error('graph_transfer_invalid_responsibilities');
    if (fault !== undefined && fault !== 'after-persist') throw Error('graph_transfer_invalid_fault');
    if (receipt.storeId !== input.storeId || receipt.storeRevision !== input.storeRevision || receipt.company !== input.company || receipt.goal !== input.goal || receipt.scopeRevision !== input.scopeRevision || receipt.requestJson !== JSON.stringify({ input, digest, responsibilities })) throw Error('graph_transfer_receipt_mismatch');
    return this.write((graph, db) => transferReceiptInTransaction(db, receipt, () => {
      admit?.();
      const preview = previewTransfer(this.transferSnapshotInTransaction(db, graph), input);
      if (preview.digest !== digest) throw Error('graph_transfer_preview_mismatch');
      const selected = new Set(preview.workers.map(worker => worker.binding.sessionId!));
      if (selected.size !== preview.workers.length || responsibilities.length !== selected.size || new Set(responsibilities.map(item => item.workerId)).size !== selected.size || responsibilities.some(item => !selected.has(item.workerId))) throw Error('graph_transfer_responsibility_mismatch');
      for (const item of responsibilities) {
        const scope = `${preview.company}/${preview.goal}`;
        const route = db.prepare('SELECT id, generation, questions, errors, turn_end, tool_failure FROM transfer_report_routes WHERE scope=? AND worker=? AND recipient=?').get(scope, item.workerId, preview.source.id) as { id: string; generation: string; questions: number; errors: number; turn_end: number; tool_failure: number } | undefined;
        if (!route || route.generation !== String(item.generation)) throw Error('graph_transfer_route_mismatch');
        const worker = preview.workers.find(value => value.binding.sessionId === item.workerId)!;
        if (worker.edges.some(edge => { const push = edgePush(edge.push); return Number(push.questions) !== route.questions || Number(push.errors) !== route.errors || Number(push.turnEnd) !== route.turn_end || Number(push.milestones.includes('tool-failure')) !== route.tool_failure; })) throw Error('graph_transfer_policy_mismatch');
        if (db.prepare('SELECT 1 FROM transfer_report_deliveries d LEFT JOIN transfer_report_events e ON e.id=d.event_id WHERE d.route_id=? AND (e.id IS NULL OR e.worker<>?) LIMIT 1').get(route.id, item.workerId)) throw Error('graph_transfer_event_mismatch');
        if (db.prepare('SELECT 1 FROM transfer_report_routes WHERE scope=? AND worker=? AND recipient=?').get(scope, item.workerId, preview.target.id)) throw Error('graph_transfer_route_conflict');
        transferAuthorityInTransaction(db, { storeId: preview.storeId, company: preview.company, goal: preview.goal, scopeRevision: preview.scopeRevision, responsibility: item.workerId, owner: preview.source.id, generation: item.generation }, authority => {
          const next = authority.advance(preview.target.id);
          transferLedgerInTransaction(db, ledger => ledger.cutover(route.id, String(item.generation), preview.source.id, String(next), preview.target.id));
        });
      }
      for (const worker of preview.workers) for (const old of worker.edges) {
        const index = graph.edges.findIndex(edge => edge.id === old.id);
        if (index < 0) throw Error('graph_transfer_edge_conflict');
        const [removed] = graph.edges.splice(index, 1);
        const replacement = this.edge(graph, input.target.id, removed.to, removed.kind);
        Object.assign(replacement, { createdAt: removed.createdAt, push: removed.push, forward: removed.forward, reverse: removed.reverse });
      }
      if (input.selection === 'all') {
        const scope = graph.scopes.find(value => value.company === input.company && value.goal === input.goal)!;
        const data = scope.data!;
        this.scope(graph, db, input.company, input.goal, { ...data, orchestratorConfiguration: { ...data.orchestratorConfiguration, sessionId: input.target.id } }, scope.revision);
      }
      return { digest, selection: input.selection };
    }), undefined, fault === 'after-persist' ? () => { throw Error('graph_transfer_injected_failure'); } : undefined);
  }
  /** Local idle-only composition; callers must supply a synchronous runtime admission check. */
  transferIdleTransaction(input: TransferPreviewRequest, digest: string, receipt: TransferReceiptRequest, admit: (binding: WorkerBinding) => void, enrollment?: TargetObservation): { replayed: boolean; result: unknown } {
    if (input.selection === 'all' || typeof admit !== 'function') throw Error('graph_transfer_selection_required');
    if (receipt.storeId !== input.storeId || receipt.storeRevision !== input.storeRevision || receipt.company !== input.company || receipt.goal !== input.goal || receipt.scopeRevision !== input.scopeRevision || receipt.requestJson !== JSON.stringify({ input, digest, ...(enrollment && { enrollmentFingerprint: enrollment.fingerprint }) })) throw Error('graph_transfer_receipt_mismatch');
    let selected: WorkerBinding | undefined;
    return this.write((graph, db) => transferReceiptInTransaction(db, receipt, () => {
      if (enrollment) {
        verifyTargetObservation(enrollment, enrollment.roots);
        if (enrollment.identity.id !== input.target.id || enrollment.identity.providerId !== input.target.providerId || workspaceIdentity(enrollment.identity.workspace) !== workspaceIdentity(input.target.workspace)) throw Error('graph_transfer_identity_conflict');
      }
      const preview = previewTransfer(this.transferSnapshotInTransaction(db, graph), input, enrollment);
      if (preview.digest !== digest || preview.workers.length !== 1) throw Error('graph_transfer_preview_mismatch');
      selected = preview.workers[0].binding;
      admit(selected);
      const authorityTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_transfer_authority'").get();
      const routeTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='transfer_report_routes'").get();
      if (authorityTable && db.prepare('SELECT 1 FROM graph_transfer_authority WHERE company=? AND goal=? AND responsibility=?').get(input.company, input.goal, selected.sessionId!)
        || routeTable && db.prepare('SELECT 1 FROM transfer_report_routes WHERE scope=? AND worker=?').get(`${input.company}/${input.goal}`, selected.sessionId!)) throw Error('graph_transfer_ledger_conflict');
      if (preview.targetEnrollment) {
        this.nodes(graph, [{ id: preview.target.id, providerId: preview.target.providerId, role: 'orchestrator', title: '', company: preview.company, goal: preview.goal, workspace: preview.target.workspace, createdAt: 0, updatedAt: 0 }]);
        db.prepare('INSERT OR IGNORE INTO graph_transfer_enrollment VALUES (?)').run(preview.target.id);
      }
      for (const old of preview.workers[0].edges) {
        const index = graph.edges.findIndex(edge => edge.id === old.id);
        if (index < 0) throw Error('graph_transfer_edge_conflict');
        const [removed] = graph.edges.splice(index, 1);
        const replacement = this.edge(graph, input.target.id, removed.to, removed.kind);
        Object.assign(replacement, { createdAt: removed.createdAt, push: removed.push, forward: removed.forward, reverse: removed.reverse });
      }
      return { digest, selection: input.selection };
    }), () => { if (selected) { admit(selected); if (enrollment) verifyTargetObservation(enrollment, enrollment.roots); } },
    undefined, error => new TransferRefusal(error));
  }
  private nodes(graph: StoredGraph, values: unknown[]) {
    if (values.length > 1000) throw Error('graph_limit');
    for (const value of values) {
      const node = graphNode(value), existing = graph.nodes.find(n => n.id === node.id);
      if (existing) {
        if (['providerId', 'role', 'company', 'goal'].some(key => existing[key as keyof GraphNode] !== node[key as keyof GraphNode]) || workspaceIdentity(existing.workspace) !== workspaceIdentity(node.workspace)) throw Error('graph_node_conflict');
        // Native titles stay provider-owned; link repeats do not rename metadata.
      } else {
        if (node.role === 'super') throw Error('graph_super_registration_required');
        graph.nodes.push(node);
      }
    }
  }
  putNodes(nodes: unknown[]): void { this.write(graph => this.nodes(graph, nodes)); }
  /**
   * `ordinarySlot`, read inside the write with the candidate's node, sends a candidate that does not hold the company
   * slot to the ordinary slot, or throws to refuse it. Ordinary registration changes the projected role only.
   */
  registerSuper(company: string, id: string, providerId: string, workspace: string, checkIncumbent?: (id: string | undefined) => void,
    ordinarySlot?: (node: GraphNode | undefined) => boolean): void {
    name(company); id = sessionId(id);
    this.write((graph, db, markChanged) => {
      const node = graph.nodes.find(candidate => candidate.id === id);
      const companySlots = this.superRegistrations(db), ordinarySlots = this.ordinaryRegistrations(db);
      const companySlot = companySlots.find(row => row.company === company);
      const ordinary = companySlot?.sessionId !== id && !!ordinarySlot?.(node);
      const registration = ordinary ? ordinarySlots.find(row => row.company === company) : companySlot;
      checkIncumbent?.(registration?.sessionId);
      const registered = registration?.sessionId === id;
      const otherSlot = (ordinary ? companySlots : ordinarySlots).find(row => row.sessionId === id);
      if (!node || (!registered && !!db.prepare('SELECT 1 FROM graph_transfer_enrollment WHERE sessionId=?').get(id)) ||
        (otherSlot && (ordinary || otherSlot.company !== company)) ||
        (node.role !== 'orchestrator' && !registered) ||
        !isCompanyCoordinator(graph, node, company) || this.archivedWorkerIds(db).has(id) ||
        node.providerId !== providerId || workspaceIdentity(node.workspace) !== workspaceIdentity(workspace)) {
        throw Error('graph_super_registration_forbidden');
      }
      if (!ordinary && otherSlot) {
        db.prepare('DELETE FROM graph_super_registration_ordinary WHERE company=? AND sessionId=?').run(company, id);
        markChanged();
      }
      if (registered && (ordinary || node.role === 'super')) return;
      if (!ordinary) {
        const previous = graph.nodes.find(candidate => candidate.id === registration?.sessionId);
        if (previous && previous !== node && previous.role === 'super') previous.role = 'orchestrator';
        node.role = 'super';
        node.updatedAt = Math.max(Date.now(), node.updatedAt + 1);
      }
      db.prepare(`INSERT INTO ${ordinary ? 'graph_super_registration_ordinary' : 'graph_super_registration'} VALUES (?, ?)
        ON CONFLICT(company) DO UPDATE SET sessionId=excluded.sessionId`).run(company, id);
      markChanged();
    });
  }
  /** `pilotGoal` must be given for a caller registered only in the ordinary slot, or that caller launches nothing. */
  private checkTaskLaunch(graph: StoredGraph, db: Database, scope: GraphScope | undefined, company: string, caller: AgentGraphIdentity,
    expected?: number, pilotGoal?: (company: string, goal: string) => boolean): GraphNode {
    const parent = graph.nodes.find(node => node.id === caller.id);
    if (graph.scopes.some(candidate => Object.values(candidate.data?.workers ?? {}).some(binding =>
      binding.role === 'orchestrator' && binding.sessionId === caller.id)) ||
      parent?.role === 'orchestrator' && graph.edges.some(edge => edge.to === parent.id && edge.kind === 'delegates')) {
      throw Error('graph_task_nesting_forbidden');
    }
    const ordinary = !this.superRegistrations(db).some(row => row.sessionId === caller.id);
    const registration = (ordinary ? this.ordinaryRegistrations(db) : this.superRegistrations(db)).find(row => row.sessionId === caller.id);
    if (!registration) throw Error('graph_task_super_required');
    if (registration.company !== company) throw Error('graph_task_company_mismatch');
    if (!parent || !isCompanyCoordinator(graph, parent, company) || this.archivedWorkerIds(db).has(parent.id) ||
      parent.providerId !== caller.providerId || workspaceIdentity(parent.workspace) !== workspaceIdentity(caller.workspace)) {
      throw Error('graph_task_super_required');
    }
    if (!scope?.data) throw Error('graph_scope_missing');
    // Checked in the launch's own transaction, so a goal bound after the command gate is still refused.
    if (ordinary && (!pilotGoal || pilotGoal(company, scope.goal))) throw Error('hub_s3b_only');
    if (Object.values(scope.data.workers).some(binding => binding.role === 'orchestrator') ||
      graph.nodes.some(node => node.company === company && node.goal === scope.goal && node.role === 'orchestrator' &&
        graph.edges.some(edge => edge.to === node.id && edge.kind === 'delegates' &&
          graph.nodes.some(source => source.id === edge.from && source.company === company && ['super', 'orchestrator'].includes(source.role))))) {
      throw Error('graph_task_orchestrator_exists');
    }
    if (Object.keys(scope.data.workers).length || scope.data.orchestratorConfiguration?.sessionId) throw Error('graph_task_scope_in_use');
    if (expected !== undefined && scope.revision !== expected) throw Error('graph_revision_conflict');
    return parent;
  }
  requireTaskLaunch(company: string, goal: string, caller: AgentGraphIdentity, expected?: number,
    pilotGoal?: (company: string, goal: string) => boolean): void {
    this.database(db => {
      db.exec('BEGIN');
      try {
        const graph = this.read(db);
        this.checkTaskLaunch(graph, db, graph.scopes.find(scope => scope.company === company && scope.goal === goal), company, caller, expected, pilotGoal);
      } finally { db.exec('ROLLBACK'); }
    });
  }
  bindTaskOrchestrator(company: string, goal: string, key: string, caller: AgentGraphIdentity, child: GraphNode, binding: WorkerBinding, expected: number,
    pilotGoal?: (company: string, goal: string) => boolean): GraphScope {
    return this.write((graph, db) => {
      const scope = graph.scopes.find(candidate => candidate.company === company && candidate.goal === goal);
      const parent = this.checkTaskLaunch(graph, db, scope, company, caller, expected, pilotGoal);
      if (child.role !== 'orchestrator' || binding.role !== child.role || child.company !== company || child.goal !== goal ||
        binding.sessionId !== null || child.providerId !== binding.providerId ||
        workspaceIdentity(child.workspace) !== workspaceIdentity(binding.workspace) ||
        graph.nodes.some(node => node.id === child.id) || this.archivedWorkerIds(db).has(child.id)) throw Error('graph_assignment_conflict');
      this.nodes(graph, [child]);
      this.edge(graph, parent.id, child.id, 'delegates');
      const data = scope!.data!;
      return this.scope(graph, db, company, goal, { ...data, workers: { ...data.workers, [key]: { ...binding, sessionId: child.id } } }, expected);
    });
  }
  isRegisteredSuper(id: string): boolean {
    id = sessionId(id);
    return this.database(db => !!db.prepare(`SELECT 1 FROM graph_super_registration WHERE sessionId=?
      UNION ALL SELECT 1 FROM graph_super_registration_ordinary WHERE sessionId=?`).get(id, id), true);
  }
  isTransferEnrolled(id: string): boolean {
    id = sessionId(id);
    return this.database(db => !!db.prepare('SELECT 1 FROM graph_transfer_enrollment WHERE sessionId=?').get(id), true);
  }
  isCompanySuperRegistered(company: string, id: string): boolean {
    return this.database(db => !!db.prepare('SELECT 1 FROM graph_super_registration WHERE company=? AND sessionId=?')
      .get(company, sessionId(id)), true);
  }
  superSessionTarget(id: string): GraphNode | undefined {
    id = sessionId(id);
    return this.database(db => {
      db.exec('BEGIN');
      try {
        const matches = this.allSuperRegistrations(db).filter(row => row.sessionId === id);
        if (matches.length !== 1) return;
        const graph = this.read(db), node = graph.nodes.find(candidate => candidate.id === id);
        if (node && !node.userStopped && !this.archivedWorkerIds(db).has(id) &&
          isCompanyCoordinator(graph, node, matches[0].company)) return node;
      } finally { db.exec('ROLLBACK'); }
    }, true);
  }
  superTargets(): Map<string, GraphNode> {
    return this.database(db => {
      db.exec('BEGIN');
      try {
        const graph = this.read(db), archived = this.archivedWorkerIds(db);
        const registrations = this.superRegistrations(db);
        const targets = new Map<string, GraphNode>();
        for (const { company, sessionId } of registrations) {
          const node = graph.nodes.find(candidate => candidate.id === sessionId);
          if (node && !node.userStopped && !archived.has(sessionId) &&
            isCompanyCoordinator(graph, node, company)) targets.set(company, node);
        }
        return targets;
      } finally { db.exec('ROLLBACK'); }
    }, true);
  }
  setUserStopped(id: string, stopped: boolean, committed?: () => void): void {
    id = sessionId(id); if (typeof stopped !== 'boolean') throw Error('invalid_graph_stop');
    this.write(graph => {
      const node = graph.nodes.find(n => n.id === id);
      if (!node) return false;
      if (stopped && this.sealedVersion) node.stopGeneration = (node.stopGeneration ?? 0) + 1;
      if (!!node.userStopped !== stopped) node.userStopped = stopped;
      return true;
    }, undefined, undefined, undefined, undefined, found => {
      if (found || !stopped) committed?.();
    });
  }
  supersedeIdle(id: string): void {
    id = sessionId(id);
    if (!this.sealedVersion) throw Error('detached_owner_unavailable');
    this.write(graph => {
      const node = graph.nodes.find(n => n.id === id);
      if (!node) throw Error('graph_node_missing');
      node.stopGeneration = (node.stopGeneration ?? 0) + 1;
    });
  }
  configurePush(from: string, to: string, kind: EdgeKind, value: unknown, expected: number): void {
    from = sessionId(from); to = sessionId(to); choice(kind, kinds); integer(expected); const push = edgePush(value);
    if (kind === 'peer') throw Error('graph_peer_subscription');
    this.write(graph => {
      if (graph.storeRevision !== expected) throw Error('graph_revision_conflict');
      const edge = graph.edges.find(e => e.from === from && e.to === to && e.kind === kind);
      if (!edge) throw Error('graph_edge_missing'); edge.push = push;
    });
  }
  recordReverse(ids: string[], summary: string, questionId?: string): void {
    if (summary.length > 200 || ids.length > 4000 || questionId && questionId.length > 160) throw Error('graph_exchange_limit');
    this.write(graph => { for (const edge of graph.edges) if (ids.includes(edge.id)) edge.reverse = {
      summary, time: Date.now(), awaitingReply: !!questionId, ...(questionId ? { questionId } : {}) }; });
  }
  resolveReverse(child: string, questionId: string): void {
    child = canonicalSessionId(child);
    this.write(graph => { for (const edge of graph.edges) if (edge.to === child && edge.reverse?.questionId === questionId) edge.reverse = { ...edge.reverse, awaitingReply: false }; });
  }
  private edge(graph: StoredGraph, from: string, to: string, kind: EdgeKind): GraphEdge {
    from = sessionId(from); to = sessionId(to); choice(kind, kinds); if (from === to) throw Error('graph_self_edge');
    if (!graph.nodes.some(n => n.id === from) || !graph.nodes.some(n => n.id === to)) throw Error('graph_node_missing');
    if (kind === 'peer' && from > to) [from, to] = [to, from]; const id = JSON.stringify([kind, from, to]);
    const existing = graph.edges.find(e => e.id === id); if (existing) return existing;
    if (kind !== 'peer') {
      const pending = [to], seen = new Set<string>();
      while (pending.length) { const next = pending.pop()!; if (next === from) throw Error('graph_cycle'); if (seen.has(next)) continue; seen.add(next);
        for (const edge of graph.edges) if (edge.kind !== 'peer' && edge.from === next) pending.push(edge.to);
      }
    }
    const edge: GraphEdge = { id, from, to, kind, ...(ownsDetachedStore(this.file) && { grantId: randomUUID() }), createdAt: Date.now(), forward: null, reverse: null }; graph.edges.push(edge); return edge;
  }
  link(from: string, to: string, kind: EdgeKind, nodes: unknown[] = [], role?: string): GraphEdge {
    return this.write(graph => { this.nodes(graph, nodes); if (role !== undefined && graph.nodes.find(n => n.id === to)?.role !== graphRole(role)) throw Error('graph_role_conflict'); return this.edge(graph, from, to, kind); });
  }
  unlink(from: string, to: string, kind: EdgeKind): void {
    from = sessionId(from); to = sessionId(to); choice(kind, kinds); if (kind === 'peer' && from > to) [from, to] = [to, from];
    this.write(graph => { graph.edges = graph.edges.filter(e => !(e.from === from && e.to === to && e.kind === kind)); });
  }
  removeNode(id: string): void {
    id = sessionId(id); this.write((graph, db) => {
      if (graph.scopes.some(s => s.data && (Object.values(s.data.workers).some(w => w.sessionId === id) || s.data.orchestratorConfiguration?.sessionId === id))) throw Error('graph_node_referenced');
      db.prepare('DELETE FROM graph_super_registration WHERE sessionId=?').run(id);
      db.prepare('DELETE FROM graph_super_registration_ordinary WHERE sessionId=?').run(id);
      graph.nodes = graph.nodes.filter(n => n.id !== id); graph.edges = graph.edges.filter(e => e.from !== id && e.to !== id);
    });
  }
  readScope(company: string, goal: string): GraphScope | undefined { name(company); name(goal); return this.snapshot().scopes.find(s => s.company === company && s.goal === goal); }
  private archivedRow(db: Database, company: string, goal: string) {
    return db.prepare('SELECT payload FROM graph_scope_archive WHERE company = ? AND goal = ?').get(company, goal) as { payload: string } | undefined;
  }
  listArchivedScopes(company?: string): ArchivedScopeKey[] {
    return this.database(db => (company === undefined
      ? db.prepare('SELECT company, goal, archivedAt, archivedBy FROM graph_scope_archive ORDER BY company, goal').all()
      : db.prepare('SELECT company, goal, archivedAt, archivedBy FROM graph_scope_archive WHERE company = ? ORDER BY goal').all(name(company)))
      .map(row => ({ ...row as ArchivedScopeKey })), true);
  }
  filterLegacyGoals(company: string, goals: string[]): string[] {
    return this.database(db => (db.prepare(`
      SELECT candidate.value AS goal FROM json_each(?) AS candidate
      WHERE NOT EXISTS (
        SELECT 1 FROM graph_scope_archive WHERE company = ? AND goal = candidate.value
      )
    `).all(JSON.stringify(goals), company) as { goal: string }[]).map(row => row.goal), true);
  }
  private archivedWorkerIds(db: Database, target?: GraphScope): ReadonlySet<string> {
    const rows = db.prepare(`
      SELECT DISTINCT json_extract(value, '$.sessionId') AS id
      FROM graph_scope_archive, json_each(payload, '$.data.workers')
      WHERE json_type(value, '$.sessionId') = 'text'
        AND (? IS NULL OR company <> ? OR goal <> ?)
    `).all(target?.company ?? null, target?.company ?? null, target?.goal ?? null) as { id: string }[];
    return new Set(rows.map(row => canonicalSessionId(row.id)));
  }
  identitySnapshot<T>(resolve: (graph: StoredGraph, archived: ReadonlySet<string>, companySuperSessions: ReadonlyMap<string, string>) => T, projectSuper = false): T {
    return this.database(db => {
      db.exec('BEGIN');
      try {
        const registrations = this.superRegistrations(db);
        const graph = this.projectRegistration(db, this.read(db), projectSuper ? 'super' : 'orchestrator', registrations);
        const companies = new Map(registrations.filter(row => graph.nodes.some(node =>
          node.id === row.sessionId && isCompanyCoordinator(graph, node, row.company))).map(row => [row.company, row.sessionId]));
        return resolve(graph, this.archivedWorkerIds(db), companies);
      }
      finally { db.exec('ROLLBACK'); }
    }, true);
  }
  /**
   * Every local record that can associate one session with a company, read in one
   * transaction for the Hub interlock: graph nodes, live scopes (orchestrator under either
   * owner field, and workers), archived scopes the same way, super registrations, and
   * provider ownership rows. Ownership without a company is reported, never ignored.
   */
  sessionMembership(session: string): { companies: string[]; archived: boolean; providerOwned: boolean; multipleScopes: boolean;
    goals: { company: string; goal: string; archived: boolean }[]; ordinaryRegistrationOnly?: true } {
    const target = canonicalSessionId(session);
    const same = (value: unknown) => typeof value === 'string' && canonicalSessionId(value) === target;
    type Members = { orchestratorConfiguration?: { sessionId?: unknown }; coordinatorConfiguration?: { sessionId?: unknown };
      workers?: Record<string, { sessionId?: unknown }> };
    const owns = (data: unknown) => {
      const members = (data ?? {}) as Members;
      return same(members.orchestratorConfiguration?.sessionId) || same(members.coordinatorConfiguration?.sessionId)
        || Object.values(members.workers ?? {}).some(worker => same(worker.sessionId));
    };
    return this.database(db => {
      db.exec('BEGIN');
      try {
        const graph = this.read(db);
        const companies = new Set(graph.nodes.filter(node => same(node.id)).map(node => node.company));
        const scopes = graph.scopes.filter(scope => owns(scope.data));
        for (const scope of scopes) companies.add(scope.company);
        for (const row of this.superRegistrations(db)) if (same(row.sessionId)) companies.add(row.company);
        const hasIndependentCompany = companies.size > 0;
        for (const row of this.ordinaryRegistrations(db)) if (same(row.sessionId)) companies.add(row.company);
        const ordinaryRegistrationOnly = !hasIndependentCompany && companies.size > 0;
        const archivedScopes = decode<ArchivedScopePayload>(db.prepare('SELECT payload FROM graph_scope_archive').all())
          .filter(scope => owns(scope.data));
        const archived = archivedScopes.length > 0;
        // Goal-exact membership: every node goal, live scope and archived scope that names the session.
        // An archived scope leaves its nodes behind, so a node goal is archived when an archive row holds that goal.
        const archivedGoals = new Set((db.prepare('SELECT company, goal FROM graph_scope_archive').all() as { company: string; goal: string }[])
          .map(row => JSON.stringify([row.company, row.goal])));
        const goals = [...graph.nodes.filter(node => same(node.id)).map(node => ({ company: node.company, goal: node.goal,
            archived: archivedGoals.has(JSON.stringify([node.company, node.goal])) })),
          ...scopes.map(scope => ({ company: scope.company, goal: scope.goal, archived: false })),
          ...archivedScopes.map(scope => ({ company: scope.company, goal: scope.goal, archived: true }))];
        const ownership = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='super_session_ownership'").get();
        const providerOwned = !!ownership && !!db.prepare('SELECT 1 FROM super_session_ownership WHERE sessionId=?').get(target);
        return { companies: [...companies].sort(), archived, providerOwned, multipleScopes: scopes.length > 1, goals,
          ...(ordinaryRegistrationOnly && { ordinaryRegistrationOnly: true }) };
      } finally { db.exec('ROLLBACK'); }
    }, true);
  }
  transferSnapshot(): import('./agentTransferPreview').TransferSnapshot {
    return this.database(db => {
      db.exec('BEGIN');
      try {
        return this.transferSnapshotInTransaction(db, this.read(db));
      } finally { db.exec('ROLLBACK'); }
    }, true);
  }
  private transferSnapshotInTransaction(db: Database, graph: StoredGraph): TransferSnapshot {
        const archivedIds = new Set<string>();
        for (const archived of decode<ArchivedScopePayload>(db.prepare('SELECT payload FROM graph_scope_archive').all())) {
          const owner = archived.data?.orchestratorConfiguration?.sessionId ?? (archived.data as (ScopeDocument & { coordinatorConfiguration?: Record<string, unknown> }) | null)?.coordinatorConfiguration?.sessionId;
          if (typeof owner === 'string') archivedIds.add(canonicalSessionId(owner));
          for (const binding of Object.values(archived.data?.workers ?? {})) if (binding.sessionId) archivedIds.add(canonicalSessionId(binding.sessionId));
        }
        const registrations = this.allSuperRegistrations(db).map(row => ({ ...row, sessionId: canonicalSessionId(row.sessionId) }));
        return { graph, archivedIds: [...archivedIds].sort(), registrations };
  }
  private moveScope<T>(move: (db: Database, graph: StoredGraph) => T): T {
    const result = this.database(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        this.experimentalGate(db, true);
        const value = move(db, this.read(db));
        db.exec('UPDATE graph_meta SET revision = revision + 1'); this.experimentalGate(db, false); db.exec('COMMIT');
        return value;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
    this.publishChange();
    return result;
  }
  archiveScope(company: string, goal: string, admitted: (scope: GraphScope, graph: StoredGraph, archived: () => ReadonlySet<string>) => string | null): ArchivedScopeKey {
    name(company); name(goal);
    return this.moveScope((db, graph) => {
      const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
      if (!scope) throw Error('graph_scope_missing');
      const archivedBy = admitted(scope, this.projectRegistration(db, graph, 'orchestrator'), () => this.archivedWorkerIds(db));
      const coordinator = scope.data?.orchestratorConfiguration?.sessionId;
      const beforeFirstWorker = Object.values(scope.data?.workers ?? {}).every(worker => worker.sessionId === null);
      const coordinatorUnbound = typeof coordinator === 'string' && beforeFirstWorker &&
        !graph.nodes.some(node => node.id === canonicalSessionId(coordinator));
      const saved: ArchivedScopePayload = { ...scope, ...(coordinatorUnbound && { coordinatorUnbound: true }) };
      const archivedAt = Date.now(), payload = JSON.stringify(saved);
      const usage = db.prepare('SELECT count(*) AS rows, coalesce(sum(length(CAST(payload AS BLOB))), 0) AS bytes FROM graph_scope_archive').get() as { rows: number; bytes: number };
      if (usage.rows >= ARCHIVE_ROW_LIMIT || usage.bytes + Buffer.byteLength(payload) > ARCHIVE_BYTE_LIMIT) throw Error('graph_scope_archive_limit');
      db.prepare('INSERT INTO graph_scope_archive VALUES (?, ?, ?, ?, ?)').run(company, goal, payload, archivedAt, archivedBy);
      db.prepare('DELETE FROM graph_scopes WHERE company = ? AND goal = ?').run(company, goal);
      return { company, goal, archivedAt, archivedBy };
    });
  }
  unarchiveScope(company: string, goal: string, admit?: (scope: GraphScope, graph: StoredGraph, archived: ReadonlySet<string>) => void): GraphScope {
    name(company); name(goal);
    return this.moveScope((db, graph) => {
      if (graph.scopes.some(s => s.company === company && s.goal === goal)) throw Error('graph_scope_live_conflict');
      const row = this.archivedRow(db, company, goal);
      if (!row) throw Error('graph_scope_archive_missing');
      const { coordinatorUnbound, ...scope } = JSON.parse(row.payload) as ArchivedScopePayload;
      canonicalGraph({ storeId: graph.storeId, storeRevision: graph.storeRevision, nodes: [], edges: [], scopes: [scope] });
      admit?.(scope, this.projectRegistration(db, graph, 'orchestrator'), this.archivedWorkerIds(db, scope));
      const coordinator = scope.data?.orchestratorConfiguration?.sessionId;
      const nodes = new Set(graph.nodes.map(node => node.id));
      if ((coordinatorUnbound !== true && typeof coordinator === 'string' && !nodes.has(canonicalSessionId(coordinator))) ||
        Object.values(scope.data?.workers ?? {}).some(worker => worker.sessionId && !nodes.has(canonicalSessionId(worker.sessionId)))) {
        throw Error('graph_scope_restore_missing_node');
      }
      scope.revision++;
      graph.scopes.push(scope);
      checkGraphLimits(graph);
      db.prepare('INSERT INTO graph_scopes VALUES (?, ?, ?)').run(company, goal, JSON.stringify(scope));
      db.prepare('DELETE FROM graph_scope_archive WHERE company = ? AND goal = ?').run(company, goal);
      return scope;
    });
  }
  enableReviewSlots(company: string, goal: string, expected: number, admit: ScopeAdmission): GraphScope {
    return this.write((graph, db) => {
      const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
      if (!this.sealedVersion || !ownsDetachedStore(this.file)) throw Error('graph_worker_slots_unavailable');
      if (!scope?.data) throw Error('graph_scope_missing');
      admit(scope, graph, this.archivedWorkerIds(db));
      if (scope.data.reviewSlots === 2) return scope;
      const workers = Object.values(scope.data.workers);
      if (workers.some(worker => !worker.sessionId) || workers.filter(worker => worker.role === 'review').length > 1 ||
          workers.filter(worker => worker.role === 'work').length > 1) throw Error('graph_worker_conflict');
      // A cold older daemon must refuse this store rather than rewrite expanded scopes.
      db.exec('UPDATE graph_meta SET schema_version=3 WHERE schema_version < 3');
      return this.scope(graph, db, company, goal, { ...scope.data, reviewSlots: 2 }, expected);
    });
  }
  prepareWorkerSlot(company: string, goal: string, key: string, binding: WorkerBinding, admit: ScopeAdmission): GraphScope {
    return this.write((graph, db) => {
      const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
      if (!ownsDetachedStore(this.file) || !scope?.data || scope.data.reviewSlots !== 2 || !binding.slotClaimId || binding.sessionId ||
          (binding.role !== 'work' && binding.role !== 'review')) throw Error('graph_assignment_required');
      admit(scope, graph, this.archivedWorkerIds(db));
      const workers = Object.values(scope.data.workers);
      if (Object.prototype.hasOwnProperty.call(scope.data.workers, key) || workers.some(w => w.slotClaimId === binding.slotClaimId) ||
          workers.filter(w => w.role === binding.role).length >= (binding.role === 'review' ? 2 : 1)) throw Error('graph_worker_conflict');
      return this.scope(graph, db, company, goal, { ...scope.data, workers: { ...scope.data.workers, [key]: binding } }, scope.revision);
    });
  }
  releaseUnusedWorkerSlot(company: string, goal: string, key: string, claim: WorkerBinding, check?: (graph: StoredGraph) => void): void {
    this.write((graph, db) => {
      const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
      if (!ownsDetachedStore(this.file) || scope?.data?.reviewSlots !== 2 || !claim.slotClaimId ||
          JSON.stringify(scope.data.workers[key]) !== JSON.stringify(claim)) return;
      check?.(graph);
      const workers = { ...scope.data.workers };
      delete workers[key];
      this.scope(graph, db, company, goal, { ...scope.data, workers }, scope.revision);
    });
  }
  recordCorrection(company: string, goal: string, deliverable: string, correctionId: string, admit: ScopeAdmission) {
    return this.write((graph, db) => {
      const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
      if (!ownsDetachedStore(this.file) || scope?.data?.reviewSlots !== 2) throw Error('graph_worker_slots_unavailable');
      admit(scope, graph, this.archivedWorkerIds(db));
      deliverable = name(deliverable);
      correctionId = name(correctionId);
      const current = scope.data.reviewCycles.find(cycle => cycle.deliverable === deliverable);
      const maximum = DEFAULT_REVIEW_CYCLES + (current?.extraCycles ?? 0);
      if (current?.correctionIds?.includes(correctionId)) return { scope, count: current.count, maximum };
      const count = (current?.count ?? 0) + 1;
      if (count > maximum) throw Error('graph_review_cycle_limit');
      const reviewCycles = scope.data.reviewCycles.filter(cycle => cycle !== current);
      reviewCycles.push({ ...current, deliverable, count, correctionIds: [...(current?.correctionIds ?? []), correctionId] });
      return { scope: this.scope(graph, db, company, goal, { ...scope.data, reviewCycles }, scope.revision), count, maximum };
    });
  }
  prepareReviewExtension(request: ReturnType<typeof reviewExtensionRequest>, owner: Pick<ReviewExtensionGrant, 'actor' | 'enrollment'>) {
    return this.database(db => {
      db.exec('BEGIN');
      return previewReviewExtension(db, this.read(db), this.file, request, owner);
    }, true);
  }
  confirmReviewExtension(preview: ReviewExtensionPreview, admit: () => void) {
    return this.write((graph, db) => {
      admit();
      return persistReviewExtension(db, graph, this.file, preview, scope => {
        this.scope(graph, db, scope.company, scope.goal, scope.data, scope.revision);
      });
    }, admit, undefined, undefined, () => {
      // Publication follows COMMIT. A listener failure cannot invalidate the durable receipt.
      console.warn('[argus] Review extension committed but a graph listener failed');
    });
  }
  bindWorker(company: string, goal: string, key: string, parent: GraphNode, child: GraphNode, expected: number,
    claim?: { binding: WorkerBinding; admit: ScopeAdmission }): GraphScope {
    return this.write((graph, db) => {
      const scope = graph.scopes.find(s => s.company === company && s.goal === goal);
      if (scope?.data && Object.values(scope.data.workers).some(binding => binding.role === 'orchestrator') &&
        !ownsTaskScope(scope, graph, parent)) throw Error('graph_task_goal_owner_required');
      const binding = scope?.data && Object.prototype.hasOwnProperty.call(scope.data.workers, key) ? scope.data.workers[key] : undefined;
      if (!binding || binding.sessionId || graph.nodes.some(n => n.id === canonicalSessionId(child.id))) throw Error('graph_assignment_conflict');
      if (binding.providerId !== child.providerId || binding.role !== child.role || workspaceIdentity(binding.workspace) !== workspaceIdentity(child.workspace)) throw Error('graph_assignment_conflict');
      if (claim) {
        if (!ownsDetachedStore(this.file) || !scope?.data || scope.data.reviewSlots !== 2 || !binding.slotClaimId ||
            JSON.stringify(binding) !== JSON.stringify(claim.binding)) throw Error('graph_assignment_conflict');
        claim.admit(scope, graph, this.archivedWorkerIds(db));
      } else if (scope?.data?.reviewSlots === 2) throw Error('graph_assignment_required');
      // Validate the parent's identity without passing server-owned stop state as node input.
      const { userStopped: _userStopped, stopGeneration: _stopGeneration, ...parentIdentity } = parent;
      this.nodes(graph, [parentIdentity, child]);
      this.edge(graph, parent.id, child.id, child.role === 'review' ? 'reviews' : 'delegates');
      const data = { ...scope!.data!, workers: { ...scope!.data!.workers, [key]: { ...binding, sessionId: child.id } } };
      return this.scope(graph, db, company, goal, data, claim ? scope!.revision : expected);
    });
  }
  recordForward(parent: string, child: string, summary: string): void {
    parent = canonicalSessionId(parent); child = canonicalSessionId(child);
    this.write(graph => { for (const edge of graph.edges) if (edge.from === parent && edge.to === child && edge.kind !== 'peer') edge.forward = { summary: bounded(summary, 200), time: Date.now(), awaitingReply: true }; });
  }
  resolveForward(child: string): void {
    child = canonicalSessionId(child);
    this.write(graph => { for (const edge of graph.edges) if (edge.to === child && edge.forward?.awaitingReply) edge.forward = { ...edge.forward, awaitingReply: false }; });
  }
  private scope(graph: StoredGraph, db: Database, company: string, goal: string, value: unknown, expected: number, receipt?: string): GraphScope {
    name(company); name(goal); integer(expected); const previous = graph.scopes.find(s => s.company === company && s.goal === goal);
    if (this.archivedRow(db, company, goal)) throw Error('graph_scope_archived_use_unarchive');
    if ((previous?.revision ?? 0) !== expected) throw Error('graph_revision_conflict'); const data = value === null ? null : scopeDocument(value);
    if (previous?.data && data) {
      if (data.goal.profileRevision !== previous.data.goal.profileRevision + Number(data.goal.profile !== previous.data.goal.profile)) throw Error('graph_profile_revision_conflict');
      for (const [key, worker] of Object.entries(data.workers)) {
        const old = previous.data.workers[key]; if (old && (old.role !== worker.role || old.providerId !== worker.providerId || workspaceIdentity(old.workspace) !== workspaceIdentity(worker.workspace) || old.sessionId && old.sessionId !== worker.sessionId)) throw Error('graph_worker_conflict');
      }
    }
    if (data) for (const worker of Object.values(data.workers)) if (worker.sessionId) {
      const node = graph.nodes.find(n => n.id === worker.sessionId);
      if (!node || node.providerId !== worker.providerId || workspaceIdentity(node.workspace) !== workspaceIdentity(worker.workspace)) throw Error('graph_worker_reference');
    }
    const scope: GraphScope = { company, goal, owned: true, revision: expected + 1, receipt: receipt ?? previous?.receipt ?? null, data };
    graph.scopes = graph.scopes.filter(s => s !== previous); graph.scopes.push(scope); return scope;
  }
  updateScope(company: string, goal: string, value: unknown, expectedRevision: number, admit?: (graph: StoredGraph, archived: () => ReadonlySet<string>) => boolean | void,
    slotsVersion?: unknown): GraphScope {
    return this.write((graph, db) => {
      const previous = graph.scopes.find(scope => scope.company === company && scope.goal === goal)?.data;
      const data = value === null ? null : scopeDocument(value);
      if (previous?.reviewSlots === 2) {
        if (slotsVersion !== 1 || data?.reviewSlots !== 2 ||
            JSON.stringify(previous.reviewCycles) !== JSON.stringify(data.reviewCycles) ||
            Object.keys(data.workers).length !== Object.keys(previous.workers).length ||
            Object.entries(previous.workers).some(([key, binding]) => {
              if (!Object.prototype.hasOwnProperty.call(data.workers, key)) return true;
              const next = data.workers[key];
              return !binding.sessionId ? JSON.stringify(next) !== JSON.stringify(binding) :
                next.sessionId !== binding.sessionId || next.slotClaimId !== binding.slotClaimId || next.focus !== binding.focus ||
                JSON.stringify(next.slotLaunch) !== JSON.stringify(binding.slotLaunch);
            })) throw Error('graph_worker_slots_incompatible');
      } else if (data?.reviewSlots !== undefined) throw Error('graph_worker_slots_incompatible');
      if (admit?.(graph, () => this.archivedWorkerIds(db))) {
        const current = graph.scopes.find(scope => scope.company === company && scope.goal === goal);
        if (!current || current.revision !== integer(expectedRevision)) throw Error('graph_revision_conflict');
        return current;
      }
      return this.scope(graph, db, company, goal, value, expectedRevision);
    });
  }
  importSnapshot(input: { company: string; goal: string; data: ScopeDocument; nodes: GraphNode[]; receipt: string }, check: () => void) {
    if (!/^[a-f0-9]{64}$/.test(input.receipt)) throw Error('invalid_graph_receipt');
    if (input.data.reviewSlots !== undefined || input.data.reviewCycles.some(cycle => cycle.extraCycles !== undefined)) throw Error('graph_worker_slots_incompatible');
    return this.write((graph, db) => {
      if (this.archivedRow(db, input.company, input.goal)) throw Error('graph_scope_archived_use_unarchive');
      const existing = graph.scopes.find(s => s.company === input.company && s.goal === input.goal);
      if (existing) { if (existing.receipt === input.receipt) return { alreadyImported: true }; throw Error('graph_scope_owned'); }
      this.nodes(graph, input.nodes);
      this.scope(graph, db, input.company, input.goal, input.data, 0, input.receipt);
      check(); return { alreadyImported: false };
    });
  }
}
