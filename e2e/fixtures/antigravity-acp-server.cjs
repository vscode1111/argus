'use strict';

let buf = '';
let sessionCounter = 0;
let activePromptId = null;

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
    const msg = JSON.parse(line);
    handle(msg);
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
        agentInfo: { name: 'Mock Antigravity ACP', version: '1.6.1' },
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
  if (method === 'session/close' || method === 'session/set_mode' || method === 'session/set_model') {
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
        id: 'srv-perm-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tool-1', title: 'Run echo', rawInput: { command: 'echo hi' } },
          options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'deny' }],
        },
      });
      return;
    }
    if (text === 'ask-question') {
      activePromptId = id;
      send({
        id: 'srv-elicit-1',
        method: 'elicitation/create',
        params: {
          message: 'Pick one',
          requestedSchema: { type: 'object', properties: { choice: { type: 'string', description: 'Pick A or B', enum: ['A', 'B'] } } },
        },
      });
      return;
    }
    if (text === 'hang') {
      activePromptId = id;
      return;
    }
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file', kind: 'read', rawInput: { path: 'a.txt' } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: 'ok' } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from Antigravity' } } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: 1000, size: 100000, _meta: { antigravity: { turnUsage: { inputTokens: 900, outputTokens: 100 } } } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 900, outputTokens: 100 } } });
    return;
  }
  if (id === 'srv-perm-1' || id === 'srv-elicit-1') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(msg.result) } } } });
      send({ id: pid, result: { stopReason: 'end_turn' } });
    }
  }
}
