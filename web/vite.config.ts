import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { patchedDompurify } from './patchedDompurify.ts';

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [patchedDompurify(), react(), tailwindcss()],
  // The dev server bundles dependencies separately, without the plugins above.
  optimizeDeps: { rolldownOptions: { plugins: [patchedDompurify()] } },
  resolve: { alias: { '@model': path.resolve(__dirname, '../src/model'), '@insights': path.resolve(__dirname, '../src/insights'), '@triage': path.resolve(__dirname, '../src/triage'), '@lint': path.resolve(__dirname, '../src/lint'), '@a11y': path.resolve(__dirname, '../src/a11y'), '@data': path.resolve(__dirname, '../src/data'), '@planner': path.resolve(__dirname, '../src/planner'), '@exceptions': path.resolve(__dirname, '../src/exceptions'), '@logs': path.resolve(__dirname, '../src/logs'), '@scripts': path.resolve(__dirname, '../src/scripts'), '@defects': path.resolve(__dirname, '../src/defects'), '@monitor': path.resolve(__dirname, '../src/monitor'), '@agentqa': path.resolve(__dirname, '../src/agentqa'), '@readiness': path.resolve(__dirname, '../src/readiness'), '@reports': path.resolve(__dirname, '../src/reports'), '@features': path.resolve(__dirname, '../src/features'), '@codeproject': path.resolve(__dirname, '../src/codegen/project'), '@sitecheck': path.resolve(__dirname, '../src/sitecheck') } },
  build: { outDir: path.resolve(__dirname, 'dist'), emptyOutDir: true, chunkSizeWarningLimit: 2000 },
  server: {
    port: 5173,
    fs: { allow: [path.resolve(__dirname, '..')] },
    proxy: {
      '/api': 'http://localhost:3000',
      '/artifacts': 'http://localhost:3000',
      '/fixtures': 'http://localhost:3000',
      '/ws': { target: 'ws://localhost:3000', ws: true },
    },
  },
});
