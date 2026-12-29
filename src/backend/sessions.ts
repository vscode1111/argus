import { canonicalSessionId, nativeClaudeSessionId } from '../shared/sessionId';
import { hasAutomaticMarker } from './automaticMarker';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { imageFromBlock, stringifyToolResult, type ToolImage } from './toolResult';
import { parseTaskNotification, type TaskNotice } from './taskNotification';

// Local session history: enumerate, replay, and delete the Claude CLI transcripts
// that the CLI persists per project directory under
// ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
//
// Types here intentionally duplicate the webview UIMessage/ContentBlock shapes
// (structurally) rather than importing them, because the frontend and backend
// live in separate tsconfig boundaries. The values are sent over the wire as
// plain JSON, so the duplication is only for local typing.

export interface SessionSummary {
  id: string;
  title: string;
  lastPrompt: string;
  delegated?: boolean;
  updatedAt: number; // mtime in ms
  lines: number; // total lines of text/code across the transcript
}

export interface WorkspaceSummary {
  path: string;    // real absolute cwd recovered from transcripts
  name: string;    // basename for display
  sessions: number;
  updatedAt: number; // latest transcript mtime in ms
}

export interface GlobalSessionSummary extends SessionSummary {
  workspacePath: string; // real absolute cwd the session belongs to
  workspaceName: string; // basename for display
}

interface ReplayTool {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result?: string;
  error?: boolean;
}

type ReplayBlock =
  | { type: 'text'; text: string }
  | { type: 'tool'; call: ReplayTool }
  | { type: 'bg_notice'; notice: TaskNotice };

export interface ReplayMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  images?: Array<{ data: string; mediaType: string; name?: string }>;
  thinking?: string;
  blocks?: ReplayBlock[];
  interaction?: import('../shared/provider').ProviderInteraction;
  outcome?: 'success' | 'stopped' | 'error';
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function projectsRoot(): string {
  return path.join(os.homedir(), '.claude', 'projects');
}

// The CLI encodes the absolute cwd into a folder name by replacing every
// non-alphanumeric character with '-' (e.g. "d:\_Projects\argus" ->
// "d---Projects-argus"). Consecutive separators are NOT collapsed.
function encodeDir(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

// Resolve the project transcript folder for a workspace, tolerating drive-letter
// case differences (process.cwd() may report "D:" while the CLI wrote "d---...").
function resolveProjectDir(workspaceDir: string): string | null {
  const root = projectsRoot();
  const want = encodeDir(workspaceDir);
  const exact = path.join(root, want);
  if (fs.existsSync(exact)) return exact;
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const hit = entries.find(e => e.isDirectory() && e.name.toLowerCase() === want.toLowerCase());
    if (hit) return path.join(root, hit.name);
  } catch {}
  return null;
}

