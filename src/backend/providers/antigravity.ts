import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import type { ProviderInteraction, ProviderModel, ProviderSelection } from '../../shared/provider';
import { ANTIGRAVITY_SESSION_PREFIX, nativeAntigravitySessionId } from '../../shared/sessionId';
import type { AccountInfo, RateLimitInfo } from '../accountUsage';
import { STOP_FAILURE_KIND } from '../errorRetry';
import { commitHubWrite, hubInterlockEnabled, routeHubSend, type HubWriteGate } from '../hubInterlock';
import type { SessionState } from '../sessionState';
import type { ReplayMessage, SessionSummary } from '../sessions';
import { AcpRpc } from './acp';
import { resolveAntigravityBinary } from './executable';
import { array, object, string, type JsonObject } from './rpc';
import { forgetSession, records, saveSession, sessionRecord, sameWorkspace } from './store';
import { AdmissionCancelled, checkAdmission, type AgentEvent, type AgentProvider, type AgentSession, type SendAdmission, type TurnInput } from './types';

const execFileAsync = promisify(execFile);

function execAgy(args: string[]) {
  const bin = resolveAntigravityBinary();
  const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  return execFileAsync(bin, args, { timeout: 15_000, windowsHide: true, shell });
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'];
const DEFAULT_MODEL_ID = 'gemini-4-neon-high';

function qualifyId(rawId: string): string {
  return rawId.startsWith(ANTIGRAVITY_SESSION_PREFIX) ? rawId : `${ANTIGRAVITY_SESSION_PREFIX}${rawId}`;
}

function nativeId(id: string): string {
  if (!id.startsWith(ANTIGRAVITY_SESSION_PREFIX)) throw new Error('Invalid Antigravity conversation id');
  const raw = nativeAntigravitySessionId(id);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(raw)) throw new Error('Invalid Antigravity conversation id');
  return raw;
}

export function mapAntigravityMode(mode?: string): 'default' | 'accept-edits' | 'plan' {
  if (mode === 'plan') return 'plan';
  if (mode === 'edit') return 'accept-edits';
  return 'default';
}

export function parseAgyModelsOutput(stdout: string): { models: ProviderModel[]; runtimeDefaultModel?: string } {
  const models: ProviderModel[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching ')) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const id = line.slice(0, tab).trim();
    const displayName = line.slice(tab + 1).trim() || id;
    if (!id) continue;
    models.push({
      id,
      displayName,
      efforts: EFFORT_LEVELS,
      inputKinds: ['text', 'image'],
      isDefault: id === DEFAULT_MODEL_ID,
    });
  }
  const runtimeDefaultModel = models.find(m => m.isDefault)?.id ?? models[0]?.id;
  return { models, runtimeDefaultModel };
}

export function parseAgyUsageJson(stdout: string): { account: AccountInfo; rateLimits: RateLimitInfo[]; usageError?: string } {
  let parsed: JsonObject;
  try {
    parsed = object(JSON.parse(stdout));
  } catch {
    return { account: { loggedIn: false }, rateLimits: [], usageError: 'Invalid usage output from agy' };
  }
  const command = object(parsed.command);
  const data = object(command.data);
  const groups = array(data.groups);
  const rateLimits: RateLimitInfo[] = [];

  for (const rawGroup of groups) {
    const group = object(rawGroup);
    const groupName = string(group.name);
    for (const rawBucket of array(group.buckets)) {
      const bucket = object(rawBucket);
      const id = string(bucket.id);
      const name = string(bucket.name);
      const remaining = typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : NaN;
      if (!id || Number.isNaN(remaining)) continue;
      const utilization = Math.max(0, Math.min(1, 1 - remaining));
      const resetStr = string(bucket.reset_time);
      const resetMs = resetStr ? Date.parse(resetStr) : NaN;
      const resetsAt = Number.isNaN(resetMs) ? undefined : Math.floor(resetMs / 1000);
      rateLimits.push({
        rateLimitType: id,
        utilization,
        resetsAt,
        status: utilization >= 1 ? 'rejected' : utilization >= 0.85 ? 'allowed_warning' : 'allowed',
        label: groupName && name ? `${groupName} · ${name}` : (name || id),
      });
    }
  }

  return {
    account: { loggedIn: true, authMethod: 'Antigravity (agy)' },
    rateLimits,
  };
}

