/**
 * Argus session IDs carry their provider: `codex:<thread>` and `claude:<uuid>`.
 *
 * The Claude CLI itself knows only the bare UUID (its transcript file name and its
 * `--resume` argument), and records written before the prefix existed hold bare UUIDs
 * too. So every ID entering Argus goes through `canonicalSessionId`, and only the code
 * that talks to the Claude CLI or its transcripts strips the prefix again with
 * `nativeClaudeSessionId`.
 */
export const CLAUDE_SESSION_PREFIX = 'claude:';
export const ANTIGRAVITY_SESSION_PREFIX = 'antigravity:';
const BARE_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** A bare Claude UUID becomes `claude:<uuid>`; anything else is returned unchanged. */
export function canonicalSessionId<T>(id: T): T {
  return (typeof id === 'string' && BARE_UUID.test(id) ? CLAUDE_SESSION_PREFIX + id : id) as T;
}

/** The ID the Claude CLI and its transcript files use. */
export function nativeClaudeSessionId(id: string): string {
  return id.startsWith(CLAUDE_SESSION_PREFIX) ? id.slice(CLAUDE_SESSION_PREFIX.length) : id;
}

export function isClaudeSessionId(id: string): boolean {
  return id.startsWith(CLAUDE_SESSION_PREFIX) || BARE_UUID.test(id);
}

/** The ID the Antigravity CLI uses. */
export function nativeAntigravitySessionId(id: string): string {
  return id.startsWith(ANTIGRAVITY_SESSION_PREFIX) ? id.slice(ANTIGRAVITY_SESSION_PREFIX.length) : id;
}

export function isAntigravitySessionId(id: string): boolean {
  return id.startsWith(ANTIGRAVITY_SESSION_PREFIX);
}

export function sameSessionId(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && canonicalSessionId(a) === canonicalSessionId(b);
}
