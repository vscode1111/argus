import { execFile, spawn, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

const PROBE_TIMEOUT_MS = 5000;
const windows = process.platform === 'win32';
const system32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const loaderVariable = /^NODE_(?:OPTIONS|PATH|COMPILE_CACHE|PRESERVE_SYMLINKS|ICU_DATA|V8_COVERAGE|REDIRECT_WARNINGS|REPL_EXTERNAL_MODULE)$/i;
const active = new Map<number, ChildProcess>();

function probeEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !loaderVariable.test(name) && (!windows || !/^(PATH|COMSPEC|PATHEXT|NoDefaultCurrentDirectoryInExePath)$/i.test(name))));
  if (windows) Object.assign(env, {
    Path: system32, ComSpec: path.win32.join(system32, 'cmd.exe'),
    PATHEXT: '.EXE', NoDefaultCurrentDirectoryInExePath: '1',
  });
  return env;
}

function launch(entryPoint: string, vault: string): ChildProcess {
  return spawn(process.execPath, [...process.execArgv, entryPoint, vault], {
    cwd: os.homedir(), env: probeEnvironment(), detached: !windows,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
}

export function stopHubVaultProbes(): void {
  for (const child of active.values()) {
    if (child.connected) child.disconnect();
  }
}

export function probeHubVault(entry: string): Promise<boolean> {
  return new Promise(resolve => {
    const child = launch(__filename, entry);
    const pid = child.pid;
    if (pid) active.set(pid, child);
    let loaded = false;
    child.once('message', (value: unknown) => { loaded = value === true; });
    child.once('error', () => { loaded = false; });
    child.once('close', code => {
      if (pid) active.delete(pid);
      resolve(code === 0 && loaded);
    });
  });
}

/** The guardian survives a hard daemon stop. Closing the daemon's IPC pipe
 *  triggers cleanup even on Windows TerminateProcess. */
function supervise(entry: string): void {
  const child = launch(require.resolve('./hubPeerKeys'), entry);
  const pid = child.pid;
  let loaded = false;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    if (!pid || child.exitCode !== null || child.signalCode !== null) return;
    if (!windows) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* Already closed. */ }
      return;
    }
    execFile(path.win32.join(system32, 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)],
      { windowsHide: true, timeout: 1000 }, error => {
        if (error && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
  }
  const deadline = setTimeout(stop, PROBE_TIMEOUT_MS);
  process.once('disconnect', stop);
  if (!process.connected) stop();
  child.once('message', (value: unknown) => { loaded = value === true; });
  child.once('error', () => { loaded = false; });
  child.once('close', code => {
    clearTimeout(deadline);
    process.removeListener('disconnect', stop);
    if (process.connected && process.send) process.send(!stopped && code === 0 && loaded, () => process.disconnect?.());
  });
}

if (require.main === module && process.send && process.argv[2]) supervise(process.argv[2]);
