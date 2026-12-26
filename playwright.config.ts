import { defineConfig } from '@playwright/test';
import * as path from 'path';
import { daemonEnv } from './e2e/daemonHelpers';

const e2eConfig = path.resolve(__dirname, 'e2e', 'argus.json');
const e2eAuthFile = path.resolve(__dirname, 'e2e', 'argus-auth.e2e.json');
const e2eStatsFile = path.resolve(__dirname, 'e2e', 'argus-stats.e2e.jsonl');

// Propagate ARGUS_CONFIG to test worker processes. Workers inherit this from the
// main process, so integration tests that read/write the config file use the same
// path the dev server uses. Without this, file-poll assertions fail when the server
// was started by Playwright (which sets the env only for the webServer command, not
// for test workers).
process.env['ARGUS_CONFIG'] = e2eConfig;
// Same for the remote-access credential: a worker that resolved this to the default
// would read - and a careless spec would overwrite - the developer's real
// ~/.argus/auth.json. Nothing creates this path, so specs see "no password set".
process.env['ARGUS_AUTH_FILE'] = e2eAuthFile;
process.env['ARGUS_STATS_FILE'] = e2eStatsFile;

const chromiumOptions = {
  browserName: 'chromium' as const,
  ...(process.env['ARGUS_E2E_SYSTEM_CHROME'] === '1' ? { channel: 'chrome' as const } : {}),
  launchOptions: {
    args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'],
  },
};

export default defineConfig({
  testDir: './e2e',
  // Per-test timeout floor for the mock project; the integration project raises its own
  // below. A fresh session in this workspace starts at ~64k input tokens (CLAUDE.md is
  // 251KB and is re-read on every CLI spawn), so a real turn costs 5-20s - the three
  // integration specs that had no per-test override were the ones sitting right on this
  // 30s cap, failing under full-suite load a different one each run. Mock tests never
  // spawn a CLI, so 30s stays a generous cap there.
  timeout: 30_000,
  globalSetup: require.resolve('./e2e/global-setup'),
  outputDir: './test-results',
  fullyParallel: true,
  workers: 4,
  retries: 1,
  projects: [
    {
      name: 'mock',
      // node:test contracts have their own runner and must not execute at discovery.
      testMatch: /\.spec\.ts$/,
      testIgnore: /-integration\.spec/,
      use: chromiumOptions,
    },
    {
      // A real CLI turn is 5-20s here, so 30s left the specs with no per-test override
      // one spike away from a false timeout - a different one failed each full-suite run
      // while passing alone. 60s gives that headroom; specs that need even more keep
      // their own test.setTimeout (90s/120s), which still wins over this. Retries on:
      // every failure in the 2026-09 run passed on the first retry, and Playwright still
      // marks the test `flaky`, so a real regression is not hidden by the retry - it
      // fails twice. The cost is a genuine hang now paid at most twice (60s + retry).
      name: 'integration',
      testMatch: /-integration\.spec/,
      use: chromiumOptions,
      dependencies: ['mock'],
      timeout: 60_000,
      retries: 1,
      // Each integration test drives a real Claude CLI plus a Chromium instance against
      // the one shared :3001 backend. At the global 4 workers that exhausts memory/CPU:
      // the backend stops responding mid-run and every later test sees a mounted page
      // with no data, so one overload cascades into dozens of unrelated failures.
      workers: 1,
    },
  ],
  use: {
    baseURL: 'http://localhost:5173',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'yarn dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 15_000,
    // ARGUS_USAGE_POLL=0: the dev server runs the usage poller like the daemon, and a
    // suite that reconnects hundreds of times would keep calling the live usage API on
    // a timer - which is what rate-limits the account (HTTP 429) and then makes the
    // API-dependent specs skip.
    // ARGUS_AUTH_FILE is pinned for the same reason ARGUS_CONFIG is: a suite run must
    // never read - let alone overwrite - the real remote-access credential in
    // ~/.argus/auth.json. Nothing creates this path, so the shared dev server
    // runs with no password, which is the state the gate tests assert against.
    env: Object.fromEntries(Object.entries(daemonEnv({
      ARGUS_CONFIG: e2eConfig, ARGUS_USAGE_POLL: '0', ARGUS_AUTH_FILE: e2eAuthFile, ARGUS_STATS_FILE: e2eStatsFile,
    })).filter(([, value]) => value !== undefined)),
  },
});
