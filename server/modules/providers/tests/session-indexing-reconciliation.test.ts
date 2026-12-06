import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import {
  reconcileSessionIndexFiles,
} from '@/modules/providers/services/session-indexing-reconciliation.js';
import { createSessionIndexingScheduler } from '@/modules/providers/services/session-indexing-scheduler.js';

async function temp(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dodomux-indexing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function consume(iterator: AsyncGenerator<void>): Promise<void> {
  for await (const _step of iterator) { /* The scheduler consumes one step per work slot. */ }
}
async function waitForIdle(scheduler: ReturnType<typeof createSessionIndexingScheduler>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = scheduler.diagnostics();
    if (state.active === 0 && state.pending === 0 && state.reconciliationPending === 0) return;
    await delay(2);
  }
  assert.fail('indexing recovery did not settle');
}

test('recovery streams one file per step, yields to timers, and skips ignored directories and symlinks', async (t) => {
  const root = await temp(t);
  const nested = path.join(root, 'project');
  const ignored = path.join(root, 'node_modules');
  await mkdir(nested);
  await mkdir(ignored);
  await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(path.join(nested, `${i}.jsonl`), '{}')));
  await writeFile(path.join(ignored, 'ignored.jsonl'), '{}');
  await writeFile(path.join(root, 'readme.txt'), 'ignored');
  await symlink(nested, path.join(root, 'linked'));
  await symlink(path.join(nested, '0.jsonl'), path.join(root, 'linked.jsonl'));
  let indexed = 0;
  let heartbeat = 0;
  const timer = setInterval(() => { heartbeat += 1; }, 1);
  t.after(() => clearInterval(timer));
  const iterator = reconcileSessionIndexFiles({
    roots: [root, root, path.join(root, 'missing')], signal: new AbortController().signal,
    isTarget: (file) => file.endsWith('.jsonl'), index: async () => { indexed += 1; },
  });
  for (;;) {
    const before = indexed;
    const step = await iterator.next();
    assert.ok(indexed - before <= 1);
    if (step.done) break;
  }
  assert.equal(indexed, 100);
  assert.ok(heartbeat > 0, 'real event-loop timers must run during recovery');
});

test('recovery continues past file and directory failures, then reports an incomplete pass without private diagnostics', async (t) => {
  const root = await temp(t);
  await writeFile(path.join(root, 'first.jsonl'), '{}');
  await writeFile(path.join(root, 'second.jsonl'), '{}');
  const seen: string[] = [];
  const iterator = reconcileSessionIndexFiles({
    // An ordinary file used as a root produces ENOTDIR, including under root.
    roots: [path.join(root, 'first.jsonl'), root], signal: new AbortController().signal,
    isTarget: (file) => file.endsWith('.jsonl'),
    index: async (file) => {
      seen.push(path.basename(file));
      if (file.endsWith('first.jsonl')) throw new Error('private transcript credentials');
    },
  });
  await assert.rejects(consume(iterator), { message: 'Session indexing reconciliation incomplete.' });
  assert.deepEqual(seen.sort(), ['first.jsonl', 'second.jsonl']);
});

test('cancelled recovery stops before the next file and releases directory iterators', async (t) => {
  const root = await temp(t);
  await writeFile(path.join(root, 'one.jsonl'), '{}');
  await writeFile(path.join(root, 'two.jsonl'), '{}');
  const controller = new AbortController();
  let indexed = 0;
  const iterator = reconcileSessionIndexFiles({
    roots: [root], signal: controller.signal,
    isTarget: (file) => file.endsWith('.jsonl'), index: async () => { indexed += 1; },
  });
  await iterator.next();
  controller.abort();
  await assert.rejects(iterator.next(), { name: 'AbortError' });
  assert.equal(indexed, 1);
  assert.equal((await iterator.next()).done, true);
});

