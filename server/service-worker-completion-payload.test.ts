import assert from 'node:assert/strict';
import test from 'node:test';

import { serviceWorkerRuntime } from './tests/support/service-worker-runtime.js';

const PANE_LINK = '/session/1de8dfba-5-3-12';

test('a visible matching session gets a system notification before the foreground refresh', async () => {
  const runtime = await serviceWorkerRuntime();
  const counts: number[] = [];
  runtime.clients.push({
    url: 'https://dodomux.test' + PANE_LINK,
    visibilityState: 'visible',
    focus: async () => {},
    postMessage: () => {
      counts.push(runtime.notifications.length);
      throw new Error('window closed');
    },
  });
  await runtime.push({ title: 'Ready', navigation: { href: PANE_LINK } });
  assert.deepEqual(counts, [1]);
  assert.deepEqual(runtime.notifications.map(({ title }) => title), ['Ready']);
});

test('a push without a usable payload is still visible', async () => {
  const runtime = await serviceWorkerRuntime();
  await runtime.push(undefined);
  await runtime.push(null);
  assert.deepEqual(runtime.notifications.map(({ title }) => title), ['DodoMux', 'DodoMux']);
});

test('a push keeps the server-provided pane link and tag', async () => {
  const runtime = await serviceWorkerRuntime();

  await runtime.push({ title: 'api', body: 'Codex: Reply ready', tag: 'completion-one', navigation: { href: PANE_LINK } });
  await runtime.push({ title: 'web', body: 'Claude: Input required', navigation: { href: '/session/1de8dfba-1-1-1' }, data: { tag: 'claude:x:input.required' } });

  assert.deepEqual(runtime.notifications.map(({ title }) => title), ['api', 'web']);
  assert.deepEqual(runtime.notifications.map(({ options }) => options.tag), ['completion-one', 'claude:x:input.required']);
  assert.deepEqual(
    runtime.notifications.map(({ options }) => options.data.navigation.href),
    [PANE_LINK, '/session/1de8dfba-1-1-1'],
  );
});

test('a transcript id in payload.data is never turned into a session link', async () => {
  const runtime = await serviceWorkerRuntime();
  await runtime.push({ title: 'api', body: 'Claude: Input required', data: { sessionId: 'transcript-uuid', provider: 'claude' } });

  assert.equal(runtime.notifications[0].options.data.navigation.href, '/');
  assert.equal(runtime.notifications[0].options.data.sessionId, 'transcript-uuid', 'payload data is kept as is');
});

test('invalid titles and links fall back to the app defaults', async () => {
  const runtime = await serviceWorkerRuntime();

  await runtime.push({ title: 'x'.repeat(257), navigation: { href: 'session/missing-leading-slash' } });
  await runtime.push({ title: 'External', navigation: { href: 'https://outside.test/session' } });
  await runtime.push({ title: '', navigation: { href: '//outside.test/session' } });

  assert.deepEqual(runtime.notifications.map(({ title }) => title), ['DodoMux', 'External', 'DodoMux']);
  assert.deepEqual(runtime.notifications.map(({ options }) => options.data.navigation.href), ['/', '/', '/']);
  assert.equal(runtime.notifications[0].options.tag, 'dodomux-agent-alert');
});

test('a click focuses the open app, names the pane, and navigates it there', async () => {
  const runtime = await serviceWorkerRuntime();
  const calls: string[] = [];
  const messages: unknown[] = [];
  runtime.clients.push({
    url: 'https://dodomux.test/session/other',
    focus: async () => { calls.push('focus'); },
    navigate: async (target: string) => { calls.push(`navigate:${target}`); },
    postMessage: (message: unknown) => { messages.push(message); },
  });

  await runtime.push({ navigation: { href: PANE_LINK } });
  await runtime.click(runtime.notifications[0].options.data);

  assert.deepEqual(calls, ['focus', `navigate:${PANE_LINK}`]);
  // Messages are built inside the worker's own realm: compare their plain shape.
  assert.deepEqual(
    messages.map((message) => JSON.parse(JSON.stringify(message))),
    [{ type: 'notification:navigate', sessionId: '1de8dfba-5-3-12', urlPath: PANE_LINK }],
  );
  assert.deepEqual(runtime.openWindows, []);
});

test('a click with no open app opens the pane link; other origins are ignored', async () => {
  const runtime = await serviceWorkerRuntime();
  runtime.clients.push({ url: 'https://elsewhere.test/', focus: async () => assert.fail('foreign client focused') });

  await runtime.push({ navigation: { href: PANE_LINK } });
  await runtime.click(runtime.notifications[0].options.data);
  await runtime.click({ navigation: { href: 'https://outside.test/' } });

  assert.deepEqual(runtime.openWindows, [PANE_LINK, '/']);
});

test('the icon number follows the server count; test pushes and older payloads leave it alone', async () => {
  const runtime = await serviceWorkerRuntime();
  await runtime.push({ title: 'a', badgeCount: 3, data: { code: 'task.input_required' } });
  await runtime.push({ title: 'b', badgeCount: 0 });
  await runtime.push({ title: 'c', badgeCount: 5, data: { code: 'push.test' } });
  await runtime.push({ title: 'd' });
  await runtime.push({ title: 'e', badgeCount: -1 });
  assert.deepEqual(runtime.badges, [3, 0]);
  assert.equal(runtime.notifications.length, 5);
});
