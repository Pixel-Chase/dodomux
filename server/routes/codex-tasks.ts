import express from 'express';

import { CodexTasks } from '@/modules/codex-tasks/index.js';

import { isCodexThreadId, type TaskInterruptRequest, type TaskSendRequest } from '../../shared/codex-tasks.js';

export function createCodexTaskRouter(tasks: CodexTasks) {
  const router = express.Router();
  router.param('id', (_req, res, next, id) => {
    if (!isCodexThreadId(id)) {
      res.status(404).json({ error: 'Unknown task.' });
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
  router.post('/:id/files', async (req, res) => {
    const { attachment, expectedRoot, directory, page } = req.body ?? {};
    res.json(await tasks.files(req.params.id, attachment, expectedRoot, directory, page));
  });
  router.post<{ id: string }, void, TaskSendRequest>('/:id/messages', async (req, res) => {
    await tasks.send(req.params.id, req.body);
    res.sendStatus(204);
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
