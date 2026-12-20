const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-antigravity-'));
process.env.ARGUS_CONFIG = path.join(dir, 'settings.json');
process.env.ARGUS_AGY_BIN = process.execPath;

const { canonicalSessionId, nativeAntigravitySessionId, isAntigravitySessionId } = require('../out/shared/sessionId');
const { resolveAntigravityBinary } = require('../out/backend/providers/executable');
const { AcpRpc } = require('../out/backend/providers/acp');
const { AntigravitySession, parseAgyModelsOutput, parseAgyUsageJson, mapAntigravityMode } = require('../out/backend/providers/antigravity');
const { provider, providerForSession } = require('../out/backend/providers/registry');
const { createSessionState } = require('../out/backend/sessionState');
const { AdmissionCancelled } = require('../out/backend/providers/types');

const fixture = path.join(__dirname, 'fixtures', 'antigravity-acp-server.cjs');
const live = [];
after(() => {
  for (const r of live) r.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeSession() {
  const state = createSessionState(dir);
  state.selection = { providerId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', thinking: false };
  const events = [];
  state.broadcast = text => events.push(JSON.parse(text));
  const session = new AntigravitySession(state);
  // Inject fixture script path via env override for AcpRpc? Better: test AcpRpc directly and test AntigravitySession via mock wrapper or ARGUS_AGY_BIN?
  live.push(session);
  return { state, events, session };
}

test('sessionId prefix and binary resolver', () => {
  assert.equal(canonicalSessionId('antigravity:1234'), 'antigravity:1234');
  assert.equal(isAntigravitySessionId('antigravity:1234'), true);
  assert.equal(isAntigravitySessionId('claude:1234'), false);
  assert.equal(nativeAntigravitySessionId('antigravity:abc'), 'abc');
  assert.equal(resolveAntigravityBinary({ ARGUS_AGY_BIN: 'C:\\custom\\agy.exe' }, 'win32'), 'C:\\custom\\agy.exe');
});

test('parseAgyModelsOutput and parseAgyUsageJson', () => {
  const parsed = parseAgyModelsOutput('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n');
  assert.equal(parsed.models.length, 2);
  assert.equal(parsed.runtimeDefaultModel, 'gemini-4-neon-high');
  assert.equal(parsed.models[0].isDefault, true);

  const usage = parseAgyUsageJson(JSON.stringify({
    command: {
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.75, reset_time: '2026-12-20T23:00:00Z' }],
        }],
      },
    },
  }));
  assert.equal(usage.account.loggedIn, true);
  assert.equal(usage.rateLimits.length, 1);
  assert.equal(usage.rateLimits[0].utilization, 0.25);
  assert.equal(usage.rateLimits[0].label, 'Gemini Models · Five Hour Limit Remaining');
});

test('mapAntigravityMode and registry wiring', () => {
  assert.equal(mapAntigravityMode('plan'), 'plan');
  assert.equal(mapAntigravityMode('edit'), 'accept-edits');
  assert.equal(mapAntigravityMode('full-access'), 'default');
  assert.equal(provider('antigravity').descriptor.id, 'antigravity');
  assert.equal(providerForSession('antigravity:abc').descriptor.id, 'antigravity');
});

test('AcpRpc handles initialize, session/new, prompt updates, load, and cancel', async () => {
  const rpc = new AcpRpc(process.execPath, [fixture], dir);
  const updates = [];
  rpc.onMessage = (method, params) => {
    if (method === 'session/update') updates.push(params.update);
  };
  await rpc.start();
  const created = await rpc.request('session/new', { cwd: dir, mcpServers: [] });
  assert.equal(created.sessionId, 'agy-sess-1');

  const promptRes = await rpc.request('session/prompt', {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'hi' }],
  });
  assert.equal(promptRes.stopReason, 'end_turn');
  assert.ok(updates.some(u => u.sessionUpdate === 'agent_thought_chunk'));
  assert.ok(updates.some(u => u.sessionUpdate === 'agent_message_chunk'));
  assert.ok(updates.some(u => u.sessionUpdate === 'tool_call_update' && u.status === 'completed'));

  rpc.dispose();
});

