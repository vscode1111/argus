// A-GRANT: the local copy of a Hub holder grant, restart invalidation and the offline answer proof. The Hub is a disposable
// one built from the H6 branch (a private build, never the live release folder): a v9 ledger copied forward into the H0 v10
// scaffold under the system temp directory, with the grant tables applied on top. Set HUB_GRANT_BUILD_DIR to that build's
// `.build` folder. No daemon, port, live Hub file or Argus home is involved.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const out = path.resolve(process.env.ARGUS_TEST_OUT || path.join(__dirname, '../out'));
const base = path.resolve(__dirname, '../tmp'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'hub-grant-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_HUB_INTERLOCK_DB = path.join(dir, 'switch-off.sqlite');
process.env.ARGUS_USAGE_POLL = '0';
fs.writeFileSync(process.env.ARGUS_CONFIG, JSON.stringify({ claudeVpnMode: 'normal' }));

const HUB = path.resolve(process.env.HUB_GRANT_BUILD_DIR || 'D:\\_Projects\\_tools\\workday-hub-worktrees\\h6\\.build');
assert.ok(!/[\\/]release([\\/]|$)/i.test(HUB), 'the Hub build must be a private build, never the live release folder');
const { migrateHub } = require(path.join(HUB, 'src/hub-migrate.js'));
const { Grants, applyGrantSchema } = require(path.join(HUB, 'src/hub-grant.js'));
const { markDisposable, migrateHubV9ToV10Scaffold } = require(path.join(HUB, 'test/fixtures/hub-v10-scaffold.js'));
const { HolderGrants, grantAnswerCheck, grantWindowMs } = require(path.join(out, 'backend/hubGrant'));
const { HubInterlockStore } = require(path.join(out, 'backend/hubInterlockStore'));
const { HubInterlock } = require(path.join(out, 'backend/hubInterlock'));
const approval = require(path.join(out, 'backend/managedApproval'));
const { createSessionState } = require(path.join(out, 'backend/sessionState'));

const cleanups = [];
after(() => { for (const fn of cleanups.reverse()) { try { fn(); } catch { /* best effort */ } } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

const company = 'scub111g', MIN = 60_000, T0 = Date.parse('2027-01-02T00:00:00.000Z'), stamp = new Date(T0).toISOString();
const HOLDER = 'claude:super', TARGET = 'codex:work';
const obligation = 'a'.repeat(24);

/** One Hub, as the H6 tests build it. `clock.now` is the only time source of both sides. */
function hubWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workday-hub-ag-'));
  markDisposable(root);
  const from = path.join(root, 'hub-v9.sqlite');
  migrateHub({ to: from });
  {
    const db = new DatabaseSync(from);
    db.prepare('INSERT INTO obligations(id,company,text,created_at) VALUES (?,?,?,?)').run(obligation, company, 'Ship', stamp);
    db.prepare("INSERT INTO hub_owner_confirmations(id,company,kind,target,quote,quote_date,details,confirmed_at) VALUES ('conf-1',?,'team-obligation','t','q','2027-01-01','{}',?)").run(company, stamp);
    const node = db.prepare("INSERT INTO hub_nodes(company,node_id,role,team,worker_key,parent,generation,provider,model,effort,mode,focus,thinking,session_id,workspace,confirmation_id,transition_id,updated_at) VALUES (?,?,?,?,?,?,1,?,'m','high','edit',NULL,NULL,?,'D:\\w','conf-1',NULL,?)");
    node.run(company, 'super', 'super', null, null, null, 'claude', HOLDER, stamp);
    db.prepare("INSERT INTO obligation_teams(obligation_id,company,state,alias,supervisor,confirmation_id,created_at) VALUES (?,?,'staged','harbor','super','conf-1',?)").run(obligation, company, stamp);
    node.run(company, 'work', 'work', obligation, 'work', 'super', 'codex', TARGET, stamp);
    db.close();
  }
  const to = path.join(root, 'out.v10-scaffold.sqlite');
  migrateHubV9ToV10Scaffold({ root, from, to, protect: [] });
  const db = new DatabaseSync(to);
  cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  applyGrantSchema(db);
  const op = db.prepare("INSERT INTO hub_operations(operation_key,company,digest,principal,caller,target,binding_generation,state,outcome,native_turn,version,window_ms,authorized_at,updated_at) VALUES (?,?,?,'agent',?,?,1,'admitted',NULL,?,1,10000,?,?)");
  op.run('op-1', company, 'd-1', HOLDER, 'work', 'turn-1', stamp, stamp);
  return { db, hub: new Grants(db, { forward: () => true, categories: ['git.read', 'test.run'] }) };
}

/** The transport over that Hub. `hold` makes the next replies wait; the Hub still acts at call time. */
function world(t, { hold = [] } = {}) {
  const { db, hub } = hubWorld();
  const clock = { now: T0, skew: 0 };
  const calls = [];
  const down = { on: false };
  const wrap = name => async (...args) => {
    calls.push(name);
    if (down.on) throw Object.assign(Error('hub_unavailable'), { code: 'hub_unavailable' });
    const reply = hub[name](...args, clock.now - clock.skew);
    const gate = hold.shift();
    if (gate) await gate.promise;
    return reply;
  };
  const transport = {
    issue: wrap('issue'), renew: wrap('renew'), revoke: wrap('revoke'), check: wrap('check'),
    lookup: async (c, id) => hub.lookup(c, id, clock.now - clock.skew),
  };
  const state = {
    tokens: { tok: HOLDER, other: 'claude:other' }, ids: { [HOLDER]: { state: 'managed', bindingGeneration: 1 }, [TARGET]: { state: 'managed', bindingGeneration: 1 } },
    cancel: { [TARGET]: 0 },
    ix: { id: 'i-1', nativeTurn: 'turn-1', command: 'git status', cwd: 'D:\\w', options: ['accept', 'decline'], category: 'git.read' },
  };
  const facts = {
    holder: token => state.tokens[token], identity: key => state.ids[key], cancellation: key => state.cancel[key] ?? 0,
    interaction: key => key === TARGET ? state.ix : undefined,
  };
  const mk = () => { const g = new HolderGrants(transport, facts); g.clock = () => clock.now; return g; };
  const grants = mk();
  const args = (over = {}) => ({ company, grantId: 'g-1', holderKey: HOLDER, holder: 'super', holderGeneration: 1, targetKey: TARGET, target: 'work', targetGeneration: 1,
    operationKey: 'op-1', nativeTurn: 'turn-1', actions: ['steer', 'answer', 'approve', 'stop'], approvalCategories: ['git.read'], ...over });
  return { db, hub, clock, calls, down, transport, state, facts, grants, mk, args, gate: () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; } };
}
const codeOf = async fn => { try { await fn(); } catch (error) { return error.code ?? error.message; } return 'no error'; };

test('1 the deadline counts from the send time: a reply that arrives nine minutes late moves nothing', async t => {
  const gate = (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
  const late = world(t, { hold: [gate] });
  const issuing = late.grants.issue(late.args());
  late.clock.now = T0 + 9 * MIN;
  gate.resolve();
  await issuing;
  assert.ok(late.grants.holderGrant('tok', TARGET, 'stop'), 'valid at the reply');
  late.clock.now = T0 + 10 * MIN - 1;
  assert.ok(late.grants.holderGrant('tok', TARGET, 'stop'), 'valid one millisecond before the deadline');
  late.clock.now = T0 + 10 * MIN;
  assert.equal(late.grants.holderGrant('tok', TARGET, 'stop'), undefined, 'ended at send time plus the window, not at reply time plus the window');
  assert.equal(grantWindowMs, 10 * MIN);
});

test('1b a Hub that counted from its own reply still cannot lengthen our window', async t => {
  const gate = (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
  const w = world(t, { hold: [gate] });
  const lenient = { ...w.transport, issue: async r => ({ ...(await w.transport.issue(r)), expiresAt: new Date(T0 + 19 * MIN).toISOString() }),
    renew: async r => ({ ...(await w.transport.renew(r)), expiresAt: new Date(T0 + 29 * MIN).toISOString() }) };
  const grants = new HolderGrants(lenient, w.facts); grants.clock = () => w.clock.now;
  const issuing = grants.issue(w.args());
  w.clock.now = T0 + 9 * MIN;                   // the reply comes nine minutes late
  gate.resolve();
  await issuing;
  assert.ok(grants.holderGrant('tok', TARGET, 'stop'));
  w.clock.now = T0 + 10 * MIN;
  assert.equal(grants.holderGrant('tok', TARGET, 'stop'), undefined, 'send time plus the window, not the Hub reply');
  const gate2 = (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
  const renewing = world(t, { hold: [undefined, gate2] });
  const again = new HolderGrants({ ...renewing.transport, renew: async r => ({ ...(await renewing.transport.renew(r)), expiresAt: new Date(T0 + 29 * MIN).toISOString() }) }, renewing.facts);
  again.clock = () => renewing.clock.now;
  await again.issue(renewing.args());
  renewing.clock.now = T0 + 5 * MIN;
  const renewal = again.renew('g-1');
  renewing.clock.now = T0 + 14 * MIN;            // the renewal's reply is nine minutes late
  gate2.resolve();
  assert.equal(await renewal, true);
  assert.ok(again.holderGrant('tok', TARGET, 'stop'));
  renewing.clock.now = T0 + 15 * MIN;
  assert.equal(again.holderGrant('tok', TARGET, 'stop'), undefined, 'the renewal counts from its send time');
});

test('2 a reply that does not match the request, or is not active, creates no copy', async t => {
  const w = world(t);
  const lie = over => ({ ...w.transport, issue: async request => ({ ...(await w.transport.issue(request)), ...over }) });
  for (const [name, over] of [['other target generation', { targetGeneration: 2 }], ['other holder', { holder: 'work' }], ['other turn', { nativeTurn: 'turn-9' }], ['other target', { target: 'review' }], ['other holder generation', { holderGeneration: 2 }],
    ['other grant', { grantId: 'g-other' }], ['not active', { state: 'revoked' }], ['no deadline', { expiresAt: 'soon' }]]) {
    const grants = new HolderGrants(lie(over), w.facts); grants.clock = () => w.clock.now;
    const code = await codeOf(() => grants.issue(w.args({ grantId: `g-${name.replace(/ /g, '-')}` })));
    assert.notEqual(code, 'no error', name);
    assert.equal(grants.holderGrant('tok', TARGET, 'stop'), undefined, name);
  }
});

test('3 the grant covers only the actions it names, never a start', async t => {
  const w = world(t);
  await w.grants.issue(w.args({ actions: ['stop'], approvalCategories: [] }));
  assert.deepEqual(w.grants.holderGrant('tok', TARGET, 'stop'), { grantId: 'g-1' });
  assert.equal(w.grants.holderGrant('tok', TARGET, 'inject'), undefined, 'a steer is not named');
  assert.equal(w.grants.holderGrant('tok', TARGET, 'start'), undefined, 'no grant covers a start');
  const steer = world(t);
  await steer.grants.issue(steer.args({ actions: ['steer'], approvalCategories: [] }));
  assert.ok(steer.grants.holderGrant('tok', TARGET, 'inject'));
  assert.equal(steer.grants.holderGrant('tok', TARGET, 'stop'), undefined);
  assert.equal(steer.grants.holderGrant('other', TARGET, 'inject'), undefined, 'another caller');
  assert.equal(steer.grants.holderGrant('tok', 'codex:elsewhere', 'inject'), undefined, 'another target');
  assert.equal(steer.grants.holderGrant(undefined, TARGET, 'inject'), undefined, 'no token');
  await assert.rejects(() => steer.grants.issue(steer.args({ grantId: 'g-start', actions: ['start'] })), 'the Hub refuses a start action');
});

test('4 an identity that is not managed at the grant generation, or a moved cancellation generation, ends cover', async t => {
  for (const [name, change] of [
    ['holder generation', w => { w.state.ids[HOLDER] = { state: 'managed', bindingGeneration: 2 }; }],
    ['target generation', w => { w.state.ids[TARGET] = { state: 'managed', bindingGeneration: 2 }; }],
    ['holder not managed', w => { w.state.ids[HOLDER] = { state: 'unknown', bindingGeneration: 1 }; }],
    ['target not managed', w => { w.state.ids[TARGET] = { state: 'pending', bindingGeneration: 1 }; }],
    ['holder unknown', w => { delete w.state.ids[HOLDER]; }],
    ['cancellation generation', w => { w.state.cancel[TARGET] = 1; }],
  ]) {
    const w = world(t);
    await w.grants.issue(w.args());
    assert.ok(w.grants.holderGrant('tok', TARGET, 'stop'), name);
    change(w);
    assert.equal(w.grants.holderGrant('tok', TARGET, 'stop'), undefined, name);
    assert.equal(w.grants.answerProof('tok', TARGET), undefined, `${name}: no proof`);
  }
});

test('5 a grant issued for another generation than the identity holds is refused at once', async t => {
  const w = world(t);
  w.state.ids[TARGET] = { state: 'managed', bindingGeneration: 2 };
  await w.grants.issue(w.args());
  assert.equal(w.grants.holderGrant('tok', TARGET, 'stop'), undefined);
});

test('6 a replacement voids the earlier copy', async t => {
  const w = world(t);
  await w.grants.issue(w.args({ grantId: 'g-1' }));
  w.clock.now = T0 + MIN;
  await w.grants.issue(w.args({ grantId: 'g-2' }));
  assert.deepEqual(w.grants.holderGrant('tok', TARGET, 'stop'), { grantId: 'g-2' });
  assert.equal(w.grants.version('g-1'), undefined, 'the first copy is gone');
  assert.equal(await w.grants.renew('g-1'), false);
});

test('7 a restart voids the grant: the new process holds no copy and an old proof means nothing to it', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  const proof = w.grants.answerProof('tok', TARGET);
  assert.match(proof, /^[0-9a-f]{64}$/);
  const restarted = w.mk();
  assert.equal(restarted.holderGrant('tok', TARGET, 'stop'), undefined, 'no copy after a restart');
  assert.equal(restarted.answerProof('tok', TARGET), undefined);
  // The holder asks the Hub again and gets a fresh copy, but the old proof does not verify under the new process.
  w.clock.now = T0 + MIN;
  await restarted.issue(w.args());
  assert.equal(restarted.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'decline', proof }), 'approval_unavailable');
  assert.equal(restarted.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'decline', proof: restarted.answerProof('tok', TARGET) }), undefined);
});

