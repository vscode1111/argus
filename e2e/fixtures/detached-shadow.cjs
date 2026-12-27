const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { setTimeout: sleep } = require('node:timers/promises');
require('./detached-rpc.cjs');

const root = path.dirname(process.env.ARGUS_GRAPH_DB);
const fault = process.env.ARGUS_TEST_SHADOW_FAULT;
const log = console.warn;
console.warn = (...args) => {
  if (String(args[0]).startsWith('[hub-shadow]')) process.send({ type: 'shadowLog', text: args.join(' ') });
  else log(...args);
};

const keys = require('../../out/backend/hubPeerKeys');
const key = Buffer.from(process.env.ARGUS_TEST_SHADOW_KEY, 'hex');
assert.equal(key.length, 32);
keys.vaultServiceKey = async () => Buffer.from(key);
const { HubServiceClient, HubOutcomeUnknown } = require('../../out/backend/hubService');
const { HubShadowStore } = require('../../out/backend/hubShadowStore');
if (process.env.ARGUS_HUB_INTERLOCK_DB) {
  const { HubInterlockStore } = require('../../out/backend/hubInterlockStore');
  const reserve = HubInterlockStore.prototype.reserve;
  const marker = path.join(root, 'pilot-readopt-before-reserve');
  HubInterlockStore.prototype.reserve = function(operation, session, ...rest) {
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === session) {
      fs.unlinkSync(marker);
      const { identity, node, company } = this.managedNode(session);
      this.beginTransition(session, 'release', 'pilot-entry-release', company);
      this.resolveTransition(session, 'pilot-entry-release', 'commit');
      this.beginTransition(session, 'adopt', 'pilot-entry-adopt', company);
      this.resolveTransition(session, 'pilot-entry-adopt', 'commit', { ...identity, node });
    }
    return reserve.call(this, operation, session, ...rest);
  };
}
const recordSkip = HubShadowStore.prototype.recordSkip;
HubShadowStore.prototype.recordSkip = function(reason, key) {
  const result = recordSkip.call(this, reason, key);
  process.send({ type: 'shadowSkipCommitted', reason, key });
  return result;
};
const request = HubServiceClient.prototype.request;
const lost = new Set();
// Both ordinary calls and prepared admission share this authenticated request path.
HubServiceClient.prototype.request = async function(connection, discovery, method, args, timeout) {
  process.send({ type: 'shadowCall', method, args });
  if (method === 'team.projection') {
    const deadline = Date.now() + 5000;
    while (fs.existsSync(path.join(root, 'hold-projection'))) {
      assert.ok(Date.now() < deadline);
      await sleep(5);
    }
  }
  const reply = await request.call(this, connection, discovery, method, args, timeout);
  const dropTerminal = path.join(root, 'drop-terminal-ack');
  if (method === 'report' && args.state === 'terminal' && fs.existsSync(dropTerminal)) {
    fs.unlinkSync(dropTerminal);
    process.send({ type: 'droppedTerminalAck', args });
    this.close();
    throw new HubOutcomeUnknown();
  }
  process.send({ type: 'shadowReply', method, args, reply });
  if (method === 'admit' && process.env.ARGUS_HUB_INTERLOCK_DB) {
    const hold = path.join(root, 'pilot-hold-admission');
    if (fs.existsSync(hold)) {
      fs.writeFileSync(path.join(root, 'pilot-admission-ready'), '');
      const deadline = Date.now() + 5000;
      while (fs.existsSync(hold)) { assert.ok(Date.now() < deadline); await sleep(5); }
    }
  }
  if (fault === 'lost-replies' && ['shadow.observe', 'report'].includes(method) && !lost.has(method)) {
    lost.add(method);
    this.close();
    throw new HubOutcomeUnknown();
  }
  return reply;
};
if (fault === 'import') {
  const load = Module._load;
  Module._load = function(request, parent, ...args) {
    if (request === './hubShadow' && parent.filename.endsWith(path.join('backend', 'detachedSend.js'))) throw Error('Fixture observer load failure');
    return load.call(this, request, parent, ...args);
  };
}
