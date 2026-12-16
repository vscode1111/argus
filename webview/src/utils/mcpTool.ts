import type { ToolCallData } from '../types';

/** An MCP call: Codex marks it `kind: 'mcp'`, Claude names it `mcp__<server>__<tool>`. Its
 *  empty string result is an empty response, so only `undefined` means "no response". */
export function isMcpTool(call: Pick<ToolCallData, 'kind' | 'name'>): boolean {
  return call.kind === 'mcp' || call.name.startsWith('mcp__');
}

/** The built-in tool a call's own behavior is chosen by. An MCP call's name is its server's,
 *  so even a tool named Bash or AskUserQuestion selects none of it. */
export function builtinName(call: Pick<ToolCallData, 'kind' | 'name'>): string {
  return isMcpTool(call) ? '' : call.kind === 'command' ? 'Bash' : call.name;
}

/** An MCP call still running: neither a response nor a final status has arrived. */
export function mcpAwaiting(call: Pick<ToolCallData, 'result' | 'outcome'>): boolean {
  return call.result === undefined && (call.outcome === undefined || call.outcome === 'unknown');
}