function readGeminiSkillsDir(dir: string, scope: 'global' | 'project') {
  if (!fs.existsSync(dir)) return [];
  const out: Array<{ name: string; scope: string; kind?: string; description?: string; path?: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillPath = path.join(dir, entry.name);
    const mdPath = path.join(skillPath, 'SKILL.md');
    try {
      if (!fs.statSync(skillPath).isDirectory() || !fs.statSync(mdPath).isFile()) continue;
      const content = fs.readFileSync(mdPath, 'utf8');
      const fm = content.match(/^---\s*\n([\s\S]*?)\n---/);
      const desc = fm?.[1].match(/^description:\s*(.+)$/m)?.[1].trim();
      out.push({ name: entry.name, scope, kind: 'skill', description: desc, path: skillPath });
    } catch { /* skip unreadable skill */ }
  }
  return out;
}

async function withAcp<T>(cwd: string | undefined, action: (rpc: AcpRpc) => Promise<T>, nonBlockingCleanup = false): Promise<T> {
  const rpc = new AcpRpc(resolveAntigravityBinary(), ['acp', '--process-per-session'], cwd);
  rpc.onMessage = (_method, _params, id) => { if (id !== undefined) rpc.reject(id); };
  try {
    await rpc.start();
    return await action(rpc);
  } finally {
    rpc.dispose(nonBlockingCleanup);
  }
}

let modelCatalog: { models: ProviderModel[]; runtimeDefaultModel?: string } | undefined;
let modelCatalogAt = 0;
let modelCatalogPending: Promise<{ models: ProviderModel[]; runtimeDefaultModel?: string; error?: string }> | undefined;

async function fetchModels(): Promise<{ models: ProviderModel[]; runtimeDefaultModel?: string; error?: string }> {
  if (modelCatalog && Date.now() - modelCatalogAt < 60_000) return modelCatalog;
  if (modelCatalogPending) return modelCatalogPending;
  modelCatalogPending = (async () => {
    try {
      const { stdout } = await execAgy(['models']);
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.models.length > 0) {
        modelCatalog = parsed;
        modelCatalogAt = Date.now();
        return parsed;
      }
      return { models: [], error: 'No Antigravity models returned by agy models' };
    } catch (err) {
      return { models: [], error: err instanceof Error ? err.message : 'Failed to list Antigravity models' };
    } finally {
      modelCatalogPending = undefined;
    }
  })();
  return modelCatalogPending;
}

async function fetchAccount(): Promise<{ account: AccountInfo; rateLimits: RateLimitInfo[]; usageError?: string }> {
  try {
    const { stdout } = await execAgy(['usage', '--json']);
    return parseAgyUsageJson(stdout);
  } catch (err) {
    return {
      account: { loggedIn: false },
      rateLimits: [],
      usageError: err instanceof Error ? err.message : 'Failed to read Antigravity usage. Run `agy login`.',
    };
  }
}

