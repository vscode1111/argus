import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import type { ProviderInteraction, ProviderModel, ProviderSelection } from '../../shared/provider';
import { ANTIGRAVITY_SESSION_PREFIX, nativeAntigravitySessionId } from '../../shared/sessionId';
import type { AccountInfo, RateLimitInfo } from '../accountUsage';
import { hubInterlockEnabled, routeHubSend } from '../hubInterlock';
import type { SessionState } from '../sessionState';
import type { ReplayMessage, SessionSummary } from '../sessions';
import { AcpRpc } from './acp';
import { reportRetryMessage } from './nativeInput';
import { noteCodexUsage } from '../sessionStats';
import { resolveAntigravityBinary } from './executable';
import { array, object, string, type JsonObject } from './rpc';
import { forgetSession, records, saveSession, sessionRecord, sameWorkspace } from './store';
import { AdmissionCancelled, admitLocalWrite, checkAdmission, type AgentEvent, type AgentProvider, type AgentSession, type SendAdmission, type TurnInput } from './types';

const execFileAsync = promisify(execFile);

function execAgy(args: string[]) {
  const bin = resolveAntigravityBinary();
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) throw new Error('Antigravity requires a native executable');
  return execFileAsync(bin, args, { timeout: 30_000, windowsHide: true, shell: false });
}

