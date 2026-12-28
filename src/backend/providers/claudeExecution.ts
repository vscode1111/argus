import { nativeClaudeSessionId } from '../../shared/sessionId';
import { statSync } from 'fs';
import * as path from 'path';
import { reportRetryMessage, requireWritableInput, stageInputEvents, unpublishedReportRetries } from './nativeInput';
import { AdmissionCancelled } from './types';
import { spawn } from 'child_process';
import { agentEnvironment } from '../agentEnvironment';
import { nativeQuestionAnswers, resolveClaudeQuestion, clearClaudeQuestions } from './claudeQuestions';
import { IS_WIN, resolveClaudeBin, killProc, interruptProc, plural, writeControlResponse } from '../cli';
import { readConfig } from '../config';
import { noteUsageActivity } from '../usagePoller';
import { attachProcHandlers, broadcastBgTasks } from '../cliHandler';
import type { SessionState } from '../sessionState';
import { noteCliLaunch } from '../cliLaunchCount';
import { providerCommand, providerNetworkEnvironment, vpnMode } from '../providerVpn';
import { windowsBatchCommand } from './windowsBatchCommand';
import type { CodexOwnershipBinding } from './rpc';
import { DurableSupervisorEvidence } from '../durableSupervisorEvidence';
import { providerEndProven, recordTrustedProviderLaunch, SupervisorEvidence } from '../supervisorEvidence';
import { awaitClaudeTurnEnd, commitHubWrite, HubWriteRefused, type HubWriteGate } from '../hubInterlock';
import { noteClaudeTurnStart, noteClaudeUserFrame } from '../claudeIdleEvidence';
export { getCliLaunchCount, resetCliLaunchCount } from '../cliLaunchCount';
const ALLOWED_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'AskUserQuestion'];
const PLAN_BLOCKED_TOOLS = ['Write', 'Edit', 'AskUserQuestion'];
const STOP_INTERRUPT_TIMEOUT_MS = 5_000;
const ownedProcesses = new WeakMap<object, CodexOwnershipBinding>();

function checkOwnership(s: SessionState, ownership?: CodexOwnershipBinding, proc = s.currentProc): void {
  const existing = proc && ownedProcesses.get(proc);
  if ((proc && existing !== ownership && (existing || ownership)) || ownership && (s.sessionId !== ownership.owner.sessionId ||
    !ownership.evidence.matches(ownership.owner) || !ownership.store.isActive(ownership.owner) ||
    ownership.store.isInventoried(ownership.owner) && (!(ownership.evidence instanceof DurableSupervisorEvidence) ||
      !ownership.evidence.matchesStore(ownership.store)))) throw new Error('Claude session ownership unavailable');
}

type ClaudeSendMessage = { type?: string; text?: string; images?: Array<{ data: string; mediaType: string; name?: string }>; mode?: string; _silent?: boolean; _askResume?: boolean };
/** An admitted interlock write; `consume` is the caller's admission effect, run only after the last veto. */
export interface ClaudeHubWrite { gate: HubWriteGate; consume?: () => void }