// Count the newline-delimited lines in a string (an empty string is 0 lines).
function textLines(s: unknown): number {
  if (typeof s !== 'string' || s.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

// Sum the text lines of any string values nested inside a tool_use input object
// (file contents, bash commands, etc.) so code passed to tools is counted too.
function countInputLines(input: unknown): number {
  if (typeof input === 'string') return textLines(input);
  if (Array.isArray(input)) return input.reduce<number>((a, v) => a + countInputLines(v), 0);
  if (input && typeof input === 'object') {
    let n = 0;
    for (const v of Object.values(input as Record<string, unknown>)) n += countInputLines(v);
    return n;
  }
  return 0;
}

// Count the text lines of a single user/assistant message content (string, or an
// array of content blocks). Covers plain text, thinking, tool inputs, and
// tool_result output; image blocks (base64) are skipped.
function countMessageLines(content: unknown): number {
  if (typeof content === 'string') return textLines(content);
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content as Array<Record<string, unknown>>) {
    switch (b?.type) {
      case 'text': n += textLines(b.text); break;
      case 'thinking': n += textLines(b.thinking); break;
      case 'tool_use': n += countInputLines(b.input); break;
      case 'tool_result': n += countMessageLines(b.content); break;
      // 'image' and others contribute no lines.
    }
  }
  return n;
}

// Reads a transcript for its metadata: the latest title and user prompt, plus a
// total line count (text/code volume) used to gauge how large the session is.
// A user-set `custom-title` (written by the official client when you rename a
// session) takes precedence over the AI-generated `ai-title`. All event types
// may appear multiple times; the last of each title/prompt wins.
function isDelegatedPrompt(content: unknown): boolean {
  if (typeof content === 'string') return hasAutomaticMarker(content);
  if (!Array.isArray(content)) return false;
  return content.some(block => !!block && typeof block === 'object' &&
    (block.type === 'text' || block.type === 'input_text') && isDelegatedPrompt(block.text));
}

type SessionMeta = { title: string; firstPrompt: string; lastPrompt: string; lines: number; delegated: boolean };
const SESSION_META_CACHE_LIMIT = 512;
const sessionMetaCache = new Map<string, { version: string; meta: SessionMeta }>();

function transcriptVersion(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function readSessionMeta(file: string): SessionMeta {
  try {
    const version = transcriptVersion(fs.statSync(file)), cached = sessionMetaCache.get(file);
    if (cached?.version === version) {
      sessionMetaCache.delete(file); sessionMetaCache.set(file, cached);
      return cached.meta;
    }
    const meta = parseSessionMeta(fs.readFileSync(file, 'utf8'));
    if (transcriptVersion(fs.statSync(file)) === version) {
      sessionMetaCache.delete(file); sessionMetaCache.set(file, { version, meta });
      if (sessionMetaCache.size > SESSION_META_CACHE_LIMIT) sessionMetaCache.delete(sessionMetaCache.keys().next().value!);
    }
    return meta;
  } catch { sessionMetaCache.delete(file); return parseSessionMeta(''); }
}

function parseSessionMeta(content: string, titlesOnly = false) {
  let aiTitle = '';
  let customTitle = '';
  let lastPrompt = '';
  // The name a session falls back to without a title record. The CLI Argus spawns
  // (sdk-cli) never writes an ai-title, so this is what nearly every session shows; it
  // is the FIRST prompt because the last one changed the name with every message. Only
  // a custom-title (rename-self, /orchestrate) renames the session.
  let firstPrompt = '';
  let lines = 0;
  let delegated = false;
  for (const line of content.split(/\r?\n/)) {
    if (!line) continue;
    if (titlesOnly && !/"(?:customTitle|aiTitle|lastPrompt)"/.test(line)) continue;
    let o: { type?: string; aiTitle?: unknown; customTitle?: unknown; lastPrompt?: unknown; message?: { content?: unknown } };
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'custom-title' && typeof o.customTitle === 'string') customTitle = o.customTitle;
    else if (o.type === 'ai-title' && typeof o.aiTitle === 'string') aiTitle = o.aiTitle;
    else if (o.type === 'last-prompt' && typeof o.lastPrompt === 'string') { lastPrompt = o.lastPrompt; firstPrompt ||= o.lastPrompt; }
    else if (!titlesOnly && (o.type === 'user' || o.type === 'assistant') && o.message) {
      lines += countMessageLines(o.message.content);
      if (o.type === 'user' && isDelegatedPrompt(o.message.content)) delegated = true;
    }
  }
  return { title: customTitle || aiTitle, firstPrompt, lastPrompt, lines, delegated };
}

export async function readSessionTitles(workspaceDir: string, ids: readonly string[]) {
  const dir = resolveProjectDir(workspaceDir);
  const titles: { id: string; title: string; updatedAt?: number }[] = [];
  if (!dir) return titles;
  for (const raw of ids) {
    const id = nativeClaudeSessionId(raw);
    if (!UUID_RE.test(id)) continue;
    let content: string; let updatedAt: number | undefined;
    try {
      const file = path.join(dir, `${id}.jsonl`);
      content = await fs.promises.readFile(file, 'utf8');
      updatedAt = (await fs.promises.stat(file).catch(() => null))?.mtimeMs;
    } catch { continue; }
    const { title, firstPrompt } = parseSessionMeta(content, true);
    if (content) titles.push({ id: canonicalSessionId(id), title: title || firstPrompt || 'Untitled', updatedAt });
  }
  return titles;
}

// Absolute path of the transcript file backing a session, for display in the
// Settings "Info" tab. Null for a malformed id or a session not yet written to disk.
export function sessionFilePath(sessionId: string, workspaceDir: string): string | null {
  if (sessionId.startsWith('codex:')) return codexSessionFilePath(sessionId.slice(6));
  sessionId = nativeClaudeSessionId(sessionId);
  if (!UUID_RE.test(sessionId)) return null;
  const dir = resolveProjectDir(workspaceDir);
  return dir ? path.join(dir, `${sessionId}.jsonl`) : null;
}

type CodexDirectorySnapshot = { directories: Map<string, string[]>; entries: Map<string, string[]> };

function codexSessionFilePath(id: string, snapshot?: CodexDirectorySnapshot): string | null {
  if (!UUID_RE.test(id)) return null;
  const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const directories = (parent: string): string[] => {
    const cached = snapshot?.directories.get(parent);
    if (cached) return cached;
    let result: string[];
    try { result = fs.readdirSync(parent, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(parent, entry.name)); }
    catch { return []; }
    snapshot?.directories.set(parent, result);
    return result;
  };
  for (const year of directories(root)) for (const month of directories(year)) for (const day of directories(month)) {
    try {
      let entries = snapshot?.entries.get(day);
      if (!entries) { entries = fs.readdirSync(day); snapshot?.entries.set(day, entries); }
      const name = entries.find(entry => entry.startsWith('rollout-') && entry.endsWith(`-${id}.jsonl`));
      if (name) return path.join(day, name);
    } catch { /* The runtime may remove a session folder while it is being scanned. */ }
  }
  return null;
}

const codexSessionMetaCache = new Map<string, { mtimeMs: number; ctimeMs: number; dev: number; ino: number; size: number; lines: number; delegated: boolean }>();

export function createCodexSessionMetaReader(): (sessionId: string) => { lines: number; delegated: boolean } {
  const snapshot: CodexDirectorySnapshot = { directories: new Map(), entries: new Map() };
  return sessionId => readCodexSessionMeta(sessionId, snapshot);
}

export function codexSessionMeta(sessionId: string): { lines: number; delegated: boolean } {
  return readCodexSessionMeta(sessionId);
}

function readCodexSessionMeta(sessionId: string, snapshot?: CodexDirectorySnapshot): { lines: number; delegated: boolean } {
  const file = snapshot && sessionId.startsWith('codex:') ? codexSessionFilePath(sessionId.slice(6), snapshot) : sessionFilePath(sessionId, '');
  if (!file) return { lines: 0, delegated: false };
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return { lines: 0, delegated: false }; }
  const cached = codexSessionMetaCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.dev === stat.dev && cached.ino === stat.ino && cached.size === stat.size)
    return { lines: cached.lines, delegated: cached.delegated };

  let lines = 0;
  let delegated = false;
  let content: string;
  try { content = fs.readFileSync(file, 'utf8'); } catch { return { lines: 0, delegated: false }; }
  for (const raw of content.split(/\r?\n/)) {
    if (!raw) continue;
    let record: { type?: string; payload?: { type?: string; role?: string; content?: unknown; summary?: unknown; input?: unknown; arguments?: unknown; output?: unknown } };
    try { record = JSON.parse(raw); } catch { continue; }
    if (record.type !== 'response_item' || !record.payload) continue;
    const item = record.payload;
    if (item.type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
      lines += countCodexText(item.content);
      if (item.role === 'user' && isDelegatedPrompt(item.content)) delegated = true;
    }
    else if (item.type === 'reasoning') lines += countCodexText(item.summary);
    else if (item.type === 'custom_tool_call' || item.type === 'function_call') lines += countCodexText(item.input ?? item.arguments);
    else if (item.type === 'custom_tool_call_output' || item.type === 'function_call_output') lines += countCodexText(item.output);
  }
  codexSessionMetaCache.set(file, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, dev: stat.dev, ino: stat.ino, size: stat.size, lines, delegated });
  return { lines, delegated };
}