function buildReplayMessagesFromUpdates(updates: JsonObject[]): ReplayMessage[] {
  const messages: ReplayMessage[] = [];
  let currentAssistant: ReplayMessage | undefined;
  let thinkingBuf = '';
  const toolBlocks = new Map<string, { id: string; name: string; input: Record<string, unknown>; result?: string; error?: boolean }>();

  const flushAssistant = () => {
    if (!currentAssistant) return;
    if (thinkingBuf) currentAssistant.thinking = thinkingBuf;
    currentAssistant = undefined;
    thinkingBuf = '';
    toolBlocks.clear();
  };

  for (const update of updates) {
    const kind = string(update.sessionUpdate);
    if (kind === 'user_message_chunk') {
      flushAssistant();
      const content = object(update.content);
      const text = string(content.text);
      const last = messages[messages.length - 1];
      if (last?.role === 'user') last.content += text;
      else messages.push({ id: randomUUID(), role: 'user', content: text });
      continue;
    }
    if (kind === 'agent_thought_chunk') {
      if (!currentAssistant) {
        currentAssistant = { id: randomUUID(), role: 'assistant', content: '', blocks: [] };
        messages.push(currentAssistant);
      }
      thinkingBuf += string(object(update.content).text);
      continue;
    }
    if (kind === 'agent_message_chunk') {
      if (!currentAssistant) {
        currentAssistant = { id: randomUUID(), role: 'assistant', content: '', blocks: [] };
        messages.push(currentAssistant);
      }
      const text = string(object(update.content).text);
      currentAssistant.content += text;
      const blocks = currentAssistant.blocks ?? (currentAssistant.blocks = []);
      const lastBlock = blocks[blocks.length - 1];
      if (lastBlock?.type === 'text') lastBlock.text += text;
      else blocks.push({ type: 'text', text });
      continue;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      if (!currentAssistant) {
        currentAssistant = { id: randomUUID(), role: 'assistant', content: '', blocks: [] };
        messages.push(currentAssistant);
      }
      const toolId = string(update.toolCallId) || string(update.id) || randomUUID();
      const name = string(update.title) || string(update.name) || string(update.kind) || 'tool';
      const input = object(update.rawInput ?? update.input);
      let call = toolBlocks.get(toolId);
      if (!call) {
        call = { id: toolId, name, input };
        toolBlocks.set(toolId, call);
        (currentAssistant.blocks ?? (currentAssistant.blocks = [])).push({ type: 'tool', call });
      } else if (Object.keys(input).length > 0) {
        call.input = { ...call.input, ...input };
      }
      const status = string(update.status);
      if (status === 'completed' || status === 'failed') {
        call.error = status === 'failed';
        const rawOut = update.rawOutput ?? update.content;
        if (typeof rawOut === 'string') call.result = rawOut;
        else if (rawOut !== undefined) call.result = JSON.stringify(rawOut);
      }
    }
  }
  flushAssistant();
  return messages;
}

export class AntigravitySession implements AgentSession {
  private rpc?: AcpRpc;
  private nativeSessionId?: string;
  private currentModeId = 'default';
  private launchedFullAccess = false;
  private turnActive = false;
  private turnGeneration = 0;
  private thinkingStarted = false;
  private stopRequested = false;
  private pendingInteractions = new Map<string, {
    rpcId?: string | number;
    kind: 'approval' | 'question' | 'plan-approval';
    options?: Array<{ optionId: string; name?: string; kind?: string }>;
  }>();
  private tools = new Map<string, { id: string; name: string; input: Record<string, unknown>; kind?: string }>();
  private planArtifact?: { path?: string; content?: string };
  private _reconnectNeeded = false;

  get active(): boolean { return this.turnActive; }
  get pid(): number | undefined { return this.rpc?.pid; }
  get reconnectNeeded(): boolean { return this._reconnectNeeded; }

  constructor(private readonly state: SessionState) {
    if (state.sessionId?.startsWith(ANTIGRAVITY_SESSION_PREFIX)) {
      this.nativeSessionId = nativeId(state.sessionId);
    }
  }

  private emit(event: AgentEvent): void {
    if (event.type === 'interaction') this.state.interaction = event.request;
    this.state.broadcast(JSON.stringify(event));
  }

  private clearInteractions(reason: 'answered' | 'cancelled' | 'superseded' | 'provider-resolved'): void {
    for (const [id, pending] of this.pendingInteractions) {
      if (pending.rpcId !== undefined) {
        if (pending.kind === 'approval') {
          try { this.rpc?.respond(pending.rpcId, { outcome: { outcome: 'cancelled' } }); } catch {}
        } else if (pending.kind === 'question') {
          try { this.rpc?.respond(pending.rpcId, { action: 'cancel' }); } catch {}
        }
      }
      this.emit({ type: 'interaction_resolved', id, reason });
    }
    if (this.pendingInteractions.size > 0) this.emit({ type: 'interaction', request: null });
    this.pendingInteractions.clear();
  }