export function handleSend(s: SessionState, msg: ClaudeSendMessage, beforeSubmit?: () => void, ownership?: CodexOwnershipBinding,
  approvalNotice = false, hub?: ClaudeHubWrite, local?: { veto: () => void; validate?: () => void; consume?: () => void }) {
  checkOwnership(s, ownership);
  const text = msg.text ?? '';
  const images = msg.images;
  // Any send spends tokens, including a mid-turn inject and a silent retry, so it is
  // what keeps the usage poller awake (and wakes it after a paused hour).
  noteUsageActivity();
  const route = vpnMode('claude');
  const supervisor = IS_WIN ? process.env.ARGUS_CLAUDE_SUPERVISOR : undefined;
  if (ownership && supervisor === undefined) throw new Error('Claude session ownership requires a Windows supervisor');
  if (supervisor !== undefined) {
    let available = false;
    try { available = path.win32.isAbsolute(supervisor) && statSync(supervisor).isFile(); } catch { /* unavailable */ }
    if (!available) {
      s.broadcast(JSON.stringify({ type: 'error', text: 'Failed to start Claude CLI: Configured Claude supervisor is unavailable' }));
      if (s.cliDone || !s.currentProc) s.broadcast(JSON.stringify({ type: 'done' }));
      return;
    }
  }

  if (s.currentProc?.stdin?.writable && !s.cliDone && !msg._silent && !msg._askResume) {
    const initialProc = s.currentProc;
    if ((s.currentProcKey?.startsWith('dedicated:') ? 'dedicated' : 'normal') !== route) {
      s.broadcast(JSON.stringify({ type: 'error', text: 'Claude VPN mode changed. Wait for the current turn to finish, then send again.' }));
      return;
    }
    // With a gate, the vetoes run here and again at the frame, and the effects below run only
    // after the frame's commit, so a refusal leaves the question and the retry slot as they were.
    if (hub && !approvalNotice) hub.gate.check('inject');
    const injectEffects = () => {
      s.lastMessage = reportRetryMessage(msg, { text, images, mode: msg.mode });
      // Correction 4: a report consumed locally into a running turn is unseen until its user_inject is written.
      if (local?.consume && s.lastMessage) unpublishedReportRetries.add(s.lastMessage);
      s.lastInputMode = msg.mode;
      // A question still open in this process blocks the CLI, so the message would never be
      // read. Writing instead of choosing is an answer of its own: decline the question and
      // let the model read the message next.
      if (!local) declinePendingAsks(s, 'The user wrote a message instead of choosing an option. Read it next and follow it.', 'superseded');
    };
    if (!approvalNotice && !hub) injectEffects();
    const contentBlocks: Array<Record<string, unknown>> = [];
    if (images && images.length > 0) {
      for (const img of images) {
        if (img.mediaType.startsWith('text/')) {
          contentBlocks.push({ type: 'text', text: `[Attached file: ${img.name ?? 'file.txt'}]\n${Buffer.from(img.data, 'base64').toString('utf-8')}` });
        } else if (img.mediaType === 'application/pdf') {
          contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
        } else {
          contentBlocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
        }
      }
    }
    if (text) contentBlocks.push({ type: 'text', text });
    const stdinMsg = JSON.stringify({ type: 'user', message: { role: 'user', content: contentBlocks } });
    s.sendLog('info', `Mid-turn inject: ${stdinMsg.length} bytes to stdin`);
    checkOwnership(s, ownership);
    const localInput = local && requireWritableInput(initialProc.stdin);
    if (local) {
      const veto = () => {
        if (s.currentProc !== initialProc || s.cliDone || s.stopping) throw new HubWriteRefused('hub_target_changed', false);
        requireWritableInput(initialProc.stdin);
        local.veto();
      };
      local.validate?.();
      veto();
      if (!approvalNotice && s.askViaStdio) {
        declinePendingAsks(s, 'The user wrote a message instead of choosing an option. Read it next and follow it.', 'superseded', veto);
        local.validate?.();
        veto();
      }
      local.consume?.();
    }
    if (approvalNotice) {
      const proc = s.currentProc;
      const input = requireWritableInput(proc.stdin);
      if (!beforeSubmit || s.currentProc !== proc || s.cliDone || s.stopping || s.pendingAskTools.size) throw new AdmissionCancelled();
      commitHubWrite(hub?.gate, 'inject', beforeSubmit);
      s.lastMessage = null;
      s.lastInputMode = msg.mode;
      input.write(stdinMsg + '\n');
    } else {
      if (hub) {
        // The gate checks that the admitted process is still current; the write also needs that
        // process still taking input and still in this turn, or the inject would start a turn.
        hub.gate.commit('inject', () => {
          if (!s.currentProc?.stdin?.writable || s.cliDone) throw new HubWriteRefused('hub_target_changed', false);
          hub.consume?.();
        });
        injectEffects();
      }
      (localInput ?? s.currentProc.stdin).write(stdinMsg + '\n');
    }
    noteClaudeUserFrame(s);
    // The turn stops being the CLI's own the moment the user speaks into it: they are now
    // waiting on this answer, so it must ring on completion. This branch returns before the
    // reset block below that normally clears the flag.
    s.autonomousTurn = false;
    if (s.lastMessage) unpublishedReportRetries.delete(s.lastMessage);
    s.broadcast(JSON.stringify({ type: 'user_inject', text, images }));
    return;
  }

  hub?.gate.check('start');
  const publishMessage = () => {
    s.broadcast(JSON.stringify({ type: 'message', message: { id: String(Date.now()), role: 'user', content: text, images } }));
  };
  if (!msg._silent && !beforeSubmit && !local?.consume) publishMessage();

  const isPlan = msg.mode === 'plan';
  const tools = isPlan ? ALLOWED_TOOLS.filter(t => !PLAN_BLOCKED_TOOLS.includes(t)) : ALLOWED_TOOLS;
  // `--print` silently drops AskUserQuestion from the tool list (CLI 2.1.323, measured in
  // !notes/tasks/claude-worker-control/scripts/probe-ask-stdio.js); routing permission
  // prompts to stdio brings it back, and the question then waits in-process for a
  // control_response. AskUserQuestion is left out of --allowedTools so it is the one tool
  // that asks; every other can_use_tool request is denied, the CLI's own --print default.
  const askViaStdio = tools.includes('AskUserQuestion');
  const baseArgs = [
    '--print', '--verbose',
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--include-partial-messages',
    '--tools', tools.join(','),
    '--allowedTools', (askViaStdio ? tools.filter(t => t !== 'AskUserQuestion') : tools).join(','),
    ...(askViaStdio ? ['--permission-prompt-tool', 'stdio'] : []),
  ];
  // Derived from the config at spawn time (see getInfo): the latest switchModel /
  // switchEffort / switchThinking always wins, whichever channel or process it came from.
  const cfg = { ...readConfig(), ...s.selection };
  const model = cfg.model || s.serverDefaultModel;
  if (model) baseArgs.push('--model', model);
  if (!cfg.thinking) {
    baseArgs.push('--effort', 'low');
  } else if (cfg.effort) {
    baseArgs.push('--effort', cfg.effort);
  }
  if (cfg.appendSystemPrompt) baseArgs.push('--append-system-prompt', cfg.appendSystemPrompt);
  if (isPlan) {
    baseArgs.push('--permission-mode', 'plan', '--disallowedTools', PLAN_BLOCKED_TOOLS.join(','));
  } else if (msg.mode === 'full-access') {
    baseArgs.push('--permission-mode', 'bypassPermissions');
  }
  const procKey = route + ':' + (supervisor ?? '') + ':' + (ownership ? ownership.owner.generation + ':' : '') + baseArgs.join(' ');
  const args = [...baseArgs];
  // A managed start decides reuse once: a process it does not reuse is always replaced with
  // --resume on the admitted conversation, never started blank.
  const hubReuse = !!hub && !s.stopping && s.currentProc?.stdin?.writable === true && s.currentProcKey === procKey;
  // The conversation a new process is started on; a process started without --resume serves one not known yet.
  let startedOn: string | undefined;
  if (s.sessionId && (hub ? !hubReuse : !s.currentProc || s.currentProcKey !== procKey || s.stopping)) {
    startedOn = s.sessionId;
    args.push('--resume', nativeClaudeSessionId(s.sessionId));
  }

  const retryMessage = beforeSubmit ? null : reportRetryMessage(msg, { text, images, mode: msg.mode });
  if (!msg._silent) {
    s.lastMessage = retryMessage;
    if (local?.consume && retryMessage) unpublishedReportRetries.add(retryMessage);
    s.lastInputMode = msg.mode;
    s.watchdog.state.autoRetryCount = 0;
  }

  s.buffer = '';
  s.stderrOutput = '';
  s.textAccum = '';
  s.resetStaleTimer();
  s.watchdog.state.active = false;
  s.receivedDeltas = false;
  s.receivedThinkingDeltas = false;
  s.liveOutputChars = 0;
  s.completedOutputTokens = 0;
  s.liveInputTokens = 0;
  s.suppressCliOutput = false;
  s.cliDone = false;
  noteClaudeTurnStart(s);
  noteClaudeUserFrame(s);
  s.autonomousTurn = false;
  s.toolMap.clear();
  s.answeredTools.clear();
  s.pendingAskTools.clear();
  s.askRequests.clear();
  s.askReplies.clear();
  s.pendingFollowUp = undefined;

  // A stop that has not settled yet (the interrupted turn still owes its `result`) must not
  // hand its process to this turn: that pending result would be read as *this* turn's and
  // end it a few milliseconds in, which is the empty-1s-turn failure in another costume.
  // Measured, the acknowledgement takes single-digit ms, so this only trips when a send
  // lands in that window - it falls back to the old kill-and-respawn, never to a wrong turn.
  if (s.stopping) abortPendingStop(s, 'Send arrived before the stopped turn settled; respawning');

  const canReuse = hub ? hubReuse : s.currentProc?.stdin?.writable === true && s.currentProcKey === procKey;
  let proc: ReturnType<typeof spawn>;
  if (canReuse) {
    proc = s.currentProc!;
    s.sendLog('info', 'Reusing claude process');
  } else {
    if (s.currentProc) {
      s.sendLog('info', 'Args changed, respawning claude');
      killProc(s.currentProc);
    }
    const claudeBin = resolveClaudeBin();
    s.sendLog('info', `Spawning claude: ${args.join(' ')}`);
    // spawn() throws synchronously when the OS refuses a new process (e.g. resource
    // exhaustion -> "spawn UNKNOWN"). That must stay a per-turn error: uncaught it
    // kills the server process and every other client's connection with it.
    try {
      const command = providerCommand('claude', route, claudeBin, args, IS_WIN);
      const supervisedArgs = supervisor !== undefined && command.shell
        ? [`"${process.env.ComSpec || 'cmd.exe'}"`, '/d', '/e:on', '/v:off', '/s', '/c', windowsBatchCommand(claudeBin, command.args)]
        : [command.binary, ...command.args];
      const options = { cwd: s.workspaceDir, shell: supervisor !== undefined ? false : command.shell,
        argv0: supervisor !== undefined && command.shell ? `"${supervisor}"` : undefined,
        windowsVerbatimArguments: supervisor !== undefined && command.shell, windowsHide: true, env: providerNetworkEnvironment(route, agentEnvironment(s)) };
      checkOwnership(s, ownership);
      proc = ownership ? ownership.evidence.spawn(supervisor!, supervisedArgs[0], supervisedArgs.slice(1), options)
        : supervisor !== undefined
          ? SupervisorEvidence.spawnOrdinary(supervisor, supervisedArgs, options)
          : spawn(command.binary, command.args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      const systemShell = path.win32.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'cmd.exe');
      if (supervisor !== undefined && (!command.shell || process.env.ComSpec?.toLowerCase() === systemShell.toLowerCase())) {
        recordTrustedProviderLaunch(proc, command.shell ? claudeBin : command.binary);
      }
      if (ownership) ownedProcesses.set(proc, ownership);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      s.currentProc = undefined;
      s.currentProcKey = undefined;
      s.cliDone = true;
      s.sendLog('error', `spawn failed: ${message}`);
      s.broadcast(JSON.stringify({ type: 'error', text: `Failed to start Claude CLI: ${message}` }));
      s.broadcast(JSON.stringify({ type: 'done' }));
      return;
    }
    noteCliLaunch('claude');
    s.currentProc = proc;
    s.currentProcKey = procKey;
    attachProcHandlers(s, proc, () => checkOwnership(s, ownership, proc), startedOn);
  }
  s.askViaStdio = askViaStdio;
  // Reaped when a *new* process is spawned, not on every send. An orphan is created by a
  // process dying (hard kill, kill-all, daemon respawn - see
  // !notes/tasks/empty-1s-turn/notes.md), and the replacement cannot deliver the
  // notifications its predecessor's tasks owed, so that set is worthless to it; a reused
  // process still owns its tasks and will report them. Clearing on every send instead
  // dropped tasks that were genuinely still running - tolerable while the count was a
  // footnote on one message, wrong now that it is a live indicator, because typing
  // anything mid-watch zeroed it and nothing could restore it (`task_started` is emitted
  // once per task and never re-emitted, measured in
  // !notes/tasks/bg-task-indicators/scripts/probe-task-started.js).
  if (!canReuse && s.pendingBgTasks.size > 0) {
    s.pendingBgTasks.clear();
    broadcastBgTasks(s);
  }
  const publishThinking = () => {
    s.broadcast(JSON.stringify({ type: 'thinking_start', reused: canReuse }));
  };
  if (!msg._askResume && !beforeSubmit && !local?.consume) publishThinking();
  s.watchdog.state.lastEventTime = Date.now();
  s.watchdog.state.active = true;

  const contentBlocks: Array<Record<string, unknown>> = [];
  if (images && images.length > 0) {
    for (const img of images) {
      if (img.mediaType.startsWith('text/')) {
        contentBlocks.push({ type: 'text', text: `[Attached file: ${img.name ?? 'file.txt'}]\n${Buffer.from(img.data, 'base64').toString('utf-8')}` });
      } else if (img.mediaType === 'application/pdf') {
        contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
      } else {
        contentBlocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
      }
    }
    s.sendLog('debug', `Attaching ${plural(images.length, 'attachment')}`);
  }
  if (text) contentBlocks.push({ type: 'text', text });
  const stdinMsg = JSON.stringify({ type: 'user', message: { role: 'user', content: contentBlocks } });
  s.sendLog('debug', `stdin: ${stdinMsg.length} bytes`);
  const frame = stdinMsg + '\n';
  if (!local) checkOwnership(s, ownership, proc);
  let localInput: ReturnType<typeof requireWritableInput> | undefined;
  if (local && !beforeSubmit) {
    try {
      checkOwnership(s, ownership, proc);
      if (s.currentProc !== proc || proc.pid === undefined || proc.killed) throw new HubWriteRefused('hub_target_changed', false);
      localInput = requireWritableInput(proc.stdin);
      local.validate?.();
      local.veto();
      local.consume?.();
    } catch (error) {
      abandonUnwrittenTurn(s, 'unwritten');
      throw error;
    }
  }
  if (beforeSubmit) {
    const publish = stageInputEvents(s, () => {
      publishMessage();
      publishThinking();
    });
    let input: ReturnType<typeof requireWritableInput>;
    try {
      if (s.currentProc !== proc || proc.pid === undefined || proc.killed) throw new Error('Provider process is unavailable');
      input = requireWritableInput(proc.stdin);
      if (!hub) {
        if (local) checkOwnership(s, ownership, proc);
        beforeSubmit();
        if (!local) checkOwnership(s, ownership, proc);
      } else {
        try { hub.gate.commit('start', beforeSubmit); }
        catch (error) { abandonUnwrittenTurn(s, false); throw error; }
      }
    } catch (error) {
      if (local) abandonUnwrittenTurn(s, false);
      throw error;
    }
    hub?.gate.observeProviderEnd?.(proc, () => providerEndProven(proc, ownedProcesses.get(proc)?.evidence));
    input.write(frame);
    publish();
  } else {
    if (hub) {
      try { hub.gate.commit('start', hub.consume); } catch (error) {
        abandonUnwrittenTurn(s, true, error instanceof HubWriteRefused && error.cancelled);
        if (error instanceof HubWriteRefused && error.cancelled) return;
        throw error;
      }
    }
    hub?.gate.observeProviderEnd?.(proc, () => providerEndProven(proc, ownedProcesses.get(proc)?.evidence));
    (localInput ?? proc.stdin!).write(frame);
    if (retryMessage && unpublishedReportRetries.delete(retryMessage)) publishMessage();
    if (local?.consume && !msg._askResume) publishThinking();
  }
  if (hub) awaitClaudeTurnEnd(s, proc, hub.gate);
}

