import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { copyFileSync } from 'fs';
import { createHash } from 'crypto';

// Bind the two fixed module URLs to their exact generated contents. A page kept
// open across an update must refuse a later optional module from another build.
function bindDiagramAssets() {
  return {
    name: 'bind-diagram-assets',
    enforce: 'post' as const,
    generateBundle(_options: unknown, bundle: Record<string, any>) {
      const scripts = Object.values(bundle).filter(item => item.type === 'chunk');
      const entry = bundle['webview.js'], diagram = bundle['agent-flow.js'], css = bundle['webview.css'];
      if (Object.keys(bundle).length !== 3 || scripts.length !== 2 || !entry || !diagram || !css || entry.type !== 'chunk' || diagram.type !== 'chunk' || css.type !== 'asset' || entry.imports.length || entry.dynamicImports.length !== 1 || entry.dynamicImports[0] !== 'agent-flow.js' || diagram.imports.length !== 1 || diagram.imports[0] !== 'webview.js' || diagram.dynamicImports.length) throw new Error('Unexpected webview asset graph');
      const pair = createHash('sha256').update(entry.code).update('\0').update(diagram.code).update('\0').update(css.source).digest('hex');
      const slot = 'argus.diagram.asset-pair';
      entry.code = `globalThis[Symbol.for(${JSON.stringify(slot)})]=${JSON.stringify(pair)};\n` + entry.code;
      diagram.code = `if(globalThis[Symbol.for(${JSON.stringify(slot)})]!==${JSON.stringify(pair)})throw new Error("Diagram asset pair mismatch");\n` + diagram.code;
    },
  };
}

// Copy just the shared bridge into media/ after the bundle is written, so the
// extension webview and the daemon's HTTP server load the same factory the dev
// server serves from /public. A targeted copy (not publicDir) avoids clobbering
// other tracked media assets (e.g. argus-icon.svg differs from the public copy).
function copyWsBridge() {
  return {
    name: 'copy-ws-bridge',
    closeBundle() {
      copyFileSync(
        resolve(__dirname, 'public/ws-bridge.js'),
        resolve(__dirname, '../media/ws-bridge.js'),
      );
      // Web Push service worker, served by the daemon at /sw.js.
      copyFileSync(
        resolve(__dirname, 'public/sw.js'),
        resolve(__dirname, '../media/sw.js'),
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), bindDiagramAssets(), copyWsBridge()],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    outDir: resolve(__dirname, '../media'),
    emptyOutDir: false,
    cssCodeSplit: false,
    minify: true,
    sourcemap: false,
    rollupOptions: {
      input: resolve(__dirname, 'src/index.tsx'),
      output: {
        format: 'es',
        entryFileNames: 'webview.js',
        chunkFileNames: 'agent-flow.js',
        assetFileNames: 'webview.[ext]',
      },
    },
  },
});
