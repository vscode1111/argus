import { execFileSync } from 'node:child_process';
import { createPublicKey, createSecretKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { readAuth, verifyPasswordAsync } from './auth';
import { createSendApprovalServer } from './sendApprovalServer';
import { loadHostWorkerAuthority } from './hostWorkerAuthority';

interface Command {
  file: string;
  args?: string[];
}

interface ApprovalConfig {
  origin: string;
  host?: string;
  port: number;
  database: string;
  operatorAuthFile: string;
  submitTokenHash: string;
  hubPreviewPublicKeyFile: string;
  hostWorkerControlOrigin: string;
  hostWorkerControlCaFile?: string;
  operatorCredential: { id: string; publicKeyFile: string; enrollmentSignature: string };
  signingKeyCommand: Command;
  tls: { certificate: string; keyCommand: Command };
}

function readSecret(command: Command) {
  if (!isAbsolute(command.file)) throw new Error('Secret loader must use an absolute path');
  return execFileSync(command.file, command.args ?? [], {
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, maxBuffer: 32 * 1024, windowsHide: true,
  });
}

async function main() {
  const file = process.argv[2];
  if (!file || !isAbsolute(file)) throw new Error('An absolute approval configuration path is required');
  const config = JSON.parse(readFileSync(file, 'utf8')) as ApprovalConfig;
  const workerAuthority = loadHostWorkerAuthority();
  const workerControlOrigin = new URL(config.hostWorkerControlOrigin);
  const origin = new URL(config.origin);
  if (!workerAuthority || !isAbsolute(config.database) || !isAbsolute(config.operatorAuthFile)
    || workerControlOrigin.protocol !== 'https:' || workerControlOrigin.origin !== config.hostWorkerControlOrigin
    || config.hostWorkerControlCaFile !== undefined && !isAbsolute(config.hostWorkerControlCaFile)
    || !config.tls || origin.protocol !== 'https:' || !isAbsolute(config.tls.certificate)
    || !isAbsolute(config.hubPreviewPublicKeyFile) || !isAbsolute(config.operatorCredential?.publicKeyFile ?? '')
    || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535
    || Number(origin.port || 443) !== config.port) {
    throw new Error('Invalid approval configuration');
  }
  const workerControlCa = config.hostWorkerControlCaFile && readFileSync(config.hostWorkerControlCaFile);
  const verifyWorkerDaemon = () => workerAuthority.verifiesDaemon(workerControlOrigin, workerControlCa || undefined);
  if (!await verifyWorkerDaemon()) throw new Error('Host worker-control authority is unavailable');
  process.env.ARGUS_AUTH_FILE = config.operatorAuthFile;
  const auth = readAuth();
  if (!auth || !auth.user || !/^[a-f0-9]{32}$/.test(auth.salt) || !/^[a-f0-9]{128}$/.test(auth.hash)) {
    throw new Error('Operator credential is required');
  }
  const keyOutput = readSecret(config.signingKeyCommand);
  const keyHex = keyOutput.toString('ascii').trim();
  keyOutput.fill(0);
  if (!/^[a-f0-9]{64}$/.test(keyHex)) throw new Error('Invalid signing key');
  const tls = {
    cert: readFileSync(config.tls.certificate), key: readSecret(config.tls.keyCommand),
  };
  const service = createSendApprovalServer({
    origin: config.origin, host: config.host, port: config.port, database: config.database,
    submitTokenHash: config.submitTokenHash, verifyOperator: verifyPasswordAsync,
    hubPreviewPublicKey: createPublicKey(readFileSync(config.hubPreviewPublicKeyFile)),
    operatorCredential: { id: config.operatorCredential.id,
      publicKey: createPublicKey(readFileSync(config.operatorCredential.publicKeyFile)) },
    workerAuthority, enrollmentSignature: config.operatorCredential.enrollmentSignature,
    verifyWorkerDaemon,
    key: createSecretKey(Buffer.from(keyHex, 'hex')), tls,
  });
  service.listener.on('error', () => {
    console.error('Approval listener failed');
    process.exitCode = 1;
  });
  service.listen();
}

void main().catch(() => {
  // A failing loader can include its stdout in the error object. Keep it private.
  console.error('Approval service configuration or credential loading failed');
  process.exitCode = 1;
});
