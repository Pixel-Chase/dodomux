import fs from 'node:fs';
import path from 'node:path';

/**
 * The updater and multi-PC fleet namespaces were removed; answer 410 so old clients get a clear signal.
 * A RegExp keeps the Express 4 meaning of `/api/system/*` and `/api/fleet/*` (a bare `/api/system` is not matched).
 */
export function registerRemovedApiNamespaces(app) {
  app.all(/^\/api\/(?:system|fleet)\/.*$/, (_req, res) => {
    res.status(410).json({
      error: 'Self-updater and Multi-PC Fleet modules have been removed in DodoMux.',
    });
  });
}

/**
 * Unknown `/api/...` requests get an explicit JSON 404 instead of the SPA shell.
 *
 * Express 5 (path-to-regexp 8) rejects a bare `*`, so this is a RegExp that keeps the
 * Express 4 semantics of `/api/*`: `/api/` and everything below it (a bare `/api` is not matched).
 */
export function registerApiNotFound(app) {
  app.all(/^\/api\/.*$/, (req, res) => {
    res.status(404).json({
      success: false,
      error: {
        code: 'NOT_FOUND',
        message: `Unknown API route: ${req.method} ${req.path}`,
      },
    });
  });
}

/**
 * Client-side routes fall back to index.html; anything that looks like a file is a real 404.
 * `/{*splat}` is the Express 5 spelling of Express 4's `*` (it also matches `/`).
 */
export function registerSpaFallback(app, indexPath) {
  const resolvedIndexPath = path.resolve(indexPath);
  const indexDir = path.dirname(resolvedIndexPath);
  const indexFile = path.basename(resolvedIndexPath);

  app.get('/{*splat}', (req, res) => {
    if (path.extname(req.path)) {
      return res.status(404).send('Not found');
    }
    if (fs.existsSync(resolvedIndexPath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      // Pass `root` so Express/send checks dotfiles relative to `dist/`, not ancestor
      // directories like `~/.dodomux/` (which otherwise trigger a 404 under default dotfiles='ignore').
      res.sendFile(indexFile, { root: indexDir });
    } else {
      res.status(503).send('DodoMux frontend bundle not built yet. Run `npm run build`.');
    }
  });
}