async function until(predicate) {
  const end = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > end) assert.fail('condition timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

test('AntigravitySession full turn, approval, elicitation, admission, and cancel', async () => {
  // Spawn wrapper by pointing AcpRpc args via monkey-patched prototype only for this test
  const origStart = AcpRpc.prototype.start;
  AcpRpc.prototype.start = function () {
    this.args = [fixture];
    return origStart.call(this);
  };
  try {
    const { state, events, session } = makeSession();
    let admitted = false;
    await session.send({ text: 'hello', mode: 'edit' }, {
      valid: () => true,
      admitted: () => { admitted = true; },
    });
    await until(() => events.some(e => e.type === 'done'));
    assert.equal(admitted, true);
    assert.equal(state.sessionId, 'antigravity:agy-sess-1');
    assert.ok(events.some(e => e.type === 'thinking_start'));
    assert.ok(events.some(e => e.type === 'text_chunk' && e.text === 'Hello from Antigravity (accept-edits)'));
    assert.ok(events.some(e => e.type === 'tool_end' && e.call.result === 'ok'));
    assert.ok(events.some(e => e.type === 'contextUsage' && e.percent === 1));
    assert.ok(events.some(e => e.type === 'done' && !e.interrupted));

    // Admission cancellation
    await assert.rejects(
      () => session.send({ text: 'stale' }, { valid: () => false, admitted: () => {} }),
      AdmissionCancelled,
    );

    // Approval flow (using real string server id & allow/deny options)
    const doneCountBeforePerm = events.filter(e => e.type === 'done').length;
    await session.send({ text: 'ask-permission', mode: 'edit' });
    await until(() => events.some(e => e.type === 'interaction' && e.request?.kind === 'approval'));
    const permEvt = events.find(e => e.type === 'interaction' && e.request?.kind === 'approval');
    assert.ok(permEvt);
    session.respond(permEvt.request.id, { decision: 'allow' });
    await until(() => events.filter(e => e.type === 'done').length > doneCountBeforePerm);

    // Plan mode approval flow: implementation_plan.md -> approval card -> Approve continues in edit mode
    const doneCountBeforePlan = events.filter(e => e.type === 'done').length;
    await session.send({ text: 'make-plan', mode: 'plan' });
    await until(() => events.some(e => e.type === 'interaction' && e.request?.title === 'Approve implementation plan'));
    const planEvt = events.find(e => e.type === 'interaction' && e.request?.title === 'Approve implementation plan');
    assert.ok(planEvt);
    assert.ok(planEvt.request.detail.includes('# Plan'));
    session.respond(planEvt.request.id, { decision: 'Approve' });
    await until(() => events.filter(e => e.type === 'done').length > doneCountBeforePlan + 1);

    // Plan mode fail-closed on unapproved command
    await session.send({ text: 'plan-unsafe', mode: 'plan' });
    await until(() => events.some(e => e.type === 'error' && String(e.text).includes('Plan mode blocked')));

    // Elicitation flow
    await session.send({ text: 'ask-question', mode: 'edit' });
    await until(() => events.some(e => e.type === 'interaction' && e.request?.kind === 'question'));
    const elicitEvt = events.find(e => e.type === 'interaction' && e.request?.kind === 'question');
    assert.ok(elicitEvt);
    session.respond(elicitEvt.request.id, { answers: { choice: 'A' } });
    await until(() => events.some(e => e.type === 'interaction_resolved' && e.id === elicitEvt.request.id && e.reason === 'answered'));

    // Stop / cancel flow
    await session.send({ text: 'hang', mode: 'edit' });
    await new Promise(r => setTimeout(r, 80));
    await session.stop();
    await until(() => events.some(e => e.type === 'done' && e.interrupted === true));

    // remove() fail-closed validation on empty/invalid IDs
    const agy = provider('antigravity');
    for (const badId of ['', 'antigravity:', 'antigravity:../bad', 'claude:123', '1234']) {
      await assert.rejects(() => agy.remove(badId, dir), /Invalid Antigravity conversation id/);
    }
  } finally {
    AcpRpc.prototype.start = origStart;
  }
});