function requireOwnership(id: string, cwd: string) {
  nativeId(id);
  const record = cwd ? sessionRecord(id, cwd) : undefined;
  if (record?.selection.providerId !== 'antigravity' || !record.antigravityVerified) {
    throw new Error('Antigravity conversation is not owned by this workspace');
  }
  return record;
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'];
const DEFAULT_MODEL_ID = 'gemini-4-neon-high';

function qualifyId(rawId: string): string {
  const id = rawId.startsWith(ANTIGRAVITY_SESSION_PREFIX) ? rawId : `${ANTIGRAVITY_SESSION_PREFIX}${rawId}`;
  nativeId(id);
  return id;
}

function nativeId(id: string): string {
  if (!id.startsWith(ANTIGRAVITY_SESSION_PREFIX)) throw new Error('Invalid Antigravity conversation id');
  const raw = nativeAntigravitySessionId(id);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) throw new Error('Invalid Antigravity conversation id');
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
      efforts: EFFORT_LEVELS.filter(effort => id.endsWith('-' + effort)),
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
  private rpcReady?: Promise<AcpRpc>;
  private nativeSessionId?: string;
  private nativeSettings: JsonObject = {};
  private disposed = false;
  private stopping?: { promise: Promise<void>; resolve: () => void; timer: NodeJS.Timeout };
  private launchedFullAccess = false;
  private turnActive = false;
  private preparing = false;
  private turnGeneration = 0;
  private thinkingStarted = false;
  private stopRequested = false;
  private pendingInteractions = new Map<string, {
    rpcId: string | number;
    rpc: AcpRpc;
    generation: number;
    sessionId: string;
    options?: Array<{ optionId: string; name?: string; kind?: string }>;
  }>();
  private tools = new Map<string, { id: string; name: string; input: Record<string, unknown>; kind?: string }>();
  private _reconnectNeeded = false;

  get active(): boolean { return this.preparing || this.turnActive; }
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
    for (const id of this.pendingInteractions.keys()) {
      this.emit({ type: 'interaction_resolved', id, reason });
    }
    if (this.pendingInteractions.size > 0) this.emit({ type: 'interaction', request: null });
    this.pendingInteractions.clear();
  }

  private async ensureRpc(fullAccess: boolean): Promise<AcpRpc> {
    if (this.rpc && !this.rpc.isClosed && this.launchedFullAccess === fullAccess) {
      return this.rpcReady ?? this.rpc;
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
    rpc.onMessage = (method, params, id) => {
      if (this.rpc !== rpc || rpc.isClosed) return;
      const sessionId = string(params.sessionId);
      if (this.stopRequested || (sessionId && sessionId !== this.nativeSessionId)
        || (method === 'session/update' && !sessionId)
        || (method === 'session/request_permission' && (!this.turnActive || !sessionId))) {
        if (id !== undefined) rpc.reject(id);
        return;
      }
      this.handleServerMessage(method, params, id);
    };
    rpc.onFailure = (error) => {
      if (this.rpc !== rpc) return;
      if (this.turnActive) this.finishTurn(rpc, this.turnGeneration, undefined, error);
      this._reconnectNeeded = true;
    };

    const ready = (async () => {
      try {
        const generation = this.turnGeneration;
        const current = () => {
          if (this.rpc !== rpc || rpc.isClosed || this.disposed || this.stopRequested || generation !== this.turnGeneration) throw new AdmissionCancelled();
        };
        await rpc.start();
        current();

        if (this.nativeSessionId) {
          requireOwnership(qualifyId(this.nativeSessionId), this.state.workspaceDir);
          const settings = await rpc.request('session/load', {
            sessionId: this.nativeSessionId,
            cwd: this.state.workspaceDir,
            mcpServers: [],
          });
          current();
          this.nativeSettings = settings;
        } else {
          const res = await rpc.request('session/new', {
            cwd: this.state.workspaceDir,
            mcpServers: [],
          });
          current();
          this.nativeSettings = res;
          const sid = string(res.sessionId);
          if (!sid) throw new Error('Antigravity ACP did not return a sessionId');
          const qualified = qualifyId(sid);
          const existing = sessionRecord(qualified);
          if (existing?.antigravityVerified && !sameWorkspace(existing.cwd, this.state.workspaceDir)) {
            throw new Error('Antigravity conversation is not owned by this workspace');
          }
          saveSession({ id: qualified, cwd: this.state.workspaceDir, selection: { ...this.state.selection },
            title: 'Antigravity session', updatedAt: Date.now(), antigravityVerified: true });
          this.nativeSessionId = nativeId(qualified);
          this.state.sessionId = qualified;
          this.emit({ type: 'sessionId', id: qualified });
        }
        current();
        return rpc;
      } catch (error) {
        if (this.rpc === rpc) this.rpc = undefined;
        rpc.dispose();
        throw error;
      }
    })();
    this.rpcReady = ready;
    try {
      return await ready;
    } finally {
      if (this.rpcReady === ready) this.rpcReady = undefined;
    }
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
      this.rpc?.reject(id);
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
        // Context occupancy stands in for the display only; statistics take per-turn usage.
        if (typeof turnUsage.inputTokens === 'number' || typeof turnUsage.outputTokens === 'number') {
          noteCodexUsage(this.state, typeof turnUsage.inputTokens === 'number' ? turnUsage.inputTokens : 0, outputTokens);
        }
        this.emit({ type: 'token_update', inputTokens, outputTokens });
      }
      return;
    }
    if (kind === 'session_info_update') {
      const title = string(update.title);
      if (title && this.state.sessionId) {
        const prev = sessionRecord(this.state.sessionId, this.state.workspaceDir);
        if (!prev?.antigravityVerified) return;
        saveSession({
          ...prev,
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

    const rpc = this.rpc;
    const sessionId = this.nativeSessionId;
    if (!rpc || !sessionId) return;
    const interactionId = randomUUID();
    this.pendingInteractions.set(interactionId, { rpcId, rpc, generation: this.turnGeneration, sessionId, options: rawOptions });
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

  async send(input: TurnInput, admission?: SendAdmission): Promise<void> {
    if (this.disposed) throw new AdmissionCancelled();
    if (this.preparing || this.turnActive) throw new Error('Antigravity is already preparing or running a turn');
    this.preparing = true;
    const generation = ++this.turnGeneration;
    this.stopRequested = false;
    const candidate = this.state.lastMessage;
    try {
      await this.sendPrepared(input, admission, generation);
    } catch (error) {
      // Nothing was written. An input that would have become the Retry candidate retires the earlier one, so Retry
      // never replays completed work. A retry keeps its own. A vetoed relay, inbox-only, detached or approval notice
      // input keeps it too: the provider suite pins the inbox-only and approval notice cases, and Codex restores the
      // candidate for detached and approval notice inputs.
      if (!input._silent && !admission?.relaySessionId && !admission?.inboxOnly && !admission?.detached
        && !admission?.approvalNotice && this.state.lastMessage === candidate) this.state.lastMessage = null;
      if (this.turnGeneration !== generation) throw new AdmissionCancelled();
      this.retire();
      throw error;
    } finally {
      if (this.turnGeneration === generation) this.preparing = false;
    }
  }

  private async sendPrepared(input: TurnInput, admission: SendAdmission | undefined, generation: number): Promise<void> {
    if (input.mode === 'plan') {
      throw new Error('Antigravity Plan mode is unavailable because its pre-execution boundary is not verified');
    }
    const selection = { ...this.state.selection };
    const route = (() => {
      if (!hubInterlockEnabled()) return undefined;
      const route = routeHubSend(this.state, input, { admission, active: this.turnActive, requirePlainEvidence: true });
      if (!route.local) throw new Error('Antigravity managed routes are unsupported');
      route.veto();
      return route;
    })();

    this.thinkingStarted = false;
    this.tools.clear();

    const fullAccess = input.mode === 'full-access';
    const targetMode = mapAntigravityMode(input.mode);

    const rpc = await this.ensureRpc(fullAccess);
    if (generation !== this.turnGeneration || this.stopRequested) throw new AdmissionCancelled();

    if (this.nativeSessionId) {
      await rpc.request('session/set_mode', { sessionId: this.nativeSessionId, modeId: targetMode });
      if (generation !== this.turnGeneration || this.stopRequested || this.rpc !== rpc) throw new AdmissionCancelled();
    }

    const explicitModel = selection.model;
    const model = explicitModel || string(object(this.nativeSettings.models).currentModelId);
    const modelFamily = model.replace(/-(low|medium|high|xhigh)$/, '');
    const nativeEffort = array(this.nativeSettings.configOptions).map(object).find(option => option.id === 'thought_level');
    const reportedEffort = string(nativeEffort?.currentValue);
    const useNativeDefaults = !explicitModel && !selection.effort;
    const effort = useNativeDefaults
      ? reportedEffort
      : selection.effort || model.match(/-(low|medium|high|xhigh)$/)?.[1] || reportedEffort;
    if (!model || !EFFORT_LEVELS.includes(effort)) throw new Error('Antigravity model or effort could not be confirmed');
    if (this.nativeSessionId && explicitModel) {
      await rpc.request('session/set_model', { sessionId: this.nativeSessionId, modelId: model });
      if (generation !== this.turnGeneration || this.stopRequested || this.rpc !== rpc) throw new AdmissionCancelled();
    }
    if (this.nativeSessionId && !useNativeDefaults) {
      const result = await rpc.request('session/set_config_option', {
        sessionId: this.nativeSessionId, configId: 'thought_level', value: effort,
      });
      const configured = array(result.configOptions).map(object).find(option => option.id === 'thought_level');
      if (configured?.currentValue !== effort) throw new Error('Antigravity effort could not be confirmed');
      const configuredModel = array(result.configOptions).map(object).find(option => option.id === 'model');
      if (configuredModel?.currentValue !== model && configuredModel?.currentValue !== modelFamily) {
        throw new Error('Antigravity model could not be confirmed');
      }
    }

    const sessionId = this.nativeSessionId;
    const current = () => generation === this.turnGeneration && !this.stopRequested && this.rpc === rpc
      && !!sessionId && this.nativeSessionId === sessionId && this.state.sessionId === qualifyId(sessionId);
    if (!current()) throw new AdmissionCancelled();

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
        sessionId,
        prompt: promptBlocks,
      }, {
        timeoutMs: 0,
        beforeWrite: () => {
          if (!current()) throw new AdmissionCancelled();
          if (route) {
            admitLocalWrite(admission, route.veto);
            // Manual admission can write to the graph and notify its listeners.
            if (admission && !admission.automatic) route.veto();
          } else checkAdmission(admission, true);
        },
        afterWrite: () => {
          wrote = true;
          this.preparing = false;
          // The candidate Retry and automatic retry read. No lastInputMode: automatic reports and notices into an
          // Antigravity session keep the default mode and never inherit a written input's mode (agentDelivery).
          if (!admission?.relaySessionId) {
            this.state.lastMessage = admission?.inboxOnly || admission?.approvalNotice ? null
              : reportRetryMessage(input, { text: input.text || '', images: input.images, mode: input.mode });
          }
          if (!input._silent) this.state.broadcast(JSON.stringify({ type: 'message', message: { id: randomUUID(), role: 'user', content: input.text || '', images: input.images } }));
          if (!this.thinkingStarted) {
            this.thinkingStarted = true;
            this.emit({ type: 'thinking_start' });
          }
          resolveWrite();
        },
      });

      promptPromise.then(
        result => this.finishTurn(rpc, generation, result),
        error => {
          if (!wrote) {
            if (this.rpc === rpc && this.turnGeneration === generation) this.turnActive = false;
            rejectWrite(error);
            return;
          }
          this.finishTurn(rpc, generation, undefined, error);
        },
      );
    });
  }

  private retire(): void {
    const rpc = this.rpc;
    this.rpc = undefined;
    this.rpcReady = undefined;
    rpc?.dispose(true);
  }

  private settleStop(): void {
    const stopping = this.stopping;
    this.stopping = undefined;
    if (stopping) {
      clearTimeout(stopping.timer);
      stopping.resolve();
    }
  }

  private finishTurn(rpc: AcpRpc, generation: number, result?: JsonObject, error?: unknown): void {
    if (!this.turnActive || this.rpc !== rpc || generation !== this.turnGeneration) return;
    const interrupted = this.stopRequested || result?.stopReason === 'cancelled';
    this.turnActive = false;
    this.clearInteractions(interrupted || error ? 'cancelled' : 'provider-resolved');
    this.retire();
    this.settleStop();
    if (error && !interrupted) {
      this.emit({ type: 'error', text: error instanceof Error ? error.message : 'Antigravity turn failed' });
      this.emit({ type: 'done', interrupted: false });
      return;
    }
    const usage = object(result?.usage);
    const inputTokens = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
    const outputTokens = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
    if (inputTokens || outputTokens) {
      noteCodexUsage(this.state, inputTokens, outputTokens);
      this.emit({ type: 'token_update', inputTokens, outputTokens });
    }
    this.emit({ type: 'done', interrupted });
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping.promise;
    this.stopRequested = true;
    const rpc = this.rpc;
    const sessionId = this.nativeSessionId;
    const generation = this.turnGeneration;
    if (!this.turnActive || !rpc || !sessionId) {
      this.turnGeneration++;
      this.preparing = false;
      this.turnActive = false;
      this.clearInteractions('cancelled');
      this.retire();
      return;
    }
    for (const pending of this.pendingInteractions.values()) {
      if (pending.rpc === rpc && pending.generation === generation) {
        try { rpc.respond(pending.rpcId, { outcome: { outcome: 'cancelled' } }); } catch { /* Cancel still retires the worker. */ }
      }
    }
    this.clearInteractions('cancelled');
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    const timer = setTimeout(() => this.finishTurn(rpc, generation), 2000);
    this.stopping = { promise, resolve, timer };
    try { rpc.notify('session/cancel', { sessionId }); }
    catch { this.finishTurn(rpc, generation); }
    return promise;
  }

  cancelPreparation(): void {
    if (this.preparing && !this.turnActive) void this.stop();
  }

  respond(id: string, response: unknown): void {
    const pending = this.pendingInteractions.get(id);
    if (!pending || this.stopRequested || !this.turnActive || pending.rpc !== this.rpc
      || pending.rpc.isClosed || pending.generation !== this.turnGeneration || pending.sessionId !== this.nativeSessionId) {
      throw new Error('Antigravity approval has expired');
    }
    const answer = object(response);
    const options = pending.options ?? [];
    const aliases = { allow_once: ['accept', 'allow', 'approve'], reject_once: ['decline', 'reject', 'deny'] } as const;
    const aliasKind = (word: string) => (Object.keys(aliases) as Array<keyof typeof aliases>).find(kind => (aliases[kind] as readonly string[]).includes(word.toLowerCase()));
    // A selector that is not an alias names one offered option, in `option` or in the legacy `decision` or `answer`:
    // its exact id first and alone, then its kind, which must be unique. An alias word or the approved flag means this
    // one request only: it picks the one-time option and never a standing one, even when an option's id is the alias.
    // A native id shared by two offered options is never answered, since the agent may resolve it to either.
    // What the plain fields say: alias words in any field and the approved flag. A selector must agree with all of it,
    // and every non-alias value in the three fields must name the same offered option.
    const option = string(answer.option);
    const said = new Set<'allow' | 'reject'>();
    for (const word of [option, string(answer.decision), string(answer.answer)]) {
      const kind = aliasKind(word);
      if (kind) said.add(kind === 'allow_once' ? 'allow' : 'reject');
    }
    if (answer.approved === true) said.add('allow');
    else if (answer.approved === false) said.add('reject');
    const selectors = [option, string(answer.decision), string(answer.answer)].filter(value => value && !aliasKind(value));
    const unique = (each: typeof options[number]) => options.filter(other => other.optionId === each.optionId).length === 1;
    const resolve = (selector: string) => {
      const found = options.filter(each => each.optionId === selector);
      const byKind = found.length ? found : options.filter(each => each.kind === selector);
      if (byKind.length !== 1 || !unique(byKind[0])) throw new Error('Antigravity approval option is unknown or ambiguous');
      return byKind[0];
    };
    let matched: typeof options[number] | undefined;
    if (selectors.length) {
      const named = selectors.map(resolve);
      if (named.some(each => each !== named[0])) throw new Error('Antigravity approval answer names different options');
      matched = named[0];
      const side = matched.kind?.startsWith('allow_') ? 'allow' : matched.kind?.startsWith('reject_') ? 'reject' : undefined;
      if (said.size && (said.size > 1 || !side || !said.has(side))) throw new Error('Antigravity approval answer contradicts the option it names');
    } else {
      const allow = said.has('allow');
      const decline = said.has('reject');
      if (allow === decline) throw new Error('Antigravity approval answer is not recognised');
      const found = options.filter(each => each.kind === (allow ? 'allow_once' : 'reject_once') && unique(each));
      // An accept needs a single one-time allow and is never escalated. A decline without a single one-time reject
      // cancels only this request, so the card can always be finished from its buttons.
      if (allow && found.length !== 1) throw new Error('Antigravity offered no single one-time option to allow');
      matched = found.length === 1 ? found[0] : undefined;
    }
    this.pendingInteractions.delete(id);
    pending.rpc.respond(pending.rpcId, { outcome: matched
      ? { outcome: 'selected', optionId: matched.optionId } : { outcome: 'cancelled' } });
    this.emit({ type: 'interaction', request: null });
    this.emit({ type: 'interaction_resolved', id, reason: 'answered' });
  }

  dispose(): void {
    this.disposed = true;
    this.turnGeneration++;
    this.preparing = false;
    this.turnActive = false;
    this.clearInteractions('cancelled');
    this.retire();
    this.settleStop();
  }
}