test('8 expiry: valid before the deadline and gone at it, with no Hub call either way', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  const before = w.calls.length;
  w.clock.now = T0 + 10 * MIN - 1;
  assert.ok(w.grants.holderGrant('tok', TARGET, 'inject'));
  w.clock.now = T0 + 10 * MIN;
  assert.equal(w.grants.holderGrant('tok', TARGET, 'inject'), undefined);
  assert.equal(w.grants.answerProof('tok', TARGET), undefined);
  assert.equal(w.calls.length, before, 'cover is decided locally');
});

test('9 renewal: the new deadline is its send time plus the window, also when the reply comes late; an outage changes nothing', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  // A reply delayed to +14 minutes for a renewal sent at +5 ends at +15, not at +24.
  const g = w.gate();
  const slow = world(t, { hold: [undefined, g] });
  await slow.grants.issue(slow.args());
  slow.clock.now = T0 + 5 * MIN;
  const renewing = slow.grants.renew('g-1');
  slow.clock.now = T0 + 14 * MIN;
  g.resolve();
  assert.equal(await renewing, true);
  assert.equal(slow.grants.version('g-1'), 2);
  slow.clock.now = T0 + 15 * MIN - 1;
  assert.ok(slow.grants.holderGrant('tok', TARGET, 'stop'));
  slow.clock.now = T0 + 15 * MIN;
  assert.equal(slow.grants.holderGrant('tok', TARGET, 'stop'), undefined);
  // An outage: the renewal fails and the deadline of the issue stays.
  w.clock.now = T0 + 5 * MIN;
  w.down.on = true;
  assert.equal(await codeOf(() => w.grants.renew('g-1')), 'hub_unavailable');
  w.clock.now = T0 + 10 * MIN;
  assert.equal(w.grants.holderGrant('tok', TARGET, 'stop'), undefined, 'a failed renewal never extends');
  assert.equal(w.grants.version('g-1'), 1);
});