function countCodexText(value: unknown): number {
  if (typeof value === 'string') return textLines(value);
  if (Array.isArray(value)) return value.reduce<number>((total, block) => total + countCodexText(block), 0);
  if (!value || typeof value !== 'object') return 0;
  const block = value as { type?: string; text?: unknown; content?: unknown };
  if (block.type === 'image' || block.type === 'input_image' || block.type === 'output_image') return 0;
  return countCodexText(block.text ?? block.content);
}

// Where a session's transcript lives, for a session whose workspace is not known -
// the CLI process list sees ids from `--resume` arguments belonging to other servers.
// The answer never changes for a live session, so it is cached: the probe walks every
// project folder, and doing that per session on every 3s poll would not be free.
// A miss is cached too, but only briefly, since a brand-new session has no file for its
// first few seconds and would otherwise be remembered as missing forever.
const sessionPathCache = new Map<string, { path: string | null; at: number }>();
const MISS_RETRY_MS = 30_000;

function locateSessionFile(sessionId: string): string | null {
  const hit = sessionPathCache.get(sessionId);
  if (hit && (hit.path !== null || Date.now() - hit.at < MISS_RETRY_MS)) return hit.path;

  let found: string | null = null;
  const root = projectsRoot();
  let names: string[];
  try { names = fs.readdirSync(root); } catch { names = []; }
  for (const name of names) {
    const full = path.join(root, name, sessionId + '.jsonl');
    try { if (fs.statSync(full).isFile()) { found = full; break; } } catch { /* not here */ }
  }
  sessionPathCache.set(sessionId, { path: found, at: Date.now() });
  return found;
}

