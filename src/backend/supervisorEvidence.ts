import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { statSync } from 'node:fs';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { readConfigFile } from './config';
import type { SuperOwner } from './superOwnership';

const FRAME = Buffer.from('ARGUS_JOB_EMPTY_V1\n', 'ascii');
type LaunchEvidence = { valid: boolean; finished: boolean };
const ordinaryLaunches = new WeakMap<ChildProcess, LaunchEvidence>();
const trustedProviderLaunches = new WeakSet<ChildProcess>();

export function recordTrustedProviderLaunch(child: ChildProcess, executable: string): void {
  // Only an owner entry grants trust: resolver discovery shows how a binary was found, not where it runs a turn.
  if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(executable)) return;
  try {
    const allowed = readConfigFile().trustedProviderBinaries;
    if (!Array.isArray(allowed) || !allowed.includes(executable)) return;
  } catch { return; }
  // Trust assumes this provider binary does not hand an admitted turn to a process outside its job.
  trustedProviderLaunches.add(child);
}


export function providerEndProven(child: ChildProcess, evidence?: SupervisorEvidence): boolean {
  if (!trustedProviderLaunches.has(child)) return false;
  if (evidence) return evidence.provesProcessEnd(child);
  const state = ordinaryLaunches.get(child);
  return state?.finished === true && state.valid;
}

/** A single generation's launches. The caller must keep exactly one group per generation. */
export class SupervisorEvidence {
  private readonly owner: Readonly<SuperOwner>;
  private readonly launches: LaunchEvidence[] = [];
  private readonly children = new WeakMap<ChildProcess, LaunchEvidence>();
  private sealed = false;
  private readonly listeners = new Set<() => void>();

  constructor(owner: SuperOwner) {
    if (!owner.active || !owner.sessionId || !owner.owner || !owner.generation) throw Error('invalid_supervisor_owner');
    this.owner = Object.freeze({ ...owner });
  }

  matches(owner: Readonly<SuperOwner>): boolean {
    return owner.active && owner.sessionId === this.owner.sessionId && owner.owner === this.owner.owner && owner.generation === this.owner.generation;
  }
  isSealed(): boolean { return this.sealed; }
  quiescent(): boolean { return this.launches.length > 0 && this.launches.every(launch => launch.finished && launch.valid); }
  // A launch is recorded before spawn is attempted, including an uncertain failure.
  sealedWithoutLaunch(): boolean { return this.sealed && this.launches.length === 0; }
  provesProcessEnd(child: ChildProcess): boolean {
    const state = this.children.get(child);
    return state?.finished === true && state.valid;
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private changed(): void { for (const listener of this.listeners) listener(); }

  // Only pass a trusted supervisor executable. The caller is responsible for legacy-host exclusion.
  spawn(helper: string, command: string, args: readonly string[], options: SpawnOptionsWithoutStdio = {}): ChildProcessWithoutNullStreams {
    if (this.sealed) throw Error('supervisor_generation_sealed');
    if (process.platform !== 'win32' || !path.win32.isAbsolute(helper) || !statSync(helper).isFile()) throw Error('supervisor_unavailable');
    const state = { valid: false, finished: false };
    // A failed or thrown launch must prevent the group from proving quiescence.
    this.launches.push(state);
    const child = SupervisorEvidence.spawnWithEvidence(helper, [command, ...args], options, state, () => this.changed());
    this.children.set(child, state);
    return child;
  }

  // The caller has validated the configured Windows supervisor.
  static spawnOrdinary(helper: string, args: readonly string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams {
    const state = { valid: false, finished: false };
    const child = this.spawnWithEvidence(helper, args, options, state);
    ordinaryLaunches.set(child, state);
    return child;
  }

  private static spawnWithEvidence(helper: string, args: readonly string[], options: SpawnOptionsWithoutStdio,
    state: LaunchEvidence, changed: () => void = () => {}): ChildProcessWithoutNullStreams {
    const child = spawn(helper, args, {
      ...options, shell: false, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...(options.env ?? process.env), ARGUS_SUPERVISOR_EVIDENCE_FD: '3' },
    }) as ChildProcessWithoutNullStreams;
    const pipe = child.stdio[3] as Readable | null;
    if (!pipe) return child;
    let bytes = Buffer.alloc(0), invalid = false, ended = false;
    pipe.on('data', (chunk: Buffer) => {
      if (invalid || ended) return;
      if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > FRAME.length) { invalid = true; return; }
      bytes = Buffer.concat([bytes, chunk]);
    });
    pipe.on('end', () => {
      ended = true;
      state.finished = true;
      state.valid = !invalid && bytes.equals(FRAME);
      changed();
    });
    pipe.on('error', () => { invalid = true; state.valid = false; changed(); });
    pipe.on('close', () => { if (!ended) { invalid = true; state.valid = false; } });
    child.on('error', () => { invalid = true; state.valid = false; });
    child.on('close', () => { if (!ended) { invalid = true; state.valid = false; } });
    return child;
  }

  // Once sealed, no more retries or continuations may be launched in this generation.
  seal(): void { this.sealed = true; }

  verify(session: string, previous: Readonly<SuperOwner> | undefined): boolean {
    return this.sealed && !!previous && previous.active && session === this.owner.sessionId &&
      previous.sessionId === this.owner.sessionId && previous.generation === this.owner.generation &&
      previous.owner === this.owner.owner && this.launches.length > 0 &&
      this.quiescent();
  }
}
