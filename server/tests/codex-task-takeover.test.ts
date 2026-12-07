import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';

import { groupTranscriptTurns } from '../../src/utils/groupTranscriptTurns.js';
import { createCodexTaskRouter } from '../routes/codex-tasks.js';
import type { TaskDetail } from '../../shared/codex-tasks.js';
import { CodexTasks } from '../modules/codex-tasks/index.js';

const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';

test('a late phone can decide once on exactly its loaded thread and continue after a reconnect', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dodo-task-'));
  const socket = join(directory, 'backend.sock');
  const daemon = createServer();
  const wss = new WebSocketServer({ server: daemon });
  const clients = new Map<string, WebSocket>();
  const resumes: string[] = [];
  const answers: string[] = [];
  const started: string[] = [];
  const archived = '00000000-0000-4000-8000-000000000003';
  const saved = '00000000-0000-4000-8000-000000000004';
  const writes: string[] = [];
  let storedTurn: string | null = 'turn';
  let historyTools: { id: string; type: string; status: string }[] = [];
  let savedStatus = 'notLoaded';
  let raceAfterResume = false;
  const send = (ws: WebSocket, packet: object) => ws.send(JSON.stringify(packet));
  const resolve = (ws: WebSocket, id: string) =>
    send(ws, { method: 'serverRequest/resolved', params: { threadId: id, requestId: 1 } });
  wss.on('connection', (ws) => {
    let subscription = '';
    ws.on('message', (raw) => {
      const packet = JSON.parse(raw.toString());
      const { method, params } = packet;
      const reply = (result: unknown) => send(ws, { id: packet.id, result });
      if (method === 'turn/start' || method === 'turn/steer') writes.push(method);
      switch (method) {
        case 'initialize':
          reply({});
          break;
        case 'initialized':
          break;
        case 'thread/loaded/list':
          reply(
            params.cursor ? { data: [second, archived], nextCursor: null } : { data: [first], nextCursor: 'next' },
          );
          break;
        case 'thread/list': {
          assert.equal(params.archived, false);
          assert.equal(params.currentAccountOnly, true);
          const row = { id: saved, projectId: 'proj', name: 'Saved', cwd: '/same', status: { type: savedStatus } };
          const eligible = !params.includedThreadIds || params.includedThreadIds.includes(saved);
          reply({ data: eligible ? [row] : [], nextCursor: null });
          break;
        }
        case 'project/list':
          reply({ data: [{ id: 'proj', name: 'Project', roots: [{ path: '/private/root' }] }], nextCursor: null });
          break;
        case 'thread/read':
          reply({
            thread: {
              id: params.threadId,
              name: 'Same project',
              cwd: '/same',
              path: '/private/rollout',
              ephemeral: params.threadId === archived,
              status: { type: params.threadId === saved ? savedStatus : 'active', activeFlags: ['waitingOnApproval'] },
            },
          });
          break;
        case 'thread/resume':
          subscription = params.threadId;
          resumes.push(subscription);
          clients.set(subscription, ws);
          if (subscription === saved) {
            savedStatus = raceAfterResume ? 'active' : 'idle';
            reply({ thread: { id: saved, historyMode: 'paginated' } });
            break;
          }
          send(ws, {
            method: 'item/commandExecution/requestApproval',
            id: 1,
            params: {
              threadId: subscription,
              turnId: 'turn',
              command: 'printf hello',
              availableDecisions: ['accept', 'decline'],
            },
          });
          reply({ thread: { id: subscription, historyMode: subscription === second ? 'legacy' : 'paginated' } });
          break;
        case 'thread/items/list':
          reply({
            data: historyTools.length ? historyTools.toReversed().map(item => ({ turnId: 'turn', item })) : [{ turnId: 'turn', item: { type: 'agentMessage', id: 'same-id', text: subscription } }],
            nextCursor: params.cursor ? null : 'older',
          });
          break;
        case 'thread/turns/list':
          reply({
            data: params.threadId === saved && storedTurn === null ? [] : [
              {
                id: params.threadId === saved ? storedTurn : 'turn',
                status: 'inProgress',
                items: [{ type: 'agentMessage', id: 'same-id', text: subscription }],
              },
            ],
            nextCursor: null,
          });
          break;
        case 'turn/start':
          started.push(params.threadId);
          reply({ turn: {} });
          break;
        case 'turn/steer':
          if (params.input[0].text === 'crash') send(ws, { id: packet.id, error: { code: -32603 } });
          else if (params.expectedTurnId !== 'turn') send(ws, { id: packet.id, error: { code: -32602 } });
          else {
            started.push(params.threadId);
            reply({ turn: {} });
          }
          break;
        default:
          if (method === undefined) {
            answers.push(subscription);
            resolve(ws, subscription);
          } else assert.fail(method);
      }
    });
  });
  await new Promise<void>((resolve) => daemon.listen(socket, resolve));
  const tasks = new CodexTasks(socket);
  const app = express();
  app.use(express.json(), createCodexTaskRouter(tasks));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ code: err.code }));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const base = 'http://127.0.0.1:' + (http.address() as { port: number }).port;
  const get = (path: string) => fetch(base + path);
  const post = (path: string, body: object) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  t.after(async () => {
    tasks.close();
    for (const ws of wss.clients) ws.terminate();
    await Promise.all([
      new Promise((resolve) => http.close(resolve)),
      new Promise((resolve) => daemon.close(resolve)),
    ]);
    await rm(directory, { recursive: true, force: true });
  });
  const listing = await (await get('/')).json();
  assert.deepEqual(
    listing.tasks.map((t) => t.id),
    [first, second],
  );
  assert.ok(!JSON.stringify(listing).includes('/private'));
  assert.deepEqual(resumes, []);
  assert.equal((await get('/invalid')).status, 404);
  assert.equal((await get('/' + archived)).status, 409);
  // A saved thread the daemon has not loaded is readable, but opening it must not load it.
  const catalog = await (await get('/catalog')).json();
  assert.deepEqual(catalog.projects, { proj: 'Project' });
  assert.equal(catalog.tasks[0].id, saved);
  assert.equal(catalog.tasks[0].unloaded, true);
  assert.ok(!JSON.stringify(catalog).includes('/private'));
  assert.equal((await get('/' + saved)).status, 200);
  assert.deepEqual(resumes, []);
  const detail = async (id: string): Promise<TaskDetail> => (await get('/' + id)).json();
  const [a, b] = await Promise.all([detail(first), detail(second)]);
  assert.equal(a.messages[0].content, first);
  assert.equal(b.messages[0].content, second);
  assert.equal((await get('/' + first + '/history?cursor=older&attachment=' + a.attachment)).status, 200);
  const answer = (id: string, attachment: string, prompt: string, value = 'accept') =>
    post('/' + id + '/prompts/' + prompt, { attachment, answer: value });
  const prompt = a.prompts[0].token;
  assert.equal((await answer(second, b.attachment, prompt)).status, 409);
  assert.equal((await answer(first, a.attachment, prompt, 'acceptForSession')).status, 400);
  assert.equal((await answer(first, a.attachment, prompt)).status, 204);
  assert.equal((await answer(first, a.attachment, prompt)).status, 409);
  // Another client decides while the phone is still showing its old card.
  resolve(clients.get(second)!, second);
  await detail(second);
  assert.equal((await answer(second, b.attachment, b.prompts[0].token)).status, 409);
  assert.deepEqual(answers, [first]);
  const closed = once(clients.get(first)!, 'close');
  clients.get(first)!.terminate();
  await closed;
  const fresh = await detail(first);
  assert.notEqual(fresh.attachment, a.attachment);
  assert.equal((await post('/' + first + '/messages', { text: 'next', attachment: a.attachment })).status, 409);
  assert.equal(
    (await post('/' + first + '/messages', { text: 'next', attachment: fresh.attachment, expectedTurnId: 'old' }))
      .status,
    409,
  );
  assert.equal(
    (
      await post('/' + first + '/messages', {
        text: 'next',
        attachment: fresh.attachment,
        expectedTurnId: fresh.activeTurnId,
      })
    ).status,
    204,
  );
  assert.deepEqual(started, [first]);
  // A daemon-side failure is not reported as a changed task.
  const crash = await post('/' + first + '/messages', {
    text: 'crash',
    attachment: fresh.attachment,
    expectedTurnId: fresh.activeTurnId,
  });
  assert.equal(crash.status, 502);
  assert.equal((await crash.json()).code, 'CODEX_FAILED');

  // Exercise the same grouping used by the phone with both wire events and a historical page.
  for (const [left, right, expected] of [
    ['inProgress', 'inProgress', 'turn,turn'],
    ['completed', 'failed', 'turn,turn'],
    ['completed', 'completed', 'tool-group'],
  ] as const) {
    historyTools = [left, right].map((status, i) => ({ id: 'tool' + i, type: 'commandExecution', status }));
    for (const item of historyTools) {
      send(clients.get(first)!, {
        method: item.status === 'inProgress' ? 'item/started' : 'item/completed',
        params: { threadId: first, turnId: 'turn', item },
      });
    }
    const history = await (await get('/' + first + '/history?cursor=older&attachment=' + fresh.attachment)).json();
    assert.equal(groupTranscriptTurns(history.messages).map(entry => entry.type).join(','), expected);
    historyTools = [];
    const liveTools = (await detail(first)).messages.filter(message => message.kind === 'tool');
    assert.equal(groupTranscriptTurns(liveTools).map(entry => entry.type).join(','), expected);
  }

  const stored = await detail(saved);
  assert.equal(stored.task.unloaded, true);
  const continueSaved = (attachment: string) =>
    post('/' + saved + '/messages', { text: 'continue', attachment, expectedTurnId: null, lastStoredTurnId: 'turn' });
  const initialWrites = writes.length;
  assert.equal((await post('/' + saved + '/messages', {
    text: 'missing snapshot', attachment: stored.attachment, expectedTurnId: null,
  })).status, 409);
  assert.equal(writes.length, initialWrites);
  raceAfterResume = true;
  assert.equal((await continueSaved(stored.attachment)).status, 409);
  assert.deepEqual(started, [first]);
  assert.equal((await continueSaved(stored.attachment)).status, 409);

  const lost = once(clients.get(saved)!, 'close');
  clients.get(saved)!.terminate();
  await lost;
  savedStatus = 'notLoaded';
  raceAfterResume = false;
  const reopened = await detail(saved);
  assert.notEqual(stored.attachment, reopened.attachment);
  assert.equal((await continueSaved(reopened.attachment)).status, 204);
  assert.equal((await continueSaved(reopened.attachment)).status, 409);
  assert.deepEqual(started, [first, saved]);
  const liveSaved = await detail(saved);
  const writesBeforeConflict = writes.length;
  assert.equal((await post('/' + saved + '/messages', {
    text: 'outdated', attachment: liveSaved.attachment, expectedTurnId: null, lastStoredTurnId: 'old',
  })).status, 409);
  assert.equal(writes.length, writesBeforeConflict);
  const disconnect = once(clients.get(saved)!, 'close');
  clients.get(saved)!.terminate();
  await disconnect;
  savedStatus = 'notLoaded';
  storedTurn = null;
  const empty = await detail(saved);
  assert.equal(empty.lastStoredTurnId, null);
  assert.equal((await continueSaved(empty.attachment)).status, 409);
  assert.equal(writes.length, writesBeforeConflict);
  const current = await detail(saved);
  assert.equal((await post('/' + saved + '/messages', {
    text: 'first turn', attachment: current.attachment, expectedTurnId: null, lastStoredTurnId: null,
  })).status, 204);
  assert.deepEqual(writes.slice(writesBeforeConflict), ['turn/start']);
});
