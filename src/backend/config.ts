import { latchHubShadowSwitch } from './hubShadowSwitch';
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'node:worker_threads';
import { ARGUS_DIR, LEGACY_ARGUS_DIR, migrateLegacyFile } from './paths';
import type { ProviderVpnMode } from '../shared/providerVpn';

export const CONFIG_PATH = process.env.ARGUS_CONFIG || path.join(ARGUS_DIR, 'config.json');

function migrateConfig(): void {
  if (!process.env.ARGUS_CONFIG) migrateLegacyFile(CONFIG_PATH, path.join(LEGACY_ARGUS_DIR, 'argus.json'));
}

export interface ArgusConfig {
  /** Personal config only. An absent value leaves existing graph startup unchanged. */
  detachedMode?: boolean;
  /** Personal config only. Absolute directory containing Workday Hub discovery. */
  hubData?: string;
  /** Personal config only. Absolute path to the local vault module. */
  hubVaultLib?: string;
  claudeVpnMode: ProviderVpnMode;
  codexVpnMode: ProviderVpnMode;
  defaultProvider: string;
  providerDefaults: Record<string, { providerId: string; model: string; effort: string; thinking: boolean }>;
  verboseTools: boolean;
  showTimer: boolean;
  showOutput: boolean;
  showLogs: boolean;
  showLogTime: boolean;
  showLogType: boolean;
  soundOnComplete: boolean;
  notifyOnComplete: boolean;
  watchdogEnabled: boolean;
  watchdogTimeout: number;
  watchdogAutoRetries: number;
  watchdogRetryDelay: number;
  watchdogDelayFactor: number;
  errorRetryMaxRetries: number;
  errorRetryDelay: number;
  errorRetryPatterns: string;
  // Seconds a CLI process this server owns may sit idle before it is terminated to
  // reclaim its memory. 0 disables it. Only ever applies to an IDLE process - one
  // mid-turn is never touched - and the session id survives, so the next message
  // respawns with --resume and the conversation continues.
  cliIdleTimeoutSec: number;
  // Seconds a client connection's session entry may sit idle (no turns, no control
  // events) before that connection is closed to free its entry. 0 disables it. Never
  // touches an entry that is mid-turn. The closed client does not silently reconnect -
  // it comes back on its own once its panel/tab is looked at again, or via a manual
  // "Reconnect" click - and its session id survives the close, so the next message
  // still resumes with --resume.
  connectionIdleTimeoutSec: number;
  // Master switch for non-local WS access: when false, only localhost/loopback and
  // the VS Code webview can connect (LAN ranges and allowedOrigins are rejected).
  allowNetworkAccess: boolean;
  // Extra origin hosts (IPs/hostnames) allowed to connect over WS, comma-separated.
  // Only honored while allowNetworkAccess is true.
  allowedOrigins: string;
  // Fixed port the always-on daemon listens on. Env ARGUS_DAEMON_PORT overrides it.
  // Changing this needs a daemon restart (yarn daemon:stop; it re-spawns on next use).
  daemonPort: number;
  // Idle timeout in ms: the daemon self-exits after this long with zero connected
  // clients. Env ARGUS_DAEMON_IDLE_MS overrides it. Needs a daemon restart to apply.
  daemonIdleMs: number;
  // Active model override. Empty string defers to the Claude CLI default.
  model: string;
  // Detected CLI default model (written by the daemon's daily model-data refresh,
  // manually via `yarn update-models`). Empty string means not yet detected.
  runtimeDefaultModel: string;
  // Unix ms of the last daemon start (written by the daemon on every launch).
  daemonLastStartAt: number;
  // Unix ms of the last model-data refresh that actually fetched a model list.
  // The daemon refreshes when older than a day. Only a real fetch advances this, so a
  // failed one (expired token, offline) cannot hide a stale context window for a day.
  modelDataUpdatedAt: number;
  // Unix ms of the last refresh *attempt*, successful or not. Backs off retries after
  // a failure: without it a permanently broken environment would re-attempt on every
  // daemon start, and the daemon idle-exits and respawns many times a day.
  modelDataAttemptedAt: number;
  // Per-family model descriptions (fable/opus/sonnet/haiku) extracted from the
  // installed Claude CLI bundle. Empty falls back to baked-in strings (modelData.ts).
  modelFamilyDescriptions: Record<string, string>;
  // Last successful /v1/models list, used as the model picker fallback when the
  // live fetch fails, and as the source of per-model context windows (modelData.ts
  // contextWindowFor). Updated on successful fetches and by the daily refresh.
  modelListCache: Array<{ id: string; displayName: string; contextWindow?: number }>;
  // Effort level passed to the CLI (low|medium|high|xhigh|max). Empty defers to CLI default.
  effort: string;
  // Whether extended thinking is enabled. When false, forces --effort low.
  thinking: boolean;
  // Text appended to the default Claude CLI system prompt (--append-system-prompt).
  // Empty string disables.
  appendSystemPrompt: string;
}

