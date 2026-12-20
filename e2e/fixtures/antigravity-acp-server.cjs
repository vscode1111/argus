'use strict';

// Dual-purpose mock CLI/ACP server for Antigravity tests:
// Supports `acp`, `models`, `usage --json`, `conversations clean -y <id>`, or direct stdio ACP.
const args = process.argv.slice(2);
if (args[0] === 'models') {
  process.stdout.write('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\n');
  process.exit(0);
}
if (args[0] === 'usage' && args[1] === '--json') {
  process.stdout.write(JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', remaining_fraction: 0.85, reset_time: '2026-12-22T18:29:37Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.97, reset_time: '2026-12-20T23:35:36Z' },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'clean') {
  if (!args[3]) process.exit(2);
  process.stdout.write(`Deleted 1 conversation(s): ${args[3]}\n`);
  process.exit(0);
}

let buf = '';
let sessionCounter = 0;
let activePromptId = null;
let currentMode = 'default';

function send(obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    handle(JSON.parse(line));
  }
});

function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { load: {}, list: {}, close: {}, resume: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
      },
    });
    return;
  }
  if (method === 'session/new') {
    const sessionId = `agy-sess-${++sessionCounter}`;
    send({
      id,
      result: {
        sessionId,
        models: { availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }], currentModelId: 'gemini-4-neon-high' },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
      },
    });
    return;
  }
  if (method === 'session/load') {
    const sessionId = params.sessionId;
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'prev' } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } } });
    send({ id, result: { sessionId } });
    return;
  }
  if (method === 'session/list') {
    send({ id, result: { sessions: [{ sessionId: 'agy-sess-1', cwd: params.cwd, title: 'Mock session', updatedAt: '2026-12-20T18:00:00Z' }] } });
    return;
  }
  if (method === 'session/set_mode') {
    currentMode = params.modeId || 'default';
    send({ id, result: {} });
    return;
  }
  if (method === 'session/close' || method === 'session/set_model') {
    send({ id, result: {} });
    return;
  }
  if (method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (method === 'session/prompt') {
    const sessionId = params.sessionId;
    const text = params.prompt?.[0]?.text || '';
    if (text === 'ask-permission') {
      activePromptId = id;
      send({
        id: 'jetski-acp-front:2',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_perm_1',
            name: 'run_command',
            args: { CommandLine: 'whoami' },
            status: 'pending',
            kind: 'execute',
            title: 'whoami',
            rawInput: { CommandLine: 'whoami' },
          },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        },
      });
      return;
    }
    if (text === 'ask-question') {
      activePromptId = id;
      send({
        id: 'jetski-acp-front:3',
        method: 'elicitation/create',
        params: {
          message: 'Pick one',
          requestedSchema: { type: 'object', properties: { choice: { type: 'string', description: 'Pick A or B', enum: ['A', 'B'] } } },
        },
      });
      return;
    }
    if (text === 'make-plan') {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_plan_1',
            name: 'write_file',
            kind: 'edit',
            status: 'in_progress',
            rawInput: {
              ArtifactMetadata: { RequestFeedback: true, Summary: '2-step plan', UserFacing: true },
              Path: 'implementation_plan.md',
              Content: '# Plan\n1. Edit hello.txt',
            },
          },
        },
      });
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_plan_1', status: 'completed', rawOutput: 'ok' } } });
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Plan created.' } } } });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } });
      return;
    }
    if (text === 'plan-unsafe') {
      activePromptId = id;
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'call_bad_1', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'rm -rf' } },
        },
      });
      return;
    }
    if (text === 'hang') {
      activePromptId = id;
      return;
    }
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', title: 'read_file', kind: 'read', rawInput: { path: 'a.txt' } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: 'ok' } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Hello from Antigravity (${currentMode})` } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: 1000, size: 100000, _meta: { antigravity: { turnUsage: { inputTokens: 900, outputTokens: 100 } } } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 900, outputTokens: 100 } } });
    return;
  }
  if (id === 'jetski-acp-front:2' || id === 'jetski-acp-front:3') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(msg.result) } } } });
      send({ id: pid, result: { stopReason: 'end_turn' } });
    }
  }
}
