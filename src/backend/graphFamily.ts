import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { Database } from './agentGraph';
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string, options: { readOnly: boolean }) => Database };

function read<T>(file: string, inspect: (db: Database) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return inspect(db); }
  finally { db.close(); }
}

function hasTable(db: Database, table: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

function count(db: Database, table: string, filter = '1') {
  return hasTable(db, table) ? Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${filter}`).get() as { n: number }).n) : 0;
}

export function graphFamilyOutstanding(graph: string, interlock: string, shadow: string) {
  const from = <T>(file: string, inspect: (db: Database) => T) => existsSync(file) ? read(file, inspect) : undefined;
  const graphRows = from(graph, db => ({
    notices: count(db, 'super_pending'),
    attempts: count(db, 'turn_attempts', "state<>'terminal'"),
  }));
  if (!graphRows) throw Error('graph_family_missing');
  const detached = from(graph + '.detached.sqlite', db => ({
    // A queue row that was cancelled or expired never wrote: idleBeforeWrite moves its receipt out of 'prepared' in the
    // same transaction as the row, so that receipt is not an open send, whichever path cancelled the row.
    sends: count(db, 'detached_send_v1', hasTable(db, 'detached_idle')
      ? "status NOT IN ('terminal','refused') AND NOT (status='prepared' AND operation IN (SELECT operation FROM detached_idle WHERE state IN ('cancelled','expired')))"
      : "status NOT IN ('terminal','refused')"),
    queued: count(db, 'detached_idle', "state='queued'"),
    relays: count(db, 'detached_relay', "disposition='pending'"),
  }));
  const hub = from(interlock, db => ({
    journal: count(db, 'hub_dispatch_journal', "state NOT IN ('acknowledged','abandoned') OR units<>0"),
    copies: count(db, 'hub_existing_disposition', "json_extract(disposition,'$.state')<>'abandoned' AND NOT EXISTS (SELECT 1 FROM hub_legacy_fence f WHERE f.op_key=hub_existing_disposition.op_key AND f.confirmed=1)"),
    authority: count(db, 'hub_company_authority', "mode<>'legacy'"),
    transitions: count(db, 'hub_identity', "state IN ('pending','unknown','managed')"),
  }));
  const observations = from(shadow, db => count(db, 'shadow_ops', "ended=0 AND argus_outcome<>'refused'")) ?? 0;
  return { ...graphRows, ...detached, ...hub, observations };
}

const familyMember = /^(agent-graph\.sqlite|hub-interlock\.sqlite|hub-shadow\.sqlite)($|[-.])/;

// Read SQLite only on a private copy so inspection cannot checkpoint or regenerate sidecars in the stopped family.
export function inspectGraphFamily(directory: string) {
  const copy = mkdtempSync(join(tmpdir(), 'argus-stopped-graph-'));
  try {
    const files = Object.fromEntries(readdirSync(directory).filter(name => familyMember.test(name)).sort().map(name => {
      const file = join(directory, name);
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) throw Error('invalid_graph_family_member');
      const bytes = readFileSync(file);
      copyFileSync(file, join(copy, name));
      return [name, { identity: `${stat.dev}:${stat.ino}`, sha256: createHash('sha256').update(bytes).digest('hex') }];
    }));
    const graph = join(copy, 'agent-graph.sqlite');
    const evidence = read(graph, db => {
      if ((db.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check !== 'ok') throw Error('graph_family_integrity');
      const meta = db.prepare('SELECT store_id AS storeId, schema_version AS version, revision FROM graph_meta WHERE singleton=1')
        .get() as { storeId: string; version: number; revision: number } | undefined;
      const sealed = hasTable(db, 'detached_owner');
      if (!meta || sealed && (Number(meta.version) < 2 || !hasTable(db, 'graph_runtime_mode')
        || !files['agent-graph.sqlite.owner-anchor'] || !files['agent-graph.sqlite.detached.sqlite'])) throw Error('graph_family_partial_seal');
      const completed = count(db, 'graph_scopes', "json_extract(payload,'$.data.goal.status')='done'");
      return { ...meta, sealed, completed, rows: Object.fromEntries([
        'graph_scopes', 'graph_scope_archive', 'graph_nodes', 'graph_edges', 'graph_super_registration',
        'graph_super_registration_ordinary', 'super_receipts',
      ].map(table => [table, count(db, table)])) };
    });
    return { files, evidence, outstanding: graphFamilyOutstanding(graph, join(copy, 'hub-interlock.sqlite'), join(copy, 'hub-shadow.sqlite')) };
  } finally { rmSync(copy, { recursive: true, force: true }); }
}

if (require.main === module) {
  try {
    const [input, ...rest] = process.argv.slice(2);
    if (!input || rest.length) throw Error(`Usage: node ${basename(__filename)} <stopped-family-directory>`);
    const result = inspectGraphFamily(resolve(input));
    console.log(JSON.stringify(result));
    if (Object.values(result.outstanding).some(Boolean)) process.exitCode = 1;
  } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
