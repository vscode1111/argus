import * as os from 'os';
import * as path from 'path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { selectHubVaultLib } from './config';

// The `argus-service` key for the Hub channel (design "Channels and authentication"): one record in a sealed
// credentials file, read through the vault library at the moment of each handshake. Nothing is cached, logged,
// written or placed in discovery. Creating the credentials file is an owner step; nothing here writes it.
export class PeerKeyError extends Error { constructor() { super('Hub peer key unavailable'); } }
export type ServiceKeyProvider = () => Promise<Buffer>;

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
function readVaultServiceKey(entry = selectHubVaultLib().entry): Buffer {
  let text: string;
  try {
    if (!entry) throw new PeerKeyError();
    const vault = require(entry) as VaultLibrary;
    text = vault.showFile(peerCredentialsFile(), vault.getKey());
  } catch { throw new PeerKeyError(); }
  for (const line of text.split(/\r?\n/)) {
    const field = /^([A-Z][A-Z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (field?.[1] === SERVICE_KEY_FIELD) return parseKey(field[2].trim().replace(/^(['"])(.*)\1$/, '$2'));
  }
  throw new PeerKeyError();
}

export const vaultServiceKey: ServiceKeyProvider = async () => readVaultServiceKey();

function canReadVaultServiceKey(entry: string): boolean {
  try {
    readVaultServiceKey(entry).fill(0);
    return true;
  } catch { return false; }
}

if (!isMainThread && require.main === module && typeof workerData === 'string') {
  parentPort?.postMessage(canReadVaultServiceKey(workerData));
}
