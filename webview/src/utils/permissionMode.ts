export type Mode = 'plan' | 'edit' | 'full-access';

const MODE_KEYS: Record<string, string> = {
  codex: 'argus.codexPermissionMode',
  claude: 'argus.claudePermissionMode',
  antigravity: 'argus.antigravityPermissionMode',
};

export function permissionModeKey(providerId: string): string {
  return MODE_KEYS[providerId] ?? `argus.${providerId}PermissionMode`;
}

export function savedMode(providerId: string): Mode {
  try {
    const value = localStorage.getItem(permissionModeKey(providerId));
    if (value === 'plan' || value === 'edit' || value === 'full-access') return value;
  } catch {}
  return 'full-access';
}
