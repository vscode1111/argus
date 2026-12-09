const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'webview/src/components/AgentFlowPreview.tsx'), 'utf8');
const mapper = fs.readFileSync(path.join(root, 'webview/src/utils/agentFlowMapping.ts'), 'utf8');
function load(text) { const mod = new Module(path.join(root, 'layout-test.cjs')); mod.filename = path.join(root, 'layout-test.cjs'); mod.paths = Module._nodeModulePaths(root); mod._compile(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, mod.filename); return mod.exports; }
const start = source.indexOf('function preservePositions('), end = source.indexOf('export function AgentFlowPreview(');
assert(start > 0 && end > start);
const { preservePositions, arrange } = load("const ELK = require('elkjs/lib/elk.bundled.js'); const elk = new ELK();\n" + source.slice(start, end) + '\nmodule.exports={preservePositions,arrange};');
const { mapAgentFlow } = load(mapper);
const node = (id, company) => ({ id, company, goal: 'Stock', title: id, role: 'work' });
test('same update cannot overlap a new company and an existing growing company', async () => {
  const initial = mapAgentFlow([node('existing', 'Warehouse Z')], []), positions = await arrange(initial), before = JSON.stringify([...positions]);
  const next = mapAgentFlow([node('existing', 'Warehouse Z'), node('arrival', 'Warehouse Z'), node('new-company', 'Warehouse A')], []);
  let placed;
  try { placed = preservePositions({ mapping: initial, positions }, next, await arrange(next)); }
  catch (error) { assert.equal(error.message, 'No safe frame expansion'); assert.equal(JSON.stringify([...positions]), before); return; }
  const frames = next.nodes.filter(item => !item.parentId).map(item => placed.get(item.id)), [a, b] = frames;
  assert(!(a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y));
});
