import type { Database, GraphScope, StoredGraph } from './agentGraph';
import { bounded, DEFAULT_REVIEW_CYCLES, fields, integer, MAX_EXTRA_REVIEW_CYCLES, name, record } from './agentGraphValidation';
import { ownsDetachedStore } from './detachedOwner';

export const REVIEW_EXTENSION_SCHEMA = 4;

export function reviewExtensionRequest(value: unknown) {
  const v = record(value);
  fields(v, ['storeId', 'company', 'goal', 'deliverable', 'operationId', 'increment', 'reason', 'scopeRevision']);
  const increment = integer(v.increment, MAX_EXTRA_REVIEW_CYCLES);
  if (!increment) throw Error('graph_review_extension_increment');
  return {
    storeId: name(v.storeId), company: name(v.company), goal: name(v.goal), deliverable: name(v.deliverable),
    operationId: name(v.operationId), increment, reason: bounded(v.reason, 200).trim(),
    scopeRevision: integer(v.scopeRevision),
  };
}

type Request = ReturnType<typeof reviewExtensionRequest>;
export interface ReviewExtensionGrant extends Omit<Request, 'scopeRevision'> { actor: string; enrollment: string }
export interface ReviewExtensionPreview {
  grant: ReviewExtensionGrant;
  scopeRevision: number;
  count: number;
  maximum: number;
  newMaximum: number;
  replay: boolean;
}
interface Receipt { grant: ReviewExtensionGrant; approvedAt: number; countAtApproval: number; maximum: number }

function receipt(db: Database, operationId: string): Receipt | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_review_extensions'").get()) return;
  const row = db.prepare('SELECT payload FROM graph_review_extensions WHERE operation_id=?').get(operationId) as { payload: string } | undefined;
  if (row) return JSON.parse(row.payload) as Receipt;
}

function extensionState(db: Database, graph: StoredGraph, file: string, grant: ReviewExtensionGrant) {
  if (!ownsDetachedStore(file) || graph.storeId !== grant.storeId) throw Error('graph_review_extension_unavailable');
  const prior = receipt(db, grant.operationId);
  if (prior && JSON.stringify(prior.grant) !== JSON.stringify(grant)) throw Error('graph_review_extension_conflict');
  const scope = graph.scopes.find(scope => scope.company === grant.company && scope.goal === grant.goal);
  const cycle = scope?.data?.reviewCycles.find(cycle => cycle.deliverable === grant.deliverable);
  if (scope?.data?.reviewSlots !== 2 || !cycle?.count) throw Error('graph_review_extension_target');
  const maximum = DEFAULT_REVIEW_CYCLES + (cycle.extraCycles ?? 0);
  return { scope, cycle, maximum, prior };
}

export function previewReviewExtension(db: Database, graph: StoredGraph, file: string, request: Request, owner: Pick<ReviewExtensionGrant, 'actor' | 'enrollment'>): ReviewExtensionPreview {
  const { scopeRevision, ...action } = request;
  const grant = { ...action, ...owner };
  const { scope, cycle, maximum, prior } = extensionState(db, graph, file, grant);
  if (scope.revision !== scopeRevision) throw Error('graph_revision_conflict');
  const newMaximum = prior ? maximum : maximum + grant.increment;
  if (newMaximum > DEFAULT_REVIEW_CYCLES + MAX_EXTRA_REVIEW_CYCLES) throw Error('graph_review_extension_limit');
  return { grant, scopeRevision, count: cycle.count, maximum, newMaximum, replay: !!prior };
}

export function persistReviewExtension(
  db: Database, graph: StoredGraph, file: string, preview: ReviewExtensionPreview,
  save: (scope: GraphScope) => void,
) {
  const { grant } = preview;
  const { scope, cycle, maximum, prior } = extensionState(db, graph, file, grant);
  if (prior) return { ...prior, replayed: true };
  if (preview.replay || scope.revision !== preview.scopeRevision || cycle.count !== preview.count ||
      maximum !== preview.maximum || maximum + grant.increment !== preview.newMaximum) throw Error('graph_revision_conflict');
  const result = { grant, approvedAt: Date.now(), countAtApproval: cycle.count, maximum: preview.newMaximum };
  db.exec(`CREATE TABLE IF NOT EXISTS graph_review_extensions (operation_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    UPDATE graph_meta SET schema_version=${REVIEW_EXTENSION_SCHEMA};`);
  db.prepare('INSERT INTO graph_review_extensions VALUES (?,?)').run(grant.operationId, JSON.stringify(result));
  cycle.extraCycles = result.maximum - DEFAULT_REVIEW_CYCLES;
  save(scope);
  return { ...result, replayed: false };
}
