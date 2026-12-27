import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import * as path from 'node:path';
import type { SuperOwner } from './superOwnership';
import { sessionId } from './agentGraphValidation';

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string, options?: { readOnly: boolean }) => any };
const FRAME = Buffer.from('ARGUS_JOB_EMPTY_V1\n', 'ascii');
const LOST_FRAME = Buffer.from('ARGUS_OWNER_LOST_V1\nARGUS_JOB_EMPTY_V1\n', 'ascii');

export interface DurableLaunch { sessionId: string; generation: string; owner: string; launchId: string }
export interface ObserverRequest extends DurableLaunch { database: string; token: string; helper: string; command: string; args: string[]; parentIdentity: string; sealOnOwnerLoss?: boolean; windowsVerbatimArguments?: boolean }

function digest(token: string): string { return createHash('sha256').update(token).digest('hex'); }
function validIdentity(item: DurableLaunch): boolean {
  return [item.sessionId, item.generation, item.owner, item.launchId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 512);
}
function database(file: string): any {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS supervisor_durable_launch (
      launchId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, generation TEXT NOT NULL, owner TEXT NOT NULL,
      tokenHash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','observing','complete')), evidence BLOB
    );
    CREATE TABLE IF NOT EXISTS supervisor_durable_inventory (
      sessionId TEXT NOT NULL, generation TEXT NOT NULL, owner TEXT NOT NULL,
      sealed INTEGER NOT NULL CHECK(sealed IN (0,1)), launchCount INTEGER,
      PRIMARY KEY(sessionId, generation)
    );
    CREATE TABLE IF NOT EXISTS supervisor_backend_incarnation (
      sessionId TEXT NOT NULL, generation TEXT NOT NULL, owner TEXT NOT NULL, identity TEXT NOT NULL,
      PRIMARY KEY(sessionId, generation)
    );
    CREATE TABLE IF NOT EXISTS supervisor_launch_v2 (
      launchId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, generation TEXT NOT NULL, owner TEXT NOT NULL,
      tokenHash TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('reserved','intent','cancelled'))
    );
    CREATE TRIGGER IF NOT EXISTS supervisor_v2_intent_before_observing
    BEFORE UPDATE OF state ON supervisor_durable_launch
    WHEN OLD.state='pending' AND NEW.state='observing'
      AND EXISTS (SELECT 1 FROM supervisor_launch_v2 v WHERE v.launchId=OLD.launchId)
      AND NOT EXISTS (SELECT 1 FROM supervisor_launch_v2 v WHERE v.launchId=OLD.launchId
        AND v.sessionId=OLD.sessionId AND v.generation=OLD.generation AND v.owner=OLD.owner
        AND v.tokenHash=OLD.tokenHash AND v.phase='intent')
    BEGIN SELECT RAISE(ABORT, 'supervisor_intent_required'); END`);
  return db;
}

/** The inventory and ownership row appear in one transaction. A previous generation
 * must have a complete inventory and already be released. Legacy exclusion is external. */
export function acquireInventoriedOwner(file: string, company: string, session: string, owner: string, identity?: string): SuperOwner | undefined {
  const id = sessionId(session);
  if (!company || !owner || identity !== undefined && !/^[1-9][0-9]*:[1-9][0-9]*$/.test(identity)) return undefined;
  const db = database(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const eligible = db.prepare('SELECT 1 FROM graph_super_registration WHERE company=? AND sessionId=?').get(company, id);
      const prior = db.prepare('SELECT sessionId,generation,owner,active FROM super_session_ownership WHERE sessionId=?').get(id);
      if (!eligible || prior && (prior.active !== 0 || !inventoryComplete(db, prior, 0))) { db.exec('ROLLBACK'); return undefined; }
      const next = { sessionId: id, generation: randomUUID(), owner, active: true };
      db.prepare(`INSERT INTO super_session_ownership (sessionId,generation,owner,active) VALUES (?,?,?,1)
        ON CONFLICT(sessionId) DO UPDATE SET generation=excluded.generation,owner=excluded.owner,active=1`).run(id, next.generation, owner);
      db.prepare('INSERT INTO supervisor_durable_inventory VALUES (?,?,?,0,NULL)').run(id, next.generation, owner);
      if (identity)
        db.prepare('INSERT INTO supervisor_backend_incarnation VALUES (?,?,?,?)').run(id, next.generation, owner, identity);
      db.exec('COMMIT'); return next;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

/** Recover only when the exact recorded backend is dead and every admitted launch is proven empty. */
export function recoverDeadInventoriedOwner(file: string, owner: Readonly<SuperOwner>, helper: string): boolean {
  if (process.platform !== 'win32' || !owner.active || !validIdentity({ ...owner, launchId: 'inventory' }) ||
      !path.win32.isAbsolute(helper)) return false;
  const db = database(file);
  try {
    const row = db.prepare('SELECT identity FROM supervisor_backend_incarnation WHERE sessionId=? AND generation=? AND owner=?')
      .get(owner.sessionId, owner.generation, owner.owner);
    if (typeof row?.identity !== 'string' || !/^[1-9][0-9]*:[1-9][0-9]*$/.test(row.identity)) return false;
    try { if (!statSync(helper).isFile()) return false; execFileSync(helper, ['--argus-owner-dead-v1', row.identity], { windowsHide: true, timeout: 5000, stdio: 'ignore' }); }
    catch { return false; }
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare(`UPDATE supervisor_durable_inventory SET sealed=1, launchCount=(SELECT COUNT(*) FROM supervisor_durable_launch l
        WHERE l.sessionId=supervisor_durable_inventory.sessionId AND l.generation=supervisor_durable_inventory.generation)
        WHERE sessionId=? AND generation=? AND owner=? AND sealed=0
        AND EXISTS (SELECT 1 FROM supervisor_backend_incarnation b WHERE b.sessionId=? AND b.generation=? AND b.owner=? AND b.identity=?)
        AND EXISTS (SELECT 1 FROM super_session_ownership o WHERE o.sessionId=? AND o.generation=? AND o.owner=? AND o.active=1)
        AND NOT EXISTS (SELECT 1 FROM supervisor_durable_launch l WHERE l.sessionId=? AND l.generation=?
          AND (l.owner<>? OR l.state<>'complete' OR l.evidence IS NULL OR typeof(l.evidence)<>'blob' OR l.evidence<>?))`)
        .run(owner.sessionId,owner.generation,owner.owner,owner.sessionId,owner.generation,owner.owner,row.identity,
          owner.sessionId,owner.generation,owner.owner,owner.sessionId,owner.generation,owner.owner,FRAME);
      if (Number(result.changes)!==1 || !inventoryComplete(db,owner,1)) { db.exec('ROLLBACK'); return false; }
      const released=db.prepare('UPDATE super_session_ownership SET active=0 WHERE sessionId=? AND generation=? AND owner=? AND active=1')
        .run(owner.sessionId,owner.generation,owner.owner);
      if (Number(released.changes)!==1) { db.exec('ROLLBACK'); return false; }
      db.exec('COMMIT'); return true;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

export function sealDurableInventory(file: string, owner: Readonly<SuperOwner>): boolean {
  if (!owner.active || !validIdentity({ ...owner, launchId: 'inventory' })) return false;
  const db = database(file);
  try {
    const result = db.prepare(`UPDATE supervisor_durable_inventory SET sealed=1, launchCount=(SELECT COUNT(*) FROM supervisor_durable_launch l
      WHERE l.sessionId=supervisor_durable_inventory.sessionId AND l.generation=supervisor_durable_inventory.generation)
      WHERE sessionId=? AND generation=? AND owner=? AND sealed=0
      AND EXISTS (SELECT 1 FROM super_session_ownership WHERE sessionId=? AND generation=? AND owner=? AND active=1)`)
      .run(owner.sessionId, owner.generation, owner.owner, owner.sessionId, owner.generation, owner.owner);
    return Number(result.changes) === 1;
  } finally { db.close(); }
}

function inventoryComplete(db: any, owner: Pick<SuperOwner, 'sessionId' | 'generation' | 'owner'>, active: number): boolean {
    return !!db.prepare(`SELECT 1 FROM supervisor_durable_inventory i
      WHERE i.sessionId=? AND i.generation=? AND i.owner=? AND i.sealed=1
      AND typeof(i.launchCount)='integer' AND i.launchCount>=0
      AND i.launchCount=(SELECT COUNT(*) FROM supervisor_durable_launch l WHERE l.sessionId=i.sessionId AND l.generation=i.generation)
      AND EXISTS (SELECT 1 FROM super_session_ownership o WHERE o.sessionId=i.sessionId AND o.generation=i.generation AND o.owner=i.owner AND o.active=?)
      AND NOT EXISTS (SELECT 1 FROM supervisor_durable_launch l WHERE l.sessionId=i.sessionId AND l.generation=i.generation
        AND (l.owner<>i.owner OR NOT (
          (l.state='complete' AND typeof(l.evidence)='blob' AND l.evidence=?) OR
          (l.state='pending' AND l.evidence IS NULL AND EXISTS (SELECT 1 FROM supervisor_launch_v2 v
            WHERE v.launchId=l.launchId AND v.sessionId=l.sessionId AND v.generation=l.generation
              AND v.owner=l.owner AND v.tokenHash=l.tokenHash AND v.phase='cancelled')))))`)
      .get(owner.sessionId, owner.generation, owner.owner, active, FRAME);
}

/** A sealed inventory is meaningful only when every possible writer uses this admission boundary. */
export function verifyDurableInventory(file: string, owner: Readonly<SuperOwner>): boolean {
  if (!owner.active || !validIdentity({ ...owner, launchId: 'inventory' })) return false;
  const db = database(file);
  try {
    return inventoryComplete(db, owner, 1);
  } finally { db.close(); }
}

export function inventoriedOwner(file: string, session: string): SuperOwner | undefined {
  const db = database(file);
  try {
    const row = db.prepare(`SELECT o.sessionId,o.generation,o.owner,o.active FROM super_session_ownership o
      JOIN supervisor_durable_inventory i ON i.sessionId=o.sessionId AND i.generation=o.generation AND i.owner=o.owner
      WHERE o.sessionId=? AND o.active=1`).get(session);
    return row && { ...row, active: true };
  } finally { db.close(); }
}

/** Release is bound to the same SQLite transaction as the complete-inventory check. */
export function releaseInventoriedOwner(file: string, owner: Readonly<SuperOwner>): boolean {
  if (!owner.active || !validIdentity({ ...owner, launchId: 'inventory' })) return false;
  const db = database(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE supervisor_launch_v2 SET phase='cancelled'
        WHERE sessionId=? AND generation=? AND owner=? AND phase='reserved'
        AND EXISTS (SELECT 1 FROM supervisor_durable_inventory i JOIN super_session_ownership o
          ON o.sessionId=i.sessionId AND o.generation=i.generation AND o.owner=i.owner
          WHERE i.sessionId=? AND i.generation=? AND i.owner=? AND i.sealed=1 AND o.active=1)
        AND EXISTS (SELECT 1 FROM supervisor_durable_launch l WHERE l.launchId=supervisor_launch_v2.launchId
          AND l.sessionId=supervisor_launch_v2.sessionId AND l.generation=supervisor_launch_v2.generation
          AND l.owner=supervisor_launch_v2.owner AND l.tokenHash=supervisor_launch_v2.tokenHash
          AND l.state='pending' AND l.evidence IS NULL)`)
        .run(owner.sessionId,owner.generation,owner.owner,owner.sessionId,owner.generation,owner.owner);
      if (!inventoryComplete(db, owner, 1)) { db.exec('ROLLBACK'); return false; }
      const result = db.prepare('UPDATE super_session_ownership SET active=0 WHERE sessionId=? AND generation=? AND owner=? AND active=1')
        .run(owner.sessionId, owner.generation, owner.owner);
      db.exec('COMMIT'); return Number(result.changes) === 1;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