test('10 a stale renewal reply is ignored: the version never goes back and the next renewal still works', async t => {
  const g1 = (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
  const w = world(t, { hold: [undefined, g1] });
  await w.grants.issue(w.args());
  w.clock.now = T0 + MIN;
  const older = w.grants.renew('g-1');            // the Hub makes version 2; its reply waits
  w.clock.now = T0 + 2 * MIN;
  assert.equal(await w.grants.renew('g-1'), false, 'the newer request saw a stale expected version at the Hub');
  g1.resolve();
  assert.equal(await older, false, 'the older reply is not the newest request and is ignored');
  // The failed newer request read the Hub back: the version is 2 again and a further renewal is accepted.
  assert.equal(w.grants.version('g-1'), 2);
  w.clock.now = T0 + 3 * MIN;
  assert.equal(await w.grants.renew('g-1'), true);
  assert.equal(w.grants.version('g-1'), 3);
});

test('11 an in-order pair of renewals whose replies arrive reversed keeps the newer version', async t => {
  const a = (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
  const w = world(t, { hold: [undefined, a, undefined] });
  await w.grants.issue(w.args());
  w.clock.now = T0 + MIN;
  const one = w.grants.renew('g-1');             // Hub version 2, reply held
  w.clock.now = T0 + 2 * MIN;
  const two = w.grants.renew('g-1');             // stale expected version at the Hub: resynced
  a.resolve();
  await Promise.all([one, two]);
  assert.equal(w.grants.version('g-1'), 2);
  assert.ok(w.grants.holderGrant('tok', TARGET, 'stop'));
});

test('12 the Hub check is the authority: `usable` is never read, and a Hub revocation shows at the next confirm', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  assert.equal(await w.grants.confirm('g-1', 'stop'), true);
  assert.equal(await w.grants.confirm('g-1', 'approve', 'git.read'), true);
  const viewUsable = w.hub.lookup(company, 'g-1', T0).usable;
  assert.equal(viewUsable, true);
  w.hub.revoke({ company, grantId: 'g-1', principal: 'owner' }, T0 + MIN);
  w.clock.now = T0 + 2 * MIN;
  assert.equal(await w.grants.confirm('g-1', 'stop'), false, 'the Hub says no');
  // A confirm outside the copy's own actions never reaches the Hub.
  const narrow = world(t);
  await narrow.grants.issue(narrow.args({ actions: ['stop'], approvalCategories: [] }));
  const before = narrow.calls.length;
  assert.equal(await narrow.grants.confirm('g-1', 'approve', 'git.read'), false);
  assert.equal(narrow.calls.length, before);
  // A transport that answers `usable: true` with a failing check is not believed.
  const liar = new HolderGrants({ ...w.transport, issue: async r => ({ ...(await w.transport.issue(r)), usable: true }), check: async () => ({ valid: false, code: 'grant_not_active' }) }, w.facts);
  liar.clock = () => w.clock.now;
  w.clock.now = T0 + 3 * MIN;
  await liar.issue(w.args({ grantId: 'g-3' }));
  assert.equal(await liar.confirm('g-3', 'stop'), false);
});

test('18 an older renewal reply is ignored also when the newer request failed in an outage', async t => {
  const g = (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
  const w = world(t, { hold: [undefined, g] });
  await w.grants.issue(w.args());
  w.clock.now = T0 + MIN;
  const older = w.grants.renew('g-1');
  w.clock.now = T0 + 2 * MIN;
  w.down.on = true;
  assert.equal(await codeOf(() => w.grants.renew('g-1')), 'hub_unavailable');
  w.down.on = false;
  g.resolve();
  assert.equal(await older, false, 'the reply of a request that is no longer the newest does nothing');
  assert.equal(w.grants.version('g-1'), 1);
  w.clock.now = T0 + 10 * MIN;
  assert.equal(w.grants.holderGrant('tok', TARGET, 'stop'), undefined, 'the ignored reply did not move the deadline');
});

test('19 a clock that runs ahead gains nothing: the Hub caps the window it counted, and a renewal cannot lengthen it', async t => {
  const w = world(t);
  w.clock.skew = 2 * MIN;            // the Hub's clock is two minutes behind ours
  await w.grants.issue(w.args());
  w.clock.now = T0 + 8 * MIN - 1;
  assert.ok(w.grants.holderGrant('tok', TARGET, 'stop'));
  w.clock.now = T0 + 8 * MIN;
  assert.equal(w.grants.holderGrant('tok', TARGET, 'stop'), undefined, 'the Hub deadline (ten minutes from its own receipt) ends the copy');
});

test('20 revoke ends the copy first, so a Hub that cannot be reached still ends local cover; the Hub is told when it can be', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  w.down.on = true;
  assert.equal(await codeOf(() => w.grants.revoke('g-1')), 'hub_unavailable');
  assert.equal(w.grants.holderGrant('tok', TARGET, 'stop'), undefined);
  const ok = world(t);
  await ok.grants.issue(ok.args());
  await ok.grants.revoke('g-1');
  assert.equal(ok.hub.lookup(company, 'g-1', T0).state, 'revoked');
  assert.equal(ok.grants.holderGrant('tok', TARGET, 'stop'), undefined);
});

// --- the offline proof -----------------------------------------------------------------------------------------------
const ask = (w, over = {}) => ({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'decline', proof: w.proof, ...over });

test('13 an answer with the right proof passes; an accept needs a delegated category of the grant', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  w.proof = w.grants.answerProof('tok', TARGET);
  assert.equal(w.grants.verifyAnswer(ask(w, { decision: 'decline' })), undefined);
  assert.equal(w.grants.verifyAnswer(ask(w, { decision: 'accept' })), undefined, 'category git.read is in the grant');
  w.state.ix = { ...w.state.ix, category: 'deploy.prod' };
  assert.equal(w.grants.verifyAnswer(ask(w, { decision: 'accept', proof: w.grants.answerProof('tok', TARGET) })), 'hub_grant_required', 'category not in the grant');
  const noApprove = world(t);
  await noApprove.grants.issue(noApprove.args({ actions: ['answer'], approvalCategories: [] }));
  noApprove.proof = noApprove.grants.answerProof('tok', TARGET);
  assert.equal(noApprove.grants.verifyAnswer(ask(noApprove, { decision: 'accept' })), 'hub_grant_required', 'no approve action');
  assert.equal(noApprove.grants.verifyAnswer(ask(noApprove, { decision: 'decline' })), undefined);
  const noAnswer = world(t);
  await noAnswer.grants.issue(noAnswer.args({ actions: ['stop'], approvalCategories: [] }));
  assert.equal(noAnswer.grants.answerProof('tok', TARGET), undefined, 'a stop grant gives no answer proof');
});

