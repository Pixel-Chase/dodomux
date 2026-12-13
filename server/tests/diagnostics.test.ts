import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { type DiagnosticBatch, RETENTION_MS } from '../../shared/diagnostics.js';

test('诊断接口拒收多余字段、过期数据、过大请求，重试不重复，查询按页面隔离', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dodo-diagnostics-'));
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(tmp, 'test.db');
  const { initializeDatabase, closeConnection, viewportEvents, getConnection } = await import('../modules/database/index.js');
  t.after(() => {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    rmSync(tmp, { recursive: true, force: true });
  });
  await initializeDatabase();
  const { createDiagnosticsRouter } = await import('../routes/diagnostics.js');
  const { summarize, runDiagnostics } = await import('../cli-commands/diagnostics.js');
  const app = express();
  const { authenticateToken, ensureSingleOwnerUser, generateToken, AUTH_COOKIE_NAME } = await import('../middleware/auth.js');
  const { createStrictOriginGuard } = await import('../security/proxy-guard.js');
  const origin = 'https://dodo.example.com';
  const cookie = AUTH_COOKIE_NAME + '=' + generateToken(ensureSingleOwnerUser());
  app.use(createStrictOriginGuard({ getPublicOrigin: () => origin }).httpMiddleware);
  app.use(authenticateToken, createDiagnosticsRouter());
  const srv = app.listen(0, '127.0.0.1');
  t.after(() => srv.close());
  await new Promise(resolve => srv.once('listening', resolve));
  const post = async (body: unknown, headers = { cookie, origin }) => (await fetch('http://127.0.0.1:' + (srv.address() as AddressInfo).port, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers },
  })).status;
  const at = Date.now();
  const batch: DiagnosticBatch = {
    device: randomUUID(), run: randomUUID(), version: '2.5.2', ios: '26.1', standalone: true,
    events: [{ page: 'codex-task', at, seq: 1, kind: 'mark', gap: -65 }],
  };
  assert.equal(await post(batch, { cookie: '', origin }), 401);
  assert.equal(await post(batch, { cookie, origin: 'https://wrong.example.com' }), 403);
  assert.equal(await post(batch, { cookie, origin: 'null' }), 403);
  const e = batch.events[0];
  for (const invalid of [{ url: '/secret' }, { kind: 'private' }, { at: at - RETENTION_MS - 1 },
    { gap: 'text' }, { seq: -1 }, { kind: 'frames', bins: ['text'] }]) {
    assert.equal(await post({ ...batch, events: [{ ...e, ...invalid }] }), 400);
  }
  assert.equal(await post({ ...batch, ios: ['26.1'] }), 400);
  assert.equal(await post({ ...batch, token: 'secret' }), 400);
  assert.equal(await post({ ...batch, junk: 'a'.repeat(25_000) }), 413);
  assert.equal(await post(batch), 204);
  assert.equal(await post(batch), 204);
  assert.equal(await post({ ...batch, run: randomUUID() }), 204);
  assert.equal(await post({ ...batch, events: [
    { ...e, seq: 2, kind: 'frames', bins: [0, 0, 0, 0, 1, 0, 0, 0], ms: 90 },
    { ...e, seq: 3, at: at + 16_000 },
  ] }), 204);
  const rows = viewportEvents.since(0);
  assert.equal(rows.length, 4);
  assert.match(summarize(rows), /P95 ≤100ms/);
  assert.deepEqual(viewportEvents.inspect(rows[0].id).map(r => r.event.seq), [1, 2]);
  await assert.rejects(runDiagnostics('clear', null, {}), /--yes/);
  await assert.rejects(runDiagnostics('summary', null, { since: '8d' }), /7d/);
  assert.equal(viewportEvents.prune(at + RETENTION_MS + 60_000).changes, 4);
  const db = getConnection();
  const seed = db.prepare(`WITH RECURSIVE series(n) AS (
    VALUES(1) UNION ALL SELECT n + 1 FROM series WHERE n < 50000
  ) INSERT INTO viewport_events(received, device, run, seq, at, version, ios, standalone, event)
    SELECT ?, 'seed', 'seed', n, ?, '1.0.0', 'other', 0, '{}' FROM series`);
  seed.run(at, at);
  viewportEvents.append(batch);
  assert.equal(db.prepare('SELECT MIN(seq) AS first FROM viewport_events WHERE run = ?').pluck().get('seed'), 2);
  assert.equal(viewportEvents.clear(), 50000);
});