// When the session last had anything written to it, from its transcript's mtime.
// Note this is NOT a "busy now" signal: the CLI writes at message boundaries, so a
// session that is mid-turn can sit unwritten for tens of seconds (measured: 0 writes in
// 10s on a session that was actively working). It answers "when did this last do
// something", which is all it claims.
export function sessionLastActivity(sessionId: string): number | null {
  sessionId = nativeClaudeSessionId(sessionId);
  if (!UUID_RE.test(sessionId)) return null;
  const file = locateSessionFile(sessionId);
  if (!file) return null;
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

function workspaceSessionFiles(workspaceDir: string): { dir: string; files: string[] } | undefined {
  const dir = resolveProjectDir(workspaceDir);
  if (!dir) return undefined;
  try { return { dir, files: fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')) }; } catch { return undefined; }
}

function workspaceSessionSummary(dir: string, file: string): SessionSummary | undefined {
  const id = file.slice(0, -'.jsonl'.length);
  if (!UUID_RE.test(id)) return undefined;
  const full = path.join(dir, file);
  let stat: fs.Stats;
  try { stat = fs.statSync(full); } catch { return undefined; }
  if (!stat.isFile() || stat.size === 0) return undefined;
  const meta = readSessionMeta(full);
  return { id: canonicalSessionId(id), title: meta.title || meta.firstPrompt || 'Untitled', lastPrompt: meta.lastPrompt,
    delegated: meta.delegated, updatedAt: stat.mtimeMs, lines: meta.lines };
}

export function listSessions(workspaceDir: string): SessionSummary[] {
  const listing = workspaceSessionFiles(workspaceDir);
  if (!listing) return [];
  const out = listing.files.flatMap(file => { const row = workspaceSessionSummary(listing.dir, file); return row ? [row] : []; });
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// Allow other requests to run between transcripts, including on cold metadata reads.
export async function listSessionsAsync(workspaceDir: string): Promise<SessionSummary[]> {
  const listing = workspaceSessionFiles(workspaceDir);
  if (!listing) return [];
  const out: SessionSummary[] = [];
  for (const file of listing.files) {
    await new Promise<void>(resolve => setImmediate(resolve));
    const row = workspaceSessionSummary(listing.dir, file);
    if (row) out.push(row);
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// Enumerate the workspaces the CLI has been run in. The per-project folder name
// is a lossy encoding of the cwd (encodeDir collapses ':' '\' '_' all to '-'),
// so the real path can't be decoded from it; instead we recover the exact cwd
// from the `cwd` field stored inside the transcript records. Folders are ordered
// by their most recent transcript mtime; workspaces whose path no longer exists
// on disk are dropped.
export async function listWorkspaces(): Promise<WorkspaceSummary[]> {
  const root = projectsRoot();
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return []; }
  const out: WorkspaceSummary[] = [];
  for (const name of names) {
    // Yield between directories so WS ping/pong and other messages are not starved
    // when the projects root contains many entries.
    await new Promise<void>(resolve => setImmediate(resolve));
    const dir = path.join(root, name);
    let files: Array<{ full: string; mtime: number }> = [];
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.jsonl')) continue;
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (st.isFile() && st.size > 0) files.push({ full, mtime: st.mtimeMs });
        } catch {}
      }
    } catch { continue; }
    if (!files.length) continue;
    files.sort((a, b) => b.mtime - a.mtime);
    const cwd = readCwd(files);
    if (!cwd || !fs.existsSync(cwd)) continue;
    out.push({ path: cwd, name: path.basename(cwd) || cwd, sessions: files.length, updatedAt: files[0].mtime });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// Cap the global "Recent sessions" scan: reading each transcript fully for its
// title/last-prompt is the expensive part, so we only do it for the N most-recent
// sessions across all projects (after the cheap stat-based sort).
export const MAX_GLOBAL_SESSIONS = 200;

// Enumerate recent sessions across every project the CLI has run in, newest first.
// Like listWorkspaces, the real cwd is recovered from the transcript records (the
// folder name is a lossy encoding); each session carries its workspace path so the
// UI can switch to that workspace and resume. Workspaces whose path no longer
// exists are dropped. To keep this responsive, sessions are first sorted by mtime
// from stat() alone, then only the MAX_GLOBAL_SESSIONS most recent are read for
// their title/last-prompt metadata.
export async function listAllSessions(includedIds: ReadonlySet<string> = new Set()): Promise<GlobalSessionSummary[]> {
  const root = projectsRoot();
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return []; }
  const candidates: Array<{ id: string; full: string; mtime: number; cwd: string; name: string }> = [];
  for (const name of names) {
    // Yield between directories so WS ping/pong is not starved on large project trees.
    await new Promise<void>(resolve => setImmediate(resolve));
    const dir = path.join(root, name);
    let stat: fs.Stats;
    try { stat = fs.statSync(dir); } catch { continue; }
    if (!stat.isDirectory()) continue;
    const files: Array<{ full: string; mtime: number }> = [];
    const ids: Array<{ id: string; full: string; mtime: number }> = [];
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.jsonl')) continue;
        const id = f.slice(0, -'.jsonl'.length);
        if (!UUID_RE.test(id)) continue;
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (st.isFile() && st.size > 0) {
            files.push({ full, mtime: st.mtimeMs });
            ids.push({ id: canonicalSessionId(id), full, mtime: st.mtimeMs });
          }
        } catch {}
      }
    } catch { continue; }
    if (!files.length) continue;
    files.sort((a, b) => b.mtime - a.mtime);
    const cwd = readCwd(files);
    if (!cwd || !fs.existsSync(cwd)) continue;
    const wsName = path.basename(cwd) || cwd;
    for (const e of ids) candidates.push({ ...e, cwd, name: wsName });
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const out: GlobalSessionSummary[] = [];
  for (const c of candidates.filter((candidate, index) => index < MAX_GLOBAL_SESSIONS || includedIds.has(candidate.id) || includedIds.has(nativeClaudeSessionId(candidate.id)))) {
    await new Promise<void>(resolve => setImmediate(resolve));
    const meta = readSessionMeta(c.full);
    out.push({
      id: c.id,
      title: meta.title || meta.firstPrompt || 'Untitled',
      lastPrompt: meta.lastPrompt,
      delegated: meta.delegated,
      updatedAt: c.mtime,
      lines: meta.lines,
      workspacePath: c.cwd,
      workspaceName: c.name,
    });
  }
  return out;
}

export interface DirEntry {
  name: string;
  path: string;
}

export interface DirListing {
  path: string;          // resolved directory; '' is the synthetic "This PC" level
  parent: string | null; // null at the synthetic root (no further up)
  entries: DirEntry[];   // sub-directories only
}

// Synthetic top level for the folder explorer: '' represents "This PC" - the list
// of drive roots on Windows (or '/' on POSIX). Lets the user walk up past a drive
// root to switch drives.
const DRIVES_ROOT = '';

// Probing a drive root can block for seconds: the first access to a persistent
// network mapping whose server is unreachable makes Windows try to reconnect it
// (measured 6.8s on a disconnected \\server\share before answering "missing").
// A synchronous existsSync there froze the event loop serving every client, so
// roots are probed concurrently and asynchronously, and one that has not answered
// within DRIVE_PROBE_TIMEOUT_MS is left out - it is unusable for browsing anyway.
export const DRIVE_PROBE_TIMEOUT_MS = 1500;

async function listDrives(): Promise<DirEntry[]> {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }];
  const roots: string[] = [];
  for (let c = 65; c <= 90; c++) roots.push(`${String.fromCharCode(c)}:\\`);
  const present = await Promise.all(roots.map(root => new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), DRIVE_PROBE_TIMEOUT_MS);
    fs.promises.access(root).then(() => true, () => false).then(ok => { clearTimeout(timer); resolve(ok); });
  })));
  return roots.filter((_, i) => present[i]).map(root => ({ name: root, path: root }));
}

