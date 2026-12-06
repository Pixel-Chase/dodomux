import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Local development server (`npm run dev`): Vite middleware + the DodoMux API.
 *
 * This entry point is for development only. Production always runs through
 * `dodo start`, which validates the HTTPS deployment contract first.
 *
 * - Binds loopback by default (HOST overrides it for development only).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST?.trim() || '127.0.0.1';

async function bootstrap() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('server.ts is the development server. Run `dodo start` (or `npm start`) for production.');
  }

  const { createDodoAppInstance, initializeDodoBackgroundServices } = await import('./server/index.js');

  const runtime = createDodoAppInstance({ serveStaticSpa: false });
  await initializeDodoBackgroundServices(runtime.discoveryCollector);

  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    server: {
      middlewareMode: true,
      hmr: false,
    },
    appType: 'spa',
  });
  runtime.app.use(vite.middlewares);

  runtime.app.get('/{*splat}', async (req, res, next) => {
    if (req.originalUrl.startsWith('/api/')) {
      return next();
    }
    try {
      const indexHtmlPath = path.resolve(__dirname, 'index.html');
      const rawHtml = fs.readFileSync(indexHtmlPath, 'utf8');
      const html = await vite.transformIndexHtml(req.originalUrl, rawHtml);
      res.status(200).set({ 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    } catch (err) {
      next(err);
    }
  });

  runtime.server.listen(PORT, HOST, () => {
    console.log(`[DodoMux] Development server listening on http://${HOST}:${PORT}`);
  });
}

bootstrap().catch((error) => {
  console.error('[DodoMux] Fatal startup error:', error);
  process.exit(1);
});
