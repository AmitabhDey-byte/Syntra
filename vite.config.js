import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { syntraEnv } from './server/env.js';

const privatePage = /^\/(?:arena|mission-control|jobs(?:\/.*)?|agents(?:\/(?!register(?:\/|$))[a-z0-9_-]+)?|ledger(?:\/.*)?|integrations|account(?:\/profile)?)\/?$/;
const backend = syntraEnv('DEV_API') || 'http://127.0.0.1:8000';

function workspaceRoutes() {
  return {
    name: 'syntra-workspace-routes',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url, 'http://localhost');
        const path = url.pathname;
        if (request.method !== 'GET' || !request.headers.accept?.includes('text/html') || path === '/' ||
          path.startsWith('/api/') || path.startsWith('/workflows/') || path.includes('.')) return next();
        if (privatePage.test(path)) {
          try {
            const account = await fetch(`${backend}/api/account`, { headers: { cookie: request.headers.cookie || '' } });
            if (!account.ok) throw new Error('Account service unavailable');
            if (!(await account.json()).user) {
              response.writeHead(303, { Location: `/sign-in?next=${encodeURIComponent(path + url.search)}`, 'Cache-Control': 'no-store' });
              return response.end();
            }
          } catch {
            response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
            return response.end('FastAPI is starting. Try again in a moment.');
          }
        }
        try {
          const template = await readFile(resolve(/^\/judge\/?$/.test(path) ? 'judge.html' : 'console.html'), 'utf8');
          const html = await server.transformIndexHtml(request.url, template);
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end(html);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), workspaceRoutes()],
  publicDir: 'public',
  server: {
    host: '127.0.0.1',
    port: Number(syntraEnv('VITE_PORT') || 5173),
    strictPort: true,
    proxy: {
      '/api': { target: backend, changeOrigin: false },
      '/workflows': { target: backend, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    rolldownOptions: {
      input: { landing: resolve('index.html'), workspace: resolve('console.html'), judge: resolve('judge.html') },
    },
  },
});