/** Reserve before starting the observer. A failed launch remains permanently unproven. */
export function reserveDurableLaunch(file: string, owner: SuperOwner, launchId: string): { launch: DurableLaunch; token: string } {
  const launch = { sessionId: owner.sessionId, generation: owner.generation, owner: owner.owner, launchId };
  if (!owner.active || !validIdentity(launch)) throw Error('invalid_durable_launch');
  const token = randomUUID() + randomUUID();
  const db = database(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
    const result = db.prepare(`INSERT INTO supervisor_durable_launch (launchId, sessionId, generation, owner, tokenHash, state)
      SELECT ?, ?, ?, ?, ?, 'pending' WHERE EXISTS
      (SELECT 1 FROM super_session_ownership o JOIN supervisor_durable_inventory i
       ON i.sessionId=o.sessionId AND i.generation=o.generation AND i.owner=o.owner
       WHERE o.sessionId=? AND o.generation=? AND o.owner=? AND o.active=1 AND i.sealed=0)`)
      .run(launchId, owner.sessionId, owner.generation, owner.owner, digest(token), owner.sessionId, owner.generation, owner.owner);
    if (Number(result.changes) !== 1) throw Error('stale_durable_owner');
    db.prepare("INSERT INTO supervisor_launch_v2 VALUES (?,?,?,?,?,'reserved')")
      .run(launchId,owner.sessionId,owner.generation,owner.owner,digest(token));
    db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
  return { launch, token };
}

/** This checks one launch only. It does not prove a generation's launch inventory is sealed. */
export function verifyDurableLaunch(file: string, launch: DurableLaunch): boolean {
  if (!validIdentity(launch)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare(`SELECT state, evidence FROM supervisor_durable_launch
      WHERE launchId=? AND sessionId=? AND generation=? AND owner=?
      AND EXISTS (SELECT 1 FROM super_session_ownership WHERE sessionId=? AND generation=? AND owner=? AND active=1)`)
      .get(launch.launchId, launch.sessionId, launch.generation, launch.owner, launch.sessionId, launch.generation, launch.owner);
    return !!row && row.state === 'complete' && row.evidence instanceof Uint8Array && Buffer.from(row.evidence).equals(FRAME);
  } finally { db.close(); }
}

/** Run as a detached child of the owner; the helper verifies that owner as its grandparent. */
export async function observeDurableLaunch(request: ObserverRequest): Promise<number> {
  if (process.platform !== 'win32' || !validIdentity(request) || typeof request.token !== 'string' || !request.token || !Array.isArray(request.args) ||
      !request.args.every(arg => typeof arg === 'string') || !request.database || !request.helper || !request.command || !request.parentIdentity)
    throw Error('invalid_observer_request');
  if (!path.win32.isAbsolute(request.helper) || !statSync(request.helper).isFile()) throw Error('invalid_observer_helper');
  const db = database(request.database);
  try {
    // Commit possible launch before calling the OS. A crash after this point is ambiguous.
    db.exec('BEGIN IMMEDIATE');
    try {
      const versioned = db.prepare('SELECT 1 FROM supervisor_launch_v2 WHERE launchId=?').get(request.launchId);
      if (versioned) {
        const intent = db.prepare(`UPDATE supervisor_launch_v2 SET phase='intent'
          WHERE launchId=? AND sessionId=? AND generation=? AND owner=? AND tokenHash=? AND phase='reserved'
          AND EXISTS (SELECT 1 FROM supervisor_durable_launch l JOIN supervisor_durable_inventory i
            ON i.sessionId=l.sessionId AND i.generation=l.generation AND i.owner=l.owner
            JOIN super_session_ownership o ON o.sessionId=i.sessionId AND o.generation=i.generation AND o.owner=i.owner
            WHERE l.launchId=? AND l.sessionId=? AND l.generation=? AND l.owner=? AND l.tokenHash=?
              AND l.state='pending' AND l.evidence IS NULL AND i.sealed=0 AND o.active=1)`)
          .run(request.launchId,request.sessionId,request.generation,request.owner,digest(request.token),
            request.launchId,request.sessionId,request.generation,request.owner,digest(request.token));
        if (Number(intent.changes)!==1) throw Error('observer_claim_rejected');
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    db.exec('BEGIN IMMEDIATE');
    let child: ReturnType<typeof spawn>;
    try {
    const result = db.prepare(`UPDATE supervisor_durable_launch SET state='observing'
      WHERE launchId=? AND sessionId=? AND generation=? AND owner=? AND tokenHash=? AND state='pending' AND evidence IS NULL
      AND EXISTS (SELECT 1 FROM super_session_ownership o JOIN supervisor_durable_inventory i
        ON i.sessionId=o.sessionId AND i.generation=o.generation AND i.owner=o.owner
        WHERE o.sessionId=? AND o.generation=? AND o.owner=? AND o.active=1 AND i.sealed=0)`)
      .run(request.launchId, request.sessionId, request.generation, request.owner, digest(request.token), request.sessionId, request.generation, request.owner);
    if (Number(result.changes) !== 1) throw Error('observer_claim_rejected');
    const env: NodeJS.ProcessEnv = { ...process.env, ARGUS_SUPERVISOR_EVIDENCE_FD: '3', ARGUS_SUPERVISOR_OBSERVED_OWNER: request.parentIdentity };
    delete env.ARGUS_SUPERVISOR_OWNER;
    child = spawn(request.helper, [request.command, ...request.args], { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], windowsHide: true, env,
      windowsVerbatimArguments: request.windowsVerbatimArguments === true,
      argv0: request.windowsVerbatimArguments === true ? `"${request.helper}"` : undefined });
    db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const exit = new Promise<number>(resolve => {
      child.once('exit', (code: number | null) => resolve(code ?? 1));
      child.once('error', () => resolve(1));
    });
    const pipe = child.stdio[3];
    let bytes = Buffer.alloc(0), invalid = false, ended = false;
    await new Promise<void>(resolve => {
      child.on('error', () => { invalid = true; resolve(); });
      pipe?.on('data', (chunk: Buffer) => {
        if (bytes.length + chunk.length > LOST_FRAME.length) invalid = true;
        else bytes = Buffer.concat([bytes, chunk]);
      });
      pipe?.on('error', () => { invalid = true; resolve(); });
      pipe?.on('end', () => { ended = true; resolve(); });
      pipe?.on('close', () => { if (!ended) { invalid = true; resolve(); } });
      if (!pipe) { invalid = true; resolve(); }
    });
    if (!invalid && ended && (bytes.equals(FRAME) || bytes.equals(LOST_FRAME))) {
      db.exec('BEGIN IMMEDIATE');
      try {
      if (request.sealOnOwnerLoss === true && bytes.equals(LOST_FRAME)) db.prepare(`UPDATE supervisor_durable_inventory SET sealed=1,
        launchCount=(SELECT COUNT(*) FROM supervisor_durable_launch l WHERE l.sessionId=? AND l.generation=?)
        WHERE sessionId=? AND generation=? AND owner=? AND sealed=0
        AND EXISTS (SELECT 1 FROM super_session_ownership WHERE sessionId=? AND generation=? AND owner=? AND active=1)`)
        .run(request.sessionId, request.generation, request.sessionId, request.generation, request.owner, request.sessionId, request.generation, request.owner);
      db.prepare(`UPDATE supervisor_durable_launch SET state='complete', evidence=?
        WHERE launchId=? AND sessionId=? AND generation=? AND owner=? AND tokenHash=? AND state='observing' AND evidence IS NULL
        AND EXISTS (SELECT 1 FROM super_session_ownership WHERE sessionId=? AND generation=? AND owner=? AND active=1)`)
        .run(FRAME, request.launchId, request.sessionId, request.generation, request.owner, digest(request.token), request.sessionId, request.generation, request.owner);
      db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    return await exit;
  } finally { db.close(); }
}

if (require.main === module) {
  observeDurableLaunch(JSON.parse(process.argv[2])).then(code => { process.exitCode = code; })
    .catch(error => { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; });
}