export const DEFAULT_CONFIG: ArgusConfig = {
  claudeVpnMode: 'normal',
  codexVpnMode: 'normal',
  defaultProvider: 'codex',
  providerDefaults: {},
  verboseTools: false,
  showTimer: true,
  showOutput: false,
  showLogs: true,
  showLogTime: true,
  showLogType: true,
  soundOnComplete: true,
  notifyOnComplete: true,
  watchdogEnabled: true,
  watchdogTimeout: 120,
  watchdogAutoRetries: 3,
  watchdogRetryDelay: 5,
  watchdogDelayFactor: 2,
  errorRetryMaxRetries: 5,
  errorRetryDelay: 10,
  errorRetryPatterns: 'Selected model is at capacity',
  // Off by default: terminating a process on a timer is the user's call to make, not
  // something to start doing to them silently on upgrade.
  cliIdleTimeoutSec: 0,
  connectionIdleTimeoutSec: 0,
  allowNetworkAccess: true,
  allowedOrigins: '',
  daemonPort: 3017,
  daemonIdleMs: 10 * 60 * 1000,
  model: '',
  runtimeDefaultModel: '',
  daemonLastStartAt: 0,
  modelDataUpdatedAt: 0,
  modelDataAttemptedAt: 0,
  modelFamilyDescriptions: {},
  modelListCache: [],
  effort: 'high',
  thinking: true,
  appendSystemPrompt: '',
};

let cachedConfig: ArgusConfig | null = null;
let cachedMtime = 0;

type HubDataSelection = { source: 'config' | 'env' | 'none'; directory?: string };
let selectedHubData: HubDataSelection | undefined;

function fullyQualified(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value)
    && (process.platform !== 'win32' || path.win32.parse(value).root.length > 1);
}

/** Keep discovery and diagnostics on the same selection until restart. */
export function selectHubData(config?: ArgusConfig): HubDataSelection {
  if (selectedHubData) return selectedHubData;
  const override = process.env.ARGUS_HUB_DATA;
  if (override) return selectedHubData = { source: 'env', directory: override };
  const hubData = (config ?? readConfig()).hubData;
  if (hubData === undefined) return selectedHubData = { source: 'none' };
  const directory = fullyQualified(hubData) ? hubData : undefined;
  return selectedHubData = { source: 'config', directory };
}

/** Local diagnostics report directory availability without disclosing its path. */
export function hubDataStatus() {
  const { source, directory } = selectHubData();
  if (source === 'none') return { source, state: 'off' };
  try {
    if (directory && fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return { source, state: 'ready' };
  } catch { /* Permission errors and malformed paths are also unavailable. */ }
  return { source, state: 'invalid_directory' };
}

type HubVaultSelection = { source: 'config' | 'env' | 'default'; entry?: string };
let selectedHubVaultLib: HubVaultSelection | undefined;
let vaultProbeStarted = false;
let vaultKeyLoaded = false;

export function selectHubVaultLib(config?: ArgusConfig): HubVaultSelection {
  if (selectedHubVaultLib) return selectedHubVaultLib;
  const override = process.env.ARGUS_VAULT_LIB;
  const configured = override ? undefined : (config ?? readConfig()).hubVaultLib;
  let selection: HubVaultSelection;
  if (override) selection = { source: 'env', entry: override };
  else if (configured === undefined) selection = { source: 'default', entry: 'vault' };
  else selection = { source: 'config', entry: fullyQualified(configured) ? configured : undefined };
  if (config) selectedHubVaultLib = selection;
  return selection;
}

export function startHubVaultProbe(): void {
  if (vaultProbeStarted) return;
  vaultProbeStarted = true;
  const { source, entry } = selectHubVaultLib();
  if (source === 'default' || !entry) return;
  try {
    const worker = new Worker(require.resolve('./hubPeerKeys'), { workerData: entry });
    const timeout = setTimeout(() => { void worker.terminate(); }, 5000);
    timeout.unref();
    worker.once('message', (result: unknown) => { vaultKeyLoaded = result === true; });
    worker.once('error', () => { vaultKeyLoaded = false; });
    worker.once('exit', () => clearTimeout(timeout));
    worker.unref();
  } catch { /* A failed probe leaves the cached boolean false. */ }
}

export function hubDiagnostics() {
  const data = hubDataStatus();
  const { source } = selectHubVaultLib();
  return {
    ...(data.source !== 'none' && { hubDataDir: data }),
    ...(source !== 'default' && { hubVaultLib: { source, keyLoaded: vaultKeyLoaded } }),
  };
}

export function publicSettings(config: ArgusConfig) {
  const { hubData, hubVaultLib, ...settings } = config;
  return settings;
}

export function readConfig(failClosedForVpn = false): ArgusConfig {
  try {
    migrateConfig();
    const mtime = fs.statSync(CONFIG_PATH).mtimeMs;
    if (!failClosedForVpn && cachedConfig && mtime === cachedMtime) return cachedConfig;
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid settings file');
    const { codexCapacityRetries, codexCapacityRetryDelay, ...stored } = parsed;
    const config = { ...DEFAULT_CONFIG, ...stored,
      errorRetryMaxRetries: stored.errorRetryMaxRetries ?? codexCapacityRetries ?? DEFAULT_CONFIG.errorRetryMaxRetries,
      errorRetryDelay: stored.errorRetryDelay ?? codexCapacityRetryDelay ?? DEFAULT_CONFIG.errorRetryDelay,
    };
    cachedConfig = config;
    cachedMtime = mtime;
    latchHubShadowSwitch(config);
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') latchHubShadowSwitch(cachedConfig);
    else console.warn('[hub-shadow] shadow_config_read_failed', (error as NodeJS.ErrnoException).code ?? 'invalid_config');
    if (failClosedForVpn && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { ...(cachedConfig || DEFAULT_CONFIG), claudeVpnMode: 'unavailable', codexVpnMode: 'unavailable' };
    }
    if (cachedConfig) return cachedConfig;
    return { ...DEFAULT_CONFIG };
  }
}

export function writeConfig(config: ArgusConfig): boolean {
  try {
    migrateConfig();
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
    cachedConfig = config;
    return true;
  } catch (err) {
    console.error(`[argus] Failed to write config to ${CONFIG_PATH}:`, (err as Error).message);
    return false;
  }
}