test('14 an offline answer naming a different option, directory, command, generation, turn, interaction or grant is refused', async t => {
  const cases = [
    ['wrong option', w => undefined, { decision: 'accept-always' }, 'approval_unavailable'],
    ['decline not offered', w => { w.state.ix = { ...w.state.ix, options: ['accept'] }; }, {}, 'hub_grant_required'],
    ['no decision', w => undefined, { decision: undefined }, 'approval_unavailable'],
    ['directory', w => { w.state.ix = { ...w.state.ix, cwd: 'D:\\other' }; }, {}, 'approval_unavailable'],
    ['command', w => { w.state.ix = { ...w.state.ix, command: 'git push' }; }, {}, 'approval_unavailable'],
    ['options list', w => { w.state.ix = { ...w.state.ix, options: ['decline', 'accept'] }; }, {}, 'approval_unavailable'],
    ['interaction id', w => { w.state.ix = { ...w.state.ix, id: 'i-2' }; }, { interactionId: 'i-2' }, 'approval_unavailable'],
    ['native turn', w => { w.state.ix = { ...w.state.ix, nativeTurn: 'turn-2' }; }, {}, 'hub_grant_required'],
    ['holder generation', w => { w.state.ids[HOLDER] = { state: 'managed', bindingGeneration: 2 }; }, {}, 'hub_grant_required'],
    ['target generation', w => { w.state.ids[TARGET] = { state: 'managed', bindingGeneration: 2 }; }, {}, 'hub_grant_required'],
    ['cancellation generation', w => { w.state.cancel[TARGET] = 1; }, {}, 'hub_grant_required'],
    ['expired', w => { w.clock.now = T0 + 10 * MIN; }, {}, 'hub_grant_required'],
    ['another caller', w => undefined, { agentToken: 'other' }, 'hub_grant_required'],
    ['another target', w => undefined, { targetKey: 'codex:elsewhere' }, 'hub_grant_required'],
    ['no proof', w => undefined, { proof: undefined }, 'approval_proof_required'],
    ['short proof', w => undefined, { proof: 'abc' }, 'approval_proof_required'],
    ['wrong proof', w => undefined, { proof: '0'.repeat(64) }, 'approval_unavailable'],
  ];
  for (const [name, change, over, code] of cases) {
    const w = world(t);
    await w.grants.issue(w.args());
    w.proof = w.grants.answerProof('tok', TARGET);
    change(w);
    assert.equal(w.grants.verifyAnswer(ask(w, over)), code, name);
  }
  // A proof minted under one grant does not pass under another grant of the same pair (the digest is named).
  const w = world(t);
  await w.grants.issue(w.args({ grantId: 'g-1' }));
  const first = w.grants.answerProof('tok', TARGET);
  w.clock.now = T0 + MIN;
  await w.grants.issue(w.args({ grantId: 'g-2', approvalCategories: ['git.read', 'test.run'] }));
  assert.equal(w.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'decline', proof: first }), 'approval_unavailable');
});