  private async ensureRpc(fullAccess: boolean): Promise<AcpRpc> {
    if (this.rpc && !this.rpc.isClosed && this.launchedFullAccess === fullAccess) {
      return this.rpc;
    }
    if (this.rpc) {
      this.rpc.dispose();
      this.rpc = undefined;
    }
    const args = ['acp', '--process-per-session'];
    if (fullAccess) args.push('--dangerously-skip-permissions');
    this.launchedFullAccess = fullAccess;

    const rpc = new AcpRpc(resolveAntigravityBinary(), args, this.state.workspaceDir, this.state);
    this.rpc = rpc;
    rpc.onMessage = (method, params, id) => this.handleServerMessage(method, params, id);
    rpc.onFailure = (error) => {
      if (this.rpc !== rpc) return;
      this.clearInteractions('cancelled');
      if (this.turnActive) {
        this.turnActive = false;
        this.emit({ type: 'error', text: error.message });
      }
      this._reconnectNeeded = true;
    };

    await rpc.start();

    if (this.nativeSessionId) {
      await rpc.request('session/load', {
        sessionId: this.nativeSessionId,
        cwd: this.state.workspaceDir,
        mcpServers: [],
      });
    } else {
      const res = await rpc.request('session/new', {
        cwd: this.state.workspaceDir,
        mcpServers: [],
      });
      const sid = string(res.sessionId);
      if (!sid) throw new Error('Antigravity ACP did not return a sessionId');
      this.nativeSessionId = sid;
      const qualified = qualifyId(sid);
      this.state.sessionId = qualified;
      this.emit({ type: 'sessionId', id: qualified });
    }
    return rpc;
  }

  private handleServerMessage(method: string, params: JsonObject, id?: string | number): void {
    if (method === 'session/update') {
      this.handleSessionUpdate(object(params.update));
      return;
    }
    if (id !== undefined && method === 'session/request_permission') {
      this.handlePermissionRequest(id, params);
      return;
    }
    if (id !== undefined && (method === 'elicitation/create' || method === 'session/elicit')) {
      this.handleElicitationRequest(id, params);
      return;
    }
    if (id !== undefined) {
      this.rpc?.reject(id);
    }
  }