// The interlock or the admission refused the frame at the last moment. Nothing reached the
// provider, so the turn ends here instead of waiting on output that will never come. A staged
// send published nothing and only resets state; the refusal itself reaches the caller.
function abandonUnwrittenTurn(s: SessionState, announced: boolean | 'unwritten', stopped = false) {
  s.cliDone = true;
  s.watchdog.state.active = false;
  if (announced) s.broadcast(JSON.stringify({ type: 'done', ...(stopped && { interrupted: true }),
    ...(announced === 'unwritten' && { unwritten: true }) }));
}

// Sends the reply to a question asked through `can_use_tool`, now or as soon as the CLI's
// request arrives (the tool_use event precedes it, so a quick answer can beat it).
export function replyToAsk(s: SessionState, toolId: string, reply: Record<string, unknown>) {
  const requestId = s.askRequests.get(toolId);
  if (requestId) {
    s.askRequests.delete(toolId);
    writeControlResponse(s.currentProc, requestId, reply);
  } else {
    s.askReplies.set(toolId, reply);
  }
}

// Declines every question still waiting in this process, marking each one cancelled in
// the UI. Used by Stop and by a message typed instead of an answer.
export function declinePendingAsks(s: SessionState, message: string, reason: 'cancelled' | 'superseded' = 'cancelled', beforeWrite?: () => void) {
  if (!s.askViaStdio) return;
  if (beforeWrite && [...s.pendingAskTools].some(id => !s.askRequests.get(id))) {
    throw new HubWriteRefused('hub_target_changed', false);
  }
  for (const toolId of s.pendingAskTools) {
    const tc = s.toolMap.get(toolId);
    const publishCancellation = () => s.broadcast(JSON.stringify({ type: 'tool_end', call: {
      id: toolId, name: tc?.name ?? 'AskUserQuestion', input: tc?.input ?? {}, result: JSON.stringify({ cancelled: true }),
    } }));
    const reply = { behavior: 'deny', message };
    if (!beforeWrite) {
      s.answeredTools.add(toolId);
      publishCancellation();
      replyToAsk(s, toolId, reply);
      continue;
    }
    const requestId = s.askRequests.get(toolId);
    beforeWrite();
    if (!requestId || !writeControlResponse(s.currentProc, requestId, reply)) throw new HubWriteRefused('hub_target_changed', false);
    s.askRequests.delete(toolId);
    s.answeredTools.add(toolId);
    publishCancellation();
    resolveClaudeQuestion(s, toolId, reason);
  }
  if (!beforeWrite) clearClaudeQuestions(s, reason, false);
}