test('15 the approval check: a grant proof is refused by default, beside an edge proof and for a session that is not a protected approval; a protected one takes the grant check', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  const state = createSessionState(dir); state.sessionId = TARGET;
  const message = { id: 'i-1', agentToken: 'tok', grantProof: w.grants.answerProof('tok', TARGET), response: { decision: 'decline' } };
  const refused = fn => { try { fn(); } catch (error) { return error.message; } return 'no error'; };
  const run = over => refused(() => approval.checkManagedApprovalAnswer({}, state, { ...message, ...over }));
  approval.setGrantAnswerCheck(undefined);
  after(() => approval.setGrantAnswerCheck(undefined));
  assert.equal(run({}), 'approval_unavailable', 'nothing installed');
  approval.setGrantAnswerCheck(grantAnswerCheck(w.grants));
  assert.equal(run({}), 'approval_unavailable', 'not a protected approval');
  assert.equal(run({ approvalProof: 'a'.repeat(64) }), 'approval_proof_ambiguous', 'beside an edge proof');
  // A protected approval (the classification is injected here) reaches the grant check and its answer counts.
  approval.setGrantAnswerCheck(grantAnswerCheck(w.grants, () => true));
  assert.equal(run({}), 'no error');
  assert.equal(run({ response: { decision: 'accept-always' } }), 'approval_unavailable', 'a wrong option');
  assert.equal(run({ id: 'i-2' }), 'approval_unavailable', 'another interaction');
  assert.equal(run({ agentToken: 'other' }), 'hub_grant_required', 'another caller');
  assert.equal(run({ grantProof: '0'.repeat(64) }), 'approval_unavailable', 'a wrong proof');
  // A message without a grant proof takes the unchanged path.
  approval.setGrantAnswerCheck(undefined);
  assert.equal(refused(() => approval.checkManagedApprovalAnswer({}, state, { id: 'i-1' })), 'no error');
});

