import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNotificationPayload,
  createCodexTaskMonitor,
  createNotificationEvent,
  type CodexTaskPush,
} from '@/modules/notifications/index.js';

import type { CodexTask } from '../../../../shared/codex-tasks.js';

const task = (id: string, status: CodexTask['status']): CodexTask => ({
  id,
  status,
  title: 'Task ' + id,
  cwd: '/work',
  updatedAt: 0,
});

function harness(initial: CodexTask[]) {
  let tasks: CodexTask[] | Error = initial;
  const pushes: CodexTaskPush[] = [];
  const monitor = createCodexTaskMonitor({
    read: async () => {
      if (tasks instanceof Error) throw tasks;
      return tasks;
    },
    push: (push) => pushes.push(push),
  });
  return {
    monitor,
    pushes,
    events: () => pushes.map((push) => `${push.taskId}:${push.event}`),
    async step(next: CodexTask[] | Error) {
      tasks = next;
      await monitor.tick().catch(() => {});
    },
  };
}

test('the first reading is a baseline: nothing already waiting or idle is announced', async () => {
  const h = harness([task('a', 'WAIT'), task('b', 'READY'), task('c', 'RUN')]);
  await h.monitor.tick();
  await h.monitor.tick();
  assert.deepEqual(h.pushes, []);
});

test('each task announces its own waiting, finished and failed turns once', async () => {
  const h = harness([task('a', 'RUN'), task('b', 'RUN'), task('c', 'READY')]);
  await h.monitor.tick();
  await h.step([task('a', 'WAIT'), task('b', 'RUN'), task('c', 'READY')]);
  await h.step([task('a', 'WAIT'), task('b', 'READY'), task('c', 'READY')]);
  assert.deepEqual(h.events(), ['a:wait', 'b:done']);
  // Answered, then asked again: a second request is a second push.
  await h.step([task('a', 'RUN'), task('b', 'READY'), task('c', 'RUN')]);
  await h.step([task('a', 'WAIT'), task('b', 'READY'), task('c', 'ERROR')]);
  await h.step([task('a', 'READY'), task('b', 'READY'), task('c', 'ERROR')]);
  assert.deepEqual(h.events(), ['a:wait', 'b:done', 'a:wait', 'c:error', 'a:done']);
  assert.equal(new Set(h.pushes.map((push) => push.occurrence)).size, h.pushes.length);
});

test('a task that appears later is announced only when it needs the user', async () => {
  const h = harness([]);
  await h.monitor.tick();
  await h.step([task('idle', 'READY'), task('broken', 'ERROR'), task('busy', 'RUN'), task('asks', 'WAIT')]);
  assert.deepEqual(h.events(), ['asks:wait']);
  // Unloaded while running: gone is not finished.
  await h.step([task('idle', 'READY')]);
  await h.step([task('idle', 'READY'), task('busy', 'READY')]);
  assert.deepEqual(h.events(), ['asks:wait']);
});

test('an unreachable daemon keeps the last reading, and a reset starts a new baseline', async () => {
  const h = harness([task('a', 'RUN')]);
  await h.monitor.tick();
  await h.step(new Error('offline'));
  await h.step([task('a', 'READY')]);
  assert.deepEqual(h.events(), ['a:done']);
  await h.step([task('a', 'RUN')]);
  h.monitor.reset();
  await h.step([task('a', 'WAIT')]);
  assert.deepEqual(h.events(), ['a:done']);
});

test('a task push opens the task and carries no app session id', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const payload = buildNotificationPayload(
    createNotificationEvent({
      provider: 'codex',
      kind: 'action_required',
      code: 'task.input_required',
      meta: { sessionName: 'Fix the build', tag: `dodomux-codex-task:${id}` },
      href: `/#/codex/${id}`,
    }),
  );
  assert.equal(payload.title, 'Fix the build');
  assert.equal(payload.body, 'Codex: Input required — the task is waiting for you');
  assert.deepEqual(payload.navigation, { href: `/#/codex/${id}`, title: 'Fix the build' });
  assert.equal(payload.data.sessionId, null);
  assert.equal(payload.data.tag, `dodomux-codex-task:${id}`);
});
