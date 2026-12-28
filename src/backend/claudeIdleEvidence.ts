import type { ChildProcess } from 'child_process';
import { canonicalSessionId } from '../shared/sessionId';

// Provider facts behind the owner's Claude import (A8-a). `cliDone`, `currentProc` and `autonomousTurn` are
// display and reuse state that Stop, errors, detaches and the recovery hook also write, so the proof reads only
// what this module records from provider events: every process spawned for the session has closed, and the entry's
// last turn ended with its own `result`.
type Entry = { sessionId: string | undefined; workspaceDir?: string; currentProc?: unknown };

// Open processes are held per daemon, not per entry: an entry can be evicted or cleared while its process stays
// open (a failed kill), and the conversation can reopen on a new entry. A record keeps every session its process
// served (the session it was started on with `--resume`, and the session each init named) until its own `close`,
// and also follows the entry. An empty set means "not learned yet", not "serves nothing": a blank start has not sent
// a valid init yet, or was detached before it (a detached process is not read), so such a process refuses every
// Claude import while it is open. Only a Claude ID in its exact canonical form (lowercase `claude:` and a lowercase
// UUID, as the CLI writes it) counts as learned: every comparison after this one is exact.
const open = new Map<ChildProcess, { entry: Entry; sessions: Set<string> }>();
const CLAUDE_ID = /^claude:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const learned = (session: unknown): session is string => typeof session === 'string' && CLAUDE_ID.test(session);
// The session the entry's last terminal result belongs to; absent while a turn runs or before any result.
const ended = new WeakMap<Entry, string | undefined>();
// Entries whose last user frame has not been answered by a result of its own yet.
const userFramePending = new WeakSet<Entry>();

/** `startedOn` is the session passed with `--resume`, or undefined for a blank start; never the entry's ID. */
export function noteClaudeProcess(entry: Entry, proc: ChildProcess, startedOn?: string): void {
  const seed = canonicalSessionId(startedOn);
  open.set(proc, { entry, sessions: new Set(learned(seed) ? [seed] : []) });
  proc.once('close', () => open.delete(proc));
}
/**
 * The CLI named its conversation: the process that sent the init served that session until it closes. The event is
 * untyped at runtime, so anything but a Claude ID leaves the record as it was ("not learned yet" stays unknown).
 */
export function noteClaudeProcessSession(proc: ChildProcess | undefined, session: unknown): void {
  if (proc && learned(session)) open.get(proc)?.sessions.add(session);
}
export function noteClaudeTurnStart(entry: Entry): void { ended.delete(entry); }
/** A user (or Argus) message was written to the CLI: only a result that is not a notification mini-turn answers it. */
export function noteClaudeUserFrame(entry: Entry): void { userFramePending.add(entry); }
export function noteClaudeTurnResult(entry: Entry, event: Record<string, unknown>): void {
  const notification = (event.origin as { kind?: string } | undefined)?.kind === 'task-notification';
  if (notification && userFramePending.has(entry)) return;
  if (!notification) userFramePending.delete(entry);
  ended.set(entry, entry.sessionId);
}
export type ClaudeBlockingProcess = { pid: number | undefined; workspace: string | undefined; attached: boolean; sessions: string[] };
/** Open processes that keep `session` unproven: one that served it, one whose entry carries it, one with no session learned. */
export function claudeBlockingProcesses(session: string): ClaudeBlockingProcess[] {
  const blocking: ClaudeBlockingProcess[] = [];
  for (const [proc, record] of open) {
    if (record.sessions.size && !record.sessions.has(session) && record.entry.sessionId !== session) continue;
    blocking.push({ pid: proc.pid, workspace: record.entry.workspaceDir, attached: record.entry.currentProc === proc, sessions: [...record.sessions] });
  }
  return blocking;
}
/** True only after this entry recorded a terminal result for `session` and no open process keeps the session unproven. */
export function claudeProviderIdle(entry: Entry, session: string): boolean {
  if (!ended.has(entry) || ended.get(entry) !== session) return false;
  return claudeBlockingProcesses(session).length === 0;
}
