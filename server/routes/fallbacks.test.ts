import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import express from 'express';

import { registerApiNotFound, registerRemovedApiNamespaces, registerSpaFallback } from './fallbacks.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dodo-fallbacks-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

async function start(indexPath: string): Promise<{ base: string; server: Server }> {
  const app = express();
  registerRemovedApiNamespaces(app);
  registerApiNotFound(app);
  registerSpaFallback(app, indexPath);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

const stop = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

test('unknown API routes answer JSON 404 for every method and depth, never the SPA shell', async () => {
  const indexPath = path.join(tempRoot, 'index.html');
  fs.writeFileSync(indexPath, '<!doctype html><title>spa</title>');
  const { base, server } = await start(indexPath);
  try {
    for (const [method, route] of [['GET', '/api/'], ['GET', '/api/nope'], ['POST', '/api/a/b/c'], ['DELETE', '/api/x?y=1']]) {
      const res = await fetch(`${base}${route}`, { method });
      assert.equal(res.status, 404, `${method} ${route}`);
      const body = await res.json();
      assert.equal(body.error.code, 'NOT_FOUND');
      assert.match(body.error.message, new RegExp(`Unknown API route: ${method} /api/`));
    }
  } finally {
    await stop(server);
  }
});

test('client-side routes (including / and a bare /api) get index.html, files that do not exist get 404', async () => {
  const indexPath = path.join(tempRoot, 'index.html');
  fs.writeFileSync(indexPath, '<!doctype html><title>spa</title>');
  const { base, server } = await start(indexPath);
  try {
    for (const route of ['/', '/sessions/abc', '/deep/nested/route', '/api']) {
      const res = await fetch(`${base}${route}`);
      assert.equal(res.status, 200, route);
      assert.match(await res.text(), /<title>spa<\/title>/);
      assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    }
    for (const route of ['/missing.js', '/assets/missing.css']) {
      const res = await fetch(`${base}${route}`);
      assert.equal(res.status, 404, route);
      assert.equal(await res.text(), 'Not found');
    }
    assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 404);
  } finally {
    await stop(server);
  }
});

test('client-side routes work when the bundle lives inside a dot-prefixed install root like ~/.dodomux', async () => {
  const hiddenDist = path.join(tempRoot, '.dodomux', 'releases', '2.0.0', 'dist');
  fs.mkdirSync(hiddenDist, { recursive: true });
  const indexPath = path.join(hiddenDist, 'index.html');
  fs.writeFileSync(indexPath, '<!doctype html><title>spa-hidden</title>');
  const { base, server } = await start(indexPath);
  try {
    const res = await fetch(`${base}/pair?code=test-token`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<title>spa-hidden<\/title>/);
  } finally {
    await stop(server);
  }
});

test('a missing frontend bundle is reported as 503 instead of a broken page', async () => {
  const { base, server } = await start(path.join(tempRoot, 'does-not-exist.html'));
  try {
    const res = await fetch(`${base}/sessions/abc`);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /frontend bundle not built/);
  } finally {
    await stop(server);
  }
});

test('removed updater and fleet namespaces answer 410, while a bare /api/system is only an unknown route', async () => {
  const indexPath = path.join(tempRoot, 'index.html');
  fs.writeFileSync(indexPath, '<!doctype html><title>spa</title>');
  const { base, server } = await start(indexPath);
  try {
    for (const [method, route] of [['GET', '/api/system/update'], ['POST', '/api/fleet/peers/a/b'], ['GET', '/api/fleet/']]) {
      const res = await fetch(`${base}${route}`, { method });
      assert.equal(res.status, 410, `${method} ${route}`);
      assert.match((await res.json()).error, /have been removed/);
    }
    assert.equal((await fetch(`${base}/api/systemic/x`)).status, 404);
    assert.equal((await fetch(`${base}/api/system`)).status, 404); // bare path is only an unknown API route
  } finally {
    await stop(server);
  }
});