export function handleToolAnswer(s: SessionState, msg: { type: string; id?: string; answers?: unknown; mode?: string }, ownership?: CodexOwnershipBinding) {
  checkOwnership(s, ownership);
  const answerId = msg.id ?? '';
  const answers = nativeQuestionAnswers(s, answerId, msg.answers);
  const content = JSON.stringify({ answers });
  const tc = s.toolMap.get(answerId);

  // In-process question: the CLI is still waiting on its can_use_tool request, so the
  // answer becomes that request's reply and the same turn carries on.
  if (s.askViaStdio && s.pendingAskTools.has(answerId) && s.currentProc && !s.cliDone) {
    s.answeredTools.add(answerId);
    s.broadcast(JSON.stringify({ type: 'tool_end', call: { id: answerId, name: tc?.name ?? 'AskUserQuestion', input: tc?.input ?? {}, result: content } }));
    s.sendLog('info', `Tool answer for ${answerId} (in-process): ${content.slice(0, 100)}`);
    const input = (tc?.input && typeof tc.input === 'object' ? tc.input : {}) as Record<string, unknown>;
    replyToAsk(s, answerId, answers && Object.keys(answers).length > 0
      ? { behavior: 'allow', updatedInput: { ...input, answers } }
      : { behavior: 'deny', message: 'The user dismissed the question without answering.' });
    resolveClaudeQuestion(s, answerId, Object.keys(answers).length ? 'answered' : 'cancelled');
    // The watchdog skipped its ticks while the question was open; the wait was the user's,
    // not a stalled CLI, so the idle clock restarts here.
    s.watchdog.state.lastEventTime = Date.now();
    return;
  }

  resolveClaudeQuestion(s, answerId, Object.keys(answers).length ? 'answered' : 'cancelled');
  s.answeredTools.add(answerId);

  s.broadcast(JSON.stringify({ type: 'tool_end', call: { id: answerId, name: tc?.name ?? 'AskUserQuestion', input: tc?.input ?? {}, result: content } }));
  s.sendLog('info', `Tool answer for ${answerId}: ${content.slice(0, 100)}`);

  if (s.pendingAskTools.size === 0 && s.sessionId && answers && Object.keys(answers).length > 0) {
    s.pendingFollowUp = { answers, toolId: answerId, mode: msg.mode };
    if (s.cliDone) s.flushAskFollowUp();
  } else {
    if (s.pendingAskTools.size === 0) s.suppressCliOutput = false;
    if (s.currentProc?.stdin?.writable) s.currentProc.stdin.end();
    if (s.pendingAskTools.size === 0 && s.cliDone) {
      setTimeout(() => s.broadcast(JSON.stringify({ type: 'done' })), 100);
    }
  }
}

