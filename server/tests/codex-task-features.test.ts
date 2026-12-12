import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';

import {
  MAX_TASK_REQUEST_BYTES,
  type TaskCommandResponse,
  type TaskDetail,
  type TaskModelOption,
} from '../../shared/codex-tasks.js';
import { CodexTasks } from '../modules/codex-tasks/index.js';
import { createCodexTaskRouter } from '../routes/codex-tasks.js';

const threadA = '00000000-0000-4000-8000-000000000011';
const threadNew = '00000000-0000-4000-8000-000000000099';
const threadDesktopEmpty = '00000000-0000-4000-8000-000000000098';
const threadVanished = '00000000-0000-4000-8000-000000000097';
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');

test('Codex task routes serve models, built-in commands (/clear, /compact, /review), model turns, and item images', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dodo-codex-feat-'));
  const directory = join(root, 'workspace');
  await mkdir(directory);
  const outside = join(root, '外部 截图.gif');
  await writeFile(outside, GIF_BYTES);
  const replyText = '📱'.repeat(520) + '\n\n![截图](<' + outside + '>)';
  const socket = join(directory, 'daemon.sock');
  const uploadRoot = join(directory, 'uploads');
  const workspaceImg = join(directory, 'diagram.gif');
  await writeFile(workspaceImg, GIF_BYTES);

  const rollout = join(directory, 'rollout-test-' + threadA + '.jsonl');
  const outputRow = (type: string, fields: Record<string, unknown>) => JSON.stringify({
    type: 'response_item',
    payload: { type, call_id: 'batch', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' }, ...fields },
  });
  await writeFile(rollout, [
    JSON.stringify({ type: 'session_meta', payload: { id: threadA } }),
    outputRow('custom_tool_call', { name: 'exec' }),
    JSON.stringify({ type: 'event_msg', payload: {
      type: 'item_completed', thread_id: threadA, turn_id: 'turn-1', item: { type: 'ImageView', id: 'view-1' },
    } }),
  ].join('\n') + '\n');

  let threadStatus: 'idle' | 'active' = 'idle';
  let vanishOnRecheck = false;
  const loadedIds = new Set<string>([threadA, threadDesktopEmpty, threadVanished]);
  const materializedIds = new Set<string>([threadA]);
  const threadStatusById = new Map<string, 'idle' | 'active'>([
    [threadDesktopEmpty, 'idle'],
    [threadVanished, 'idle'],
  ]);
  const subscribers = new Map<string, WebSocket>();
  const turnsByThread = new Map<string, Array<{ id: string; status: string }>>();
  const itemsByThread = new Map<string, Array<{ turnId: string; item: Record<string, unknown> }>>();
  const rpcCalls: Array<{ method: string; params: Record<string, unknown>; ws: WebSocket }> = [];

  const daemon = createServer();
  const wss = new WebSocketServer({ server: daemon });
  const send = (ws: WebSocket, packet: object) => ws.send(JSON.stringify(packet));

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const packet = JSON.parse(raw.toString()) as {
        id?: number;
        method: string;
        params: Record<string, unknown>;
      };
      rpcCalls.push({ method: packet.method, params: packet.params, ws });
      const reply = (result: unknown) => send(ws, { id: packet.id, result });
      const replyError = (code: number, message: string) =>
        send(ws, { id: packet.id, error: { code, message } });

      switch (packet.method) {
        case 'initialize':
          reply({});
          break;
        case 'initialized':
          break;
        case 'thread/loaded/list': {
          const ids = [...loadedIds];
          if (vanishOnRecheck) {
            loadedIds.delete(threadVanished);
          }
          reply({ data: ids, nextCursor: null });
          break;
        }
        case 'thread/read': {
          const tid = String(packet.params.threadId);
          if (!loadedIds.has(tid)) {
            replyError(-32600, `thread not found: ${tid}`);
            break;
          }
          const statusType = tid === threadA ? threadStatus : (threadStatusById.get(tid) ?? 'idle');
          reply({
            thread: {
              id: tid,
              name: tid === threadA ? 'Feature thread' : null,
              preview: '',
              cwd: directory,
              path: tid === threadA ? rollout : null,
              model: 'gpt-5.4',
              reasoningEffort: tid === threadA ? 'medium' : null,
              historyMode: 'paginated',
              status: { type: statusType, activeFlags: [] },
            },
          });
          break;
        }
        case 'thread/resume': {
          const tid = String(packet.params.threadId);
          if (!materializedIds.has(tid)) {
            if (tid === threadVanished) vanishOnRecheck = true;
            replyError(-32600, `no rollout found for thread id ${tid}`);
            break;
          }
          subscribers.set(tid, ws);
          reply({ thread: { id: tid, historyMode: 'paginated' } });
          break;
        }
        case 'thread/turns/list': {
          const tid = String(packet.params.threadId);
          if (!materializedIds.has(tid)) {
            replyError(
              -32600,
              `thread ${tid} is not materialized yet; thread/turns/list is unavailable before first user message`,
            );
            break;
          }
          if (tid !== threadA) {
            reply({ data: turnsByThread.get(tid) ?? [], nextCursor: null });
            break;
          }
          reply({
            data: [{ id: 'turn-1', status: threadStatus === 'active' ? 'inProgress' : 'completed', items: [] }],
            nextCursor: null,
          });
          break;
        }
        case 'thread/items/list': {
          const tid = String(packet.params.threadId);
          if (!materializedIds.has(tid)) {
            replyError(-32601, 'thread/items/list is not supported yet');
            break;
          }
          if (tid !== threadA) {
            reply({ data: itemsByThread.get(tid) ?? [], nextCursor: null });
            break;
          }
          reply({
            data: [
              { turnId: 'turn-1', item: { id: 'old-view', type: 'imageView', path: outside } },
              { turnId: 'turn-1', item: { id: 'reply', type: 'agentMessage', text: replyText } },
              {
                turnId: 'turn-1',
                item: {
                  id: 'view-1',
                  type: 'imageView',
                  path: 'diagram.gif',
                },
              },
              {
                turnId: 'turn-1',
                item: {
                  id: 'user-1',
                  type: 'userMessage',
                  content: [
                    { type: 'text', text: 'Inspect this' },
                    { type: 'localImage', path: workspaceImg },
                  ],
                },
              },
            ],
            nextCursor: null,
          });
          break;
        }
        case 'thread/items/read': {
          const itemIds = packet.params.itemIds as string[];
          if (itemIds.includes('view-1')) {
            reply({ data: [{ turnId: 'turn-1', item: { id: 'view-1', type: 'imageView', path: 'diagram.gif' } }] });
          } else if (itemIds.includes('user-1')) {
            reply({
              data: [
                {
                  turnId: 'turn-1',
                  item: {
                    id: 'user-1',
                    type: 'userMessage',
                    content: [{ type: 'localImage', path: workspaceImg }],
                  },
                },
              ],
            });
          } else {
            reply({ data: [] });
          }
          break;
        }
        case 'model/list':
          reply({
            data: [
              {
                id: 'gpt-5.4',
                model: 'gpt-5.4',
                displayName: 'GPT-5.4',
                description: 'Main coding model',
                hidden: false,
                isDefault: true,
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: [
                  { reasoningEffort: 'medium', description: 'Balanced' },
                  { reasoningEffort: 'high', description: 'Thorough' },
                ],
              },
              {
                id: 'hidden-internal',
                model: 'hidden-internal',
                displayName: 'Hidden',
                description: 'Hidden',
                hidden: true,
                isDefault: false,
                defaultReasoningEffort: 'low',
                supportedReasoningEfforts: [],
              },
            ],
            nextCursor: null,
          });
          break;
        case 'thread/start':
          loadedIds.add(threadNew);
          threadStatusById.set(threadNew, 'idle');
          subscribers.set(threadNew, ws);
          reply({ thread: { id: threadNew, historyMode: 'paginated' } });
          break;
        case 'thread/compact/start':
          reply({});
          break;
        case 'review/start':
          reply({});
          break;
        case 'turn/start': {
          const tid = String(packet.params.threadId);
          reply({ turn: { id: 'turn-2', status: 'inProgress' } });
          if (tid !== threadA) {
            setTimeout(() => {
              materializedIds.add(tid);
              threadStatusById.set(tid, 'active');
              turnsByThread.set(tid, [{ id: 'turn-2', status: 'inProgress' }]);
              const textPart = (packet.params.input as Array<{ text?: string }>)?.[0]?.text ?? '';
              itemsByThread.set(tid, [
                {
                  turnId: 'turn-2',
                  item: {
                    id: 'user-new-1',
                    type: 'userMessage',
                    content: [{ type: 'text', text: textPart }],
                  },
                },
              ]);
              const sub = subscribers.get(tid);
              if (sub) {
                send(sub, { method: 'turn/started', params: { threadId: tid, turn: { id: 'turn-2' } } });
                send(sub, {
                  method: 'item/agentMessage/delta',
                  params: { threadId: tid, turnId: 'turn-2', itemId: 'assistant-new-1', delta: 'Live stream ok' },
                });
              }
            }, 15);
          }
          break;
        }
        default:
          assert.fail(`Unexpected RPC method: ${packet.method}`);
      }
    });
  });

  await new Promise<void>((resolve) => daemon.listen(socket, resolve));
  const tasks = new CodexTasks(socket, uploadRoot);
  const app = express();
  app.use(express.json({ limit: MAX_TASK_REQUEST_BYTES }), createCodexTaskRouter(tasks));
  app.use(
    (
      err: { statusCode?: number; code?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.statusCode || 500).json({ code: err.code });
    },
  );
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;

  t.after(async () => {
    tasks.close();
    for (const ws of wss.clients) ws.terminate();
    await Promise.all([
      new Promise((resolve) => http.close(resolve)),
      new Promise((resolve) => daemon.close(resolve)),
    ]);
    await rm(root, { recursive: true, force: true });
  });

  // 1. Detail surfaces model, reasoningEffort, userImages, and imageView toolImages.
  const detailRes = await fetch(`${base}/${threadA}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as TaskDetail;
  assert.equal(detail.task.model, 'gpt-5.4');
  assert.equal(detail.task.reasoningEffort, 'medium');
  assert.equal(detail.messages.find((m) => m.id === 'turn-1/user-1')?.userImages?.length, 1);
  assert.equal(detail.messages.find((m) => m.id === 'turn-1/view-1')?.toolImages?.length, 1);

  // 2. Item image endpoint serves raster bytes with strict nosniff & CSP headers.
  const imgRes = await fetch(`${base}/${threadA}/item-image?kind=tool&item=turn-1%2Fview-1&index=0`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/gif');
  assert.equal(imgRes.headers.get('content-security-policy'), "default-src 'none'");
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), GIF_BYTES);

  assert.equal(detail.messages.find(m => m.id === 'turn-1/old-view')?.toolImages?.length, 1);
  const external = await fetch(base + '/' + threadA + '/item-image?kind=tool&item=turn-1%2Fold-view&index=0');
  assert.deepEqual(Buffer.from(await external.arrayBuffer()), GIF_BYTES);
  const markdownUrl = (item: string, index = replyText.indexOf('!')) =>
    base + '/' + threadA + '/item-image?' + new URLSearchParams({ kind: 'markdown', item, index: String(index) });
  const picture = await fetch(markdownUrl('turn-1/reply'));
  assert.equal(picture.status, 200);
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), GIF_BYTES);
  assert.equal((await fetch(markdownUrl('turn-2/reply'))).status, 404);
  assert.equal((await fetch(markdownUrl('turn-1/reply', 0) + '&path=' + encodeURIComponent(outside))).status, 404);
  assert.equal((await fetch(markdownUrl('turn-1/reply', 12000))).status, 400);
  assert.equal((await fetch(markdownUrl('turn-1/user-1'))).status, 404);
  send(subscribers.get(threadA)!, { method: 'item/agentMessage/delta', params: {
    threadId: threadA, turnId: 'turn-1', itemId: 'stream', delta: replyText,
  } });
  assert.deepEqual(Buffer.from(await (await fetch(markdownUrl('turn-1/stream'))).arrayBuffer()), GIF_BYTES);
  await rm(outside);
  assert.equal((await fetch(markdownUrl('turn-1/reply'))).status, 404);
  const recordingUrl = (id: string, index = 0) =>
    base + '/' + threadA + '/item-image?' + new URLSearchParams({ kind: 'recorded', item: id, index: String(index) });
  // A partial append cannot produce a preview. A completed batch owns its ordered output.
  const output = [
    { type: 'input_image', image_url: 'data:image/jpeg;base64,/9j/AAAA' },
    { type: 'input_image', image_url: 'data:image/gif;base64,' + GIF_BYTES.toString('base64') },
  ];
  await appendFile(rollout, outputRow('custom_tool_call_output', { output }));
  assert.equal((await fetch(recordingUrl('turn-1/batch'))).status, 404);
  await appendFile(rollout, '\n');
  const replay: TaskDetail = await (await fetch(base + '/' + threadA)).json();
  const batch = replay.messages.find(m => m.id === 'turn-1/batch');
  assert.equal(batch?.toolName, 'exec');
  assert.deepEqual(batch?.toolImages?.map(image => [image.index, image.mediaType, image.recorded]),
    [[0, 'image/jpeg', true], [1, 'image/gif', true]]);
  assert.ok(!JSON.stringify(replay).includes('base64'));
  await writeFile(workspaceImg, 'replaced');
  assert.deepEqual(Buffer.from(await (await fetch(recordingUrl('turn-1/batch', 1))).arrayBuffer()), GIF_BYTES);
  assert.equal((await fetch(recordingUrl('turn-1/batch', 2))).status, 404);
  assert.equal((await fetch(recordingUrl('turn-2/batch'))).status, 404);
  assert.equal((await fetch(recordingUrl('turn-1/view-1'))).status, 404);
  await appendFile(rollout, [
    outputRow('function_call', { call_id: 'view-1', name: 'view_image' }),
    outputRow('function_call_output', { call_id: 'view-1', output: [output[1]] }),
  ].join('\n') + '\n');
  await rm(workspaceImg);
  const direct: TaskDetail = await (await fetch(base + '/' + threadA)).json();
  assert.equal(direct.messages.find(m => m.id === 'turn-1/view-1')?.toolImages?.[0]?.recorded, true);
  assert.deepEqual(Buffer.from(await (await fetch(recordingUrl('turn-1/view-1'))).arrayBuffer()), GIF_BYTES);
  await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id: threadNew } }) + '\n'
    + outputRow('custom_tool_call_output', { output }) + '\n');
  assert.equal((await fetch(recordingUrl('turn-1/batch', 1))).status, 404);

  // 3. Models endpoint filters hidden models and requires a live attachment token.
  assert.equal((await fetch(`${base}/${threadA}/models?attachment=stale`)).status, 409);
  const modelsRes = await fetch(`${base}/${threadA}/models?attachment=${detail.attachment}`);
  assert.equal(modelsRes.status, 200);
  const { models } = (await modelsRes.json()) as { models: TaskModelOption[] };
  assert.equal(models.length, 1);
  assert.equal(models[0]?.model, 'gpt-5.4');

  // 4. Send turn passes explicit model & reasoning effort to `turn/start`.
  const sendRes = await fetch(`${base}/${threadA}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      attachment: detail.attachment,
      expectedTurnId: null,
      lastStoredTurnId: 'turn-1',
      text: 'refactor parser',
      model: 'gpt-5.4',
      effort: 'high',
    }),
  });
  assert.equal(sendRes.status, 204);
  const turnStartCall = rpcCalls.find((c) => c.method === 'turn/start');
  assert.equal(turnStartCall?.params.model, 'gpt-5.4');
  assert.equal(turnStartCall?.params.effort, 'high');

  // 5. Built-in commands: /compact, /review, and /clear (creates same-cwd session).
  const compactRes = await fetch(`${base}/${threadA}/commands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      attachment: detail.attachment,
      command: 'compact',
      expectedTurnId: null,
      lastStoredTurnId: 'turn-1',
    }),
  });
  assert.equal(compactRes.status, 200);
  assert.ok(rpcCalls.some((c) => c.method === 'thread/compact/start' && c.params.threadId === threadA));

  const reviewRes = await fetch(`${base}/${threadA}/commands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      attachment: detail.attachment,
      command: 'review',
      expectedTurnId: null,
      lastStoredTurnId: 'turn-1',
      instructions: 'check security invariants',
    }),
  });
  assert.equal(reviewRes.status, 200);
  const reviewCall = rpcCalls.find((c) => c.method === 'review/start');
  assert.deepEqual(reviewCall?.params.target, { type: 'custom', instructions: 'check security invariants' });

  // While running (`active`), compact/review refuse with 409 stale, whereas `/clear` starts a new same-cwd thread.
  threadStatus = 'active';
  const busyCompact = await fetch(`${base}/${threadA}/commands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      attachment: detail.attachment,
      command: 'compact',
      expectedTurnId: null,
      lastStoredTurnId: 'turn-1',
    }),
  });
  assert.equal(busyCompact.status, 409);

  const clearRes = await fetch(`${base}/${threadA}/commands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      attachment: detail.attachment,
      command: 'clear',
      model: 'gpt-5.4',
    }),
  });
  assert.equal(clearRes.status, 200);
  const clearBody = (await clearRes.json()) as TaskCommandResponse;
  assert.equal(clearBody.newThreadId, threadNew);
  const startCall = rpcCalls.find((c) => c.method === 'thread/start');
  const threadAResumeCall = rpcCalls.find((c) => c.method === 'thread/resume' && c.params.threadId === threadA);
  assert.equal(startCall?.params.cwd, directory);
  assert.equal(startCall?.params.model, 'gpt-5.4');
  // `thread/start` runs on its own dedicated task connection so the new session is directly subscribed.
  assert.notEqual(startCall?.ws, threadAResumeCall?.ws);

  // 6. Newly created `/clear` thread is openable & sendable BEFORE its rollout is materialized on disk.
  const newDetailRes = await fetch(`${base}/${threadNew}`);
  assert.equal(newDetailRes.status, 200);
  const newDetail = (await newDetailRes.json()) as TaskDetail;
  assert.equal(newDetail.task.id, threadNew);
  assert.equal(newDetail.task.status, 'READY');
  assert.deepEqual(newDetail.messages, []);
  assert.equal(newDetail.activeTurnId, null);
  assert.equal(newDetail.lastStoredTurnId, null);
  assert.ok(!rpcCalls.some((c) => c.method === 'thread/resume' && c.params.threadId === threadNew));

  const newSendRes = await fetch(`${base}/${threadNew}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      attachment: newDetail.attachment,
      expectedTurnId: null,
      lastStoredTurnId: null,
      text: 'first message after clear',
    }),
  });
  assert.equal(newSendRes.status, 204);

  const afterSendRes = await fetch(`${base}/${threadNew}`);
  assert.equal(afterSendRes.status, 200);
  const afterSendDetail = (await afterSendRes.json()) as TaskDetail;
  assert.equal(afterSendDetail.attachment, newDetail.attachment);
  assert.equal(afterSendDetail.activeTurnId, 'turn-2');
  assert.equal(afterSendDetail.lastStoredTurnId, 'turn-2');
  assert.ok(afterSendDetail.messages.some((m) => m.role === 'user' && m.content === 'first message after clear'));
  assert.ok(afterSendDetail.messages.some((m) => m.role === 'assistant' && m.content === 'Live stream ok'));

  // 7. An externally started unmaterialized thread (or reopened after idle timeout) can also be opened & sent to.
  const extDetailRes = await fetch(`${base}/${threadDesktopEmpty}`);
  assert.equal(extDetailRes.status, 200);
  const extDetail = (await extDetailRes.json()) as TaskDetail;
  assert.equal(extDetail.task.status, 'READY');
  assert.deepEqual(extDetail.messages, []);
  assert.equal(extDetail.lastStoredTurnId, null);

  const extSendRes = await fetch(`${base}/${threadDesktopEmpty}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      attachment: extDetail.attachment,
      expectedTurnId: null,
      lastStoredTurnId: null,
      text: 'message on external empty thread',
    }),
  });
  assert.equal(extSendRes.status, 204);

  const extAfterRes = await fetch(`${base}/${threadDesktopEmpty}`);
  assert.equal(extAfterRes.status, 200);
  const extAfterDetail = (await extAfterRes.json()) as TaskDetail;
  assert.equal(extAfterDetail.attachment, extDetail.attachment);
  assert.equal(extAfterDetail.activeTurnId, 'turn-2');
  assert.ok(extAfterDetail.messages.some((m) => m.content === 'message on external empty thread'));

  // 8. A thread that fails `thread/resume` because it actually left `thread/loaded/list` still fails closed with 409.
  const vanishedRes = await fetch(`${base}/${threadVanished}`);
  assert.equal(vanishedRes.status, 409);
});