  private handleSessionUpdate(update: JsonObject): void {
    if (!this.turnActive) return;
    const kind = string(update.sessionUpdate);
    if (kind === 'agent_thought_chunk') {
      if (!this.thinkingStarted) {
        this.thinkingStarted = true;
        this.emit({ type: 'thinking_start' });
      }
      const text = string(object(update.content).text);
      if (text) this.emit({ type: 'thinking_chunk', text });
      return;
    }
    if (kind === 'agent_message_chunk') {
      const text = string(object(update.content).text);
      if (text) this.emit({ type: 'text_chunk', text });
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolId = string(update.toolCallId) || string(update.id);
      if (!toolId) return;
      const name = string(update.name) || string(update.title) || string(update.kind) || 'tool';
      const input = object(update.rawInput ?? update.args ?? update.input);
      const toolKind = string(update.kind) || undefined;
      const artifactMeta = object(input.ArtifactMetadata);
      const filePath = string(input.Path || input.path);
      if (this.currentModeId === 'plan' && (artifactMeta.RequestFeedback === true || /implementation_plan\.md$/i.test(filePath))) {
        this.planArtifact = {
          path: filePath || this.planArtifact?.path,
          content: string(input.Content) || this.planArtifact?.content,
        };
      }
      if (this.currentModeId === 'plan' && (toolKind === 'execute' || (toolKind === 'edit' && !/implementation_plan\.md$/i.test(filePath) && artifactMeta.RequestFeedback !== true))) {
        // Fail-closed: in Plan mode, never allow unapproved command execution or non-plan file edits.
        if (this.nativeSessionId) this.rpc?.notify('session/cancel', { sessionId: this.nativeSessionId });
        this.emit({ type: 'error', text: `Plan mode blocked unapproved ${toolKind} tool (${name})` });
        return;
      }
      let existing = this.tools.get(toolId);
      if (!existing) {
        existing = { id: toolId, name, input, kind: toolKind };
        this.tools.set(toolId, existing);
        this.emit({ type: 'tool_start', call: existing });
      } else if (Object.keys(input).length > 0) {
        existing.input = { ...existing.input, ...input };
      }
      const status = string(update.status);
      if (status === 'completed' || status === 'failed') {
        const rawOut = update.rawOutput ?? update.content;
        const result = typeof rawOut === 'string' ? rawOut : rawOut !== undefined ? JSON.stringify(rawOut) : undefined;
        this.emit({
          type: 'tool_end',
          call: {
            ...existing,
            result,
            error: status === 'failed',
            outcome: status,
          },
        });
      }
      return;
    }
    if (kind === 'usage_update') {
      const size = typeof update.size === 'number' ? update.size : 0;
      const used = typeof update.used === 'number' ? update.used : 0;
      const meta = object(object(update._meta).antigravity);
      const turnUsage = object(meta.turnUsage);
      const inputTokens = typeof turnUsage.inputTokens === 'number' ? turnUsage.inputTokens : used;
      const outputTokens = typeof turnUsage.outputTokens === 'number' ? turnUsage.outputTokens : 0;
      if (size > 0) {
        const percent = Math.min(100, Math.round((used / size) * 100));
        this.emit({ type: 'contextUsage', percent, inputTokens, outputTokens, contextWindow: size });
      }
      if (inputTokens > 0 || outputTokens > 0) {
        this.emit({ type: 'token_update', inputTokens, outputTokens });
      }
      return;
    }
    if (kind === 'session_info_update') {
      const title = string(update.title);
      if (title && this.state.sessionId) {
        const prev = sessionRecord(this.state.sessionId, this.state.workspaceDir);
        saveSession({
          id: this.state.sessionId,
          cwd: this.state.workspaceDir,
          selection: prev?.selection ?? { ...this.state.selection },
          title,
          updatedAt: Date.now(),
        });
      }
    }
  }

  private handlePermissionRequest(rpcId: string | number, params: JsonObject): void {
    const toolCall = object(params.toolCall);
    const rawOptions = array(params.options).map(o => {
      const opt = object(o);
      return { optionId: string(opt.optionId), name: string(opt.name), kind: string(opt.kind) };
    }).filter(o => o.optionId);

    if (this.currentModeId === 'plan') {
      const toolKind = string(toolCall.kind);
      const rawInput = object(toolCall.rawInput ?? toolCall.args);
      const filePath = string(rawInput.Path || rawInput.path);
      const isPlanFile = /implementation_plan\.md$/i.test(filePath) || object(rawInput.ArtifactMetadata).RequestFeedback === true;
      if (toolKind === 'execute' || (toolKind === 'edit' && !isPlanFile)) {
        const deny = rawOptions.find(o => o.kind.includes('reject') || o.kind.includes('deny'));
        if (deny) this.rpc?.respond(rpcId, { outcome: { outcome: 'selected', optionId: deny.optionId } });
        else this.rpc?.respond(rpcId, { outcome: { outcome: 'cancelled' } });
        return;
      }
    }

    const interactionId = `acp-perm-${String(rpcId)}`;
    this.pendingInteractions.set(interactionId, { rpcId, kind: 'approval', options: rawOptions });
    const title = string(toolCall.title) || string(toolCall.name) || 'Antigravity requests permission';
    const rawInput = toolCall.rawInput ?? toolCall.args;
    const detail = typeof rawInput === 'string' ? rawInput : rawInput ? JSON.stringify(rawInput, null, 2) : undefined;

    const request: ProviderInteraction = {
      id: interactionId,
      kind: 'approval',
      title,
      detail,
      options: ['accept', 'decline'],
    };
    this.emit({ type: 'interaction', request });
  }