// --- a Hub (or a copy of its reply) that disagrees -------------------------------------------------------------------
/** A transport with no Hub behind it: the replies are made here, so one field can differ at a time. */
function fakeWorld(t, { digest = 'd'.repeat(64), view = {} } = {}) {
  const w = world(t);
  const box = { digest, view: { ...view }, renewView: undefined };
  const reply = (r, version) => ({ grantId: r.grantId, state: 'active', version, expiresAt: new Date(w.clock.now + 10 * MIN).toISOString(), holder: r.holder, target: r.target,
    nativeTurn: r.nativeTurn, holderGeneration: r.holderGeneration, targetGeneration: r.targetGeneration, actions: r.actions, approvalCategories: r.approvalCategories,
    grantDigest: box.digest, ...box.view });
  const transport = { issue: async r => { box.last = r; return reply(r, 1); }, renew: async r => ({ ...reply({ ...box.last, ...r }, 2), ...box.renewView }), revoke: async r => reply(r, 3), check: async () => ({ valid: true }),
    lookup: async () => { throw Error('not used'); } };
  const grants = new HolderGrants(transport, w.facts); grants.clock = () => w.clock.now;
  return { ...w, box, grants };
}

test('21 a proof names every bound field: the proof of one copy never verifies under a copy that differs in one field', async t => {
  const ask = (w, proof) => w.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'decline', proof });
  for (const [name, change, over] of [
    ['digest', w => { w.box.digest = 'e'.repeat(64); }, {}],
    ['holder generation', w => { w.state.ids[HOLDER] = { state: 'managed', bindingGeneration: 2 }; }, { holderGeneration: 2 }],
    ['target generation', w => { w.state.ids[TARGET] = { state: 'managed', bindingGeneration: 2 }; }, { targetGeneration: 2 }],
    ['native turn', w => { w.state.ix = { ...w.state.ix, nativeTurn: 'turn-2' }; }, { nativeTurn: 'turn-2' }],
    ['cancellation generation', w => { w.state.cancel[TARGET] = 1; }, {}],
  ]) {
    const w = fakeWorld(t);
    await w.grants.issue(w.args());
    const first = w.grants.answerProof('tok', TARGET);
    assert.equal(ask(w, first), undefined, name);
    change(w);
    await w.grants.issue(w.args(over));           // the same grant ID again, read back with one field changed
    assert.equal(ask(w, first), 'approval_unavailable', name);
    assert.equal(ask(w, w.grants.answerProof('tok', TARGET)), undefined, `${name}: its own proof passes`);
  }
  // A grant that names an approval category but no approve action covers no accept.
  const odd = fakeWorld(t);
  await odd.grants.issue(odd.args({ actions: ['answer'], approvalCategories: ['git.read'] }));
  const proof = odd.grants.answerProof('tok', TARGET);
  assert.equal(odd.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'accept', proof }), 'hub_grant_required');
});

