import { randomUUID } from 'crypto';
import { latchHubShadowSwitch } from './hubShadowSwitch';
import * as fs from 'fs';
import * as path from 'path';
import { probeHubVault } from './hubVaultProbe';
import { ARGUS_DIR, LEGACY_ARGUS_DIR, migrateLegacyFile } from './paths';
import type { ProviderVpnMode } from '../shared/providerVpn';

export const CONFIG_PATH = process.env.ARGUS_CONFIG || path.join(ARGUS_DIR, 'config.json');

function migrateConfig(): void {
  if (!process.env.ARGUS_CONFIG) migrateLegacyFile(CONFIG_PATH, path.join(LEGACY_ARGUS_DIR, 'argus.json'));
}

export interface ArgusConfig {
  /** Owner settings only. Exact absolute paths trusted for supervised journal recovery. */
  trustedProviderBinaries?: string[];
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
let configReadFailed = false;
let watchdogBatch: { config?: ArgusConfig } | undefined;

type HubDataSelection = { source: 'config' | 'env' | 'none'; directory?: string };
let selectedHubData: HubDataSelection | undefined;

function fullyQualified(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value)
    && (process.platform !== 'win32' || path.win32.parse(value).root.length > 1);
}

/** Keep discovery and diagnostics on the same selection until restart. */
export function selectHubData(config?: ArgusConfig): HubDataSelection {
  if (selectedHubData && !config) return selectedHubData;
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
let vaultProbe: Promise<boolean> | undefined;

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
  if (vaultProbeStarted || selectHubVaultLib().source === 'default') return;
  vaultProbeStarted = true;
  void refreshHubVaultProof();
}

/** Only startup and authenticated owner proof requests reach this function. */
export async function refreshHubVaultProof() {
  const { source, entry } = selectHubVaultLib();
  if (source === 'default' || !entry) return { source, keyLoaded: false };
  vaultProbe ??= probeHubVault(entry).catch(() => false).finally(() => { vaultProbe = undefined; });
  vaultKeyLoaded = await vaultProbe;
  return { source, keyLoaded: vaultKeyLoaded };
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
  const { hubData, hubVaultLib, trustedProviderBinaries, ...settings } = config;
  return settings;
}

function readConfigSnapshot(): { contents: string; settings: Record<string, unknown> } {
  try {
    const contents = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(contents);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid settings file');
    return { contents, settings: parsed };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') configReadFailed = true;
    throw error;
  }
}

export function readConfigFile(): Record<string, unknown> { return readConfigSnapshot().settings; }

export function readConfig(failClosedForVpn = false): ArgusConfig {
  try {
    migrateConfig();
    const mtime = fs.statSync(CONFIG_PATH).mtimeMs;
    if (!failClosedForVpn && !configReadFailed && cachedConfig && mtime === cachedMtime) return cachedConfig;
    const { codexCapacityRetries, codexCapacityRetryDelay, ...stored } = readConfigFile() as
      Partial<ArgusConfig> & { codexCapacityRetries?: number; codexCapacityRetryDelay?: number };
    configReadFailed = false;
    const config = { ...DEFAULT_CONFIG, ...stored,
      errorRetryMaxRetries: stored.errorRetryMaxRetries ?? codexCapacityRetries ?? DEFAULT_CONFIG.errorRetryMaxRetries,
      errorRetryDelay: stored.errorRetryDelay ?? codexCapacityRetryDelay ?? DEFAULT_CONFIG.errorRetryDelay,
    };
    cachedConfig = config;
    cachedMtime = mtime;
    latchHubShadowSwitch(config);
    return config;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') latchHubShadowSwitch(cachedConfig);
    else {
      configReadFailed = true;
      console.warn('[hub-shadow] shadow_config_read_failed', code ?? 'invalid_config');
    }
    if (failClosedForVpn && configReadFailed) {
      return { ...(cachedConfig || DEFAULT_CONFIG), claudeVpnMode: 'unavailable', codexVpnMode: 'unavailable' };
    }
    if (cachedConfig) return cachedConfig;
    return { ...DEFAULT_CONFIG };
  }
}

export function readVerifiedConfig(): ArgusConfig | undefined {
  const config = readConfig(true);
  return configReadFailed ? undefined : config;
}

/** Scope watchdog settings to the synchronous processing of one provider data chunk. */
export function inWatchdogConfigBatch(processFrames: () => void): void {
  const parent = watchdogBatch;
  watchdogBatch = {};
  try {
    processFrames();
  } finally {
    watchdogBatch = parent;
    // A nested data callback can observe settings changed since its parent read.
    if (parent) parent.config = undefined;
  }
}

export function readWatchdogConfig(): ArgusConfig {
  const batch = watchdogBatch;
  return batch ? (batch.config ??= readConfig()) : readConfig();
}

/** Retry once before committing to the process-wide startup settings. */
export function readStartupConfig(): ArgusConfig | undefined {
  return readVerifiedConfig() ?? readVerifiedConfig();
}

function writableSnapshot(): ReturnType<typeof readConfigSnapshot> | undefined {
  try { return readConfigSnapshot(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function retryConfigFileOperation(operation: () => void, revalidate?: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try { operation(); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || attempt === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** attempt);
    }
    revalidate?.();
  }
}

export function writeConfig(config: ArgusConfig): boolean {
  if (configReadFailed) return false;
  let temporary: string | undefined;
  try {
    migrateConfig();
    const original = writableSnapshot();
    // Settings writers own the known keys. Keep the current file's private options.
    const known = Object.fromEntries(Object.entries(config).filter(([key]) =>
      Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, key)));
    const settings = original ? { ...original.settings, ...known } : config;
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
    const tempFile = CONFIG_PATH + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(tempFile, 'wx', 0o600);
    temporary = tempFile;
    try {
      fs.writeFileSync(fd, JSON.stringify(settings, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    retryConfigFileOperation(() => fs.renameSync(tempFile, CONFIG_PATH), () => {
      if (writableSnapshot()?.contents !== original?.contents) throw Error('Settings changed during replacement');
    });
    temporary = undefined;
    cachedConfig = { ...DEFAULT_CONFIG, ...settings };
    cachedMtime = -1;
    if (watchdogBatch) watchdogBatch.config = undefined;
    return true;
  } catch (err) {
    console.error(`[argus] Failed to write config to ${CONFIG_PATH}:`, (err as Error).message);
    return false;
  } finally {
    if (temporary) {
      const owned = temporary;
      try { retryConfigFileOperation(() => fs.unlinkSync(owned)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          console.error(`[argus] Failed to remove temporary config ${owned}:`, (error as Error).message);
      }
    }
  }
}
