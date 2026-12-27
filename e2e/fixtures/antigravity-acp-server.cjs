'use strict';

// Dual-purpose mock CLI/ACP server for Antigravity tests:
// Supports `acp`, `models`, `usage --json`, `conversations clean -y <id>`, or direct stdio ACP.
const args = process.argv.slice(2);
const cleanedFile = process.env.ARGUS_AGY_TEST_CLEANED_FILE;
if (process.env.ARGUS_AGY_TEST_CHILD_FILE) {
  const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore', windowsHide: true,
  });
  require('node:fs').writeFileSync(process.env.ARGUS_AGY_TEST_CHILD_FILE, String(child.pid));
}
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
  if (cleanedFile) require('node:fs').writeFileSync(cleanedFile, args[3]);
  process.stdout.write(`Deleted 1 conversation(s): ${args[3]}\n`);
  process.exit(0);
}

let buf = '';
let sessionCounter = 0;
let activePromptId = null;
let activeSessionId = null;
let currentMode = 'default';
let currentModel = 'gemini-4-neon-high';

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
    const sessionId = `11111111-1111-4111-8111-${String(++sessionCounter).padStart(12, '0')}`;
    send({
      id,
      result: {
        sessionId,
        models: { availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }], currentModelId: 'gemini-4-neon-high' },
        configOptions: [{ id: 'thought_level', currentValue: 'high' }],
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
      },
    });
    return;
  }
  if (method === 'session/load') {
    const sessionId = params.sessionId;
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'prev' } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } } });
    send({ id, result: { sessionId, models: { currentModelId: currentModel },
      configOptions: [{ id: 'thought_level', currentValue: 'high' }] } });
    return;
  }
  if (method === 'session/list') {
    const sessionId = '11111111-1111-4111-8111-000000000001';
    const fs = require('node:fs');
    const cleaned = cleanedFile && fs.existsSync(cleanedFile) && fs.readFileSync(cleanedFile, 'utf8') === sessionId;
    const sessions = cleaned ? [] : [{ sessionId, cwd: params.cwd, title: 'Mock session', updatedAt: '2026-12-20T18:00:00Z' }];
    send({ id, result: { sessions } });
    return;
  }
  if (method === 'session/set_mode') {
    currentMode = params.modeId || 'default';
    send({ id, result: {} });
    return;
  }
  if (method === 'session/set_config_option') {
    send({ id, result: { configOptions: [{ id: params.configId, currentValue: params.value },
      { id: 'model', currentValue: currentModel.replace(/-(low|medium|high|xhigh)$/, '') }] } });
    return;
  }
  if (method === 'session/set_model') {
    currentModel = params.modelId;
    send({ id, result: {} });
    return;
  }
  if (method === 'session/close') {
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
    activeSessionId = sessionId;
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
          options: process.env.ARGUS_AGY_TEST_OPTIONS ? JSON.parse(process.env.ARGUS_AGY_TEST_OPTIONS)
            : [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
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
    if (text === 'die-once') {
      // Exits on the first prompt (marker file absent), then answers after ARGUS_AGY_TEST_DELAY_MS.
      const fs = require('node:fs');
      const once = process.env.ARGUS_AGY_TEST_ONCE_FILE;
      if (once && !fs.existsSync(once)) { fs.writeFileSync(once, 'died'); process.exit(1); }
      activePromptId = id;
      setTimeout(() => {
        if (activePromptId !== id) return;
        activePromptId = null;
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered' } } } });
        send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5 } } });
      }, Number(process.env.ARGUS_AGY_TEST_DELAY_MS || 0));
      return;
    }
    if (text === 'context-only' || text === 'turn-usage-only' || text === 'output-usage-only') {
      // Context occupancy without turn usage, turn usage only in the update, or only its output half: the usage paths apart.
      const turnUsage = text === 'turn-usage-only' ? { inputTokens: 700, outputTokens: 70 } : text === 'output-usage-only' ? { outputTokens: 70 } : undefined;
      const meta = turnUsage ? { _meta: { antigravity: { turnUsage } } } : {};
      const used = text === 'context-only' ? 10000 : text === 'output-usage-only' ? 9000 : 1000;
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used, size: 100000, ...meta } } });
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Counted' } } } });
      send({ id, result: { stopReason: 'end_turn', ...(text === 'context-only' ? { usage: { inputTokens: 900, outputTokens: 100 } } : {}) } });
      return;
    }
    if (text === 'die') process.exit(1);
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
      const text = msg.error && id === 'jetski-acp-front:3' ? 'Fixture elicitation rejected' : JSON.stringify(msg.result);
      send({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      send({ id: pid, result: { stopReason: 'end_turn' } });
    }
  }
}