test('22 a renewal reply that names another version, digest, generation or an earlier deadline is treated as the Hub says', async t => {
  const renewWith = async (renewView, mutate) => {
    const w = fakeWorld(t);
    await w.grants.issue(w.args());
    w.clock.now = T0 + MIN;
    w.box.renewView = renewView;
    return { w, ok: await w.grants.renew('g-1') };
  };
  const good = await renewWith({}, undefined);
  assert.equal(good.ok, true);
  assert.equal(good.w.grants.version('g-1'), 2);
  // Not a newer version, another digest, another target generation: ignored, nothing moves.
  for (const [name, view] of [['older version', { version: 1 }], ['another digest', { grantDigest: 'f'.repeat(64) }], ['another generation', { targetGeneration: 2 }]]) {
    const r = await renewWith(view);
    assert.equal(r.ok, false, name);
    assert.equal(r.w.grants.version('g-1'), 1, name);
  }
  // A Hub that grants a shorter window than ours is followed at once.
  const shorter = await renewWith({ expiresAt: new Date(T0 + 3 * MIN).toISOString() });
  assert.equal(shorter.ok, true);
  shorter.w.clock.now = T0 + 3 * MIN;
  assert.equal(shorter.w.grants.holderGrant('tok', TARGET, 'stop'), undefined, 'the copy follows the Hub deadline');
});

// --- correction 1 ------------------------------------------------------------------------------------------------------
test('23 what the grant is bound to is read before the send: a Stop or a rebind inside the request refuses the copy', async t => {
  for (const [name, move] of [
    ['cancellation generation', w => { w.state.cancel[TARGET] = 1; }],
    ['target generation', w => { w.state.ids[TARGET] = { state: 'managed', bindingGeneration: 2 }; }],
    ['holder generation', w => { w.state.ids[HOLDER] = { state: 'managed', bindingGeneration: 2 }; }],
    ['target no longer managed', w => { w.state.ids[TARGET] = { state: 'unknown', bindingGeneration: 1 }; }],
  ]) {
    const w = world(t);
    const moving = new HolderGrants({ ...w.transport, issue: async r => { const reply = await w.transport.issue(r); move(w); return reply; } }, w.facts);
    moving.clock = () => w.clock.now;
    assert.equal(await codeOf(() => moving.issue(w.args())), 'grant_target_moved', name);
    assert.equal(moving.holderGrant('tok', TARGET, 'stop'), undefined, name);
    assert.equal(moving.version('g-1'), undefined, `${name}: no copy`);
  }
  // Nothing moved: the copy is made with the value read before the send.
  const quiet = world(t);
  await quiet.grants.issue(quiet.args());
  quiet.state.cancel[TARGET] = 1;
  assert.equal(quiet.grants.holderGrant('tok', TARGET, 'stop'), undefined, 'a later Stop still ends it');
});

test('24 an accept names a command and a directory; without either it is refused, a decline is not', async t => {
  for (const [name, ix] of [['no command', { command: undefined }], ['empty command', { command: '' }], ['no directory', { cwd: undefined }], ['empty directory', { cwd: '' }]]) {
    const w = world(t);
    await w.grants.issue(w.args());
    w.state.ix = { ...w.state.ix, ...ix };
    const proof = w.grants.answerProof('tok', TARGET);
    assert.equal(w.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'accept', proof }), 'approval_unavailable', name);
    assert.equal(w.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'decline', proof }), undefined, `${name}: a decline approves nothing`);
  }
});

test('25 only accept and decline are answers, as on the edge path, even when the provider offers other options', async t => {
  const w = world(t);
  await w.grants.issue(w.args());
  w.state.ix = { ...w.state.ix, options: ['accept', 'acceptForSession', 'decline', 'cancel'] };
  const proof = w.grants.answerProof('tok', TARGET);
  for (const decision of ['acceptForSession', 'cancel', 'ACCEPT', '', 1, null, {}]) {
    assert.equal(w.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision, proof }), 'approval_unavailable', String(decision));
  }
  assert.equal(w.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'decline', proof }), undefined);
  assert.equal(w.grants.verifyAnswer({ agentToken: 'tok', targetKey: TARGET, interactionId: 'i-1', decision: 'accept', proof }), undefined);
});