const pendingInventories = new Set<Set<string>>();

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
    const byId = new Map<string, SessionSummary>();
    for (const r of records({ migrate: false })) {
      if (r.selection.providerId !== 'antigravity' || !r.antigravityVerified || !sameWorkspace(r.cwd, cwd)) continue;
      byId.set(r.id, { id: r.id, title: r.title || 'Antigravity session', lastPrompt: r.title || '', updatedAt: r.updatedAt, lines: 0 });
    }
    const removed = new Set<string>();
    pendingInventories.add(removed);
    try {
      const res = await withAcp(cwd, rpc => rpc.request('session/list', { cwd }), true);
      for (const raw of array(res.sessions)) {
        const s = object(raw);
        const sid = string(s.sessionId);
        if (!sid || typeof s.cwd !== 'string' || !path.isAbsolute(s.cwd) || !sameWorkspace(s.cwd, cwd)) continue;
        let id: string;
        try { id = qualifyId(sid); } catch { continue; }
        const existing = byId.get(id);
        if (!existing) continue;
        const updatedMs = Date.parse(string(s.updatedAt)) || Date.now();
        byId.set(id, { ...existing, updatedAt: updatedMs });
      }
    } catch { /* fallback to local Argus records */ }
    finally { pendingInventories.delete(removed); }
    return [...byId.values()].filter(row => !removed.has(row.id)).sort((a, b) => b.updatedAt - a.updatedAt);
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
    requireOwnership(id, cwd);
    const updates: JsonObject[] = [];
    const rpc = new AcpRpc(resolveAntigravityBinary(), ['acp', '--process-per-session'], cwd);
    rpc.onMessage = (method, params, rpcId) => {
      if (method === 'session/update' && params.sessionId === nid) updates.push(object(params.update));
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
    const previous = requireOwnership(id, cwd);
    saveSession({ ...previous, title, updatedAt: Date.now() });
  },
  remove: async (id, cwd) => {
    const nid = nativeId(id);
    requireOwnership(id, cwd);
    await execAgy(['conversations', 'clean', '-y', nid]);
    forgetSession(id);
    for (const pending of pendingInventories) pending.add(id);
  },
  validate: async (selection: ProviderSelection) => {
    if (selection.effort && !EFFORT_LEVELS.includes(selection.effort)) throw new Error('Antigravity effort is unavailable');
    if (selection.model && !/^[a-zA-Z0-9._:/-]{1,128}$/.test(selection.model)) {
      throw new Error('Invalid Antigravity model id');
    }
  },
};
