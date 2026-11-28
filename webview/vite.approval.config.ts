import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [react()],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    lib: {
      entry: resolve(__dirname, 'src/send-approval.tsx'),
      name: 'ArgusSendApproval',
      formats: ['iife'],
      fileName: () => 'send-approval.js',
      cssFileName: 'send-approval',
    },
    outDir: resolve(__dirname, '../media'),
    emptyOutDir: false,
  },
});
