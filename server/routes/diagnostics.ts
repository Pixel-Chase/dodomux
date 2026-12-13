import express from 'express';

import { viewportEvents } from '@/modules/database/index.js';

import { validBatch, RETENTION_MS } from '../../shared/diagnostics.js';

/** Mounted behind authentication, before the much larger general-purpose JSON parser. */
export function createDiagnosticsRouter() {
  const router = express.Router();
  router.post('/', express.json({ limit: '24kb', inflate: false }), (req, res) => {
    const now = Date.now();
    const batch: unknown = req.body;
    if (!validBatch(batch) || batch.events.some(e => e.at < now - RETENTION_MS || e.at > now + 300_000)) {
      return res.sendStatus(400);
    }
    try {
      viewportEvents.append(batch, now);
      return res.sendStatus(204);
    } catch {
      return res.sendStatus(503);
    }
  });
  // Never echo submitted data, including JSON parser errors.
  router.use(((err, _req, res, _next) => {
    res.sendStatus(err.status === 413 ? 413 : 400);
  }) satisfies express.ErrorRequestHandler);
  return router;
}
