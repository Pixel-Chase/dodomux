import express from 'express';

import { CodexTasks } from '@/modules/codex-tasks/index.js';

import {
  isCodexThreadId,
  MAX_TASK_MESSAGE_CHARS,
  type TaskCommandRequest,
  type TaskInterruptRequest,
  type TaskSendRequest,
} from '../../shared/codex-tasks.js';

export function createCodexTaskRouter(tasks: CodexTasks) {
  const router = express.Router();
  router.param('id', (_req, res, next, id) => {
    if (!isCodexThreadId(id)) {
      res.status(404).json({ error: 'Unknown task.', code: 'TASK_NOT_FOUND' });
      return;
    }
    next();
  });
  router.get('/', async (_req, res) => {
    res.json({ tasks: await tasks.list() });
  });
  router.get('/catalog', async (req, res) => {
    const cursor = req.query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 4096)) {
      res.sendStatus(400);
      return;
    }
    res.json(await tasks.catalog(cursor ?? null));
  });
  router.get('/:id', async (req, res) => {
    res.json(await tasks.detail(req.params.id));
  });
  router.get('/:id/history', async (req, res) => {
    const { cursor, attachment } = req.query;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 4096) {
      res.sendStatus(400);
      return;
    }
    res.json(await tasks.page(req.params.id, attachment, cursor));
  });
  router.get('/:id/skills', async (req, res) => {
    res.json(await tasks.skills(req.params.id, req.query.attachment));
  });
  router.get('/:id/models', async (req, res) => {
    res.json(await tasks.models(req.params.id, req.query.attachment));
  });
  router.get('/:id/item-image', async (req, res) => {
    const { kind, item, index } = req.query;
    if (
      (kind !== 'user' && kind !== 'tool' && kind !== 'recorded' && kind !== 'markdown')
      || typeof item !== 'string'
      || !item
      || item.length > 400
      || typeof index !== 'string'
      || (kind === 'markdown'
        ? !/^\d{1,5}$/.test(index) || Number(index) >= MAX_TASK_MESSAGE_CHARS
        : !/^\d{1,3}$/.test(index))
    ) {
      res.status(400).json({ error: 'Invalid image reference.', code: 'INVALID_TASK_IMAGE' });
      return;
    }
    const decoded = await tasks.itemImage(req.params.id, kind, item, Number.parseInt(index, 10));
    if (!decoded) {
      res.status(404).json({ error: 'Image not found.', code: 'TASK_IMAGE_UNAVAILABLE' });
      return;
    }
    res.set({
      'Content-Type': decoded.mediaType,
      'Content-Disposition': 'inline',
      'Cache-Control': kind === 'recorded' ? 'private, max-age=86400' : 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    });
    res.send(decoded.bytes);
  });
  router.post('/:id/files', async (req, res) => {
    const { attachment, expectedRoot, directory, page } = req.body ?? {};
    res.json(await tasks.files(req.params.id, attachment, expectedRoot, directory, page));
  });
  router.post<{ id: string }, void, TaskSendRequest>('/:id/messages', async (req, res) => {
    await tasks.send(req.params.id, req.body);
    res.sendStatus(204);
  });
  router.post<{ id: string }, unknown, TaskCommandRequest>('/:id/commands', async (req, res) => {
    res.json(await tasks.command(req.params.id, req.body));
  });
  router.post<{ id: string }, void, TaskInterruptRequest>('/:id/interrupt', async (req, res) => {
    await tasks.interrupt(req.params.id, req.body?.attachment, req.body?.expectedTurnId);
    res.sendStatus(204);
  });
  router.post('/:id/prompts/:prompt', async (req, res) => {
    await tasks.answer(req.params.id, req.body?.attachment, req.params.prompt, req.body?.answer);
    res.sendStatus(204);
  });
  return router;
}
