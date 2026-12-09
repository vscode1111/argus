const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('built optional asset accepts its entry and rejects a missing or different entry', () => {
  const media = path.resolve(__dirname, '../media');
  const entry = fs.readFileSync(path.join(media, 'webview.js'), 'utf8').split('\n')[0];
  const guard = fs.readFileSync(path.join(media, 'agent-flow.js'), 'utf8').split('\n')[0];
  const context = vm.createContext({});
  vm.runInContext(entry, context);
  assert.doesNotThrow(() => vm.runInContext(guard, context));
  const empty = vm.createContext({});
  assert.throws(() => vm.runInContext(guard, empty), /Diagram asset pair mismatch/);
  vm.runInContext('globalThis[Symbol.for("argus.diagram.asset-pair")] = "different-build"', context);
  assert.throws(() => vm.runInContext(guard, context), /Diagram asset pair mismatch/);
});
