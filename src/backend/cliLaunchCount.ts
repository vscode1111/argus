let claudeLaunches = 0;
let codexLaunches = 0;
let antigravityLaunches = 0;

export function noteCliLaunch(provider: 'claude' | 'codex' | 'antigravity'): void {
  if (provider === 'claude') claudeLaunches++;
  else if (provider === 'codex') codexLaunches++;
  else antigravityLaunches++;
}

export function getCliLaunchCount(): number { return claudeLaunches + codexLaunches + antigravityLaunches; }

export function resetCliLaunchCount(): void { claudeLaunches = 0; codexLaunches = 0; antigravityLaunches = 0; }
