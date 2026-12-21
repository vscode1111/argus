import { canonicalSessionId } from '../../shared/sessionId';
import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_PATH, readConfig } from '../config';
import { LEGACY_ARGUS_DIR, migrateLegacyFile } from '../paths';
import type { ProviderSelection } from '../../shared/provider';

export interface SessionRecord {
  id: string;
  cwd: string;
  selection: ProviderSelection;
  title: string;
  updatedAt: number;
  antigravityVerified?: true;
}

// Metadata only. Native transcripts and credentials stay with their owning runtime.
const file = path.join(path.dirname(CONFIG_PATH), 'argus-provider-sessions.json');
const legacyFile = path.join(LEGACY_ARGUS_DIR, 'argus-provider-sessions.json');
function migrateRecords(): void {
  if (!process.env.ARGUS_CONFIG) migrateLegacyFile(file, legacyFile);
}
export function records({ migrate = true } = {}): SessionRecord[] {
  try {
    if (migrate) migrateRecords();
    const source = !migrate && !process.env.ARGUS_CONFIG && !fs.existsSync(file) ? legacyFile : file;
    const data: unknown = JSON.parse(fs.readFileSync(source, 'utf8'));
    if (!Array.isArray(data)) return [];
    return data.filter((r): r is SessionRecord => !!r && typeof r.id === 'string'
      && typeof r.cwd === 'string' && typeof r.title === 'string' && typeof r.updatedAt === 'number'
      && !!r.selection && typeof r.selection.providerId === 'string' && typeof r.selection.model === 'string'
      && typeof r.selection.effort === 'string' && typeof r.selection.thinking === 'boolean')
      .map(r => ({ ...r, id: canonicalSessionId(r.id) }));
  } catch { return []; }
}

function write(all: SessionRecord[]): void {
  migrateRecords();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function sameWorkspace(a: string, b: string): boolean {
  const normalize = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  return normalize(a) === normalize(b);
}

export function physicalWorkspaceIdentity(workspace: string): string | undefined {
  if (!path.isAbsolute(workspace)) return;
  try {
    const canonical = fs.realpathSync.native(workspace);
    if (!sameWorkspace(canonical, workspace)) return;
    const stat = fs.statSync(canonical, { bigint: true });
    if (stat.isDirectory() && stat.dev && stat.ino) return `${stat.dev}:${stat.ino}`;
  } catch { /* Unavailable workspace cannot prove identity. */ }
}

export function sessionRecord(id: string, cwd?: string): SessionRecord | undefined {
  id = canonicalSessionId(id);
  return records().find(r => r.id === id && (cwd === undefined || sameWorkspace(r.cwd, cwd)));
}

export function saveSession(record: SessionRecord): void {
  record = { ...record, id: canonicalSessionId(record.id) };
  const all = records().filter(r => r.id !== record.id);
  all.push(record);
  write(all);
}

export function forgetSession(id: string): void { id = canonicalSessionId(id); write(records().filter(r => r.id !== id)); }

// First-run model for a provider that has no saved default yet. Keyed per provider
// on purpose: an unlisted provider defers to its own default (every adapter reads an
// empty model as "send no model") rather than inheriting another provider's id.
// A Map, not an object: a provider id reaching here from a session id must not be
// able to resolve an inherited Object.prototype member as a model.
const FIRST_RUN_MODEL = new Map([['codex', 'gpt-6-luna']]);

export function defaultSelection(providerId?: string): ProviderSelection {
  const cfg = readConfig();
  providerId ??= cfg.defaultProvider || 'codex';
  const saved = cfg.providerDefaults?.[providerId];
  if (saved && saved.providerId === providerId && typeof saved.model === 'string' && typeof saved.effort === 'string' && typeof saved.thinking === 'boolean') return { ...saved };
  if (providerId === 'claude') return { providerId, model: cfg.model, effort: cfg.effort, thinking: cfg.thinking };
  return { providerId, model: FIRST_RUN_MODEL.get(providerId) ?? '', effort: '', thinking: true };
}

export function selectionFor(id: string | undefined, cwd: string): ProviderSelection {
  return id ? sessionRecord(id, cwd)?.selection ?? defaultSelection(id.includes(':') ? id.split(':')[0] : 'claude') : defaultSelection();
}