// Resolve a path to the nearest existing directory by walking up its ancestors.
// A typo like 'C:\Users\Admi2' or a path to a file collapses to the closest real
// directory ('C:\Users'); falls back to the home directory if nothing exists.
function nearestExistingDir(p: string): string {
  let cur = p;
  for (let i = 0; i < 64; i++) {
    try { if (fs.statSync(cur).isDirectory()) return cur; } catch { /* missing */ }
    const par = path.dirname(cur);
    if (par === cur) break; // reached a filesystem root that doesn't exist
    cur = par;
  }
  return os.homedir();
}

// Parent of a path within the explorer model: a filesystem root (e.g. 'C:\' or
// '/') reports the synthetic drives root as its parent; the drives root has none.
function parentOf(p: string): string | null {
  if (p === DRIVES_ROOT) return null;
  const par = path.dirname(p);
  return par === p ? DRIVES_ROOT : par;
}

// List the immediate sub-directories of `target` for the Workspace History
// "Browse" tab. undefined target opens at the user's home directory; DRIVES_ROOT
// ('') yields the drive list. Directory-only, sorted case-insensitively; tolerates
// unreadable entries (permissions, removed media) by returning an empty list that
// is still navigable upward.
export async function listDir(target?: string): Promise<DirListing> {
  if (target === DRIVES_ROOT) {
    return { path: DRIVES_ROOT, parent: null, entries: await listDrives() };
  }
  const requested = target && target.length ? path.resolve(target) : os.homedir();
  const dir = nearestExistingDir(requested);
  const entries: DirEntry[] = [];
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      let isDir = d.isDirectory();
      if (!isDir && d.isSymbolicLink()) {
        try { isDir = fs.statSync(path.join(dir, d.name)).isDirectory(); } catch { isDir = false; }
      }
      if (isDir) entries.push({ name: d.name, path: path.join(dir, d.name) });
    }
  } catch {
    // Unreadable directory: empty listing, still navigable up via `parent`.
  }
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { path: dir, parent: parentOf(dir), entries };
}

// Map a session id to the workspace (real cwd) its transcript belongs to, by
// scanning every project folder for <id>.jsonl and recovering the cwd from the
// transcript records (the folder name is a lossy encoding of the cwd). Used by
// the ?session= deep link so the workspace can be resolved from the id alone.
// Returns null when the id is malformed, no transcript exists, or the recovered
// workspace path no longer exists on disk.
export function findWorkspaceForSession(sessionId: string): string | null {
  sessionId = nativeClaudeSessionId(sessionId);
  if (!UUID_RE.test(sessionId)) return null;
  const root = projectsRoot();
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return null; }
  for (const name of names) {
    const full = path.join(root, name, sessionId + '.jsonl');
    let stat: fs.Stats;
    try { stat = fs.statSync(full); } catch { continue; }
    if (!stat.isFile() || stat.size === 0) continue;
    const cwd = readCwd([{ full, mtime: stat.mtimeMs }]);
    return cwd && fs.existsSync(cwd) ? cwd : null;
  }
  return null;
}

// One Claude session's global summary, found by id across every project folder.
// The "All workspaces" list is capped at MAX_GLOBAL_SESSIONS, so a session older
// than that cutoff can only be reached by id through this lookup.
export function findClaudeGlobalSession(sessionId: string): GlobalSessionSummary | null {
  const native = nativeClaudeSessionId(sessionId);
  if (!UUID_RE.test(native)) return null;
  const root = projectsRoot();
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return null; }
  for (const name of names) {
    const full = path.join(root, name, native + '.jsonl');
    let stat: fs.Stats;
    try { stat = fs.statSync(full); } catch { continue; }
    if (!stat.isFile() || stat.size === 0) continue;
    const cwd = readCwd([{ full, mtime: stat.mtimeMs }]);
    if (!cwd || !fs.existsSync(cwd)) return null;
    const meta = readSessionMeta(full);
    return {
      id: canonicalSessionId(native),
      title: meta.title || meta.firstPrompt || 'Untitled',
      lastPrompt: meta.lastPrompt,
      delegated: meta.delegated,
      updatedAt: stat.mtimeMs,
      lines: meta.lines,
      workspacePath: cwd,
      workspaceName: path.basename(cwd) || cwd,
    };
  }
  return null;
}

// Recover the real cwd by scanning transcripts newest-first for the first record
// that carries a `cwd` string.
function readCwd(files: Array<{ full: string; mtime: number }>): string | null {
  for (const { full } of files) {
    const cwd = readFirstCwd(full);
    if (cwd) return cwd;
  }
  return null;
}

const CWD_CHUNK_BYTES = 64 * 1024;

