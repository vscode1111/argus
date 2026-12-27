const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

async function main() {
  let [action, sessionId, generation, ...rest] = process.argv.slice(2);
  const acknowledgeLocalIdle = action === 'import' && rest.length === 1 && rest[0] === '--acknowledge-local-idle';
  if (acknowledgeLocalIdle) rest = [];
  const bindingGeneration = action === 'import' && /^\d+$/.test(generation ?? '') ? Number(generation) : undefined;
  const settle = (action === 'settle-detached' && /^[A-Za-z0-9_-]{1,128}$/.test(sessionId ?? '')
    || action === 'settle-journal' && /^[A-Za-z0-9_:.-]{1,200}$/.test(sessionId ?? '')
    || action === 'exit-lost-state' && /^(frozen|legacy)$/.test(sessionId ?? '')
    || action === 'settle-import' && /^(codex|claude):[\w-]{1,128}$/.test(sessionId ?? ''))
    && ['--quote', '--quote-base64'].includes(generation) && rest.length === 3 && rest[1] === '--quote-date';
  let quote = rest[0];
  if (settle && generation === '--quote-base64') {
    const bytes = Buffer.from(quote, 'base64');
    if (quote.length > 16384 || bytes.toString('base64') !== quote) throw Error('detached_settle_quote_invalid');
    try { quote = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw Error('detached_settle_quote_invalid'); }
  }
  const valid = ['status', 'vault-proof', 'freeze', 'hub', 'legacy', 'drain', 'resume-graph', 'graph-window-status'].includes(action) && !sessionId
    || action === 'abort-graph' && /^[\w-]{1,128}$/.test(sessionId ?? '') && generation === undefined
    || action === 'release' && sessionId && generation === undefined
    || action === 'import' && sessionId && Number.isSafeInteger(bindingGeneration) && bindingGeneration > 0;
  if (!settle && (!valid || rest.length)) throw Error('Usage: node scripts/hub-pilot.js status|vault-proof|freeze|hub|legacy|drain|resume-graph|graph-window-status|abort-graph <store-id>|import <session> <generation> [--acknowledge-local-idle]|release <session>|settle-detached <operationId>|settle-journal <operationKey>|exit-lost-state frozen|legacy|settle-import <session> (settlement requires --quote <text> or --quote-base64 <UTF-8 Base64> and --quote-date YYYY-MM-DD)');
  if (process.stdin.isTTY) throw Error('Pass the owner key on stdin using a masked prompt');
  if (process.env.ARGUS_AGENT_TOKEN || process.env.ARGUS_AGENT_SCOPE_TOKEN) throw Error('hub_pilot_owner_required');
  const input = createInterface({ input: process.stdin, terminal: false });
  let ownerKey;
  for await (const line of input) { ownerKey = line.trim(); break; }
  if (!/^[0-9a-f]{64}$/.test(ownerKey ?? '')) throw Error('A 64-character lowercase hex owner key is required on stdin');

  const discovery = process.env.ARGUS_DAEMON_FILE || path.join(os.homedir(), '.argus', 'daemon.json');
  const { port, nonce, pid } = JSON.parse(fs.readFileSync(discovery, 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof nonce !== 'string' || !nonce) throw Error('Invalid Argus discovery record');
  const host = `127.0.0.1:${port}`;
  const health = await fetch(`http://${host}/health`, { signal: AbortSignal.timeout(3000) });
  if (!health.ok || (await health.json()).pid !== pid) throw Error('Argus discovery PID did not match /health');
  const query = new URLSearchParams({ nonce, purpose: 's3a-pilot' });
  const reply = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${host}/agent?${query}`);
    const timeout = setTimeout(() => {
      socket.close();
      reject(Error('Argus pilot command timed out. Read status before retrying.'));
    }, 20000);
    const fields = settle ? action === 'exit-lost-state' ? { to: sessionId, quote, quoteDate: rest[2] }
      : action === 'settle-import' ? { sessionId, quote, quoteDate: rest[2] } : { operationId: sessionId, quote, quoteDate: rest[2] } : { sessionId, bindingGeneration, ...(acknowledgeLocalIdle && { acknowledgeLocalIdle: true }) };
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 's3aPilot', action, ownerKey, ...fields })));
    socket.addEventListener('message', event => {
      const result = JSON.parse(event.data);
      if (result.type === 's3aPilot') resolve(result);
    });
    socket.addEventListener('error', () => reject(Error('Could not connect to Argus for the pilot command')));
    socket.addEventListener('close', () => {
      clearTimeout(timeout);
      reject(Error('Argus closed the pilot command without a reply'));
    });
  });
  console.log(JSON.stringify(reply, null, 2));
  if (!reply.ok) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
