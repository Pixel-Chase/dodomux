import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { validBatch, type DiagnosticBatch } from '../../shared/diagnostics';

import { diagnosticQueue } from './diagnosticQueue';
import { viewportSignals } from './viewportSignals';

test('聚焦时标出越界、回落、反复变高变矮和滚动归零，排除失焦与缩放', () => {
  const detect = viewportSignals();
  const initial = { at: 1000, width: 402, frame: 477, keyboard: 1, zoom: 100, composer: 1, resets: 0 };
  assert.deepEqual(detect(initial), []);
  assert.deepEqual(detect({ ...initial, at: 1100, gap: -65, frame: 812, resets: 4 }), ['overrun', 'rebound', 'resets']);
  assert.deepEqual(detect({ ...initial, at: 1200, gap: -65 }), []);
  assert.deepEqual(detect({ ...initial, at: 1300, frame: 812 }), []);
  assert.deepEqual(detect({ ...initial, at: 1400 }), ['oscillation']);
  assert.deepEqual(detect({ ...initial, at: 4000, gap: -65, composer: 0 }), []);
  assert.deepEqual(detect({ ...initial, at: 6000, gap: -65, zoom: 150 }), []);
});

test('断网后重试保留编号，上传中新增的记录不丢失，关闭会清理缓存', async t => {
  const storage = new Map<string, string>();
  const store = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  Object.assign(globalThis, { window: globalThis, sessionStorage: store });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const meta = { device: randomUUID(), run: randomUUID(), version: '2.5.2', ios: 'other', standalone: true };
  const calls: DiagnosticBatch[] = [];
  const event = { at: Date.now(), page: 'session', kind: 'touch' } as const;
  const results: boolean[] = [];
  const queue = diagnosticQueue(meta, ok => results.push(ok));
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/dodo/diagnostics');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.referrerPolicy, 'origin');
    const batch = JSON.parse(String(init.body));
    assert.ok(validBatch(batch));
    calls.push(batch);
    if (calls.length === 1) throw new Error('offline');
    if (calls.length === 2) queue.add({ ...event, kind: 'mark' });
    return new Response(null, { status: 204 });
  });
  queue.add(event);
  await queue.flush();
  assert.equal(storage.size, 1);
  await queue.flush(true);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[2].events[0].seq, 2);
  assert.deepEqual(results, [false, true, true]);
  assert.equal(storage.size, 0);
  queue.stop();
  queue.add(event);
  await queue.flush(true);
  assert.equal(calls.length, 3);
});

test('WebKit 上报被拒绝后，同一窗口加载新版时先补传旧标记并保留原编号', async t => {
  const saved = new Map<string, string>();
  Object.assign(globalThis, { window: globalThis, sessionStorage: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const meta = { device: randomUUID(), run: randomUUID(), version: '2.6.0', ios: '26.1', standalone: true };
  const calls: DiagnosticBatch[] = [];
  const status: boolean[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return new Response(null, { status: calls.length === 1 ? 403 : 204 });
  });
  const old = diagnosticQueue(meta, ok => status.push(ok));
  old.add({ at: Date.now(), kind: 'mark', page: 'codex-task', gap: -65 });
  await old.flush(true);
  old.stop(false);
  assert.equal(saved.size, 1);
  const upgraded = diagnosticQueue({ ...meta, run: randomUUID(), version: '2.6.1' }, ok => status.push(ok));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(status, [false, true]);
  assert.equal(saved.size, 0);
  upgraded.stop();
});
