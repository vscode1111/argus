import { readConfig } from './config';
import type { TurnInput } from './providers/types';

const MAX_PATTERNS = 20;
export const LONG_BUILD_TIMEOUT_KIND = 'codex-long-build-timeout';
export const STOP_FAILURE_KIND = 'codex-stop-failed';
const MAX_PATTERN_LENGTH = 200;
const MAX_PATTERN_TEXT_LENGTH = 4096;

export function parseErrorRetryPatterns(value: unknown): { patterns: RegExp[]; error?: string } {
  if (typeof value !== 'string' || value.length > MAX_PATTERN_TEXT_LENGTH) return { patterns: [], error: 'Error patterns must be text of at most 4096 characters' };
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length > MAX_PATTERNS) return { patterns: [], error: 'Use at most 20 error patterns' };
  const patterns: RegExp[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.length > MAX_PATTERN_LENGTH) return { patterns: [], error: `Error pattern ${index + 1} exceeds 200 characters` };
    try { patterns.push(new RegExp(line, 'i')); }
    catch { return { patterns: [], error: `Error pattern ${index + 1} is not a valid regular expression` }; }
  }
  return { patterns };
}

interface ErrorRetryDeps {
  broadcast: (message: string) => void;
  getLastMessage: () => TurnInput | null;
  /** `refused` is called when the retry is refused before its write and still owns the held failure; true if it published it. */
  retry: (input: TurnInput, refused?: () => boolean) => void;
  log: (message: string) => void;
  /** The session ends a held failure itself (Antigravity): a refused Retry publishes it, a cancel ends it. Otherwise it
   * stays held as before. */
  ownsHeldFailure?: () => boolean;
}

export interface ErrorRetryController {
  readonly pending: boolean;
  broadcast: (message: string) => void;
  cancel: (finishTurn: boolean, running?: boolean) => boolean;
  beginTurn: () => void;
  /** A manual Retry starts, in a session that owns its failure (Antigravity): written, it replaces the scheduled retry;
   * refused before its write, the countdown is dropped (`release` publishes the held error first). A countdown that ends
   * while it prepares waits for it instead of starting a competing attempt. Other sessions keep the countdown untouched,
   * as before (follow-up SP-F5b). */
  manual: () => { written: () => void; refused: () => void };
  /** The Retry was refused before its write: publish the held error outside the retry loop. No done: nothing completed. */
  release: () => boolean;
}

export function createErrorRetry(deps: ErrorRetryDeps): ErrorRetryController {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let ignoreLateTerminal = false;
  let held: string | undefined;
  let manualRetries = 0;
  let due: TurnInput | undefined;
  const owns = () => deps.ownsHeldFailure?.() === true;

  // A held failure never disappears without one end: with `finishTurn` (Stop, a new input, a selection change) it ends
  // as interrupted, like a cancelled countdown; `/clear` passes false and stays silent. True only when the countdown was
  // all that ran: a preparing retry of a session that owns its failure still has to be stopped by the caller.
  // `running` (a new input or a selection change while the runtime is active) stops nothing, so a session that owns its
  // failure keeps it held: the running work's own outcome, its turn or its released error, is the one end, as on base.
  function cancel(finishTurn: boolean, running = false): boolean {
    const counting = timer !== undefined;
    if (running && owns()) {
      if (timer) clearTimeout(timer);
      timer = undefined;
      due = undefined;
      if (counting) attempts = 0;
      return false;
    }
    const ended = counting || owns() && (due !== undefined || held !== undefined);
    if (timer) clearTimeout(timer);
    timer = undefined;
    due = undefined;
    held = undefined;
    if (!ended) return false;
    attempts = 0;
    ignoreLateTerminal = true;
    if (finishTurn) deps.broadcast(JSON.stringify({ type: 'done', interrupted: true }));
    return counting && !(manualRetries > 0 && owns());
  }

  function beginTurn(): void { ignoreLateTerminal = false; }

  function supersede(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    due = undefined;
    attempts = 0;
  }

  function manual() {
    if (!owns()) return { written: () => {}, refused: () => {} };
    manualRetries++;
    let settled = false;
    const settle = () => !settled && (settled = true, manualRetries--, true);
    return {
      written: () => { if (settle()) supersede(); },
      refused: () => {
        if (!settle()) return;
        if (owns()) { supersede(); return; }
        if (due && !manualRetries) { const input = due; due = undefined; deps.retry(input, release); }
      },
    };
  }

  function release(): boolean {
    if (!held) return false;
    const message = held;
    supersede();
    held = undefined;
    ignoreLateTerminal = true;
    deps.broadcast(message);
    return true;
  }

  function broadcast(message: string): void {
    let event: { type?: string; text?: string; errorKind?: string };
    try { event = JSON.parse(message); }
    catch { deps.broadcast(message); return; }
    // A turn that starts owns its own outcome; the failure held for a retry is no longer the one to publish.
    if (event.type === 'thinking_start' || event.type === 'message') { ignoreLateTerminal = false; held = undefined; }
    if ((event.type === 'error' || event.type === 'done') && (timer || ignoreLateTerminal)) return;
    if (event.type === 'error' && typeof event.text === 'string' &&
      event.errorKind !== LONG_BUILD_TIMEOUT_KIND && event.errorKind !== STOP_FAILURE_KIND) {
      const config = readConfig();
      const { patterns } = parseErrorRetryPatterns(config.errorRetryPatterns);
      const maxRetries = Number.isFinite(config.errorRetryMaxRetries) ? Math.min(20, Math.max(0, Math.floor(config.errorRetryMaxRetries))) : 0;
      const input = deps.getLastMessage();
      const errorText = event.text.slice(0, 4000);
      if (config.watchdogEnabled && input && attempts < maxRetries && patterns.some(pattern => pattern.test(errorText))) {
        const delaySeconds = Number.isFinite(config.errorRetryDelay) ? Math.min(3600, Math.max(1, config.errorRetryDelay)) : 10;
        const attempt = ++attempts;
        deps.log(`Error retry ${attempt}/${maxRetries} in ${delaySeconds}s`);
        deps.broadcast(JSON.stringify({ type: 'retry_status', attempt, maxRetries, delayMs: delaySeconds * 1000, errorRetry: true }));
        held = message;
        timer = setTimeout(() => {
          timer = undefined;
          if (manualRetries) due = { ...input, _silent: true };
          else deps.retry({ ...input, _silent: true }, release);
        }, delaySeconds * 1000);
        return;
      }
    }
    if (event.type === 'error' || event.type === 'done') held = undefined;
    if (event.type === 'done') { attempts = 0; ignoreLateTerminal = true; }
    deps.broadcast(message);
  }

  return { broadcast, cancel, beginTurn, manual, release, get pending() { return timer !== undefined; } };
}
