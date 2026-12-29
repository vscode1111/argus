import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { requireWritableInput } from './nativeInput';
import { existsSync, statSync } from 'fs';
import * as path from 'path';
import { killProc } from '../cli';
import { resolveCodexBinary } from './executable';
import { noteCliLaunch } from '../cliLaunchCount';
import { readServerVersion } from '../version';
import { agentEnvironment } from '../agentEnvironment';
import { inWatchdogConfigBatch } from '../config';
import type { SessionState } from '../sessionState';
import type { HubWriteGate } from '../hubInterlock';
import { providerCommand, providerNetworkEnvironment, vpnMode } from '../providerVpn';
import type { ProviderVpnMode } from '../../shared/providerVpn';
import { providerEndProven, recordTrustedProviderLaunch, SupervisorEvidence } from '../supervisorEvidence';
import { DurableSupervisorEvidence } from '../durableSupervisorEvidence';
import type { SuperOwner, SuperOwnership } from '../superOwnership';
import type { AgentSession } from './types';

export interface CodexOwnershipBinding {
  owner: Readonly<SuperOwner>;
  evidence: SupervisorEvidence;
  store: SuperOwnership;
  onDispose?(state: SessionState, runtime: AgentSession): void;
  deferDispose?(state: SessionState, runtime: AgentSession, finish: () => void): boolean;
}

// Full conversation replies include tool output and can exceed 32 MiB.
const MAX_PROVIDER_FRAME_CHARS = 128 * 1024 * 1024;

export class ProviderRequestError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

export type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}
export function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
export function string(value: unknown): string { return typeof value === 'string' ? value : ''; }

// Bidirectional JSONL RPC. A server request is NOT a notification: it needs one response.
export class AppServerRpc {
  private proc?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private nextId = 0;
  private buffer = '';
  private closed = false;
  private pending = new Map<number, { resolve: (value: JsonObject) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  onMessage: (method: string, params: JsonObject, id?: string | number) => void = () => {};
  onFailure: (error: Error) => void = () => {};
  get pid(): number | undefined { return this.proc?.pid; }
  launchMode?: ProviderVpnMode;

  observeProviderEnd(gate: HubWriteGate): void {
    const proc = this.proc;
    if (proc) gate.observeProviderEnd?.(proc, () => providerEndProven(proc, this.ownership?.evidence));
  }

  constructor(private readonly binary = resolveCodexBinary(), private readonly args = ['app-server'],
    private readonly agent?: Pick<SessionState, 'agentToken' | 'agentScopeToken' | 'daemonPort' | 'sessionId'>,
    private readonly ownership?: CodexOwnershipBinding) {}

  private checkOwnership(): void {
    if (this.ownership && (!this.agent || this.agent.sessionId !== this.ownership.owner.sessionId ||
      !this.ownership.evidence.matches(this.ownership.owner) || !this.ownership.store.isActive(this.ownership.owner) ||
      this.ownership.store.isInventoried(this.ownership.owner) && (!(this.ownership.evidence instanceof DurableSupervisorEvidence) ||
        !this.ownership.evidence.matchesStore(this.ownership.store)))) throw new Error('Codex session ownership unavailable');
  }

  start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = this.initialize();
    return this.ready;
  }

