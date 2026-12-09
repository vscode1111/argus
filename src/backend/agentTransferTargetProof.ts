import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

interface TargetIdentity { id: string; providerId: 'claude' | 'codex'; workspace: string }
interface Roots { projectsRoot: string; codexHome: string; recordsFile: string }
export interface TargetObservation { identity: TargetIdentity; roots: Roots; fingerprint: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_LIMIT = 1024 * 1024;
const SCAN_LIMIT = 100_000;
function absolute(value: string): string { if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('target_proof_invalid_path'); return path.resolve(value); }
function normalized(value: string): string { return process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value); }
function stamp(stat: fs.BigIntStats) { return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String); }
function regular(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.ino === 0n) throw Error('target_proof_unstable_file');
  return stat;
}
function stablePrefix(file: string) {
  const before = regular(file), fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (JSON.stringify(stamp(before)) !== JSON.stringify(stamp(opened))) throw Error('target_proof_changed');
    const buffer = Buffer.alloc(Number(opened.size < BigInt(HEADER_LIMIT) ? opened.size : BigInt(HEADER_LIMIT)));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const after = fs.fstatSync(fd, { bigint: true }), current = regular(file);
    if (JSON.stringify(stamp(opened)) !== JSON.stringify(stamp(after)) || JSON.stringify(stamp(after)) !== JSON.stringify(stamp(current)) || read !== buffer.length) throw Error('target_proof_changed');
    return { stamp: stamp(after), bytes: buffer };
  } finally { fs.closeSync(fd); }
}
function candidates(root: string, matches: (name: string) => boolean, optional: boolean): string[] {
  const found: string[] = [], queue = [root]; let count = 0;
  while (queue.length) {
    const current = queue.pop()!;
    let entries: fs.Dirent[];
    try { const info = fs.lstatSync(current); if (!info.isDirectory() || info.isSymbolicLink()) throw Error('target_proof_unsafe_directory'); entries = fs.readdirSync(current, { withFileTypes: true }); }
    catch (error) { if (optional && current === root && (error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (++count > SCAN_LIMIT) throw Error('target_proof_scan_limit');
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw Error('target_proof_unsafe_directory');
      if (entry.isDirectory()) queue.push(full); else if (matches(entry.name)) found.push(full);
    }
  }
  return found;
}
function metadata(bytes: Buffer, provider: TargetIdentity['providerId'], nativeId: string, workspace: string) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes), lines = text.split(/\r?\n/);
  if (bytes.length === HEADER_LIMIT && !text.endsWith('\n')) lines.pop();
  for (const line of lines) {
    if (!line) continue;
    let value: Record<string, unknown>; try { value = JSON.parse(line) as Record<string, unknown>; } catch { throw Error('target_proof_malformed'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('target_proof_malformed');
    const payload = provider === 'codex' && value.type === 'session_meta' ? value.payload as Record<string, unknown> : provider === 'claude' ? value : undefined;
    if (!payload || typeof payload !== 'object') continue;
    if (provider === 'codex' && (typeof payload.id !== 'string' || payload.id.toLowerCase() !== nativeId)) throw Error('target_proof_identity_mismatch');
    if (provider === 'claude' && payload.sessionId !== undefined && (typeof payload.sessionId !== 'string' || payload.sessionId.toLowerCase() !== nativeId)) throw Error('target_proof_identity_mismatch');
    if (typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd)) {
      if (normalized(payload.cwd) !== normalized(workspace)) throw Error('target_proof_identity_mismatch');
      return;
    }
    if (provider === 'codex') throw Error('target_proof_malformed');
  }
  throw Error('target_proof_missing_metadata');
}
/** A read-only observation, not a lock or proof that independent providers cannot replace a file. */
export function captureTargetObservation(value: TargetIdentity, roots: Roots): TargetObservation {
  if (!value || (value.providerId !== 'claude' && value.providerId !== 'codex') || typeof value.id !== 'string' || !value.id.startsWith(`${value.providerId}:`)) throw Error('target_proof_invalid_identity');
  const nativeId = value.id.slice(value.providerId.length + 1).toLowerCase(); if (!UUID.test(nativeId)) throw Error('target_proof_invalid_identity');
  const workspace = absolute(value.workspace), paths = { projectsRoot: absolute(roots.projectsRoot), codexHome: absolute(roots.codexHome), recordsFile: absolute(roots.recordsFile) };
  const workspaceStat = fs.statSync(workspace, { bigint: true });
  if (!workspaceStat.isDirectory() || workspaceStat.ino === 0n) throw Error('target_proof_workspace_missing');
  const workspaceIdentity = { realpath: normalized(fs.realpathSync(workspace)), dev: String(workspaceStat.dev), ino: String(workspaceStat.ino) };
  const matches = value.providerId === 'claude' ? (name: string) => name.toLowerCase() === `${nativeId}.jsonl` : (name: string) => name.toLowerCase().startsWith('rollout-') && name.toLowerCase().endsWith(`-${nativeId}.jsonl`);
  const files = value.providerId === 'claude' ? candidates(paths.projectsRoot, matches, false) : [...candidates(path.join(paths.codexHome, 'sessions'), matches, true), ...candidates(path.join(paths.codexHome, 'archived_sessions'), matches, true)];
  if (files.length !== 1) throw Error('target_proof_ambiguous');
  const native = stablePrefix(files[0]); metadata(native.bytes, value.providerId, nativeId, workspace);
  let recordStamp: unknown = null;
  if (value.providerId === 'codex') {
    const records = stablePrefix(paths.recordsFile);
    if (records.bytes.length === HEADER_LIMIT) throw Error('target_proof_records_limit');
    const rows: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(records.bytes));
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || typeof row.id !== 'string')) throw Error('target_proof_malformed');
    const matches = rows.filter(row => row.id.toLowerCase() === `codex:${nativeId}`);
    if (matches.length !== 1 || matches[0].selection?.providerId !== 'codex' || typeof matches[0].cwd !== 'string' || !path.isAbsolute(matches[0].cwd) || normalized(matches[0].cwd) !== normalized(workspace)) throw Error('target_proof_identity_mismatch');
    recordStamp = { stamp: records.stamp, hash: createHash('sha256').update(records.bytes).digest('hex') };
  }
  const identity = { id: `${value.providerId}:${nativeId}`, providerId: value.providerId, workspace: normalized(workspace) };
  const fingerprint = createHash('sha256').update(JSON.stringify({ identity, paths, workspaceIdentity, file: files[0], stamp: native.stamp, header: createHash('sha256').update(native.bytes).digest('hex'), recordStamp })).digest('hex');
  return { identity, roots: paths, fingerprint };
}
export function verifyTargetObservation(proof: TargetObservation, roots: Roots): true {
  if (!proof || typeof proof.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(proof.fingerprint)) throw Error('target_proof_invalid');
  const current = captureTargetObservation(proof.identity, roots);
  if (current.fingerprint !== proof.fingerprint) throw Error('target_proof_changed');
  return true;
}
