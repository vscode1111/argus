import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';

const root = resolve(__dirname, '..');
const origin = 'http://127.0.0.1:45173';

export default defineConfig({
  testDir: __dirname,
  testMatch: 'obligations-overlay.spec.ts',
  grep: /H2 (distinguishes|revokes)/,
  workers: 1,
  outputDir: resolve(root, '!notes/tasks/h2-argus-adapter/.temp/playwright'),
  projects: [{ name: 'mock', use: { channel: 'chrome', baseURL: origin } }],
  webServer: {
    cwd: root,
    command: 'node node_modules/vite/bin/vite.js --config webview/vite.dev.config.ts --mode standalone --host 127.0.0.1 --port 45173 --strictPort',
    url: origin,
    reuseExistingServer: false,
  },
});
