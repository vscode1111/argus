import { defineConfig, type PluginOption } from 'vite';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';

const { findDevelopmentDaemonPort, hasDevelopmentOverrides } = createRequire(import.meta.url)('../scripts/dev-routing.js');

export default defineConfig(async ({ mode }) => {
  const plugins: PluginOption[] = [react()];
  const requiresDaemon = mode === 'daemon' || mode === 'shared-daemon';
  const standalone = mode === 'standalone' || !requiresDaemon && hasDevelopmentOverrides();
  const daemonPort = standalone ? undefined : await findDevelopmentDaemonPort();
  if (requiresDaemon && daemonPort === undefined) {
    throw new Error('Argus daemon discovery is unavailable. Open Argus in VS Code and retry.');
  }
  if (daemonPort !== undefined) {
    plugins.push({
      name: 'argus-dev-daemon',
      transformIndexHtml: () => [{
        tag: 'meta',
        attrs: { name: 'argus-backend-port', content: String(daemonPort) },
        injectTo: 'head-prepend',
      }],
    });
  }
  return {
    root: __dirname,
    plugins,
    server: {
      port: mode === 'daemon' ? 5174 : 5173,
      strictPort: true,
      host: mode === 'daemon' ? 'localhost' : true,
    },
  };
});
