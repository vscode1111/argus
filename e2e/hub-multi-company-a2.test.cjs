// MC-A2: the Hub service adapter, shadow and projection take the company from each call, never from one captured value.
// A connection bound to a company refuses a call naming another before anything is sent; an unbound connection routes by the
// call and refuses a call that names none. Existing defaults (a call naming no company on a bound connection) are kept, and no
// company other than scub111g gains a shadow or a Hub scope through this slice.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-mc-a2-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_USAGE_POLL = '0';
process.env.ARGUS_HUB_DATA = path.join(dir, 'hub-data');
process.env.ARGUS_HUB_SHADOW_DB = path.join(dir, 'shadow.sqlite');
process.env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'interlock.sqlite');
fs.mkdirSync(process.env.ARGUS_HUB_DATA, { recursive: true });
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const svc = require(path.join(out, 'backend/hubService'));
const { HubAdapter } = require(path.join(out, 'backend/hubAdapter'));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubUnavailable, hubClientByCompany } = require(path.join(out, 'backend/hubInterlock'));
const shadowModule = require(path.join(out, 'backend/hubShadow'));
const after_ = [];
after(() => { for (const fn of after_) try { fn(); } catch { /* best effort */ } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

// A fake service channel: records every call and answers the shape each method needs.
function channel(answers = {}) {
  const calls = []; const ready = { count: 0 };
  const client = { ready: async () => { ready.count++; return client.call; }, call: async (method, args) => {
    calls.push({ method, args });
    if (answers[method]) return answers[method](args);
    switch (method) {
      case 'admit': return { result: 'authorized', operationKey: args.operationKey, windowMs: 1000, bindingGeneration: 1 };
      case 'report': return { operationKey: args.operationKey, applied: true, version: args.version, state: args.state };
      case 'lookup': return { operationKey: args.operationKey, state: 'unknown-key' };
      case 'decide': return { transitionId: args.transitionId, decision: args.decision };
      case 'shadow.observe': return { recorded: true, would: 'authorize', wouldCode: null, difference: 'none' };
      default: return { company: args.company, super: null, teams: [], omitted: [] };
    }
  } };
  return { calls, client, ready };
}
const admit = (company, key = 'op-1') => ({ operationKey: key, digest: 'd', identityKey: 'codex:w', bindingGeneration: 1, principal: 'owner-ui', kind: 'start', ...(company && { company }) });
const fact = (company, key = 'op-1') => ({ operationKey: key, state: 'terminal', version: 1, outcome: 'completed', ...(company && { company }) });
const context = (company, kind = 'import') => ({ company, identityKey: 'codex:w', kind });

test('an unbound connection routes each call by the company the call names', async () => {
  const { calls, client } = channel(); const hub = svc.serviceHub(client, {});
  await hub.admit(admit('alpha')); await hub.admit(admit('beta', 'op-2'));
  await (await hub.prepareAdmission(admit('beta', 'op-3')))();
  await hub.report(fact('alpha')); await hub.decide('t1', 'commit', 1, context('beta'));
  await hub.lookup('op-1', 'alpha'); await (await hub.prepareLookup('op-1', 'beta'))();
  await hub.projection('alpha'); await hub.pilotProjection('beta');
  await hub.observe({ company: 'alpha', operationKey: 'o', digest: 'd', identityKey: 'i', bindingGeneration: 1, callerKey: 'c', argus: { outcome: 'admitted' } });
  assert.deepEqual(calls.map(c => [c.method, c.args.company]), [
    ['admit', 'alpha'], ['admit', 'beta'], ['admit', 'beta'], ['report', 'alpha'], ['decide', 'beta'], ['lookup', 'alpha'], ['lookup', 'beta'],
    ['team.projection', 'alpha'], ['team.pilot-projection', 'beta'], ['shadow.observe', 'alpha']]);
});

test('an unbound connection refuses a call that names no company, and sends nothing', async () => {
  const { calls, client } = channel(); const hub = svc.serviceHub(client, {});
  assert.deepEqual(await hub.admit(admit()), { result: 'refused', code: 'hub_company_unknown' });
  assert.deepEqual(await (await hub.prepareAdmission(admit()))(), { result: 'refused', code: 'hub_company_unknown' });
  for (const run of [() => hub.report(fact()), () => hub.decide('t', 'commit', 1, context(undefined)), () => hub.lookup('op'), () => hub.projection(),
    () => hub.pilotProjection(), () => hub.observe({ operationKey: 'o', digest: 'd', identityKey: 'i', bindingGeneration: 1, callerKey: 'c', argus: { outcome: 'admitted' } })]) {
    await assert.rejects(run, error => error.code === 'hub_company_unknown');
  }
  assert.equal(calls.length, 0);
});

test('a bound connection refuses a call naming another company before sending, and keeps the default for a call naming none', async () => {
  const { calls, client } = channel(); const hub = svc.serviceHub(client, { company: 'alpha' });
  assert.deepEqual(await hub.admit(admit('beta')), { result: 'refused', code: 'hub_company_mismatch' });
  assert.deepEqual(await (await hub.prepareAdmission(admit('beta')))(), { result: 'refused', code: 'hub_company_mismatch' });
  for (const run of [() => hub.report(fact('beta')), () => hub.decide('t', 'commit', 1, context('beta')), () => hub.lookup('op', 'beta'), () => hub.prepareLookup('op', 'beta'),
    () => hub.projection('beta'), () => hub.pilotProjection('beta'),
    () => hub.observe({ company: 'beta', operationKey: 'o', digest: 'd', identityKey: 'i', bindingGeneration: 1, callerKey: 'c', argus: { outcome: 'admitted' } })]) {
    await assert.rejects(run, error => error.code === 'hub_company_mismatch');
  }
  assert.equal(calls.length, 0, 'nothing reached the channel');
  // The live default: a call naming no company is the bound company's.
  await hub.admit(admit()); await hub.report(fact()); await hub.lookup('op'); await hub.projection(); await hub.pilotProjection();
  assert.deepEqual(calls.map(c => [c.method, c.args.company]), [['admit', 'alpha'], ['report', 'alpha'], ['lookup', 'alpha'], ['team.projection', 'alpha'], ['team.pilot-projection', 'alpha']]);
});

test('a decision carries the kind of its own context, and only an import is decided', async () => {
  const { calls, client } = channel(); const hub = svc.serviceHub(client, {});
  await hub.decide('t1', 'commit', 2, context('alpha'));
  assert.equal(calls[0].args.kind, 'import');
  assert.deepEqual(svc.decideArgs('alpha', 't', 'abort', undefined, context('alpha', 'adopt')).kind, 'adopt', 'the argument builder states the context kind');
  await assert.rejects(hub.decide('t2', 'commit', 2, context('alpha', 'adopt')), error => error.code === 'hub_request_unsupported');
  assert.equal(calls.length, 1);
});

test('the shadow is closed to one company: another gets none, and the default is unchanged', () => {
  assert.deepEqual([...shadowModule.SHADOW_COMPANIES], ['scub111g']);
  assert.equal(shadowModule.hubShadow('ccs'), undefined);
  assert.equal(shadowModule.hubShadow('gmtrade'), undefined);
  const first = shadowModule.hubShadow();
  assert.ok(first, 'the default company has its shadow');
  assert.equal(shadowModule.hubShadow('scub111g'), first, 'the default is the same instance');
  after_.push(() => first.dispose());
});

test('the shadow reads the projection of its own company', async () => {
  const seen = []; const { HubShadowStore } = require(path.join(out, 'backend/hubShadowStore'));
  const hub = { observe: async () => ({ recorded: true, would: 'authorize', wouldCode: null, difference: 'none' }), report: async () => {},
    projection: async company => { seen.push(company); return { company, super: null, teams: [], omitted: [] }; } };
  const shadow = new shadowModule.HubShadow({ company: 'alpha', hub, store: new HubShadowStore(path.join(dir, 'shadow-a.sqlite')), isLegacy: () => true, sweepMs: 1e6 });
  shadow.observeSend({ operationId: 'op9', company: 'alpha', sessionId: 'codex:work1', callerKey: 'codex:super1', text: 'hi', outcome: 'refused', code: 'target_busy' });
  await new Promise(resolve => setImmediate(resolve)); await shadow.idle(); shadow.dispose();
  assert.ok(seen.length >= 1, 'the projection was read');
  assert.deepEqual([...new Set(seen)], ['alpha']);
});

test('the adapter reads the projection of its own company', async () => {
  const seen = []; const store = new HubInterlockStore(path.join(dir, 'adapter.sqlite')); store.setCompanyMode('alpha', 'hub', 1);
  const hub = { projection: async company => { seen.push(company); return { company, super: null, teams: [], omitted: [] }; } };
  const adapter = new HubAdapter({ company: 'alpha', store, hub, owner: { pid: process.pid, instance: 'a2' }, resolveCaller: () => undefined, pilotSupervisor: () => undefined,
    dispatch: async () => ({ nativeTurn: 't' }), stopDecision: async () => ({}), cancel: () => {}, captureStop: () => undefined, interrupt: () => {} });
  await adapter.agentGraph();
  assert.deepEqual(seen, ['alpha']);
});

test('no company outside the Hub scope gets a connection through the routing client', async () => {
  const opened = [];
  const { hub, apiFor } = hubClientByCompany(() => ['scub111g'], company => { opened.push(company); return svc.serviceHub(channel().client, { company }); });
  assert.equal(apiFor('ccs'), undefined);
  await assert.rejects(hub.admit({ ...admit('ccs'), principal: 'owner-ui' }), HubUnavailable);
  await assert.rejects(hub.report(fact('ccs')), HubUnavailable);
  await assert.rejects(hub.decide('t', 'commit', 1, context('ccs')), HubUnavailable);
  assert.deepEqual(opened, [], 'no connection was opened for a company outside the scope');
  assert.ok(apiFor('scub111g'));
});

// Correction 1, finding 3: a refused prepare never contacts the Hub (ready() would open and authenticate the connection).
test('a refused prepareAdmission or prepareLookup neither connects nor sends', async () => {
  for (const options of [{}, { company: 'alpha' }]) {
    const { calls, client, ready } = channel(); const hub = svc.serviceHub(client, options);
    const refusedCode = options.company ? 'hub_company_mismatch' : 'hub_company_unknown';
    const request = options.company ? admit('beta') : admit();
    assert.equal((await (await hub.prepareAdmission(request))()).code, refusedCode);
    await assert.rejects(() => hub.prepareLookup('op', options.company ? 'beta' : undefined), error => error.code === refusedCode);
    assert.equal(ready.count, 0, 'no connection was opened for a refused prepare');
    assert.equal(calls.length, 0);
  }
  // Control: a routable prepare does connect, so the spy can see it.
  const { client, ready } = channel(); const hub = svc.serviceHub(client, {});
  await hub.prepareAdmission(admit('alpha')); await hub.prepareLookup('op', 'alpha');
  assert.equal(ready.count, 2);
});

// Correction 1, finding 1: the company of an operation stays with it through the terminal report and through recovery.
test('an unbound shadow reports the end of an observed operation under its own company', async () => {
  const { HubShadowStore } = require(path.join(out, 'backend/hubShadowStore'));
  const { calls, client } = channel({ 'team.projection': args => ({ company: args.company, super: null, omitted: [], teams: [{ obligationId: 'o', alias: 'task-1', state: 'open',
    supervisor: 'codex:super1', bindings: [{ sessionId: 'codex:work1', bindingGeneration: 3, mode: 'edit', selection: { providerId: 'codex', model: 'm', effort: 'low', thinking: false },
      node: { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w' } }] }] }) });
  const hub = svc.serviceHub(client, {}); const store = new HubShadowStore(path.join(dir, 'shadow-end.sqlite'));
  const shadow = new shadowModule.HubShadow({ company: 'alpha', hub, store, isLegacy: () => true, sweepMs: 1e6 });
  shadow.observeSend({ operationId: 'op-end', company: 'alpha', sessionId: 'codex:work1', callerKey: 'codex:super1', text: 'hi', outcome: 'admitted', turnId: 't1', terminalOutcome: 'completed' });
  for (let i = 0; i < 20 && !store.get('detached:op-end')?.ended; i++) { await new Promise(resolve => setImmediate(resolve)); await shadow.idle(); }
  shadow.dispose();
  assert.deepEqual(calls.filter(c => ['shadow.observe', 'report'].includes(c.method)).map(c => [c.method, c.args.company]), [['shadow.observe', 'alpha'], ['report', 'alpha']]);
  assert.equal(store.get('detached:op-end').ended, true, 'the row was settled, so the Hub releases its shadow occupancy');
});

test('an unbound reconcile looks an unknown operation up under the journal company and settles it', async () => {
  const store = new HubInterlockStore(path.join(dir, 'recover.sqlite')); store.setCompanyMode('alpha', 'hub', 1);
  store.recordFirst('codex:rec', 'plain'); store.beginTransition('codex:rec', 'adopt', 't-rec', 'alpha');
  store.reserve('op:rec', 'codex:rec', 'fingerprint', { pid: process.pid, instance: 'a2' }); store.markUnknown('op:rec');
  assert.equal(store.unsettled('alpha').length, 1, 'precondition: one unsettled alpha operation');
  const { calls, client } = channel({ lookup: args => ({ operationKey: args.operationKey, state: 'abandoned', version: 1 }) });
  await HubAdapter.reconcile(store, svc.serviceHub(client, {}), 'alpha');
  assert.deepEqual(calls.filter(c => c.method === 'lookup').map(c => c.args.company), ['alpha']);
  assert.equal(store.unsettled('alpha').length, 0, 'the operation was settled');
});

// Round 2, finding 2: the three receipt lookups of getDetachedReceipt, driven through an unbound connection. Each hop is one row, so a
// hop that drops the company fails its own row: the existing-disposition refresh, the terminal receipt check and the unknown record.
{
  const { operationKeyOf } = require(path.join(out, 'backend/hubAdapter'));
  const SELECTION = { providerId: 'codex', model: 'm', effort: 'low', thinking: false };
  const SUPER = 'codex:super1', WORK = 'codex:work1', OWNER = { pid: process.pid, instance: 'a2' };
  let receiptFiles = 0;
  function receiptFixture(answers) {
    const store = new HubInterlockStore(path.join(dir, `receipt-${++receiptFiles}.sqlite`)); store.setCompanyMode('alpha', 'hub', 1);
    const manage = (key, node, mode) => { store.recordFirst(key, 'plain'); store.beginTransition(key, 'adopt', 't-' + key.replace(/[^A-Za-z0-9]/g, ''), 'alpha');
      store.resolveTransition(key, 't-' + key.replace(/[^A-Za-z0-9]/g, ''), 'commit', { bindingGeneration: 1, selection: SELECTION, mode, node }); };
    manage(SUPER, { nodeKey: 'super', role: 'super', workspace: 'D:/w/super' }, 'full-access');
    manage(WORK, { team: 'task-1', nodeKey: 'work', role: 'work', workspace: 'D:/w/work', parent: 'super' }, 'edit');
    const { calls, client } = channel(answers);
    const adapter = new HubAdapter({ company: 'alpha', store, hub: svc.serviceHub(client, {}), owner: OWNER, resolveCaller: token => token === 'token-super' ? SUPER : undefined,
      pilotSupervisor: () => SUPER, dispatch: async () => ({ nativeTurn: 't' }), stopDecision: async () => ({}), cancel: () => {}, captureStop: () => undefined, interrupt: () => {} });
    const opKey = operationKeyOf('op-r');
    const receipt = () => adapter.getDetachedReceipt({ type: 'getDetachedReceipt', operationId: 'op-r', sessionId: WORK, company: 'alpha', goal: 'task-1', key: 'work', agentToken: 'token-super' });
    return { store, calls, opKey, receipt };
  }
  const lookupsOf = calls => calls.filter(c => c.method === 'lookup').map(c => c.args.company);
  const remote = (over = {}) => args => ({ operationKey: args.operationKey, state: 'terminal', version: 2, nativeTurn: 't1', outcome: 'completed', ...over });

  test('an unbound receipt lookup refreshes an existing disposition under the adapter company', async () => {
    const { store, calls, opKey, receipt } = receiptFixture({ lookup: remote() });
    store.reserve(opKey, WORK, 'fingerprint', OWNER); store.markUnknown(opKey);
    store.recordExistingDisposition(opKey, { operationKey: opKey, state: 'admitted', version: 1, nativeTurn: 't1' });
    await receipt();
    assert.deepEqual(lookupsOf(calls), ['alpha']);
    assert.equal(store.existingDisposition(opKey).state, 'terminal', 'the refreshed proof was kept');
  });

  test('an unbound receipt lookup checks a terminal record with the Hub under the adapter company', async () => {
    const { store, calls, opKey, receipt } = receiptFixture({ lookup: remote({ version: 9 }) });
    store.reserve(opKey, WORK, 'fingerprint', OWNER); store.claimIntent(opKey, () => undefined);
    store.markAdmitted(opKey, 't1'); store.markTerminal(opKey, 'completed', 't1');
    assert.equal(store.journal(opKey).state, 'terminal', 'precondition: a terminal record');
    await receipt();
    assert.deepEqual(lookupsOf(calls), ['alpha']);
    assert.equal(store.journal(opKey).state, 'acknowledged', 'the matching Hub answer settled the record');
  });

  test('an unbound receipt lookup resolves an unknown record under the adapter company', async () => {
    const { store, calls, opKey, receipt } = receiptFixture({ lookup: remote({ version: 1 }) });
    store.reserve(opKey, WORK, 'fingerprint', OWNER); store.markUnknown(opKey);
    const reply = await receipt();
    assert.deepEqual(lookupsOf(calls), ['alpha']);
    assert.notEqual(reply.status, 'dispatch-unknown', 'the Hub answer reached the receipt');
  });
}

test('an unbound reconcile reports a locally abandoned operation under the journal company', async () => {
  const store = new HubInterlockStore(path.join(dir, 'recover-report.sqlite')); store.setCompanyMode('alpha', 'hub', 1);
  store.recordFirst('codex:rep', 'plain'); store.beginTransition('codex:rep', 'adopt', 't-rep', 'alpha');
  store.reserve('op:rep', 'codex:rep', 'fingerprint', { pid: process.pid, instance: 'a2' }); store.markUnknown('op:rep');
  const { calls, client } = channel({ lookup: args => ({ operationKey: args.operationKey, state: 'authorized', version: 1 }) });
  await HubAdapter.reconcile(store, svc.serviceHub(client, {}), 'alpha');
  assert.deepEqual(calls.filter(c => c.method === 'report').map(c => [c.args.company, c.args.state]), [['alpha', 'abandoned']]);
  assert.equal(store.unsettled('alpha').length, 0);
});
