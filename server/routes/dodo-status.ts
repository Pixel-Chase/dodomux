import express from 'express';

import {
  ClaudeQuotaError,
  claudeQuotaIntegration,
  serverStatusService,
  type ClaudeQuotaIntegration,
  type ServerStatusService,
} from '@/modules/status/index.js';

/**
 * The phone's Status page: machine readings and Claude / Codex usage limits
 * (`GET /api/dodo/status`), and the Claude status-line capture: its state
 * (`GET /api/dodo/status/claude-quota`) and turning it on or off (`PUT`). Mounted behind the passkey
 * session like the rest of `/api/dodo`. Responses carry no paths.
 */

export type DodoStatusDeps = {
  status: ServerStatusService;
  claude: Pick<ClaudeQuotaIntegration, 'enable' | 'disable' | 'read'>;
};

const defaultDeps: DodoStatusDeps = {
  status: serverStatusService,
  claude: claudeQuotaIntegration,
};

export function createDodoStatusRouter(overrides: Partial<DodoStatusDeps> = {}): express.Router {
  const deps: DodoStatusDeps = { ...defaultDeps, ...overrides };
  const router = express.Router();

  router.get('/', async (_req, res) => {
    try {
      const status = await deps.status.read();
      res.set('Cache-Control', 'no-store');
      res.json(status);
    } catch (error) {
      console.error('[status] reading the server status failed:', error);
      res.status(500).json({ error: 'The server status could not be read.', code: 'STATUS_UNAVAILABLE' });
    }
  });

  // Settings only needs the capture state, not a full reading (which samples the CPU).
  router.get('/claude-quota', async (_req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json({ claude: await deps.claude.read() });
    } catch (error) {
      console.error('[status] reading the Claude usage capture failed:', error);
      res.status(500).json({ error: 'The Claude usage capture could not be read.', code: 'CLAUDE_QUOTA_FAILED' });
    }
  });

  router.put('/claude-quota', async (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'Send { "enabled": true | false }.', code: 'INVALID_REQUEST' });
    }
    try {
      if (enabled) await deps.claude.enable();
      else await deps.claude.disable();
      res.json({ claude: await deps.claude.read() });
    } catch (error) {
      if (error instanceof ClaudeQuotaError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
      }
      console.error('[status] changing the Claude status-line capture failed:', error);
      res.status(500).json({ error: 'The Claude usage capture could not be changed.', code: 'CLAUDE_QUOTA_FAILED' });
    }
  });

  return router;
}
