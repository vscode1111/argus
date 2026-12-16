// A10 MCP fixtures shared by provider-contract.test.cjs and mcp-response-cards.test.cjs. Codex items follow
// codex-cli 0.177.4 app-server v2 as probed live (!notes/tasks/a10-mcp-response-cards): `item/started`
// carries `result: null`; a tool error is status `failed` with `error: null` and the text in `result`;
// a transport failure carries `error.message`. Invented inventory data only.
const CLAUDE_MCP_NAME = 'mcp__inventory__stock_level';
const mcpContent = (...texts) => ({ content: texts.map(text => ({ type: 'text', text })), structuredContent: null, _meta: null });
const mcpItem = (id, extra = {}) => ({ type: 'mcpToolCall', id, server: 'inventory', environmentId: null, tool: 'stock_level',
  arguments: { sku: `sku-${id}`, warehouse: 'north' }, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
  status: 'completed', result: null, error: null, durationMs: 4, ...extra });
const runningItem = (id, extra = {}) => mcpItem(id, { status: 'inProgress', durationMs: null, ...extra });
// A Claude MCP call as the webview receives it (tool_use name `mcp__<server>__<tool>`).
const claudeCall = (id, extra = {}) => ({ id, name: CLAUDE_MCP_NAME, input: { sku: `sku-${id}` }, ...extra });
const failures = { offline: 'inventory offline', locked: 'shelf locked' };
module.exports = { CLAUDE_MCP_NAME, mcpContent, mcpItem, runningItem, claudeCall, failures };
