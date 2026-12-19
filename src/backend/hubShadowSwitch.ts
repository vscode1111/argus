// The shadow switch, apart from the module it guards so that checking it loads nothing else. Raw config key
// `hubShadow: true`, deliberately absent from DEFAULT_CONFIG so `updateSettings` over the WebSocket cannot turn it on.
// Latch the first ordinary config load. Detached commands only read the in-memory flag.
let enabled: boolean | undefined;
export function latchHubShadowSwitch(config: object | null): void {
  if (enabled !== undefined) return;
  enabled = (config as { hubShadow?: unknown } | null)?.hubShadow === true;
  console.warn(`[hub-shadow] shadow_effective ${enabled ? 'on' : 'off'}`);
}
export function hubShadowEnabled(): boolean { return enabled === true; }
/** Tests only. */
export function setHubShadowEnabledForTest(value: boolean | undefined): void { enabled = value; }
