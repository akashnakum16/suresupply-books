import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

const s = (f: string) => path.resolve(__dirname, 'shim', f);
export default defineConfig({
  root: path.resolve(__dirname, '..'),
  base: './',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      { find: /^better-sqlite3$/, replacement: s('sqlite.ts') },
      { find: /^fastify$/, replacement: s('fastify.ts') },
      { find: /^@fastify\/(static|multipart)$/, replacement: s('plugin-stub.ts') },
      { find: /^node:fs$/, replacement: s('node-fs.ts') },
      { find: /^node:path$/, replacement: s('node-path.ts') },
      { find: /^node:url$/, replacement: s('node-url.ts') },
      { find: /^node:os$/, replacement: s('node-os.ts') },
      { find: /^node:events$/, replacement: s('node-events.ts') },
      { find: /^node:crypto$/, replacement: s('node-crypto.ts') },
      { find: /^node:async_hooks$/, replacement: s('node-async-hooks.ts') },
      { find: /^nodemailer$/, replacement: s('nodemailer.ts') },
      { find: /^qrcode$/, replacement: s('qrcode.ts') },
      { find: /^exceljs$/, replacement: 'exceljs/dist/exceljs.min.js' },
      { find: /^pdfjs-dist\/.*/, replacement: s('pdfjs.ts') },
    ],
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: { rollupOptions: { input: path.resolve(__dirname, 'index.html') }, outDir: path.resolve(__dirname, 'dist'), emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 8000 },
});