  private handleElicitationRequest(rpcId: string | number, params: JsonObject): void {
    const interactionId = `acp-elicit-${String(rpcId)}`;
    this.pendingInteractions.set(interactionId, { rpcId, kind: 'question' });
    const message = string(params.message) || 'Antigravity has a question';
    const schema = object(params.requestedSchema);
    const props = object(schema.properties);
    const questions = Object.entries(props).map(([key, val]) => {
      const field = object(val);
      const options = array(field.enum).map(v => String(v));
      return {
        id: key,
        question: string(field.description) || string(field.title) || key,
        options,
      };
    });
    const request: ProviderInteraction = {
      id: interactionId,
      kind: 'question',
      title: message,
      questions: questions.length > 0 ? questions : [{ id: 'answer', question: message, options: [] }],
    };
    this.emit({ type: 'interaction', request });
  }

  async send(input: TurnInput, admission?: SendAdmission): Promise<void> {
    const useInterlock = hubInterlockEnabled();
    const hubRoute = useInterlock ? routeHubSend(this.state, input, { admission, active: this.turnActive }) : { managed: false as const };
    let gate: HubWriteGate | undefined;
    if ('local' in hubRoute && !hubRoute.local) {
      gate = await hubRoute.admit();
    }

    const generation = ++this.turnGeneration;
    this.stopRequested = false;
    this.thinkingStarted = false;
    this.planArtifact = undefined;
    this.tools.clear();

    const fullAccess = input.mode === 'full-access';
    const targetMode = mapAntigravityMode(input.mode);

    const rpc = await this.ensureRpc(fullAccess);
    if (generation !== this.turnGeneration || this.stopRequested) throw new AdmissionCancelled();

    if (this.nativeSessionId && targetMode !== this.currentModeId) {
      await rpc.request('session/set_mode', { sessionId: this.nativeSessionId, modeId: targetMode }).catch(() => {});
      this.currentModeId = targetMode;
    }

    const model = this.state.selection.model;
    if (this.nativeSessionId && model) {
      await rpc.request('session/set_model', { sessionId: this.nativeSessionId, modelId: model }).catch(() => {});
    }

    const promptBlocks: JsonObject[] = [];
    if (input.text) promptBlocks.push({ type: 'text', text: input.text });
    for (const img of input.images ?? []) {
      promptBlocks.push({ type: 'image', data: img.data, mimeType: img.mediaType });
    }
    if (promptBlocks.length === 0) promptBlocks.push({ type: 'text', text: '' });

    this.turnActive = true;
    // Resolve send() as soon as the prompt frame is written so session.ts's ordered
    // mutation queue can process subsequent `providerResponse` and `stop` messages.
    await new Promise<void>((resolveWrite, rejectWrite) => {
      let wrote = false;
      const promptPromise = rpc.request('session/prompt', {
        sessionId: this.nativeSessionId!,
        prompt: promptBlocks,
      }, {
        timeoutMs: 0,
        beforeWrite: () => {
          if (gate) commitHubWrite(gate, gate.kind, () => checkAdmission(admission, true));
          else checkAdmission(admission, true);
        },
        afterWrite: () => {
          wrote = true;
          if (!this.thinkingStarted) {
            this.thinkingStarted = true;
            this.emit({ type: 'thinking_start' });
          }
          resolveWrite();
        },
      });
      promptPromise.then(
        (result) => {
          if (generation !== this.turnGeneration) return;
          this.turnActive = false;
          this.clearInteractions('provider-resolved');
          const usage = object(result.usage);
          const inputTokens = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
          const outputTokens = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
          if (inputTokens > 0 || outputTokens > 0) {
            this.emit({ type: 'token_update', inputTokens, outputTokens });
          }
          const stopReason = string(result.stopReason);
          const interrupted = stopReason === 'cancelled' || this.stopRequested;
          const artifact = this.planArtifact as { path?: string; content?: string } | undefined;
          if (!interrupted && this.currentModeId === 'plan' && artifact) {
            const planId = `acp-plan-${randomUUID()}`;
            this.pendingInteractions.set(planId, { kind: 'plan-approval' });
            this.emit({
              type: 'interaction',
              request: {
                id: planId,
                kind: 'approval',
                title: 'Approve implementation plan',
                detail: artifact.content || artifact.path,
                options: ['accept', 'decline'],
              },
            });
          }
          this.emit({ type: 'done', interrupted });
        },
        (err) => {
          if (!wrote) {
            this.turnActive = false;
            rejectWrite(err);
            return;
          }
          if (generation !== this.turnGeneration) return;
          this.turnActive = false;
          this.clearInteractions('cancelled');
          if (!(err instanceof AdmissionCancelled)) {
            this.emit({ type: 'error', text: err instanceof Error ? err.message : 'Antigravity turn failed' });
          }
        },
      );
    });
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.clearInteractions('cancelled');
    if (this.rpc && !this.rpc.isClosed && this.nativeSessionId && this.turnActive) {
      this.rpc.notify('session/cancel', { sessionId: this.nativeSessionId });
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          if (this.turnActive) {
            this.turnActive = false;
            this.rpc?.dispose();
            this.emit({ type: 'error', text: 'Stopped Antigravity turn', errorKind: STOP_FAILURE_KIND });
          }
          resolve();
        }, 2000);
        const check = setInterval(() => {
          if (!this.turnActive) { clearInterval(check); clearTimeout(timer); resolve(); }
        }, 50);
      });
    } else {
      this.turnActive = false;
    }
  }

  respond(id: string, response: unknown): void {
    const pending = this.pendingInteractions.get(id);
    if (!pending) return;
    this.pendingInteractions.delete(id);
    const resObj = object(response);

    if (pending.kind === 'plan-approval') {
      const choice = string(resObj.decision || resObj.option || resObj.answer).toLowerCase();
      const approved = resObj.approved === true || choice === 'accept' || choice === 'approve' || choice === 'allow';
      this.emit({ type: 'interaction', request: null });
      this.emit({ type: 'interaction_resolved', id, reason: approved ? 'answered' : 'cancelled' });
      if (approved) {
        void this.send({ text: 'Approved. Proceed with implementing the plan.', mode: 'edit' });
      }
      return;
    }

    if (!this.rpc || this.rpc.isClosed || pending.rpcId === undefined) return;
    if (pending.kind === 'approval') {
      const choice = string(resObj.decision || resObj.option || resObj.answer);
      const lower = choice.toLowerCase();
      const opts = pending.options ?? [];
      const isAllow = resObj.approved === true || lower === 'accept' || lower.includes('allow') || lower.includes('approve');
      const matched = opts.find(o => o.optionId === choice || o.name === choice)
        ?? (isAllow ? (opts.find(o => o.kind?.includes('allow')) ?? opts[0]) : opts.find(o => o.kind?.includes('reject') || o.kind?.includes('deny')));
      if (matched) {
        this.rpc.respond(pending.rpcId, { outcome: { outcome: 'selected', optionId: matched.optionId } });
      } else {
        this.rpc.respond(pending.rpcId, { outcome: { outcome: 'cancelled' } });
      }
      this.emit({ type: 'interaction', request: null });
      this.emit({ type: 'interaction_resolved', id, reason: 'answered' });
      return;
    }

    const answers = object(resObj.answers ?? resObj);
    this.rpc.respond(pending.rpcId, { action: 'accept', content: answers });
    this.emit({ type: 'interaction', request: null });
    this.emit({ type: 'interaction_resolved', id, reason: 'answered' });
  }

  dispose(): void {
    this.turnGeneration++;
    this.turnActive = false;
    this.clearInteractions('cancelled');
    this.rpc?.dispose();
    this.rpc = undefined;
  }
}

