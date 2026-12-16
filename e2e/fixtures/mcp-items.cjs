// A10 MCP fixtures shared by provider-contract.test.cjs and mcp-response-cards.test.cjs. Codex items follow
// the codex-cli 0.177.4 app-server v2 `mcpToolCall` item: {id, server, tool, status inProgress|completed|failed,
// arguments, result {content, structuredContent, _meta} | null, error {message} | null, durationMs}. Observed
// live: `item/started` carries `result: null`; a tool error is status `failed` with `error: null` and the text in
// `result`. From the generated schema only: a transport failure carries `error.message`. Invented inventory data.
const fs = require('node:fs');
const path = require('node:path');
const CLAUDE_MCP_NAME = 'mcp__inventory__stock_level';
const mcpContent = (...texts) => ({ content: texts.map(text => ({ type: 'text', text })), structuredContent: null, _meta: null });
const mcpItem = (id, extra = {}) => ({ type: 'mcpToolCall', id, server: 'inventory', environmentId: null, tool: 'stock_level',
  arguments: { sku: `sku-${id}`, warehouse: 'north' }, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
  status: 'completed', result: null, error: null, durationMs: 4, ...extra });
const runningItem = (id, extra = {}) => mcpItem(id, { status: 'inProgress', durationMs: null, ...extra });
// A Claude MCP call as the webview receives it (tool_use name `mcp__<server>__<tool>`).
const claudeCall = (id, extra = {}) => ({ id, name: CLAUDE_MCP_NAME, input: { sku: `sku-${id}` }, ...extra });
const failures = { offline: 'inventory offline', locked: 'shelf locked' };
// Reply sizes on both sides of the 128 KiB split in src/backend/sessionPages.ts.
const replaySizes = [{ size: 300, segmented: false }, { size: 135000, segmented: true }];

// A Claude transcript in a disposable home, read back by the real reader. `records` are transcript lines.
function loadClaudeTranscript(root, records) {
  const { loadSession } = require('../../out/backend/sessions');
  const home = fs.mkdtempSync(path.join(root, 'claude-home-')), workspace = path.join(home, 'workspace');
  const projects = path.join(home, '.claude', 'projects', path.resolve(workspace).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(workspace, { recursive: true }); fs.mkdirSync(projects, { recursive: true });
  const id = '11111111-2222-4333-8444-a10a10a10a10';
  fs.writeFileSync(path.join(projects, `${id}.jsonl`), records.map(line => JSON.stringify(line)).join('\n'));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = home; process.env.HOME = home;
  try { return loadSession(id, workspace); }
  finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}
// Records that end a Claude turn. The hidden two leave no visible row: the CLI's prompt about a separate
// background job, alone or answered by the placeholder the reader skips (shapes recorded in
// synthetic-user-message.spec.ts and task-notification-result.spec.ts).
const claudeNotification = { type: 'user', origin: { kind: 'task-notification' }, promptSource: 'sdk', message: { role: 'user', content: [
  '<task-notification>', '<task-id>a10stock1</task-id>', '<tool-use-id>toolu_inventory_restock</tool-use-id>',
  '<output-file>C:/inventory/restock.output</output-file>', '<status>completed</status>',
  '<summary>Background command "restock north" completed (exit code 0)</summary>', '</task-notification>'].join('\n') } };
const claudePlaceholder = { type: 'assistant', message: { id: 'placeholder-reply', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } };
// The missing result of the cut call below, arriving after the turn has ended.
const claudeLateResult = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_inventory_cut', content: 'units=7 TAIL-late' }] } };
const claudeEndings = {
  'a visible prompt': [{ type: 'user', message: { role: 'user', content: 'check orders' } }],
  'a hidden task notification': [claudeNotification],
  'a hidden task notification and the skipped placeholder': [claudeNotification, claudePlaceholder],
};
// A Claude turn with two same-name MCP uses; only the second gets a result of `size` characters. `ending`
// is the records after it; with none the turn may still be running.
function claudeCutTranscript(size, ending = claudeEndings['a visible prompt']) {
  const use = id => ({ type: 'tool_use', id, name: CLAUDE_MCP_NAME, input: { sku: id } });
  return [
    { type: 'user', message: { role: 'user', content: 'check stock' } },
    { type: 'assistant', message: { id: 'inventory-reply', model: 'inventory-model', content: [use('toolu_inventory_cut'), use('toolu_inventory_big')] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_inventory_big', content: `${'y'.repeat(size)} TAIL-big` }] } },
    ...ending,
  ];
}
module.exports = { CLAUDE_MCP_NAME, mcpContent, mcpItem, runningItem, claudeCall, failures, replaySizes, loadClaudeTranscript,
  claudeNotification, claudeLateResult, claudeEndings, claudeCutTranscript };