// Gives up on an in-flight interrupt and falls back to the old kill-and-detach. Used
// wherever a stopped turn's process must not survive into whatever comes next: a send that
// beat the interrupt's acknowledgement, and the /clear reset. (newSession is deliberately
// not one of them - it moves this client to a fresh entry and leaves the old one, process
// and pending stop included, to whichever clients are still in it.)
export function abortPendingStop(s: SessionState, reason: string) {
  if (!s.stopping) return;
  s.stopping = false;
  if (s.stopKillTimer) { clearTimeout(s.stopKillTimer); s.stopKillTimer = null; }
  if (!s.currentProc) return;
  const stale = s.currentProc;
  s.currentProc = undefined;
  s.currentProcKey = undefined;
  s.sendLog('info', reason);
  killProc(stale);
}

export function handleStop(s: SessionState, ownership?: CodexOwnershipBinding) {
  s.watchdog.state.active = false;
  if (s.watchdog.state.retryTimer) {
    clearTimeout(s.watchdog.state.retryTimer);
    s.watchdog.state.retryTimer = null;
  }
  s.watchdog.state.retrying = false;
  // A question waiting in-process blocks the CLI; decline it before the interrupt so the
  // turn can end and acknowledge.
  let permitted = true;
  try { checkOwnership(s, ownership); } catch { permitted = false; }
  if (permitted) declinePendingAsks(s, 'The user stopped the turn.');
  for (const toolId of s.pendingAskTools) {
    const tc = s.toolMap.get(toolId);
    s.broadcast(JSON.stringify({ type: 'tool_end', call: { id: toolId, name: tc?.name ?? 'AskUserQuestion', input: tc?.input ?? {}, result: JSON.stringify({ cancelled: true }) } }));
  }
  clearClaudeQuestions(s, 'cancelled', false);
  // Interrupt a live turn rather than killing the process. A killed CLI leaves its
  // transcript ending on a user message nobody answered, and the CLI repairs that on the
  // next `--resume` by splicing a synthetic "No response requested." assistant turn into
  // the conversation - which it then sends to the model on every later turn (measured, see
  // !notes/tasks/no-response-requested/notes.md), until the model starts answering real
  // questions with those four words. The repair only fires when the *last* message is a
  // user message, so keeping the process alive is what fixes it: the next send reuses it
  // with no `--resume`, that answer lands after the abandoned message, and the abandoned
  // message is no longer last.
  const proc = s.currentProc;
  if (permitted && proc && !s.cliDone && interruptProc(proc)) {
    s.stopping = true;
    s.sendLog('info', 'Stop: interrupting the turn, keeping the CLI for reuse');
    s.stopKillTimer = setTimeout(() => {
      // The interrupt was written but never acknowledged with a `result`. Fall back to the
      // old behaviour rather than leave a stopped turn generating where nobody can see it.
      if (!s.stopping) return;
      s.stopping = false;
      s.stopKillTimer = null;
      s.sendLog('warn', 'Stop: interrupt not acknowledged, killing the CLI');
      if (s.currentProc === proc) { s.currentProc = undefined; s.currentProcKey = undefined; }
      killProc(proc);
    }, STOP_INTERRUPT_TIMEOUT_MS);
  } else if (proc) {
    // No live turn to interrupt, or the pipe is already gone. Detach before killing,
    // exactly like the /clear handler: `close` arrives a beat after killProc, and until it
    // does the dying proc still has a writable stdin - so a send issued right after a stop
    // was taken for a mid-turn inject (or reused the proc outright), wrote into a pipe
    // nobody reads, and the pending close then ended the fresh turn with a bare `done`.
    // Detached, it can be neither reused nor injected into, and its close is a no-op.
    s.currentProc = undefined;
    s.currentProcKey = undefined;
    killProc(proc);
  }
  s.cliDone = true;
  s.broadcast(JSON.stringify({ type: 'done', interrupted: true }));
}
