import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { scaleCss } from './scripts/scale-css.ts';

const API = process.env.DECK_API ?? 'http://127.0.0.1:7433';

export default defineConfig({
  root: 'client',
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('./shared', import.meta.url)) } },
  css: { postcss: { plugins: [scaleCss()] } }, // lengths follow the interface size
  build: { outDir: '../dist/client', emptyOutDir: true, sourcemap: true, assetsInlineLimit: 0 },
  server: {
    host: '127.0.0.1',
    port: 7434,
    proxy: {
      '/api': { target: API, changeOrigin: false },
      '/ws': { target: API, ws: true, changeOrigin: false },
    },
  },
});