// Reads only up to the first record with a `cwd`, normally in the first kilobyte. This runs
// synchronously on every ?session= connection, and reading a whole 100 MB transcript there
// blocked the daemon for up to a second per connection.
function readFirstCwd(full: string): string | null {
  let fd: number;
  try { fd = fs.openSync(full, 'r'); } catch { return null; }
  try {
    const chunk = Buffer.alloc(CWD_CHUNK_BYTES);
    let partial: Buffer[] = [];
    for (;;) {
      const size = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!size) return cwdOf(Buffer.concat(partial));
      let from = 0;
      for (let at = chunk.indexOf(10); at !== -1 && at < size; at = chunk.indexOf(10, from)) {
        const cwd = cwdOf(Buffer.concat([...partial, chunk.subarray(from, at)]));
        if (cwd) return cwd;
        partial = [];
        from = at + 1;
      }
      // Copied: the chunk buffer is reused by the next read.
      if (from < size) partial.push(Buffer.from(chunk.subarray(from, size)));
    }
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function cwdOf(line: Buffer): string | null {
  try {
    const { cwd } = JSON.parse(line.toString('utf8')) as { cwd?: unknown };
    return typeof cwd === 'string' && cwd ? cwd : null;
  } catch {
    return null;
  }
}

// A tool_result's content can be a string or an array of content blocks; flatten
// it to a single string for display.
// Image bytes are stripped here (see toolResult.ts) and fetched per click by
// readToolImage below, so replaying a session full of image reads costs kilobytes
// instead of tens of megabytes.
const stringifyResult = stringifyToolResult;

// Regex over the id the CLI assigns a tool call. Only used for comparison, never to
// build a path, but a bounded charset keeps a pathological id out of the line scan.
const TOOL_USE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * The image a tool call returned, read back out of the transcript by tool_use_id.
 *
 * This is what the model actually saw, so a preview opened months later still works
 * after the file has been renamed, moved into a package, or deleted - the case that
 * started this: `scan` wrote `out/согласие/p2.jpg/<name>.jpg`, the agent read it, then
 * moved it to `out/согласие/Согласие 2.jpg`, and the old path previewed as ENOENT.
 */
export function readToolImage(sessionId: string, workspaceDir: string, toolUseId: string): ToolImage | null {
  if (!TOOL_USE_ID_RE.test(toolUseId)) return null;
  const file = resolveSessionFile(sessionId, workspaceDir);
  if (!file || !fs.existsSync(file)) return null;
  return scanTranscriptForImage(file, toolUseId);
}

// The scan itself, decoupled from resolving which file to scan (exported so a test
// can drive it against an arbitrary file, without needing a real ~/.claude/projects
// entry). Reads the transcript as a raw Buffer rather than decoding it to a UTF-8
// string up front: measured on a real 336 MB transcript (heavy CDP screenshot use -
// each screenshot is a base64 tool_result line), fs.readFileSync(file, 'utf8')
// alone cost ~1.1s of that file's ~1.36s total, decoding bytes the scan almost never
// needs - the id is searched for at the byte level (Buffer.indexOf, itself ASCII per
// TOOL_USE_ID_RE so no multi-byte concerns for the needle) and only the matched
// line's bytes are decoded to a string before JSON.parse. A naive line-by-line
// streaming read (readline over a UTF-8-decoded stream) was tried first and measured
// SLOWER (~1.65s on the same file) - it still decodes the whole file, in smaller
// chunks, and pays extra per-line event overhead on top; the actual bottleneck is
// the decode, not "reading before we need to". Scanning for 0x0A (newline) at the
// byte level is safe in UTF-8: bytes < 0x80 never appear as part of a multi-byte
// sequence, so a raw newline byte can only ever be a genuine line break, and slicing
// on those offsets can never split a multi-byte character.
export function scanTranscriptForImage(file: string, toolUseId: string): ToolImage | null {
  let buf: Buffer;
  try { buf = fs.readFileSync(file); } catch { return null; }

  const needle = Buffer.from(toolUseId, 'utf8');
  let from = 0;
  for (;;) {
    // Cheap prefilter before JSON.parse: transcripts run to hundreds of MB and only
    // a couple of lines (the tool_use call and its tool_result) mention a given id.
    const at = buf.indexOf(needle, from);
    if (at === -1) return null;
    let start = buf.lastIndexOf(0x0a, at);
    start = start === -1 ? 0 : start + 1;
    let end = buf.indexOf(0x0a, at);
    if (end === -1) end = buf.length;
    from = end + 1;
    if (start === end) continue;
    const line = buf.toString('utf8', start, end);
    let o: { message?: { content?: unknown } };
    try { o = JSON.parse(line); } catch { continue; }
    const blocks = o.message?.content;
    if (!Array.isArray(blocks)) continue;
    for (const b of blocks as Array<Record<string, unknown>>) {
      if (b.type !== 'tool_result' || b.tool_use_id !== toolUseId) continue;
      const inner = Array.isArray(b.content) ? b.content : [b.content];
      for (const part of inner) {
        const img = imageFromBlock(part);
        if (img) return img;
      }
    }
  }
}

// Validate that a sessionId maps to a transcript file directly inside the project
// dir (no traversal), returning the resolved path or null.
function resolveSessionFile(sessionId: string, workspaceDir: string): string | null {
  sessionId = nativeClaudeSessionId(sessionId);
  if (!UUID_RE.test(sessionId)) return null;
  const dir = resolveProjectDir(workspaceDir);
  if (!dir) return null;
  const base = path.resolve(dir);
  const file = path.resolve(path.join(dir, sessionId + '.jsonl'));
  if (path.dirname(file) !== base) return null;
  return file;
}

// Parse a transcript into rendered messages, mapping nested content blocks
// (text/thinking/tool_use/tool_result/image) onto the webview's message shape.
// Consecutive assistant lines (which share a turn) merge into one message until
// the next real user input; tool_result blocks attach to their tool_use by id.
// The CLI's own placeholder strings for an assistant turn that never happened, taken from
// the bundle (`Dne` / `Zw`, declared next to `xx = "<synthetic>"`). Matching on the model
// marker alone would be enough today, but both halves are cheap and the pair is what the
// official client keys on.
const SYNTHETIC_MODEL = '<synthetic>';
const PLACEHOLDER_TEXTS = new Set(['No response requested.', '(no content)']);

function isSyntheticPlaceholder(message: { model?: string; content?: unknown } | undefined): boolean {
  if (!message || message.model !== SYNTHETIC_MODEL) return false;
  const c = message.content;
  if (!Array.isArray(c) || c.length !== 1) return false;
  const block = c[0] as { type?: string; text?: string };
  return block?.type === 'text' && typeof block.text === 'string' && PLACEHOLDER_TEXTS.has(block.text.trim());
}

// The user-role counterpart: text the CLI wrote itself and recorded as a user message -
// the note after an image Read, a slash command's expanded body, the compact-continuation
// summary. The live path reads the same thing off the stream as `isSynthetic`, which the
// CLI derives from exactly these two fields; they occur independently (703 vs 4 records
// across the 1,885 transcripts on this machine), so both have to be tested.
//
// A background task's completion prompt is CLI-authored too and carries *neither* flag;
// its mark is origin.kind, the same field cliHandler trusts on the result event. Without
// it a watch session replayed its plumbing as things the user had said: 42 raw
// `<task-notification><task-id>...` bubbles out of 115 in the reported transcript.
function isCliAuthoredUser(record: { isMeta?: unknown; isVisibleInTranscriptOnly?: unknown; origin?: unknown }): boolean {
  if (record.isMeta === true || record.isVisibleInTranscriptOnly === true) return true;
  return isTurnStartingPrompt(record);
}

// Hidden, but still the start of a new turn: the CLI woke itself to report a background
// task and answered in its own turn, so the answers on either side are not one message.
function isTurnStartingPrompt(record: { origin?: unknown }): boolean {
  return (record.origin as { kind?: string } | undefined)?.kind === 'task-notification';
}

// The prompt is hidden but its content is the only statement of why the following turn
// exists, so it is carried over as a marker block on that turn instead of being lost.
function noticeFromContent(content: unknown): TaskNotice | null {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(b => { const t = (b as { text?: unknown }).text; return typeof t === 'string' ? t : ''; }).join('\n')
    : '';
  return parseTaskNotification(text);
}

export function loadSession(sessionId: string, workspaceDir: string): ReplayMessage[] {
  const file = resolveSessionFile(sessionId, workspaceDir);
  if (!file || !fs.existsSync(file)) return [];
  let content: string;
  try { content = fs.readFileSync(file, 'utf8'); } catch { return []; }

  const messages: ReplayMessage[] = [];
  const toolById = new Map<string, ReplayTool>();
  let current: ReplayMessage | null = null;
  // Set by a notification prompt, consumed by the first assistant record after it. A real
  // user message clears it: the CLI answers some notifications with an empty turn (the
  // orphan replay on --resume), and that marker must not drift onto the turn the user
  // started next.
  let pendingNotice: TaskNotice | null = null;
  let counter = 0;
  const newId = () => `replay-${++counter}`;

  const finalize = () => {
    if (!current) return;
    current.content = (current.blocks ?? [])
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text)
      .join('');
    if (!current.thinking) delete current.thinking;
    if (!current.blocks || current.blocks.length === 0) delete current.blocks;
    messages.push(current);
    current = null;
  };

  for (const line of content.split(/\r?\n/)) {
    if (!line) continue;
    let o: { type?: string; message?: { id?: string; model?: string; content?: unknown }; isMeta?: unknown; isVisibleInTranscriptOnly?: unknown; origin?: unknown };
    try { o = JSON.parse(line); } catch { continue; }

    // The CLI patches a resumed conversation whose last message is an unanswered user
    // message by splicing in a fake assistant turn that says "No response requested."
    // (model "<synthetic>", zero tokens). It is bookkeeping, not something anyone said -
    // the official client drops it in its renderer - so a replay must not show it as a
    // reply the user never got. It is still sent to the model, which is a separate problem
    // that hiding it here does not touch: !notes/tasks/no-response-requested/notes.md
    if (o.type === 'assistant' && isSyntheticPlaceholder(o.message)) continue;

    if (o.type === 'user' && o.message) {
      const cliAuthored = isCliAuthoredUser(o);
      // A notification prompt is hidden but it is still a turn boundary: the CLI woke
      // itself and answered separately. Without this the whole watch collapses into one
      // enormous assistant message, since consecutive assistant records merge until real
      // user input. The other CLI-authored records are the opposite case - the image note
      // lands *inside* a turn, so finalizing there would split one answer in two.
      const c = o.message.content;
      if (isTurnStartingPrompt(o)) { finalize(); pendingNotice = noticeFromContent(c); }
      if (typeof c === 'string') {
        if (c.trim() && !cliAuthored) { finalize(); pendingNotice = null; messages.push({ id: newId(), role: 'user', content: c }); }
        continue;
      }
      if (!Array.isArray(c)) continue;
      const texts: string[] = [];
      const images: Array<{ data: string; mediaType: string }> = [];
      for (const b of c as Array<Record<string, unknown>>) {
        if (b.type === 'text' && typeof b.text === 'string') {
          if (!cliAuthored) texts.push(b.text);
        } else if (b.type === 'image' && (b.source as { type?: string })?.type === 'base64') {
          const src = b.source as { data: string; media_type: string };
          images.push({ data: src.data, mediaType: src.media_type });
        } else if (b.type === 'tool_result') {
          const call = toolById.get(b.tool_use_id as string);
          if (call) {
            call.result = stringifyResult(b.content);
            if (b.is_error) call.error = true;
          }
        }
      }
      // Only text/image blocks are real user input; a pure tool_result line is the
      // synthetic results message and must not create a user bubble. An image survives a
      // CLI-authored record on purpose: a `/skill` invocation with an image pasted
      // alongside it is recorded as one isMeta message holding the expanded skill body and
      // the user's own image, so dropping the record whole would lose the image.
      if (texts.length || images.length) {
        finalize();
        pendingNotice = null;
        messages.push({ id: newId(), role: 'user', content: texts.join('\n'), images: images.length ? images : undefined });
      }
    } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      if (!current) {
        current = { id: o.message!.id || newId(), role: 'assistant', content: '', thinking: '', blocks: [], outcome: 'success' };
        if (pendingNotice) { current.blocks!.push({ type: 'bg_notice', notice: pendingNotice }); pendingNotice = null; }
      }
      for (const b of o.message!.content as Array<Record<string, unknown>>) {
        if (b.type === 'thinking' && typeof b.thinking === 'string') {
          current.thinking = (current.thinking ?? '') + b.thinking;
        } else if (b.type === 'text' && typeof b.text === 'string') {
          current.blocks!.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool_use') {
          const call: ReplayTool = { id: b.id as string, name: b.name as string, input: (b.input as Record<string, unknown>) ?? {} };
          current.blocks!.push({ type: 'tool', call });
          toolById.set(call.id, call);
        }
      }
    }
  }
  // Every reply finalized so far ended at a turn boundary, a hidden notification included, so an MCP call
  // in it that never got a result never will. It is settled on the call after all results have joined: a
  // reply over 128 KiB is split into segments and only the last one keeps the reply's outcome
  // (sessionPages.ts). The reply still open at the end of the file may be running and is left alone.
  const ended = messages.length;
  finalize();
  for (const message of messages.slice(0, ended)) for (const block of message.blocks ?? []) {
    if (block.type === 'tool' && typeof block.call.name === 'string' && block.call.name.startsWith('mcp__') && block.call.result === undefined) block.call.error = true;
  }
  return messages;
}

