import * as os from 'os';
import * as path from 'path';
import { SHARE_ENV, Worker } from 'worker_threads';
import { selectHubVaultLib } from './config';

// The `argus-service` key for the Hub channel (design "Channels and authentication"): one record in a sealed
// credentials file, read through the vault library at the moment of each handshake. Nothing is cached, logged,
// written or placed in discovery. Creating the credentials file is an owner step; nothing here writes it.
export class PeerKeyError extends Error { constructor() { super('Hub peer key unavailable'); } }
/** `signal` cancels the read: the caller's deadline or close passed, and no key is delivered after it. The caller
 *  owns the returned buffer and wipes it after its last use, so a provider returns a fresh buffer every time. */
export type ServiceKeyProvider = (signal?: AbortSignal) => Promise<Buffer>;

export const SERVICE_KEY_FIELD = 'HUB_ARGUS_SERVICE_KEY';
/** Where the sealed file is, unless an override names another (tests use ephemeral keys and never reach this). */
export function peerCredentialsFile(): string {
  return process.env.ARGUS_HUB_PEERS_FILE || path.join(os.homedir(), '.agents', 'companies', 'scub111g', 'credentials', '.hub-peers');
}

export function parseKey(hex: string | undefined): Buffer {
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) throw new PeerKeyError();
  return Buffer.from(hex, 'hex');
}

interface VaultLibrary { getKey(): Buffer; showFile(file: string, key: Buffer): string }
/** The in-thread read, used only by the vault probe child. Both inputs are explicit. */
function readVaultServiceKey(entry: string, file: string): Buffer {
  let text: string;
  try {
    const vault = require(entry) as VaultLibrary;
    text = vault.showFile(file, vault.getKey());
  } catch { throw new PeerKeyError(); }
  for (const line of text.split(/\r?\n/)) {
    const field = /^([A-Z][A-Z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (field?.[1] === SERVICE_KEY_FIELD) return parseKey(field[2].trim().replace(/^(['"])(.*)\1$/, '$2'));
  }
  throw new PeerKeyError();
}

// The daemon's read runs in a worker thread, so a slow synchronous vault read neither blocks the event loop nor
// escapes the caller's deadline. The body imports nothing of this module's graph and evaluates no defaults: it
// gets the resolved library path, the credentials file and the field, so every launcher (compiled, the editor
// binary as node, tsx) and every startup refusal behave as in the daemon thread. The 32 key bytes come back in
// one transferred buffer; the sealing key and the worker's copies are wiped. The worker shares the daemon's
// environment (SHARE_ENV), so the library sees the same variables, with the same case-insensitive lookup on Windows.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
let reply = null;
let sealing;
try {
  const vault = require(workerData.entry);
  sealing = vault.getKey();
  const text = String(vault.showFile(workerData.file, sealing));
  for (const line of text.split(/\\r?\\n/)) {
    const field = /^([A-Z][A-Z0-9_]*)\\s*=\\s*(.+)$/.exec(line);
    if (!field || field[1] !== workerData.field) continue;
    const hex = field[2].trim().replace(/^(['"])(.*)\\1$/, '$2');
    if (/^[0-9a-f]{64}$/i.test(hex)) { reply = new ArrayBuffer(32); Buffer.from(reply).write(hex, 'hex'); }
    break;
  }
} catch { reply = null; }
finally { if (Buffer.isBuffer(sealing)) sealing.fill(0); }
if (reply) parentPort.postMessage(reply, [reply]); else parentPort.postMessage(null);
`;
const READ_LIMIT_MS = 10_000;

/** One cancellable worker read. Every failure, a cancellation, the limit or an early worker exit is `PeerKeyError`. */
export function readServiceKeyInWorker(entry: string | undefined, file: string,
  options: { signal?: AbortSignal; limitMs?: number } = {}): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let resolved: string;
    try {
      // A pinned refusal (no entry) stays a refusal: nothing is resolved again and no worker starts.
      if (!entry || options.signal?.aborted) throw new PeerKeyError();
      resolved = require.resolve(entry);
    } catch { reject(new PeerKeyError()); return; }
    let worker: Worker;
    try { worker = new Worker(WORKER_SOURCE, { eval: true, env: SHARE_ENV, workerData: { entry: resolved, file, field: SERVICE_KEY_FIELD } }); }
    catch { reject(new PeerKeyError()); return; }
    let settled = false;
    const finish = (reply?: unknown) => {
      const bytes = reply instanceof ArrayBuffer ? new Uint8Array(reply) : undefined;
      if (settled || bytes?.length !== 32) {
        bytes?.fill(0);
        if (settled) return;
      }
      settled = true;
      clearTimeout(limit);
      options.signal?.removeEventListener('abort', cancel);
      void worker.terminate();
      if (bytes?.length === 32) resolve(Buffer.from(bytes.buffer)); else reject(new PeerKeyError());
    };
    const cancel = () => finish();
    const limit = setTimeout(cancel, options.limitMs ?? READ_LIMIT_MS);
    options.signal?.addEventListener('abort', cancel, { once: true });
    worker.on('message', finish);
    worker.once('error', cancel);
    worker.once('exit', cancel);
  });
}

export const vaultServiceKey: ServiceKeyProvider = signal => {
  let entry: string | undefined, file: string;
  try { ({ entry } = selectHubVaultLib()); file = peerCredentialsFile(); } catch { return Promise.reject(new PeerKeyError()); }
  return readServiceKeyInWorker(entry, file, { signal });
};

function canReadVaultServiceKey(entry: string): boolean {
  try {
    readVaultServiceKey(entry, peerCredentialsFile()).fill(0);
    return true;
  } catch { return false; }
}

if (require.main === module && process.send && process.argv[2]) {
  process.send(canReadVaultServiceKey(process.argv[2]));
}
