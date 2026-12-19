// M2b, Argus side: request shapes against the Hub's own schemas (read-only release build), the scub111g shadow observer,
// the `existing` reply and the projection source. Fakes only; ephemeral state in tmp; nothing reaches a live Hub.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-argus-m2b-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));
const svc = require(path.join(out, 'backend/hubService'));
const { HubShadow, outcomeOfReceipt, outcomeOfError } = require(path.join(out, 'backend/hubShadow'));
const { HubShadowStore } = require(path.join(out, 'backend/hubShadowStore'));
const { HubUnavailable } = require(path.join(out, 'backend/hubInterlock'));

after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
let n = 0;
const file = () => path.join(dir, `s-${++n}.sqlite`);
const COMPANY = 'scub111g';
const BIND = { sessionId: 'codex:work1', bindingGeneration: 3, mode: 'edit', selection: { providerId: 'codex', model: 'm', effort: 'medium', thinking: true },
  node: { team: 't1', nodeKey: 'work', role: 'work', workspace: 'D:/w' } };
const PROJECTION = { company: COMPANY, super: null, teams: [{ obligationId: 'o1', alias: 'a', state: 'active', supervisor: 's', bindings: [BIND] }], omitted: [] };

// ---- conformance against the Hub release build ------------------------------------------------
const HUB_RELEASE = (() => {
  if (process.env.HUB_RELEASE_DIR) return process.env.HUB_RELEASE_DIR;
  try {
    const root = 'D:/_Projects/_tools/workday-hub/release';
    const id = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
    const dist = path.join(root, 'versions', id, 'dist/src');
    return fs.existsSync(path.join(dist, 'hub-service.js')) ? dist : undefined;
  } catch { return undefined; }
})();
function hubValidate(cases) {
  const script = `const p=require('node:path');const {pathToFileURL}=require('node:url');
let d='';process.stdin.on('data',c=>d+=c).on('end',async()=>{const m=await import(pathToFileURL(p.join(process.argv[1],'hub-service.js')).href);
const r=JSON.parse(d).map(([method,args])=>{const e=m.serviceMethods[method];if(!e)return 'no_method';const x=e.schema.safeParse(args);return x.success?'ok':x.error.issues.map(i=>i.path.join('.')+':'+i.code).join(',')});
process.stdout.write(JSON.stringify(r));});`;
  const res = spawnSync(process.execPath, ['-e', script, HUB_RELEASE], { input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}
function recordingHub({ observe, report, projection } = {}) {
  const calls = { observe: [], report: [], projection: 0 };
  return { calls, hub: {
    observe: async a => { calls.observe.push(JSON.parse(JSON.stringify(a))); return observe ? observe(a, calls.observe.length) : { recorded: true, would: 'authorize', wouldCode: null, difference: 'none' }; },
    report: async f => { calls.report.push(f); if (report) return report(f, calls.report.length); },
    projection: async () => { calls.projection++; return projection ? projection() : PROJECTION; } } };
}
const ADMIT = { operationKey: 'detached:op1', digest: 'abc', identityKey: 'codex:work1', bindingGeneration: 3, principal: 'agent', kind: 'start', callerKey: 'codex:super1', expectedMode: 'edit' };

test('conformance: every Argus request shape passes the Hub schemas, the old shapes do not', { skip: !HUB_RELEASE && 'Hub release build absent' }, async () => {
  const shadowSeen = [];
  const { hub } = recordingHub({ observe: async a => { shadowSeen.push(a); return { recorded: true, would: 'x', wouldCode: null, difference: 'none' }; } });
  const shadow = new HubShadow({ company: COMPANY, hub, store: new HubShadowStore(file()), isLegacy: () => true, sweepMs: 1e6 });
  shadow.observeSend({ operationId: 'op9', company: COMPANY, sessionId: 'codex:work1', callerKey: 'codex:super1', expectedMode: 'edit', text: 'hi', outcome: 'refused', code: 'target_busy' });
  await new Promise(r => setImmediate(r)); await shadow.idle(); shadow.dispose();
  assert.equal(shadowSeen.length, 1);
  const cases = [
    ['admit', svc.admitArgs(COMPANY, ADMIT)],
    ['decide', svc.decideArgs(COMPANY, 'tid', 'commit', 2, { company: COMPANY, identityKey: 'codex:work1', kind: 'import' })],
    ['report', svc.reportArgs(COMPANY, { operationKey: 'detached:op1', state: 'terminal', version: 1, nativeTurn: 't'.repeat(500), outcome: 'o'.repeat(500) })],
    ['report', svc.reportArgs(COMPANY, { operationKey: 'detached:op1', state: 'abandoned', version: 1 })],
    ['lookup', svc.lookupArgs(COMPANY, 'detached:op1')],
    ['team.projection', svc.projectionArgs(COMPANY)],
    ['shadow.observe', shadowSeen[0]],
    ['shadow.observe', { ...shadowSeen[0], argus: { outcome: 'admitted' } }],
  ];
  assert.ok(cases.every(([, a]) => a), 'a builder returned no request');
  assert.deepEqual(hubValidate(cases), cases.map(() => 'ok'));
  // negative control: the stage 1 shapes (no company, no callerKey) are rejected, so the check above can fail
  const old = hubValidate([['admit', { operationKey: 'k', digest: 'd', identityKey: 'i', principal: 'agent', kind: 'start' }], ['lookup', { operationKey: 'k' }],
    ['shadow.observe', { ...shadowSeen[0], argus: { outcome: 'refused' } }]]);
  assert.ok(old.every(r => r !== 'ok'), `old shapes accepted: ${old}`);
});

// ---- request builders and serviceHub --------------------------------------------------------------
test('serviceHub: admit without a caller is refused locally; decide only for import; call refusals are logged apart', async () => {
  const calls = [], logged = [];
  const client = { call: async (m, a) => { calls.push([m, a]); if (m === 'lookup') throw new svc.HubRefusal('unknown_method', 'off'); if (m === 'report') throw new svc.HubRefusal('invalid_arguments', 'bad'); return { operationKey: 'k', state: 'unknown-key' }; } };
  const hub = svc.serviceHub(client, { company: COMPANY, onCallRefusal: (m, c) => logged.push([m, c]) });
  const { callerKey, ...noCaller } = ADMIT;
  const { bindingGeneration, ...noGeneration } = ADMIT;
  assert.deepEqual(await hub.admit(noCaller), { result: 'refused', code: 'hub_request_unsupported' });
  assert.deepEqual(await hub.admit(noGeneration), { result: 'refused', code: 'hub_request_unsupported' });
  assert.deepEqual(await hub.admit({ ...ADMIT, principal: 'supervisor' }), { result: 'refused', code: 'hub_request_unsupported' });
  assert.equal(calls.length, 0, 'an unsupported request reached the Hub');
  await assert.rejects(() => hub.decide('t', 'commit', 1, { company: COMPANY, identityKey: 'k', kind: 'adopt' }), e => e.code === 'hub_request_unsupported');
  await assert.rejects(() => hub.lookup('k'), e => e.code === 'unknown_method');
  await assert.rejects(() => hub.report({ operationKey: 'k', state: 'abandoned', version: 1 }), e => e.code === 'invalid_arguments');
  assert.deepEqual(logged, [['unknown_method', 'lookup'], ['invalid_arguments', 'report']]);
});

test('projection is requested with the company only', async () => {
  const calls = [];
  const hub = svc.serviceHub({ call: async (m, a) => { calls.push([m, a]); return PROJECTION; } }, { company: COMPANY });
  assert.equal((await hub.projection()).teams[0].bindings[0].selection.model, 'm');
  assert.deepEqual(calls, [['team.projection', { company: COMPANY }]]);
});

test('owner UI admission carries the registered supervisor binding and omits caller and launch', async () => {
  const calls = [];
  const hub = svc.serviceHub({ call: async (method, args) => { calls.push({ method, args }); return { result: 'authorized', operationKey: args.operationKey, bindingGeneration: 3, windowMs: 1000 }; } }, { company: COMPANY });
  const request = { operationKey: 'owner-turn-1', digest: 'payload-digest', identityKey: 'codex:super1',
    bindingGeneration: 3, principal: 'owner-ui', kind: 'start', expectedMode: 'edit' };
  assert.equal((await hub.admit(request)).result, 'authorized');
  assert.deepEqual(calls, [{ method: 'admit', args: { company: COMPANY, ...request } }]);
  assert.equal(svc.admitArgs(COMPANY, { ...request, callerKey: 'codex:other' }), undefined);
  assert.equal(svc.admitArgs(COMPANY, { ...request, launchId: 'launch-one' }), undefined);
  assert.equal(svc.admitArgs(COMPANY, { ...request, bindingGeneration: undefined }), undefined);
});

test('owner UI request conforms to the S3a Hub build schema', {
  skip: !process.env.HUB_S3A_BUILD_DIR && 'Set HUB_S3A_BUILD_DIR to a verified S3a Hub build',
}, () => {
  const request = svc.admitArgs(COMPANY, { operationKey: 'owner-turn-1', digest: 'payload-digest',
    identityKey: 'codex:super1', bindingGeneration: 3, principal: 'owner-ui', kind: 'start', expectedMode: 'edit' });
  assert.ok(request);
  const build = path.resolve(process.env.HUB_S3A_BUILD_DIR);
  const script = `const {serviceMethods}=require(require('node:path').join(process.argv[1],'hub-service.js'));
    const result=serviceMethods.admit.schema.safeParse(JSON.parse(process.argv[2]));
    if(!result.success){console.error(result.error.message);process.exitCode=1}`;
  const child = spawnSync(process.execPath, ['-e', script, build, JSON.stringify(request)], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

test('report builders retain company in both report states', { skip: !HUB_RELEASE && 'Hub release build absent' }, () => {
  const reports = ['terminal', 'abandoned'].map(state => ['report', svc.reportArgs(COMPANY, { operationKey: 'detached:op1', state, version: 1 })]);
  assert.deepEqual(hubValidate(reports), ['ok', 'ok']);
});

// ---- shadow ------------------------------------------------------------------------------------------------
function shadowOf(hubParts, extra = {}) {
  const rec = recordingHub(hubParts);
  const logs = [];
  const store = new HubShadowStore(extra.file ?? file());
  const shadow = new HubShadow({ company: COMPANY, hub: rec.hub, store, isLegacy: () => true, sweepMs: 1e6, timeoutMs: 80, log: e => logs.push(e), ...extra.options });
  return { ...rec, shadow, store, logs };
}
const SEND = (over = {}) => ({ operationId: 'op1', company: COMPANY, sessionId: 'codex:work1', callerKey: 'codex:super1', expectedMode: 'edit', text: 'go', outcome: 'admitted', turnId: 'turn-1', ...over });
const settle = async s => { await new Promise(r => setImmediate(r)); await s.idle(); };

test('shadow: a send is observed once with the projected generation and caller', async () => {
  const s = shadowOf(); s.shadow.observeSend(SEND()); await settle(s.shadow); s.shadow.dispose();
  assert.equal(s.calls.observe.length, 1);
  const a = s.calls.observe[0];
  assert.deepEqual([a.company, a.operationKey, a.identityKey, a.bindingGeneration, a.callerKey, a.expectedMode, a.argus], [COMPANY, 'detached:op1', 'codex:work1', 3, 'codex:super1', 'edit', { outcome: 'admitted' }]);
  assert.equal(s.calls.report.length, 0, 'no end before the send ended');
});

test('shadow: observe returns at once and never blocks or alters the caller (Hub slow, down, refusing)', async () => {
  for (const hub of [{ observe: () => new Promise(() => {}) }, { observe: async () => { throw new svc.HubRefusal('shadow_mode_off', 'x'); } },
    { observe: async () => { throw new HubUnavailable(); } }, { projection: async () => { throw new HubUnavailable(); } }]) {
    const s = shadowOf(hub); const t0 = Date.now();
    const r = s.shadow.observeSend(SEND());
    assert.equal(r, undefined); assert.ok(Date.now() - t0 < 50, 'observeSend took time');
    await settle(s.shadow); s.shadow.dispose();
  }
});

test('shadow: refusal codes are logged in Hub vocabulary, off and invalid distinctly', async () => {
  for (const [code, expected] of [['unknown_method', 'shadow_hub_off:unknown_method'], ['invalid_arguments', 'shadow_invalid_arguments'], ['shadow_mode_off', 'shadow_hub_off:shadow_mode_off'], ['binding_unknown', 'shadow_hub_refused:binding_unknown']]) {
    const s = shadowOf({ observe: async () => { throw new svc.HubRefusal(code, 'x'); } });
    s.shadow.observeSend(SEND({ operationId: `op-${code}` })); await settle(s.shadow); s.shadow.dispose();
    assert.ok(s.logs.some(l => l.code === expected), `${code}: ${JSON.stringify(s.logs)}`);
    assert.equal(s.calls.report.length, 0);
  }
});

test('shadow: no end is sent before the observe reply; the end follows it once', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const order = [];
  const s = shadowOf({ observe: async () => { order.push('observe-start'); await gate; order.push('observe-reply'); return { recorded: true, would: 'a', wouldCode: null, difference: 'none' }; },
    report: async () => { order.push('end'); } }, { options: { timeoutMs: 5000 } });
  s.shadow.observeSend(SEND()); await new Promise(r => setTimeout(r, 20));
  s.shadow.nativeTerminal('turn-1', 'success'); await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(order, ['observe-start'], 'an end went out before the observe reply');
  release(); await settle(s.shadow); s.shadow.dispose();
  assert.deepEqual(order, ['observe-start', 'observe-reply', 'end']);
  assert.deepEqual([s.calls.report[0].state, s.calls.report[0].version, s.calls.report[0].outcome], ['terminal', 1, 'success']);
});

test('shadow: a lost observe reply is replayed byte for byte, then the end is sent', async () => {
  const s = shadowOf({ observe: async (a, i) => { if (i === 1) throw Error('socket reset'); return { recorded: true, would: 'a', wouldCode: null, difference: 'none' }; } });
  s.shadow.observeSend(SEND({ terminalOutcome: 'success' })); await settle(s.shadow); s.shadow.dispose();
  assert.equal(s.calls.observe.length, 2);
  assert.equal(JSON.stringify(s.calls.observe[0]), JSON.stringify(s.calls.observe[1]));
  assert.equal(s.calls.report.length, 1);
});

test('shadow: with no observe reply at all no end is sent', async () => {
  const s = shadowOf({ observe: async () => { throw Error('no reply'); } }, { options: { maxAttempts: 2 } });
  s.shadow.observeSend(SEND({ terminalOutcome: 'success' })); await settle(s.shadow);
  s.shadow.nativeTerminal('turn-1', 'success'); await settle(s.shadow); s.shadow.dispose();
  assert.equal(s.calls.report.length, 0);
  assert.ok(s.calls.observe.length >= 2);
});

test('shadow: the end is reported once however many terminal events arrive', async () => {
  const s = shadowOf(); s.shadow.observeSend(SEND()); await settle(s.shadow);
  for (let i = 0; i < 3; i++) { s.shadow.nativeTerminal('turn-1', 'success'); s.shadow.afterLookup('op1', { status: 'terminal', turnId: 'turn-1', outcome: 'success' }); }
  await settle(s.shadow); s.shadow.dispose();
  assert.equal(s.calls.report.length, 1);
  assert.equal(s.shadow.stats.ended, 1);
});

test('shadow: an unknown observation that becomes definite is updated once, then ended', async () => {
  const s = shadowOf(); s.shadow.observeSend(SEND({ outcome: 'unknown', turnId: undefined })); await settle(s.shadow);
  s.shadow.afterLookup('op1', { status: 'admitted', turnId: 'turn-1' }); await settle(s.shadow);
  s.shadow.afterLookup('op1', { status: 'admitted', turnId: 'turn-1' }); await settle(s.shadow);
  assert.deepEqual(s.calls.observe.map(a => a.argus.outcome), ['unknown', 'admitted']);
  const [first, second] = s.calls.observe; assert.deepEqual({ ...first, argus: 0 }, { ...second, argus: 0 });
  s.shadow.nativeTerminal('turn-1', 'error'); await settle(s.shadow); s.shadow.dispose();
  assert.equal(s.calls.report.length, 1);
});

test('shadow: a refused send is observed and never ended; a session missing from the projection is skipped', async () => {
  const s = shadowOf(); s.shadow.observeSend(SEND({ outcome: 'refused', code: 'target_busy', turnId: undefined }));
  s.shadow.observeSend(SEND({ operationId: 'op2', sessionId: 'codex:ghost' })); await settle(s.shadow); s.shadow.dispose();
  assert.deepEqual(s.calls.observe.map(a => a.argus), [{ outcome: 'refused', code: 'target_busy' }]);
  assert.equal(s.calls.report.length, 0);
  assert.ok(s.logs.some(l => l.code === 'shadow_no_binding'));
});

test('shadow: a company other than scub111g, or a non-legacy company, is not observed', async () => {
  const other = shadowOf(); other.shadow.observeSend(SEND({ company: 'Sonar' })); await settle(other.shadow); other.shadow.dispose();
  assert.equal(other.calls.observe.length + other.calls.projection, 0);
  const rec = recordingHub(); const sh = new HubShadow({ company: COMPANY, hub: rec.hub, store: new HubShadowStore(file()), isLegacy: () => false, sweepMs: 1e6 });
  sh.observeSend(SEND()); await settle(sh); sh.dispose();
  assert.equal(rec.calls.observe.length + rec.calls.projection, 0);
});

test('shadow: state survives a restart, so the replay is byte-identical', async () => {
  const f = file();
  const a = shadowOf({ observe: async () => { throw new HubUnavailable(); } }, { file: f });
  a.shadow.observeSend(SEND()); await settle(a.shadow); a.shadow.dispose();
  const b = shadowOf({}, { file: f }); b.shadow.sweep(); await settle(b.shadow); b.shadow.dispose();
  assert.equal(b.calls.observe.length, 1);
  assert.equal(JSON.stringify(b.calls.observe[0]), JSON.stringify(a.calls.observe[0]));
});

test('mapping: receipts and thrown errors use the Hub vocabulary', () => {
  assert.deepEqual(outcomeOfReceipt({ status: 'terminal', turnId: 't', outcome: 'success' }), { outcome: 'admitted', turnId: 't', terminalOutcome: 'success' });
  assert.equal(outcomeOfReceipt({ status: 'refused' }).outcome, 'refused');
  assert.equal(outcomeOfReceipt({ status: 'dispatch-unknown' }).outcome, 'unknown');
  for (const status of ['outcome-unknown', 'needs-input', 'terminal-persistence-pending', 'terminal-persistence-failed']) {
    assert.deepEqual(outcomeOfReceipt({ status, turnId: 't' }), { outcome: 'admitted', turnId: 't' });
  }
  assert.equal(outcomeOfError('detached_worker_busy').code, 'target_busy');
  assert.equal(outcomeOfError('detached_binding_changed').code, 'binding_changed');
  assert.equal(outcomeOfError('invalid_detached_text'), undefined);
});

// ---- the detachedCommand wrapper ---------------------------------------------------------------------------
test('detachedCommand: shadow on or off, a failing send rethrows the original error and a missing caller is not observed', async () => {
  const { detachedCommand } = require(path.join(out, 'backend/detachedSend'));
  const sw = require(path.join(out, 'backend/hubShadowSwitch'));
  const sh = require(path.join(out, 'backend/hubShadow'));
  const s = shadowOf(); sh.installHubShadowForTest(s.shadow);
  const msg = { type: 'sendDetached', company: COMPANY, operationId: 'opx', sessionId: 'codex:work1', text: 'x', agentToken: 'no-such-token' };
  const store = { file: path.join(dir, 'no-such-graph.sqlite') };
  const results = [];
  try {
    for (const on of [false, true]) {
      sw.setHubShadowEnabledForTest(on);
      results.push(await detachedCommand(store, msg, () => {}, () => false).then(() => 'resolved', e => e.message));
    }
  } finally { sw.setHubShadowEnabledForTest(undefined); sh.installHubShadowForTest(undefined); }
  await settle(s.shadow); s.shadow.dispose();
  assert.equal(results[0], results[1], 'the shadow switch changed the outcome of a send');
  assert.equal(s.calls.observe.length, 0);
});

test('shadow: durable denominator distinguishes missing binding, projection outage and pending observation', async () => {
  const missing = shadowOf();
  const outage = shadowOf({ projection: async () => { throw new HubUnavailable(); } }, { file: missing.store.file });
  const pending = shadowOf({ observe: async () => { throw new HubUnavailable(); } }, { file: missing.store.file });
  try {
    missing.shadow.observeSend(SEND({ sessionId: 'codex:missing' }));
    await settle(missing.shadow);
    outage.shadow.observeSend(SEND({ operationId: 'op2' }));
    await settle(outage.shadow);
    pending.shadow.observeSend(SEND({ operationId: 'op3' }));
    await settle(pending.shadow);
    assert.deepEqual(new HubShadowStore(missing.store.file).coverage(0), [
      { disposition: 'shadow_hub_unavailable', count: 1 },
      { disposition: 'shadow_no_binding', count: 1 },
      { disposition: 'shadow_projection_hub_unavailable', count: 1 },
    ]);
  } finally { for (const item of [missing, outage, pending]) item.shadow.dispose(); }
});

test('shadow: lookup and native terminal during projection are retained and settled in order', async t => {
  let unblock, projected;
  const gate = new Promise(r => { unblock = r; });
  const projecting = new Promise(r => { projected = r; });
  const s = shadowOf({ projection: async () => { projected(); await gate; return PROJECTION; } }, { options: { timeoutMs: 5000 } });
  t.after(() => { unblock(); s.shadow.dispose(); });
  s.shadow.observeSend(SEND({ outcome: 'unknown', turnId: undefined, binding: 'binding-one' }));
  await projecting;
  s.shadow.afterLookup('op1', { status: 'admitted', turnId: 'turn-1' }, 'binding-one');
  s.shadow.nativeTerminal('turn-1', 'success', 'codex:work1');
  await new Promise(r => setImmediate(r));
  assert.equal(s.calls.observe.length, 0);
  unblock();
  await settle(s.shadow);
  assert.deepEqual(s.calls.observe.map(a => a.argus.outcome), ['unknown', 'admitted']);
  assert.deepEqual(s.calls.report.map(a => a.outcome), ['success']);
});

test('shadow: terminal before lookup attaches only to a proven turn on the same binding', async t => {
  const s = shadowOf();
  t.after(() => s.shadow.dispose());
  s.shadow.observeSend(SEND({ outcome: 'unknown', turnId: undefined, binding: 'binding-one' }));
  await settle(s.shadow);
  s.shadow.nativeTerminal('turn-1', 'success', 'codex:work1');
  await settle(s.shadow);
  for (const change of [{ callerKey: 'codex:other' }, { sessionId: 'codex:other' }, { text: 'different' }, { binding: 'other' }]) {
    s.shadow.observeSend(SEND({ binding: 'binding-one', outcome: 'refused', code: 'target_busy', ...change }));
  }
  s.shadow.afterLookup('op1', { status: 'terminal', turnId: 'turn-1', outcome: 'error' }, 'other');
  await settle(s.shadow);
  assert.deepEqual(s.calls.observe.map(a => a.argus.outcome), ['unknown']);
  assert.equal(s.calls.report.length, 0);
  s.shadow.afterLookup('op1', { status: 'admitted', turnId: 'turn-1' }, 'binding-one');
  await settle(s.shadow);
  assert.deepEqual(s.calls.report.map(a => a.outcome), ['success']);
});

test('shadow: after authority changes only acknowledged ends can drain', async t => {
  let legacy = true;
  const s = shadowOf({ observe: async a => {
    if (a.operationKey === 'detached:pending') throw new HubUnavailable();
    return { recorded: true };
  } }, { options: { isLegacy: () => legacy } });
  t.after(() => s.shadow.dispose());
  s.shadow.observeSend(SEND());
  s.shadow.observeSend(SEND({ operationId: 'pending', turnId: 'turn-other' }));
  s.shadow.observeSend(SEND({ operationId: 'updating', outcome: 'unknown', turnId: undefined }));
  await settle(s.shadow);
  legacy = false;
  s.shadow.afterLookup('updating', { status: 'admitted', turnId: 'turn-updating' });
  s.shadow.nativeTerminal('turn-1', 'success');
  s.shadow.sweep();
  await settle(s.shadow);
  assert.equal(s.calls.observe.length, 3, 'sweep or lookup sent a fresh observation outside legacy');
  assert.deepEqual(s.calls.report.map(a => a.operationKey), ['detached:op1']);
});

test('shadow: an authenticated unknown_operation end is visible and never counted as an acknowledgement', async t => {
  const s = shadowOf({ report: async () => { throw new svc.HubRefusal('unknown_operation', 'gone'); } });
  t.after(() => s.shadow.dispose());
  s.shadow.observeSend(SEND({ terminalOutcome: 'success' }));
  await settle(s.shadow);
  assert.equal(s.shadow.stats.ended, 0);
  assert.equal(s.store.get('detached:op1').ended, false);
  assert.equal(s.store.get('detached:op1').failure, 'unknown_operation');
});

test('shadow: terminal notification returns before touching the store and sweep retries contended evidence', async t => {
  const s = shadowOf();
  t.after(() => s.shadow.dispose());
  s.shadow.observeSend(SEND());
  await settle(s.shadow);
  const readByTurn = s.store.byTurn.bind(s.store);
  let reads = 0;
  s.store.byTurn = (...args) => { reads++; return readByTurn(...args); };
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(s.store.file);
  try {
    db.exec('BEGIN IMMEDIATE');
    s.shadow.nativeTerminal('turn-1', 'success', 'codex:work1');
    assert.equal(reads, 0);
    await settle(s.shadow);
    assert.equal(s.calls.report.length, 0);
    assert.ok(s.logs.some(event => event.code === 'shadow_local_evidence_failed'));
  } finally { db.close(); }
  s.shadow.sweep();
  await settle(s.shadow);
  assert.equal(s.calls.report.length, 1);
});