test('26 a reply broader than the request is not adopted as broader', async t => {
  const w = world(t);
  const broad = over => new HolderGrants({ ...w.transport, issue: async r => ({ ...(await w.transport.issue(r)), ...over }) }, w.facts);
  for (const [name, over] of [['another action', { actions: ['stop', 'steer'] }], ['another category', { approvalCategories: ['git.read', 'test.run'] }], ['no categories list', { approvalCategories: undefined }]]) {
    const grants = broad(over); grants.clock = () => w.clock.now;
    assert.equal(await codeOf(() => grants.issue(w.args({ grantId: `g-${name.replace(/ /g, '-')}`, actions: name === 'another category' ? ['approve'] : ['stop'], approvalCategories: name === 'another category' ? ['git.read'] : [] }))), 'grant_reply_broader', name);
    assert.equal(grants.holderGrant('tok', TARGET, 'inject'), undefined, name);
  }
  // A narrower reply is taken as narrower.
  const narrow = broad({ actions: ['stop'] }); narrow.clock = () => w.clock.now;
  await narrow.issue(w.args({ grantId: 'g-narrow' }));
  assert.ok(narrow.holderGrant('tok', TARGET, 'stop'));
  assert.equal(narrow.holderGrant('tok', TARGET, 'inject'), undefined, 'the steer the Hub did not grant is not covered');
  // A renewal reply that is broader is ignored.
  const fake = fakeWorld(t);
  await fake.grants.issue(fake.args({ actions: ['stop'], approvalCategories: [] }));
  fake.clock.now = T0 + MIN;
  fake.box.renewView = { actions: ['stop', 'steer'] };
  assert.equal(await fake.grants.renew('g-1'), false);
  assert.equal(fake.grants.version('g-1'), 1);
});

// --- the seam on the real interlock ------------------------------------------------------------------------------------
function interlockWorld(t) {
  const w = world(t);
  const store = new HubInterlockStore(path.join(dir, `store-${Math.random().toString(16).slice(2)}.sqlite`));
  const managed = (key, generation) => {
    store.recordFirst(key, 'plain');
    store.beginTransition(key, 'adopt', `adopt-${key}`, 'acme');
    store.resolveTransition(key, `adopt-${key}`, 'commit', { bindingGeneration: generation, selection: { providerId: key.split(':')[0], model: 'm', effort: 'high', thinking: true }, mode: 'edit' });
  };
  managed(HOLDER, 1); managed(TARGET, 1);
  const facts = {
    holder: token => token === 'tok' ? HOLDER : undefined, identity: key => store.identity(key), cancellation: key => store.cancellation(key),
    interaction: () => undefined,
  };
  const grants = new HolderGrants(w.transport, facts); grants.clock = () => w.clock.now;
  const interlock = new HubInterlock({ store, evidenceOf: () => ({ kind: 'none' }), grants });
  const session = createSessionState(dir); session.sessionId = TARGET;
  return { ...w, store, grants, interlock, session };
}

test('16 Stop and a steer into the running turn pass the interlock seam under a valid copy; owner Stop stays local and ends every copy', async t => {
  const w = interlockWorld(t);
  const ownerStop = () => w.interlock.stopDecision(w.session, { ui: true, agentToken: undefined });
  assert.deepEqual(w.interlock.stopDecision(w.session, { ui: false, agentToken: 'tok' }), { allowed: false, code: 'hub_grant_required' }, 'no copy yet');
  await w.grants.issue(w.args());
  const calls = w.calls.length;
  assert.deepEqual(w.interlock.stopDecision(w.session, { ui: false, agentToken: 'tok' }), { allowed: true });
  const record = w.store.identity(TARGET);
  assert.equal(w.interlock.stillManaged({ principal: 'agent', token: 'tok' }, record), undefined, 'a steer (busy A9) is local under the grant');
  assert.equal(w.interlock.stillManaged({ principal: 'agent', token: 'other' }, record), 'hub_grant_required');
  assert.deepEqual(ownerStop(), { allowed: true });
  assert.equal(w.calls.length, calls, 'neither decision called the Hub: no start, no admit');
  // The owner's Stop advances the cancellation generation; the copy ends with it.
  w.store.advanceCancellation(TARGET);
  assert.deepEqual(w.interlock.stopDecision(w.session, { ui: false, agentToken: 'tok' }), { allowed: false, code: 'hub_grant_required' });
  assert.equal(w.interlock.stillManaged({ principal: 'agent', token: 'tok' }, record), 'hub_grant_required');
  assert.deepEqual(ownerStop(), { allowed: true }, 'owner Stop is unconditional');
});

test('17 nothing in this module reaches the disk or a port', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/backend/hubGrant.ts'), 'utf8');
  assert.doesNotMatch(source, /require\(|from 'node:fs'|from 'fs'|writeFile|node:sqlite|node:net|node:http/, 'the copy is in memory only');
});
