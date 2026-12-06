import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import express from 'express';
import WebSocket from 'ws';

const directory = await mkdtemp(path.join(tmpdir(), 'dodomux-ws-revocation-'));
const previousDatabase = process.env.DATABASE_PATH;
process.env.DATABASE_PATH = path.join(directory, 'auth.db');
// Auth owns a module-load JWT secret: isolate the database before importing it.
const { closeConnection, initializeDatabase, userDb } = await import('@/modules/database/index.js');
const { AUTH_COOKIE_NAME, authenticateWebSocket, generateToken, incrementTokenVersion } = await import('@/middleware/auth.js');
// eslint-disable-next-line boundaries/no-unknown-dependencies -- integration test exercises the real HTTP logout entry point.
const { default: authRoutes } = await import('@/routes/auth.js');
const { createWebSocketServer } = await import('../services/websocket-server.service.js');
await initializeDatabase();
const owner = userDb.createUser('revocation-owner', 'disabled:passkey-only');

after(async () => {
  closeConnection();
  if (previousDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabase;
  await rm(directory, { recursive: true, force: true });
});

type Authenticate = Parameters<typeof createWebSocketServer>[1]['verifyClient']['authenticateWebSocket'];

/** A real gateway on /ws with the real auth middleware, and one connected client. */
async function gateway(authenticate: Authenticate = authenticateWebSocket) {
  const app = express();
  app.use('/api/auth', authRoutes);
  const server = createServer(app);
  const wss = createWebSocketServer(server, {
    verifyClient: { authenticateWebSocket: authenticate },
    shell: {
      resolveProviderSessionId: () => null, stripAnsiSequences: (value) => value,
      normalizeDetectedUrl: () => null, extractUrlsFromText: () => [], shouldAutoOpenUrlFromOutput: () => false,
    },
  } as Parameters<typeof createWebSocketServer>[1]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const cookie = `${AUTH_COOKIE_NAME}=${generateToken(owner)}`;
  const connected = once(wss, 'connection');
  const client = new WebSocket(`${url.replace('http:', 'ws:')}/ws`, { headers: { Cookie: cookie } });
  const [socket] = await connected as [WebSocket];
  await once(client, 'open');
  return {
    url, cookie, client, socket,
    close: async () => {
      client.terminate();
      for (const connection of wss.clients) connection.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

test('logout closes an already-open WebSocket', { timeout: 10_000 }, async (t) => {
  const fixture = await gateway();
  t.after(fixture.close);
  const closed = once(fixture.client, 'close');
  const response = await fetch(`${fixture.url}/api/auth/logout`, { method: 'POST', headers: { Cookie: fixture.cookie } });
  assert.equal(response.status, 200);
  assert.equal((await closed)[0], 1008);
});

test('a revoked open socket cannot receive subsequently published output', { timeout: 10_000 }, async (t) => {
  const fixture = await gateway();
  t.after(fixture.close);
  const outcome = new Promise<string>((resolve) => {
    fixture.client.once('close', () => resolve('closed'));
    fixture.client.once('message', () => resolve('output'));
  });
  incrementTokenVersion(owner.id);
  fixture.socket.send('private-output-after-revocation');
  assert.equal(await outcome, 'closed');
});

test('an unavailable auth store closes an admitted connection before it publishes', { timeout: 10_000 }, async (t) => {
  let storeDown = false;
  const fixture = await gateway(() => {
    if (storeDown) throw new Error('auth store unavailable');
    return { userId: String(owner.id), username: owner.username };
  });
  t.after(fixture.close);
  const before = once(fixture.client, 'message');
  fixture.socket.send('authorized output');
  assert.equal(String((await before)[0]), 'authorized output');

  const outcome = new Promise<string>((resolve) => {
    fixture.client.once('close', (code) => resolve(`closed:${code}`));
    fixture.client.once('message', () => resolve('output'));
  });
  storeDown = true;
  fixture.socket.send('must not be published');
  assert.equal(await outcome, 'closed:1008');
});
