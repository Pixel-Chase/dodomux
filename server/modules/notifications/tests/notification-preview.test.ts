import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WebSocketServer } from 'ws';

process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), 'dodo-preview-')), 'db.sqlite');
const { CodexTasks } = await import('@/modules/codex-tasks/index.js');
const { buildNotificationPayload, createNotificationEvent, trackClaudeWaiting, waitingCount } = await import('../index.js');
const { createCompletionOutboxDispatcher } = await import('../services/completion-outbox-dispatcher.service.js');
const { previewOrNull, previewsEnabled, rememberReplyPreview, replyPreviewOf } = await import('../services/notification-preview.service.js');
const { pushOptions, sessionPushTag } = await import('../services/push-delivery.service.js');
const { setWaitingCount } = await import('../services/waiting-count.service.js');

const message = (role: 'user' | 'assistant', content: string, minute: number, extra = {}) => ({
  id: `${role}${minute}`, sessionId: 's', provider: 'claude' as const, kind: 'text' as const, role, content,
  timestamp: new Date(Date.UTC(2026, 11, 31, 10, minute)).toISOString(), ...extra,
});

test('a reply preview quotes only the answer to the latest prompt', () => {
  const messages = [message('user', 'old', 0), message('assistant', 'old answer', 1), message('user', 'go', 2)];
  assert.equal(replyPreviewOf(messages), null);
  assert.deepEqual(replyPreviewOf([...messages, message('assistant', 'working', 3), message('assistant', '**Done**', 14)]),
    { text: 'Done', durationMs: 12 * 60_000 });
  // A local command is not a prompt, and a quick answer needs no duration.
  assert.deepEqual(replyPreviewOf([message('user', 'go', 2), message('user', '/model', 3, { isLocalCommand: true }), message('assistant', 'ok', 2)]),
    { text: 'ok' });
});

test('a preview that fails or hangs is simply missing', async () => {
  assert.equal(await previewOrNull(async () => { throw new Error('x'); }), null);
  assert.equal(await previewOrNull(() => new Promise<string>(() => {}), 5), null);
  assert.equal(previewsEnabled(987), false);
});

test('a queued reply is sent with its preview, number, expiry and the session tag', async () => {
  const sent: Array<{ payload: Record<string, unknown>; options: unknown }> = [];
  const delivery = (id: number) => ({
    id, outboxId: id, claimToken: 'c', endpoint: 'https://push.test/' + id, p256dh: 'k', auth: 'a', attemptCount: 0, locale: 'zh' as const,
    payload: {
      title: 'api', body: 'Claude: Reply ready', tag: 'completion:' + id, navigation: { href: '/session/abc-1', title: 'api' },
      template: { code: 'reply_ready' as const, provider: 'claude' },
    },
  });
  const batches = [[delivery(1), delivery(2)]];
  const done = () => true;
  setWaitingCount('codex', 2);
  rememberReplyPreview(1, Promise.resolve({ text: '测试通过', durationMs: 12 * 60_000 }));
  const dispatcher = createCompletionOutboxDispatcher({
    outbox: {
      claimDue: () => batches.shift() ?? [], prepareSend: done, acknowledge: done, sentUnacknowledged: done,
      endpointGone: done, permanentFailure: done, retry: done,
    },
    sendNotification: async (_subscription, payload, options) => { sent.push({ payload: JSON.parse(payload), options }); },
    pollMs: 60_000,
  });
  dispatcher.wake();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await dispatcher.stop();
  setWaitingCount('codex', 0);
  assert.deepEqual(sent.map(({ payload }) => payload.body).sort(), ['Claude 已完成 · 用时 12 分：测试通过', 'Claude：回复已就绪'].sort());
  for (const { payload, options } of sent) {
    assert.equal(payload.tag, 'dodomux-session:abc-1');
    assert.equal(payload.badgeCount, 2);
    assert.equal('template' in payload, false);
    assert.deepEqual(options, pushOptions('reply', 'dodomux-session:abc-1'));
  }
});

