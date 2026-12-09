const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');
const source = path.resolve(__dirname, '../webview/src/utils/agentFlowMapping.ts');
const output = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(source, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports: output });
const { mapAgentFlow } = output;
const node = (id, company, goal, role = 'work') => ({ id, company, goal, role, title: id });
const edge = (id, from, to, kind = 'delegates') => ({ id, from, to, kind });
const plain = value => JSON.parse(JSON.stringify(value));

test('mapping is deterministic, keeps unique typed identities and all original links', () => {
  const nodes = [node('a', 'North', 'Stock', 'super'), node('b', 'North', 'Stock'), node('c', 'South', 'Stock')];
  const edges = [edge('company:North', 'a', 'b'), edge('parallel', 'a', 'b', 'reviews'), edge('cross', 'c', 'b'), edge('peer', 'a', 'c', 'peer')];
  const mapped = plain(mapAgentFlow(nodes, edges));
  assert.deepEqual(mapped, plain(mapAgentFlow([...nodes].reverse(), [...edges].reverse())));
  assert.equal(new Set(mapped.nodes.map(item => item.id)).size, mapped.nodes.length);
  assert.equal(mapped.nodes.filter(item => item.type === 'company').length, 2);
  assert.equal(mapped.nodes.filter(item => item.type === 'goal').length, 2);
  assert.equal(mapped.nodes.find(item => item.data.id === 'a').parentId, mapped.nodes.find(item => item.type === 'company' && item.data.company === 'North').id);
  assert.deepEqual(mapped.edges.map(item => item.data.id).sort(), edges.map(item => item.id).sort());
  for (const item of mapped.edges) assert(mapped.nodes.some(n => n.id === item.source) && mapped.nodes.some(n => n.id === item.target));
});

test('large groups retain every node and skip links whose endpoints are not visible', () => {
  const nodes = Array.from({ length: 205 }, (_, i) => node(`worker-${i}`, 'Harbor', 'Stock'));
  const edges = [edge('shown', nodes[0].id, nodes[1].id), edge('hidden', nodes[0].id, 'missing')];
  const mapped = plain(mapAgentFlow(nodes, edges));
  assert.equal(mapped.nodes.filter(item => item.type === 'agent').length, 205);
  assert.deepEqual(mapped.edges.map(item => item.data.id), ['shown']);
  assert.deepEqual(mapped.hiddenEdges.map(item => item.id), ['hidden']);
});
