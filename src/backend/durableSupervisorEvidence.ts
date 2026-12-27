import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import * as path from 'node:path';
import { SupervisorEvidence } from './supervisorEvidence';
import type { SuperOwner, SuperOwnership } from './superOwnership';
import { reserveDurableLaunch, sealDurableInventory, verifyDurableInventory, verifyDurableLaunch, type DurableLaunch } from './supervisorDurableEvidence';

/** Programmatic Windows route. The observer is a separate detached process. */
export class DurableSupervisorEvidence extends SupervisorEvidence {
  private readonly childrenByLaunch = new WeakMap<ChildProcess, DurableLaunch>();
  private readonly durableListeners = new Set<() => void>();
  constructor(private readonly file: string, private readonly durableOwner: SuperOwner) { super(durableOwner); }
  matchesStore(store: SuperOwnership): boolean { return store.matchesFile(this.file); }

  override spawn(helper: string, command: string, args: readonly string[], options: SpawnOptionsWithoutStdio = {}): ChildProcessWithoutNullStreams {
    if (this.isSealed()) throw Error('supervisor_generation_sealed');
    if (process.platform !== 'win32' || !path.win32.isAbsolute(helper) || !statSync(helper).isFile()) throw Error('supervisor_unavailable');
    const identity = execFileSync(helper, ['--argus-owner-identity-v1'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    if (!new RegExp(`^${process.pid}:[0-9]+$`).test(identity)) throw Error('supervisor_owner_identity_unavailable');
    const { launch, token } = reserveDurableLaunch(this.file, this.durableOwner, randomUUID());
    const { argv0: _argv0, windowsVerbatimArguments, ...observerOptions } = options;
    const request = { ...launch, token, database: this.file, helper, command, args: [...args], parentIdentity: identity, sealOnOwnerLoss: true,
      windowsVerbatimArguments: windowsVerbatimArguments === true };
    const child = spawn(process.execPath, [path.join(__dirname, 'supervisorDurableEvidence.js'), JSON.stringify(request)], {
      ...observerOptions, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    this.childrenByLaunch.set(child, launch);
    child.on('close', () => { for (const listener of this.durableListeners) listener(); });
    return child;
  }

  override provesProcessEnd(child: ChildProcess): boolean {
    const launch = this.childrenByLaunch.get(child);
    if (!launch) return false;
    try { return verifyDurableLaunch(this.file, launch); } catch { return false; }
  }

  override onChange(listener: () => void): () => void { this.durableListeners.add(listener); return () => this.durableListeners.delete(listener); }
  override seal(): void {
    if (this.isSealed()) return;
    if (!sealDurableInventory(this.file, this.durableOwner)) throw Error('durable_inventory_seal_failed');
    super.seal();
  }
  override quiescent(): boolean { return this.isSealed() && verifyDurableInventory(this.file, this.durableOwner); }
  override sealedWithoutLaunch(): boolean { return false; }
  override verify(session: string, previous: Readonly<SuperOwner> | undefined): boolean {
    return !!previous && session === this.durableOwner.sessionId && this.matches(previous) && this.quiescent();
  }
}