// Rename a session by appending a fresh `custom-title` line to its transcript.
// This matches the official client's manual-rename format, so the new name shows
// up there too; readSessionMeta() keeps the last `custom-title` (which outranks
// `ai-title`), so the appended line wins on the next listSessions() without
// rewriting the (potentially large) file. Returns whether the title was written.
export function renameSession(sessionId: string, workspaceDir: string, rawTitle: string): boolean {
  const file = resolveSessionFile(sessionId, workspaceDir);
  if (!file || !fs.existsSync(file)) return false;
  // Single-line JSON record: strip newlines and cap length.
  const title = rawTitle.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  if (!title) return false;
  const record = JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: nativeClaudeSessionId(sessionId) });
  try {
    // The record must be a complete line. The CLI may still be appending to this
    // transcript (renaming a session mid-turn is normal), and without the trailing
    // newline its next record lands on the same line - both become unparseable, so
    // the rename is silently lost and one CLI record is destroyed with it. The
    // leading newline is only needed when the file does not already end with one.
    fs.appendFileSync(file, (endsWithNewline(file) ? '' : '\n') + record + '\n');
    return true;
  } catch {
    return false;
  }
}

// Whether the file's last byte is a newline (empty file counts as terminated).
function endsWithNewline(file: string): boolean {
  const size = fs.statSync(file).size;
  if (size === 0) return true;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, size - 1);
    return buf[0] === 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

// Delete a session transcript and its sibling data folder (if present). Returns
// whether the .jsonl was removed.
export function deleteSession(sessionId: string, workspaceDir: string): boolean {
  const file = resolveSessionFile(sessionId, workspaceDir);
  if (!file) return false;
  const base = path.dirname(file);
  let removed = false;
  try { if (fs.existsSync(file)) { fs.rmSync(file); removed = true; } } catch {}
  const sub = path.resolve(path.join(base, nativeClaudeSessionId(sessionId)));
  if (path.dirname(sub) === base) {
    try { if (fs.existsSync(sub)) fs.rmSync(sub, { recursive: true, force: true }); } catch {}
  }
  return removed;
}
