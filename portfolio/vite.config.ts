import { defineConfig, type Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import react from '@vitejs/plugin-react';

// Preserve old résumé links without storing a duplicate PDF, and provide /api/contact relay.
function legacyResume(req: IncomingMessage, res: ServerResponse, next: () => void) {
  let pathname = (req.url || '').split('?')[0];
  try { pathname = decodeURIComponent(pathname); } catch { next(); return; }
  if (/^\/assets\/jeffresume.*\.pdf$/i.test(pathname)) { res.writeHead(302, { Location: '/documents/jefrine-correya-resume.pdf' }); res.end(); return; }
  if (pathname === '/api/contact') { void runContactHandler(req, res); return; }
  next();
}

const MAX_DEV_BODY_BYTES = 64 * 1024;

// Runs the same handler Vercel deploys so local dev reports real delivery results.
async function runContactHandler(req: IncomingMessage, res: ServerResponse) {
  const send = (status: number, payload: unknown) => {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_DEV_BODY_BYTES) { send(413, { success: false, message: 'Request body too large.' }); return; }
    }
    const { default: handler } = (await import(new URL('./api/contact.js', import.meta.url).href)) as {
      default: (req: IncomingMessage & { body: string }, res: ServerResponse) => Promise<unknown>;
    };
    const vercelRes = Object.assign(res, {
      status(code: number) { res.statusCode = code; return vercelRes; },
      json(payload: unknown) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(payload)); return vercelRes; },
    });
    await handler(Object.assign(req, { body: raw }), vercelRes);
  } catch (error) {
    console.error('Local contact relay failed', error);
    send(500, { success: false, message: 'The message could not be delivered.' });
  }
}
const legacyAlias: Plugin = { name: 'canonical-document-alias', configureServer(server) { server.middlewares.use(legacyResume); }, configurePreviewServer(server) { server.middlewares.use(legacyResume); } };
export default defineConfig({
  plugins: [react(), legacyAlias],
  server: { host: '0.0.0.0', port: 3000, strictPort: true, allowedHosts: true, hmr: process.env.DISABLE_HMR !== 'true', watch: process.env.DISABLE_HMR === 'true' ? null : {} },
  preview: { host: '0.0.0.0', port: 3000, strictPort: true, allowedHosts: true },
  build: {
    target: 'es2022', sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/three/')) return 'vendor-webgl';
          if (id.includes('/node_modules/gsap/')) return 'vendor-motion';
        },
      },
    },
  },
});
