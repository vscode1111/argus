import type { ToolCallData } from '../types';

/** An MCP call: Codex marks it `kind: 'mcp'`, Claude names it `mcp__<server>__<tool>`. Its
 *  empty string result is an empty response, so only `undefined` means "no response". */
export function isMcpTool(call: Pick<ToolCallData, 'kind' | 'name'>): boolean {
  return call.kind === 'mcp' || call.name.startsWith('mcp__');
}
