import { execFile, spawn, type ChildProcess } from 'node:child_process';

export const goalResolver = 'obligation_resolve_goals_v1';
const protocolVersion = '2025-03-26';
const maxFrameBytes = 256 * 1024;

export class HubTransportError extends Error {}

export function rpcObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid Hub reply');
  return value as Record<string, unknown>;
}

// Exclude Node injection flags, Hub release/data overrides and provider credentials.
function childEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|TEMP|TMP|TMPDIR|LOCALAPPDATA|APPDATA)$/i.test(key)));
}

export class WorkdayHubStdio {
  private child?: ChildProcess;
  private buffer = Buffer.alloc(0);
  private counter = 0;
  private pending?: { id: number; receive(value: Record<string, unknown>): void; reject(error: Error): void };
  private closed = false;
  private idle?: NodeJS.Timeout;
  constructor(private readonly ended: () => void) {}

  async open(node: string, launcher: string, cwd: string, signal: AbortSignal) {
    const env = childEnvironment();
    const version = await new Promise<string>((resolve, reject) => {
      execFile(node, ['--version'], { cwd, env, signal, windowsHide: true, maxBuffer: 1024 },
        (error, stdout) => error ? reject(new HubTransportError()) : resolve(stdout.trim()));
    });
    if (!/^v\d+\.\d+\.\d+$/.test(version) || Number(version.slice(1).split('.')[0]) < 24 || this.closed || signal.aborted) {
      throw new HubTransportError();
    }
    const child = spawn(node, [launcher, 'mcp'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false });
    this.child = child;
    child.once('close', () => { this.child = undefined; this.close(); this.ended(); });
    child.on('error', () => this.close());
    child.stdin!.on('error', () => this.close());
    child.stdout!.on('data', (data: Buffer) => this.feed(data));
    const hello = rpcObject(await this.request('initialize', {
      protocolVersion, capabilities: {}, clientInfo: { name: 'argus-workday-hub', version: '1.0.0' },
    }, signal));
    if (hello.protocolVersion !== protocolVersion || !rpcObject(hello.capabilities).tools) throw Error('Unsupported Hub protocol');
    this.send({ method: 'notifications/initialized' });
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const listed = rpcObject(await this.request('tools/list', cursor === undefined ? {} : { cursor }, signal));
      if (!Array.isArray(listed.tools)) break;
      if (listed.tools.some(value => rpcObject(value).name === goalResolver &&
        rpcObject(rpcObject(value).annotations ?? {}).readOnlyHint === true)) return;
      if (typeof listed.nextCursor !== 'string' || listed.nextCursor.length > 1024) break;
      cursor = listed.nextCursor;
    }
    throw Error('Hub resolver unavailable');
  }

  read(company: string, goals: string[], signal: AbortSignal) {
    return this.request('tools/call', { name: goalResolver, arguments: { company, goals } }, signal);
  }

  private send(message: object) {
    if (!this.child?.stdin || this.closed) throw new HubTransportError();
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  private request(method: string, params: object, signal: AbortSignal): Promise<unknown> {
    if (this.closed || signal.aborted || this.pending) return Promise.reject(new HubTransportError());
    clearTimeout(this.idle);
    return new Promise((resolve, reject) => {
      const id = ++this.counter;
      const abort = () => this.close();
      const finish = () => {
        this.pending = undefined;
        signal.removeEventListener('abort', abort);
      };
      this.pending = {
        id,
        receive: frame => {
          finish();
          this.idle = setTimeout(() => this.close(), 60_000);
          this.idle.unref();
          if ('error' in frame) reject(Error('Hub request refused'));
          else resolve(frame.result);
        },
        reject: error => { finish(); reject(error); },
      };
      signal.addEventListener('abort', abort, { once: true });
      try { this.send({ id, method, params }); } catch { this.close(); }
    });
  }

  private feed(data: Buffer) {
    if (this.closed) return;
    try {
      let start = 0;
      while (start < data.length) {
        const end = data.indexOf(10, start);
        const part = data.subarray(start, end === -1 ? undefined : end);
        if (this.buffer.length + part.length > maxFrameBytes) throw Error('Oversized Hub frame');
        this.buffer = Buffer.concat([this.buffer, part]);
        if (end === -1) return;
        const frame = rpcObject(JSON.parse(this.buffer.toString('utf8')));
        this.buffer = Buffer.alloc(0);
        start = end + 1;
        if (frame.jsonrpc !== '2.0') throw Error('Invalid Hub frame');
        if (frame.id === undefined && typeof frame.method === 'string' && frame.method.startsWith('notifications/')) continue;
        if (!this.pending || frame.id !== this.pending.id) throw Error('Unexpected Hub reply');
        this.pending.receive(frame);
      }
    } catch {
      this.pending?.reject(Error('Invalid Hub frame'));
      this.close();
    }
  }

  get isClosed() { return this.closed; }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.pending?.reject(new HubTransportError());
    if (this.child) {
      this.child.stdin?.destroy();
      this.child.stdout?.destroy();
      this.child.kill('SIGKILL');
    } else this.ended();
  }
}
