const { appendFileSync, readFileSync } = require('node:fs');
const { createInterface } = require('node:readline');

if (process.argv[2] !== 'mcp') process.exit(1);
const company = readFileSync('company.txt', 'utf8');
const stamp = '2026-12-01T12:00:00.000Z';
const tool = 'obligation_resolve_goals_v1';
const log = value => appendFileSync('wire.jsonl', JSON.stringify({ pid: process.pid, ...value }) + '\n');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const match = index => ({ id: index.toString(16).padStart(24, '0'), state: 'done', userOverride: true, tracker: null });
log({ method: 'spawn' });
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    log({ method });
    return send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} } });
  }
  if (method === 'notifications/initialized') return;
  const mode = readFileSync('mode.txt', 'utf8');
  if (method === 'tools/list') {
    log({ method });
    return send(id, { tools: mode === 'old' ? [] : [{ name: tool, annotations: { readOnlyHint: true } }] });
  }
  log({ method, name: params?.name, args: params?.arguments });
  if (method !== 'tools/call' || params.name !== tool || params.arguments.company !== company) process.exit(2);
  const goals = params.arguments.goals;
  if (mode === 'disconnect') process.exit(0);
  if (mode === 'timeout') return;
  const results = goals.map(goal => goal.endsWith('-00')
    ? { goal, status: 'unique', complete: true, matches: [match(1)] }
    : goal.endsWith('-01')
      ? { goal, status: 'ambiguous', complete: false, matches: Array.from({ length: 8 }, (_, i) => match(i + 1)) }
      : { goal, status: 'missing', complete: true, matches: [] });
  const tracked = results[0]?.matches[0];
  if (tracked && mode.startsWith('tracker-')) {
    const trackerState = mode === 'tracker-agrees' ? 'done' : 'blocked';
    tracked.tracker = {
      freshness: 'checked', lastAttempt: stamp, lastSuccess: stamp, trackerState,
      divergence: { localState: mode === 'tracker-wrong-pair' ? 'open' : 'done', trackerState },
    };
    if (mode === 'tracker-missing-conflict' || mode === 'tracker-agrees') tracked.tracker.divergence = null;
    if (mode === 'tracker-no-field') delete tracked.tracker.divergence;
    if (mode === 'tracker-no-override' || mode === 'tracker-spurious') tracked.userOverride = false;
    if (mode === 'tracker-no-override') tracked.tracker.divergence = null;
  }
  if (mode === 'reorder') results.reverse();
  const payload = { version: 1, company: mode === 'wrong-company' ? 'dispatch' : company, coverage: 'all-states', observedAt: stamp, results };
  const finish = () => send(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
  if (mode === 'delay') setTimeout(finish, 200); else finish();
});