test('a waiting push replaces the session\'s reply, counts itself and quotes only what it is given', () => {
  const event = (code: string, meta: object, href: string | null = '/session/abc-1?tab=terminal') => createNotificationEvent({
    provider: 'claude', kind: 'action_required', code, requiresUserAction: true, href, meta: { sessionName: 'api', ...meta },
  } as never);
  const payload = buildNotificationPayload(event('input.required', { preview: '哪种？ ① A' }), 'zh');
  assert.equal(payload.body, 'Claude 提问：哪种？ ① A');
  assert.equal(payload.data.tag, sessionPushTag('/session/abc-1'));
  assert.equal(payload.badgeCount, 1);
  assert.equal(buildNotificationPayload(event('input.required', { preview: null }), 'zh').body, 'Claude：需要输入 — tmux 会话正在等待你的回复');
  assert.doesNotMatch(buildNotificationPayload(event('run.failed', { preview: 'secret', error: 'secret' }), 'en').body, /secret/);
  assert.equal(sessionPushTag('/#/codex/1'), null);
});

test('waiting pushes are urgent, expire, and give the push service no readable name', () => {
  const options = pushOptions('waiting', 'dodomux-session:abc-1');
  assert.equal(options.urgency, 'high');
  assert.ok(options.TTL > 0 && options.TTL <= 4 * 3600);
  assert.match(options.topic, /^[\w-]{32}$/);
  assert.equal(options.topic, pushOptions('reply', 'dodomux-session:abc-1').topic);
  assert.notEqual(options.topic, pushOptions('waiting', 'dodomux-session:abc-2').topic);
});

test('the icon number counts present Claude panes that wait', () => {
  let publish: (snapshot: never) => void = () => {};
  trackClaudeWaiting({ onSnapshot: (listener) => { publish = listener as never; return () => {}; } });
  const row = { kind: 'claude', presence: 'present', runtime: 'waiting' };
  publish({ rows: [row, { ...row, runtime: 'busy' }, { ...row, presence: 'stale' }, { ...row, kind: 'codex' }] } as never);
  assert.equal(waitingCount(), 1);
  publish({ rows: [] } as never);
  assert.equal(waitingCount(), 0);
});

test('the latest Codex reply is read without subscribing to the task', async (t) => {
  const id = '00000000-0000-4000-8000-000000000011';
  const directory = mkdtempSync(join(tmpdir(), 'dodo-codex-reply-'));
  const socket = join(directory, 'd.sock');
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const methods: string[] = [];
  let historyMode = 'paginated';
  const user = { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'go' }] };
  const agent = (text: string) => ({ type: 'agentMessage', id: text, text });
  let newestFirst: object[] = [{ type: 'commandExecution', id: 'c' }, agent('second'), agent('first'), user];
  wss.on('connection', (ws) => ws.on('message', (raw) => {
    const packet = JSON.parse(String(raw)) as { id?: number; method: string };
    if (packet.id === undefined) return;
    methods.push(packet.method);
    const result = packet.method === 'thread/read' ? { thread: { id, historyMode } }
      : packet.method === 'thread/items/list' ? { data: newestFirst.map((item) => ({ turnId: 't', item })), nextCursor: null }
        : packet.method === 'thread/turns/list' ? { data: [{ id: 't', items: [...newestFirst].reverse() }], nextCursor: null } : {};
    ws.send(JSON.stringify({ id: packet.id, result }));
  }));
  server.listen(socket);
  await once(server, 'listening');
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const tasks = new CodexTasks(socket, directory);
  assert.equal(await tasks.latestReply(id), 'second');
  historyMode = 'legacy';
  assert.equal(await tasks.latestReply(id), 'second');
  newestFirst = [user, agent('previous turn')];
  assert.equal(await tasks.latestReply(id), null);
  assert.deepEqual([...new Set(methods)].sort(), ['initialize', 'thread/items/list', 'thread/read', 'thread/turns/list']);
});
