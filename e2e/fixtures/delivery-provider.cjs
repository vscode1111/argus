const { randomUUID } = require('node:crypto'), readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');
const rpc = process.argv[2] === 'rpc'; let session = process.argv[3] || randomUUID(), turn, held = false;
let threadCwd;
if (process.argv[4]) fs.writeFileSync(process.argv[4], String(process.pid));
const emit = v => process.stdout.write(JSON.stringify(v) + '\n');
function finish(interrupted = false) {
  held = false;
  if (rpc) emit({ method: 'turn/completed', params: { threadId: session, turn: { id: turn, status: interrupted ? 'interrupted' : 'completed' } } });
  else emit({ type: 'result', subtype: 'success', result: '', num_turns: 1 });
}
function inventoryApproval(itemId = randomUUID()) {
  const command = 'node --test stock.test.cjs; node --test orders.test.cjs';
  const cwd = path.join(threadCwd, 'inventory-tests');
  emit({ method: 'item/started', params: { threadId: session, turnId: turn,
    item: { type: 'commandExecution', id: itemId, command, cwd } } });
  emit({ id: 941, method: 'item/commandExecution/requestApproval', params: {
    threadId: session, turnId: turn, itemId, command, cwd, reason: 'Review inventory batch details',
  } });
  held = true;
}
function capacityFailure(text, cwd) {
  return text.includes('Verify ordinary capacity recovery') ||
    text.includes('Managed worker approval pending.') && fs.existsSync(path.join(cwd, 'capacity-on-approval-notice'));
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const value = JSON.parse(line);
  if (!rpc) {
    if (value.type === 'control_response') {
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: turn, content: 'Synthetic selection recorded.' }] } });
      setTimeout(() => finish(), Number(process.env.ARGUS_TEST_ANSWER_DELAY_MS ?? 200)); return;
    }
    if (value.type !== 'user') return;
    const text = value.message.content.filter(c => c.type === 'text').map(c => c.text).join('').replace(/^🤖\s*/, '');
    emit({ type: 'system', subtype: 'init', session_id: session });
    if (capacityFailure(text, process.cwd())) {
      emit({ type: 'result', subtype: 'error', is_error: true, error: 'Inventory capacity unavailable' });
      return;
    }
    if (text.includes('Managed worker approval pending.') && fs.existsSync(path.join(process.cwd(), 'stall-approval-notice'))) return;
    if (text.includes('Test provider capacity response')) {
      emit({ type: 'result', subtype: 'error', is_error: true, error: 'Capacity unavailable' });
      return;
    }
    if (text.includes('Test provider watchdog hold')) return;
    if (text === 'Finish inventory before close') { finish(); setTimeout(() => process.exit(0), 500); return; }
    if (text === 'Coordinate inventory' && process.env.ARGUS_TEST_CONTROLLER) {
      const { spawn } = require('node:child_process'), path = require('node:path');
      const child = spawn(process.execPath, [path.join(__dirname, 'controller-runner.cjs')], { env: process.env, cwd: process.cwd(), windowsHide: true });
      let result = ''; child.stdout.on('data', data => { result += data; }); child.stderr.resume();
      child.on('exit', code => { emit({ type: 'assistant', message: { content: [{ type: 'text', text: (code === 0 ? 'Combined inventory passed ' : 'Combined inventory failed ') + result }] } }); finish(); });
      finish(); return;
    }
    if (text === 'Choose inventory') {
      turn = randomUUID(); const input = { questions: [{ question: 'Choose section', header: 'Section', options: [{ label: 'Stock' }, { label: 'Orders' }] }] };
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: turn, name: 'AskUserQuestion', input }] } });
      emit({ type: 'control_request', request_id: turn, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: turn, input } });
      held = true; return;
    }
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Synthetic inventory response.' }] } });
    if (text === 'Wait briefly' || text === 'Wait before tool') {
      held = true;
      setTimeout(() => {
        emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: randomUUID(), name: 'Bash', input: { command: 'synthetic wait' } }] } });
        if (text === 'Wait briefly') setTimeout(() => finish(), 100);
      }, text === 'Wait briefly' ? 0 : 500);
      return;
    }
    if (text === 'Complete stocktake') setTimeout(() => finish(), 1200);
    else if (text === 'Hold inventory') held = true; else finish();
    return;
  }
  const { method, id, params = {} } = value;
  if (id === 941 && value.result?.decision === 'accept') {
    emit({ id: 942, method: 'item/commandExecution/requestApproval', params: {
      threadId: session, turnId: turn, command: 'node --test follow-up.test.cjs', cwd: path.join(threadCwd, 'inventory-tests'),
    } });
    return;
  }
  if (([941, 942].includes(id) && value.result?.decision === 'decline') || (id === 943 && value.result?.decision === 'accept')) { finish(); return; }
  if ((id === 902 || id === 991) && value.result?.decision === 'accept') { finish(); return; }
  if (method === 'model/list') {
    const catalog = JSON.parse(process.env.ARGUS_TEST_MODEL_CATALOG || '[]');
    const data = [{ id: 'inventory-model', model: 'inventory-model', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      ...catalog.map(model => ({ id: model, model, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }))];
    emit({ id, result: { data } });
    return;
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    session = params.threadId || session;
    threadCwd = params.cwd;
    if (method === 'thread/resume' && !threadCwd && process.env.ARGUS_TEST_OFFLINE_RELAY === 'dispatch') {
      const catalog = path.join(process.env.ARGUS_TEST_TRANSFER_ROOT, 'workspace', 'offline-native-workspaces.json');
      threadCwd = JSON.parse(fs.readFileSync(catalog, 'utf8'))[session];
    }
    emit({ id, result: { thread: { id: session, cwd: threadCwd, status: { type: 'idle' } }, cwd: threadCwd,
      sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' } } });
    return;
  }
  if (method === 'turn/start') {
    turn = randomUUID();
    const earlyText = params.input?.[0]?.text || '';
    const heartbeat = process.env.ARGUS_TEST_FORWARD_HEARTBEAT;
    const barrier = process.env.ARGUS_TEST_FORWARD_BARRIER;
    if (heartbeat && (barrier ? params.input?.some(part => part.text?.includes(barrier)) : earlyText.endsWith('Hold inventory'))) {
      fs.writeFileSync(heartbeat, 'running\n');
      emit({ id, result: { turn: { id: turn } } });
      const finishHeartbeat = () => {
        clearInterval(pulse);
        fs.writeFileSync(heartbeat + '.finished', '');
        process.exit(0);
      };
      const pulse = setInterval(() => {
        if (barrier && fs.existsSync(heartbeat + '.stop')) finishHeartbeat();
        fs.appendFileSync(heartbeat, 'running\n');
      }, 40);
      setTimeout(finishHeartbeat, barrier ? 30000 : 5000);
      return;
    }
    if (earlyText.endsWith('Hold write reply')) return;
    if (earlyText.endsWith('Unusable write reply')) { emit({ id, result: {} }); return; }
    const relayCap = /Probe relay (frame|byte) cap$/.exec(earlyText)?.[1];
    if (relayCap && process.env.ARGUS_TEST_REVIEW_PHASE === 'relay') {
      const frameCount = relayCap === 'frame' ? 32 : 5;
      const payload = relayCap === 'frame' ? 'Ordinary burst' : 'x'.repeat(64 * 1024);
      let bytes = 0;
      for (let i = 0; i < frameCount; i++) {
        const frame = { threadId: session, turnId: turn, itemId: randomUUID(), delta: payload };
        if (relayCap === 'byte' && i === 3) {
          frame.delta = '';
          frame.delta = 'x'.repeat(256 * 1024 - bytes - Buffer.byteLength(JSON.stringify(frame)));
        }
        bytes += Buffer.byteLength(JSON.stringify(frame));
        emit({ method: 'item/agentMessage/delta', params: frame });
      }
      emit({ method: 'turn/completed', params: { threadId: session, turn: { id: randomUUID(), status: 'interrupted' } } });
      finish();
      finish(true);
      emit({ id, result: { turn: { id: turn } } });
      return;
    }
    if (earlyText.endsWith('List intake after relay') && process.env.ARGUS_TEST_REVIEW_PHASE === 'relay') {
      emit({ method: 'item/agentMessage/delta', params: {
        threadId: session, turnId: turn, itemId: randomUUID(), delta: 'New ordinary response before acknowledgment.'
      } });
    }
    if (earlyText === 'Verify delayed inventory batch') {
      const pendingTurn = turn;
      const release = path.join(threadCwd, 'release-inventory-approval');
      fs.writeFileSync(path.join(threadCwd, 'waiting-inventory-approval'), '');
      held = true;
      const wait = setInterval(() => {
        if (pendingTurn !== turn || !held) { clearInterval(wait); return; }
        if (!fs.existsSync(release)) return;
        clearInterval(wait);
        inventoryApproval();
        // The live interaction can be displayed before the native turn ID is proven.
        setTimeout(() => emit({ id, result: { turn: { id: pendingTurn } } }), 30);
      }, 10);
      return;
    }
    if (earlyText.endsWith('Inspect approvals')) {
      const approval = (id, turnId, command) => emit({ id, method: 'item/commandExecution/requestApproval',
        params: { threadId: session, turnId, command } });
      approval(901, randomUUID(), 'obsolete request');
      approval(902, turn, 'current request');
      emit({ id, result: { turn: { id: turn } } });
      return;
    }
    if (earlyText.endsWith('Test retained completion') || earlyText.endsWith('Test evicted completion')) {
      const retained = earlyText.endsWith('Test retained completion');
      if (!retained) finish();
      for (let index = 0; index < 5; index++) {
        emit({ method: 'turn/completed', params: { threadId: session,
          turn: { id: randomUUID(), status: 'completed' } } });
      }
      if (retained) finish();
      emit({ id, result: { turn: { id: turn } } });
      return;
    }
    if (earlyText.endsWith('Test detached early completion')) {
      finish();
      emit({ id, result: { turn: { id: turn } } });
      return;
    }
    emit({ id, result: { turn: { id: turn } } });
    emit({ method: 'item/agentMessage/delta', params: { threadId: session, turnId: turn, itemId: randomUUID(), delta: 'Synthetic inventory response.' } });
    const text = params.input?.[0]?.text?.replace(/^🤖\s*/, '');
    if (capacityFailure(text, threadCwd)) {
      emit({ method: 'turn/completed', params: { threadId: session,
        turn: { id: turn, status: 'failed', error: { message: 'Inventory capacity unavailable' } } } });
    } else if (text === 'Verify inventory batch') {
      inventoryApproval();
    } else if (text === 'Check managed stock') {
      // A10: a command next to two MCP calls, one of them named like the command item type. The turn stays
      // open so a late observer receives the active snapshot.
      const content = text => ({ content: [{ type: 'text', text }], structuredContent: null, _meta: null });
      const mcp = (id, tool, text) => ({ type: 'mcpToolCall', id, server: 'inventory', tool, arguments: { sku: id }, status: 'completed', result: content(text), error: null });
      for (const item of [
        { type: 'commandExecution', id: 'stock-command', command: 'node --test private-stock.test.cjs', cwd: threadCwd, status: 'completed', aggregatedOutput: 'private stock output', exitCode: 0 },
        mcp('stock-level', 'stock_level', 'units=1 TAIL-level'), mcp('stock-named', 'commandExecution', 'units=2 TAIL-named'),
      ]) {
        emit({ method: 'item/started', params: { threadId: session, turnId: turn, item: { ...item, status: 'inProgress', result: null, aggregatedOutput: null } } });
        emit({ method: 'item/completed', params: { threadId: session, turnId: turn, item } });
      }
      held = true;
    } else if (text === 'Verify inventory helper' && process.env.ARGUS_TEST_APPROVAL_COMMAND) {
      emit({ id: 943, method: 'item/commandExecution/requestApproval', params: {
        threadId: session, turnId: turn, command: process.env.ARGUS_TEST_APPROVAL_COMMAND, cwd: threadCwd,
      } });
      held = true;
    } else if (text === 'Test detached approval') {
      emit({ id: 991, method: 'item/commandExecution/requestApproval', params: {
        threadId: session, turnId: turn, command: 'synthetic command',
      } });
      held = true;
    } else if (text === 'Complete then disconnect') {
      setTimeout(() => { finish(); setTimeout(() => process.exit(0), 50); }, 500);
    } else if (text === 'Test detached failure') {
      emit({ method: 'turn/completed', params: {
        threadId: session, turn: { id: turn, status: 'failed', error: { message: 'Synthetic failure' } },
      } });
    } else if (text === 'Test detached unrelated completion') {
      emit({ method: 'turn/completed', params: {
        threadId: session, turn: { id: randomUUID(), status: 'completed' },
      } });
      held = true;
    } else if (text === 'Question before closing stocktake') {
      setTimeout(() => {
        emit({ method: 'item/completed', params: { threadId: session, turnId: turn,
          item: { id: randomUUID(), type: 'agentMessage', text: 'Confirm category', delivery: 'async',
            questions: [{ title: 'Choose category', options: ['Stock', 'Orders'] }] } } });
        finish();
      }, 500);
    } else if (text === 'Fail stocktake') {
      setTimeout(() => emit({ method: 'turn/completed', params: {
        threadId: session, turn: { id: turn, status: 'failed', error: { message: 'Synthetic failure' } },
      } }), 1200);
    } else if (text === 'Complete stocktake') setTimeout(() => finish(), 1200);
    else if (text === 'Hold inventory') held = true;
    else if (earlyText.startsWith('🤖 From session ') && process.env.ARGUS_TEST_REVIEW_PHASE === 'relay') {
      emit({ method: 'item/agentMessage/delta', params: { threadId: session, turnId: turn, itemId: randomUUID(), delta: earlyText } });
      if (earlyText.endsWith('Compare the disputed inventory.')) {
        setTimeout(() => emit({ method: 'turn/completed', params: {
          threadId: session, turn: { id: turn, status: 'failed', error: { message: 'Synthetic relay failure' } },
        } }), 15);
      } else setTimeout(() => finish(), 15);
    } else setTimeout(() => finish(), 15);
    return;
  }
  if (method === 'turn/steer') {
    emit({ id, result: {} });
    if (params.input?.[0]?.text?.replace(/^🤖\s*/, '') === 'Choose inventory') emit({ method: 'item/completed', params: { threadId: session, turnId: turn,
      item: { id: randomUUID(), type: 'agentMessage', text: 'Synthetic inventory choice', delivery: 'async', questions: [{ title: 'Choose section', options: ['Stock', 'Orders'] }] } } });
    setTimeout(() => finish(), 15); return;
  }
  if (method === 'turn/interrupt') {
    const race = path.join(threadCwd, 'detached-stop-race');
    if (fs.existsSync(race)) {
      const { outcome, errorDetail, interrupt } = JSON.parse(fs.readFileSync(race, 'utf8'));
      fs.appendFileSync(race + '-interrupts', 'interrupt\n');
      const terminal = () => {
        if (outcome === 'success') finish();
        else emit({ method: 'turn/completed', params: { threadId: session, turn: { id: turn, status: 'failed',
          error: errorDetail === null ? null : { message: errorDetail } } } });
      };
      if (interrupt === 'reject') {
        terminal();
        emit({ id, error: { code: -32000, message: 'Inventory interrupt refused' } });
      } else setTimeout(terminal, 3500);
      return;
    }
    emit({ id, result: {} }); setTimeout(() => finish(true), 15); return;
  }
  if (id !== undefined) emit({ id, result: {} });
});
