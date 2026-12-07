import express, { type Request, type Response } from 'express';

import { dodoSessionId } from '@/modules/dodo/index.js';
import { isFullAccessSpawnDisabled } from '@/modules/providers/services/full-access-spawn-policy.js';
import {
  normalizeExternalSpawnPrompt,
  spawnExternalCliSession,
  type ExternalSpawnCli,
} from '@/modules/providers/services/external-cli-sessions.service.js';
import { type DiscoveryCollector } from '@/modules/providers/services/discovery-collector.service.js';
import { getHomeDir, getHomeDirSuggestions } from '@/modules/providers/services/home-dirs.service.js';
import { ensureExternalCliCwd } from '@/modules/providers/services/external-cli-sessions/inference-and-spawn.js';
import { isValidSpawnName } from '@/modules/providers/services/tmux-session-name.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { EXTERNAL_SPAWN_CLIS, supportsExternalCliFullAccess } from '../../../shared/external-cli-spawn.js';

/**
 * Starting a new agent in tmux: `POST /sessions/external/spawn` creates a
 * detached tmux session running Claude Code or Codex in a directory under
 * HOME, and `GET /fs/dir-suggestions` autocompletes that directory. Everything
 * else about a running agent goes through the phone API (`/api/dodo`).
 */
const router = express.Router();

router.post(
  '/sessions/external/spawn',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      name?: unknown;
      cwd?: unknown;
      cli?: unknown;
      codexRuntime?: unknown;
      fullAccess?: unknown;
      prompt?: unknown;
    };
    if (!isValidSpawnName(body.name)) {
      throw new AppError('A valid session name is required (alphanumeric, not "company").', {
        code: 'INVALID_SPAWN_NAME',
        statusCode: 400,
      });
    }
    const supportedClis: readonly ExternalSpawnCli[] = EXTERNAL_SPAWN_CLIS;
    if (body.cli !== undefined && !supportedClis.includes(body.cli as ExternalSpawnCli)) {
      throw new AppError(`cli must be one of: ${supportedClis.join(', ')}.`, {
        code: 'INVALID_CLI',
        statusCode: 400,
      });
    }
    const cli: ExternalSpawnCli = body.cli === undefined
      ? 'codex'
      : body.cli as ExternalSpawnCli;
    const codexRuntime = body.codexRuntime;
    if (codexRuntime !== undefined && (cli !== 'codex' || (codexRuntime !== 'standalone' && codexRuntime !== 'shared'))) {
      throw new AppError('Invalid Codex runtime mode.', { code: 'INVALID_CODEX_RUNTIME', statusCode: 400 });
    }
    if (body.fullAccess !== undefined && typeof body.fullAccess !== 'boolean') {
      throw new AppError('fullAccess must be a boolean.', {
        code: 'INVALID_FULL_ACCESS',
        statusCode: 400,
      });
    }
    const fullAccess = body.fullAccess === true;
    if (fullAccess && isFullAccessSpawnDisabled()) {
      throw new AppError('Full-access startup is disabled by this DodoMux deployment.', {
        code: 'FULL_ACCESS_DISABLED',
        statusCode: 403,
      });
    }
    if (fullAccess && !supportsExternalCliFullAccess(cli)) {
      throw new AppError(`${cli} does not support full-access startup.`, {
        code: 'UNSUPPORTED_FULL_ACCESS',
        statusCode: 400,
      });
    }
    let prompt: string | undefined;
    try {
      prompt = normalizeExternalSpawnPrompt(body.prompt);
    } catch (err) {
      throw new AppError(err instanceof Error ? err.message : 'Invalid initial prompt.', {
        code: 'INVALID_PROMPT',
        statusCode: 400,
      });
    }
    const cwdInput = typeof body.cwd === 'string' ? body.cwd.trim() : '';
    if (!cwdInput) {
      throw new AppError('cwd is required.', { code: 'EMPTY_CWD', statusCode: 400 });
    }
    const cwd = await ensureExternalCliCwd(cwdInput);
    if (!cwd) {
      throw new AppError('cwd must be an existing directory under HOME (without symlinks).', {
        code: 'INVALID_CWD',
        statusCode: 400,
      });
    }
    let spawned: Awaited<ReturnType<typeof spawnExternalCliSession>>;
    try {
      spawned = await spawnExternalCliSession(cli, body.name, cwd, {
        fullAccess,
        codexRuntime,
        prompt,
        readPaneIdentity: true,
      });
    } catch {
      throw new AppError('The external CLI session could not be created; the tmux name may already exist.', {
        code: 'EXTERNAL_CLI_SPAWN_FAILED',
        statusCode: 409,
      });
    }
    (req.app.locals.discoveryCollector as DiscoveryCollector | undefined)?.forceRefresh();
    const sessionId = spawned.tmux ? dodoSessionId(spawned.tmux) : null;
    res.status(201).json(createApiSuccessResponse({
      ok: true,
      tmuxName: body.name,
      cwd,
      cli,
      fullAccess,
      hasPrompt: Boolean(prompt),
      ...(sessionId ? { sessionId } : {}),
    }));
  }),
);

router.get(
  '/fs/dir-suggestions',
  asyncHandler(async (req: Request, res: Response) => {
    // Home-relative directory autocomplete (spawn form cwd + files panel root).
    // Read-only readdir under $HOME, traversal-guarded in the service.
    const prefix = typeof req.query.prefix === 'string' ? req.query.prefix : '';
    const suggestions = await getHomeDirSuggestions(prefix);
    res.json(createApiSuccessResponse({
      home: getHomeDir(),
      suggestions,
      fullAccessEnabled: !isFullAccessSpawnDisabled(),
    }));
  }),
);

export default router;