  private async initialize(): Promise<void> {
    if (this.closed) throw new Error('Provider connection is closed');
    this.checkOwnership();
    const env = agentEnvironment(this.agent);
    if (process.platform === 'win32') {
      const gitBashDir = path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin');
      if (existsSync(path.win32.join(gitBashDir, 'bash.exe'))) {
        const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
        env[pathKey] = `${gitBashDir};${process.env[pathKey] || ''}`;
      }
    }
    const mode = this.launchMode = vpnMode('codex');
    const command = providerCommand('codex', mode, this.binary, this.args);
    const supervisor = process.platform === 'win32' ? process.env.ARGUS_CODEX_SUPERVISOR : undefined;
    if (supervisor !== undefined) {
      let available = false;
      try { available = path.win32.isAbsolute(supervisor) && statSync(supervisor).isFile(); } catch { /* unavailable */ }
      if (!available || command.shell) throw new Error('Configured Codex supervisor is unavailable');
    }
    if (this.ownership && (supervisor === undefined || command.shell)) throw new Error('Codex session ownership requires a Windows supervisor');
    const options = { windowsHide: true, shell: supervisor !== undefined ? false : command.shell, env: providerNetworkEnvironment(mode, env) };
    this.proc = this.ownership
      ? this.ownership.evidence.spawn(supervisor!, command.binary, command.args, options)
      : supervisor !== undefined
        ? SupervisorEvidence.spawnOrdinary(supervisor, [command.binary, ...command.args], options)
        : spawn(command.binary, command.args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    if (supervisor !== undefined) recordTrustedProviderLaunch(this.proc, command.binary);
    if (this.proc.pid) noteCliLaunch('codex');
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => inWatchdogConfigBatch(() => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        if (end > MAX_PROVIDER_FRAME_CHARS) return this.fail(new Error('Provider frame exceeds the size limit'));
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        try { this.receive(object(JSON.parse(line))); }
        catch { this.fail(new Error('Invalid provider protocol message')); break; }
      }
      if (this.buffer.length > MAX_PROVIDER_FRAME_CHARS) this.fail(new Error('Provider frame exceeds the size limit'));
    }));
    // Never relay raw stderr: runtimes may include private configuration in diagnostics.
    this.proc.stderr.resume();
    this.proc.on('error', () => this.fail(new Error(mode !== 'normal' ? 'Cannot start Codex through the protected route launcher.' : 'Cannot start Codex. Install its CLI or set ARGUS_CODEX_BIN on the server.')));
    this.proc.on('close', () => this.fail(new Error(mode !== 'normal' ? 'The protected Codex process exited. Check the selected route and retry.' : 'Provider process exited. Reopen the conversation before retrying.')));
    await this.request('initialize', { clientInfo: { name: 'argus', version: readServerVersion() || '0.0.0' } });
    this.write({ method: 'initialized' });
  }

  request(method: string, params: JsonObject = {}, beforeWrite?: () => void, afterWrite?: () => void, onResult?: (result: JsonObject) => void): Promise<JsonObject> {
    if (this.closed) return Promise.reject(new Error('Provider connection is closed'));
    if ((method.startsWith('account/') || method === 'model/list') && this.launchMode !== vpnMode('codex')) {
      return Promise.reject(new Error('Codex VPN mode changed. Retry the provider request.'));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Provider request timed out: ${method}. Its execution status may be unknown.`));
      }, 30_000);
      // A terminal notification can be in the same stdout chunk as this reply.
      // Record correlated proof synchronously, before the parser consumes the next frame.
      this.pending.set(id, { reject, timer, resolve: onResult ? result => {
        try {
          onResult(result);
          resolve(result);
        } catch (error) { reject(error); }
      } : resolve });
      try { this.write({ id, method, params }, beforeWrite, afterWrite); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  respond(id: string | number, result: JsonObject): void { this.write({ id, result }); }
  reject(id: string | number): void { this.write({ id, error: { code: -32601, message: 'This interaction is not supported by Argus' } }); }

  private write(message: JsonObject, beforeWrite?: () => void, afterWrite?: () => void): void {
    this.checkOwnership();
    const frame = JSON.stringify(message) + '\n';
    if (this.closed || this.proc?.killed) throw new Error('Provider connection is closed');
    const input = requireWritableInput(this.proc?.stdin);
    beforeWrite?.();
    input.write(frame, error => { if (error) this.fail(new Error('Provider input pipe closed')); });
    afterWrite?.();
  }

  private receive(message: JsonObject): void {
    if (typeof message.method === 'string') {
      const id = typeof message.id === 'number' || typeof message.id === 'string' ? message.id : undefined;
      this.onMessage(message.method, object(message.params), id);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) {
      const error = object(message.error);
      pending.reject(new ProviderRequestError(string(error.message) || 'Provider request failed', typeof error.code === 'number' ? error.code : undefined));
    }
    else pending.resolve(object(message.result));
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.dispose();
    this.onFailure(error);
  }

  dispose(nonBlocking = false, graceful = false): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Provider connection closed')); }
    this.pending.clear();
    if (this.proc && this.proc.exitCode == null && this.proc.signalCode == null) {
      if (graceful) this.proc.stdin.end();
      else if (nonBlocking && process.platform === 'win32' && this.proc.pid)
        execFile('taskkill', ['/T', '/F', '/PID', String(this.proc.pid)], { windowsHide: true }, () => {});
      else killProc(this.proc);
    }
  }
}
