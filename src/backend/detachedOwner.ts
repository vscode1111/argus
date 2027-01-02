import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { detachedLockFile, validProtectedGraphLease, type GraphRuntimeLease } from './graphRuntimeLease';
import { DetachedReceipts, provisionDetachedReceipts } from './detachedReceipt';

interface DetachedOwner { file: string; valid(): boolean; receipts?: DetachedReceipts }
let owner: DetachedOwner | undefined;

export function ownsDetachedStore(file: string): boolean {
  try { return owner?.file === file && owner.valid(); } catch { return false; }
}

/** The detached part of /health. `ordinaryQueued` (SP-S7.3): queued rows only this build may dispatch; a stop for a rollback waits until it is 0. */
export function detachedHealthOf(receipts: DetachedReceipts | undefined, reason: string): { state: string; reason?: string; ordinaryQueued?: number | 'unknown' } {
  if (!receipts) return { state: 'unavailable', reason, ordinaryQueued: 'unknown' };
  try { return { state: 'ready', ordinaryQueued: receipts.ordinaryQueued() }; } catch { return { state: 'ready', ordinaryQueued: 'unknown' }; }
}

export function detachedReceipts(file: string): DetachedReceipts | undefined {
  if (owner?.file === file && owner.receipts?.available()) return owner.receipts;
}

function physical(file: string, links = 1n): string {
  const stat = fs.statSync(file, { bigint: true });
  if (!stat.isFile() || !stat.dev || !stat.ino || stat.nlink !== links) throw Error('detached_store_identity_unavailable');
  return JSON.stringify([fs.realpathSync.native(file), String(stat.dev), String(stat.ino)]);
}

// Provision the graph seal and its protection marker in the same transaction.
// A missing ledger pin on a previously sealed v2 graph leaves streaming available.
export function bindDetachedOwner(lease: GraphRuntimeLease): { release: () => void; graphNotEmpty: boolean } {
  if (owner) throw Error('detached_owner_unavailable');
  const file = lease.canonical;
  const anchor = file + '.owner-anchor';
  const ledger = file + '.detached.sqlite';
  let nextOwner: DetachedOwner | undefined;
  let graphNotEmpty = false;
  lease.protect((graph, lockFile) => {
    const sealed = graph.prepare("SELECT 1 FROM sqlite_schema WHERE name='detached_owner'").get();
    if (sealed) {
      const metadata = graph.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_meta'").get();
      if (!metadata || !graph.prepare('SELECT 1 FROM graph_meta WHERE singleton=1 AND schema_version>=2').get()) {
        throw Error('graph_schema_unsupported');
      }
    }
    if (!sealed && graph.prepare("SELECT 1 FROM sqlite_schema WHERE name <> 'graph_runtime_mode'").get()) {
      graphNotEmpty = true;
      return false;
    }
    if (!lockFile) throw Error('detached_owner_unavailable');
    const identity = physical(file);
    // The anchor is ONLY stat'ed, never opened as SQLite. It proves that this
    // account's lease actually locks the inode visible beside this physical graph.
    if (!sealed) {
      if (fs.existsSync(anchor) || fs.existsSync(ledger)) throw Error('detached_provisioning_incomplete');
      try { fs.linkSync(lockFile, anchor); } catch { return false; }
    }
    const sameLock = () => {
      const handle = fs.statSync(lockFile, { bigint: true });
      const alias = fs.lstatSync(anchor, { bigint: true });
      return alias.isFile() && alias.dev === handle.dev && alias.ino === handle.ino && alias.nlink === 2n;
    };
    if (!sameLock()) throw Error('detached_owner_identity_changed');
    const lockId = physical(lockFile, 2n);
    if (!sealed) {
      const ledgerId = randomUUID();
      provisionDetachedReceipts(ledger, ledgerId);
      graph.exec(`CREATE TABLE detached_owner (graph TEXT NOT NULL, lock TEXT NOT NULL, ledger TEXT NOT NULL, ledger_id TEXT NOT NULL);
        CREATE TABLE graph_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL, store_id TEXT NOT NULL, revision INTEGER NOT NULL)`);
      graph.prepare('INSERT INTO detached_owner VALUES (?,?,?,?)').run(identity, lockId, physical(ledger), ledgerId);
      graph.prepare('INSERT INTO graph_meta VALUES (1,2,?,0)').run(randomUUID());
    }
    const pin = graph.prepare('SELECT * FROM detached_owner').get() as
      { graph: string; lock: string; ledger?: string; ledger_id?: string } | undefined;
    if (pin?.graph !== identity || pin.lock !== lockId || physical(file) !== identity) throw Error('detached_owner_identity_changed');
    const valid = () => validProtectedGraphLease(lease, file)
      && physical(file) === identity && detachedLockFile(lease) === lockFile && sameLock();
    const receipts = pin.ledger && pin.ledger_id
      ? new DetachedReceipts(ledger, pin.ledger_id, () => {
        try { return valid() && physical(ledger) === pin.ledger; } catch { return false; }
      })
      : undefined;
    nextOwner = { file, valid, receipts };
    return true;
  });
  // The protected lease becomes valid only after its transaction commits.
  // Failed recovery leaves the verified graph usable for streaming.
  if (nextOwner?.receipts && !nextOwner.receipts.recoverAtStartup()) nextOwner.receipts = undefined;
  nextOwner?.receipts?.enableIdle();
  owner = nextOwner;
  return { release: () => { owner = undefined; }, graphNotEmpty };
}
