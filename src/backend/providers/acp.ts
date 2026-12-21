import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { requireWritableInput } from './nativeInput';
import { killProc } from '../cli';
import { resolveAntigravityBinary } from './executable';
import { noteCliLaunch } from '../cliLaunchCount';
import { readServerVersion } from '../version';
import { agentEnvironment } from '../agentEnvironment';
import type { SessionState } from '../sessionState';
import { ProviderRequestError, object, string, type JsonObject } from './rpc';

const MAX_PROVIDER_FRAME_CHARS = 128 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface AcpRequestOptions {
  timeoutMs?: number;
  beforeWrite?: () => void;
  afterWrite?: () => void;
}

/**
 * Bidirectional ACP v1 JSON-RPC 2.0 client over stdio NDJSON.
 * Long-running turn requests (`session/prompt`) pass `timeoutMs: 0` because
 * they remain open until the turn finishes or `session/cancel` settles them.
 */
export class AcpRpc {
  private proc?: ChildProcessWithoutNullStreams;
  private ready?: Promise<JsonObject>;
  private nextId = 0;
  private buffer = '';
  private closed = false;
  private pending = new Map<number, {
    resolve: (value: JsonObject) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
  }>();

  capabilities: JsonObject = {};
  onMessage: (method: string, params: JsonObject, id?: string | number) => void = () => {};
  onFailure: (error: Error) => void = () => {};
  get pid(): number | undefined { return this.proc?.pid; }
  get isClosed(): boolean { return this.closed; }

  constructor(
    private readonly binary = resolveAntigravityBinary(),
    private readonly args = ['acp', '--process-per-session'],
    private readonly cwd?: string,
    private readonly agent?: Pick<SessionState, 'agentToken' | 'agentScopeToken' | 'daemonPort' | 'sessionId'>,
  ) {}

  start(): Promise<JsonObject> {
    if (this.ready) return this.ready;
    this.ready = this.initialize();
    return this.ready;
  }

  private async initialize(): Promise<JsonObject> {
    if (this.closed) throw new Error('Antigravity ACP connection is closed');
    const env = agentEnvironment(this.agent);
    this.proc = spawn(this.binary, this.args, {
      cwd: this.cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (this.proc.pid) noteCliLaunch('antigravity');
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        if (end > MAX_PROVIDER_FRAME_CHARS) {
          this.fail(new Error('Provider frame exceeds the size limit'));
          return;
        }
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        try {
          this.receive(object(JSON.parse(line)));
        } catch {
          this.fail(new Error('Invalid provider protocol message'));
          break;
        }
      }
      if (this.buffer.length > MAX_PROVIDER_FRAME_CHARS) {
        this.fail(new Error('Provider frame exceeds the size limit'));
      }
    });
    // Never relay raw stderr: runtimes may include private configuration in diagnostics.
    this.proc.stderr.resume();
    this.proc.on('error', () => {
      this.fail(new Error('Cannot start Antigravity. Install agy CLI or set ARGUS_AGY_BIN on the server.'));
    });
    this.proc.on('exit', () => {
      this.fail(new Error('Antigravity process exited. Reopen or retry the conversation.'));
    });

    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'argus', version: readServerVersion() || '0.0.0' },
    });
    this.capabilities = object(result.agentCapabilities);
    return result;
  }

  request(method: string, params: JsonObject = {}, options: AcpRequestOptions = {}): Promise<JsonObject> {
    if (this.closed) return Promise.reject(new Error('Antigravity ACP connection is closed'));
    const id = ++this.nextId;
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Provider request timed out: ${method}. Its execution status may be unknown.`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params }, options.beforeWrite, options.afterWrite);
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params: JsonObject = {}): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: string | number, result: JsonObject): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', id, result });
  }

  reject(id: string | number, code = -32601, message = 'This interaction is not supported by Argus'): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(message: JsonObject, beforeWrite?: () => void, afterWrite?: () => void): void {
    const frame = JSON.stringify(message) + '\n';
    if (this.closed || this.proc?.killed) throw new Error('Antigravity ACP connection is closed');
    const input = requireWritableInput(this.proc?.stdin);
    beforeWrite?.();
    input.write(frame, error => {
      if (error) this.fail(new Error('Provider input pipe closed'));
    });
    afterWrite?.();
  }

  private receive(message: JsonObject): void {
    if (this.closed) return;
    if (typeof message.method === 'string') {
      const id = typeof message.id === 'number' || typeof message.id === 'string' ? message.id : undefined;
      this.onMessage(message.method, object(message.params), id);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) {
      const err = object(message.error);
      pending.reject(new ProviderRequestError(
        string(err.message) || 'Provider request failed',
        typeof err.code === 'number' ? err.code : undefined,
      ));
    } else {
      pending.resolve(object(message.result));
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.dispose();
    this.onFailure(error);
  }

  dispose(nonBlocking = false, graceful = false): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error('Antigravity ACP connection closed'));
    }
    this.pending.clear();
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      if (graceful) {
        try { this.proc.stdin.end(); } catch {}
      } else if (nonBlocking && process.platform === 'win32' && this.proc.pid) {
        execFile('taskkill', ['/T', '/F', '/PID', String(this.proc.pid)], { windowsHide: true, timeout: 5000 }, () => {});
      } else {
        killProc(this.proc);
      }
    }
  }
}