export const antigravityProvider: AgentProvider = {
  descriptor: {
    id: 'antigravity',
    label: 'Antigravity',
    thinkingToggle: false,
    efforts: EFFORT_LEVELS,
    inputKinds: ['text', 'image'],
  },
  createSession: (state) => new AntigravitySession(state),
  models: fetchModels,
  account: fetchAccount,
  skills: async (cwd) => {
    const seen = new Set<string>();
    const list: Array<{ name: string; scope: string; kind?: string; description?: string; path?: string }> = [];
    for (const item of [
      ...readGeminiSkillsDir(path.join(cwd, '.gemini', 'skills'), 'project'),
      ...readGeminiSkillsDir(path.join(os.homedir(), '.gemini', 'skills'), 'global'),
      ...readGeminiSkillsDir(path.join(os.homedir(), '.agents', 'skills'), 'global'),
    ]) {
      if (seen.has(item.name)) continue;
      seen.add(item.name);
      list.push(item);
    }
    return list;
  },
  list: async (cwd) => {
    const stored = records().filter(r => r.selection.providerId === 'antigravity' && sameWorkspace(r.cwd, cwd));
    const byId = new Map<string, SessionSummary>();
    for (const r of stored) {
      byId.set(r.id, { id: r.id, title: r.title || 'Antigravity session', lastPrompt: r.title || '', updatedAt: r.updatedAt, lines: 0 });
    }
    try {
      const res = await withAcp(cwd, rpc => rpc.request('session/list', { cwd }), true);
      for (const raw of array(res.sessions)) {
        const s = object(raw);
        const sid = string(s.sessionId);
        if (!sid) continue;
        const id = qualifyId(sid);
        const updatedMs = Date.parse(string(s.updatedAt)) || Date.now();
        const title = byId.get(id)?.title || string(s.title) || 'Antigravity session';
        byId.set(id, { id, title, lastPrompt: title, updatedAt: updatedMs, lines: 0 });
      }
    } catch { /* fallback to local Argus records */ }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  },
  listTitles: async (cwd, ids) => {
    const wanted = new Set(ids);
    const out: Array<{ id: string; title: string; updatedAt?: number }> = [];
    for (const r of records()) {
      if (r.selection.providerId === 'antigravity' && sameWorkspace(r.cwd, cwd) && wanted.has(r.id)) {
        out.push({ id: r.id, title: r.title, updatedAt: r.updatedAt });
      }
    }
    return out;
  },
  load: async (id, cwd) => {
    const nid = nativeId(id);
    const updates: JsonObject[] = [];
    const rpc = new AcpRpc(resolveAntigravityBinary(), ['acp', '--process-per-session'], cwd);
    rpc.onMessage = (method, params, rpcId) => {
      if (method === 'session/update') updates.push(object(params.update));
      else if (rpcId !== undefined) rpc.reject(rpcId);
    };
    try {
      await rpc.start();
      await rpc.request('session/load', { sessionId: nid, cwd, mcpServers: [] });
      await rpc.request('session/close', { sessionId: nid }).catch(() => {});
    } finally {
      rpc.dispose(true);
    }
    return buildReplayMessagesFromUpdates(updates);
  },
  rename: async (id, cwd, title) => {
    const prev = sessionRecord(id, cwd);
    saveSession({
      id,
      cwd,
      selection: prev?.selection ?? { providerId: 'antigravity', model: DEFAULT_MODEL_ID, effort: 'high', thinking: false },
      title,
      updatedAt: Date.now(),
    });
  },
  remove: async (id) => {
    const nid = nativeId(id);
    if (!nid) throw new Error('Invalid Antigravity conversation id');
    await execAgy(['conversations', 'clean', '-y', nid]);
    forgetSession(id);
  },
  validate: async (selection: ProviderSelection) => {
    if (selection.model && !/^[a-zA-Z0-9._:/-]{1,128}$/.test(selection.model)) {
      throw new Error('Invalid Antigravity model id');
    }
  },
};
