import { execFile, spawn } from 'node:child_process';
import * as path from 'node:path';

const PROBE_TIMEOUT_MS = 5000;

/** The blocking Vault library and any subprocess it is waiting on belong to this probe. */
export function probeHubVault(entry: string): Promise<boolean> {
  return new Promise(resolve => {
    const windows = process.platform === 'win32';
    const probe = require.resolve('./hubPeerKeys');
    const child = spawn(process.execPath, [...process.execArgv, probe, entry], {
      cwd: path.dirname(probe),
      detached: !windows,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    const pid = child.pid;
    let loaded = false;
    let expired = false;
    const timeout = setTimeout(() => {
      expired = true;
      if (!pid || child.exitCode !== null || child.signalCode !== null) return;
      if (windows) {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        execFile(taskkill, ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 1500 }, error => {
          if (error && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        });
      } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* The probe already exited. */ }
      }
    }, PROBE_TIMEOUT_MS);
    child.once('message', (value: unknown) => { loaded = value === true; });
    child.once('error', () => { clearTimeout(timeout); resolve(false); });
    child.once('exit', code => {
      clearTimeout(timeout);
      resolve(!expired && code === 0 && loaded);
    });
  });
}
