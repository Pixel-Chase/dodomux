import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

process.env.DATABASE_PATH = path.join(await mkdtemp(path.join(os.tmpdir(), 'dodomux-auth-limiter-')), 'auth.db');
// As behind a reverse proxy on the same machine that sets X-Real-IP.
process.env.CLIENT_IP_HEADER = 'x-real-ip';
const [{ default: authRoutes }, { initializeDatabase }] = await Promise.all([
  import('./auth.js'),
  import('../modules/database/index.js'),
]);
await initializeDatabase();

async function withServer(run) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}/api/auth`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('wrong pairing codes lock the client out of the auth endpoints', async () => {
  await withServer(async (base) => {
    const statuses = [];
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const response = await fetch(`${base}/pair/verify?code=wrong-${attempt}`, { headers: { 'X-Real-IP': '203.0.113.7' } });
      statuses.push(response.status);
    }
    assert.deepEqual(statuses.slice(0, 8), Array(8).fill(403), 'each wrong code is refused');
    assert.equal(statuses[8], 429, 'the ninth request is locked out');

    // The lockout covers the other passkey endpoints too.
    const login = await fetch(`${base}/passkey/login/options`, { method: 'POST', headers: { 'X-Real-IP': '203.0.113.7' } });
    assert.equal(login.status, 429);
  });
});

test('headers other than the declared one cannot rotate past the lockout', async () => {
  await withServer(async (base) => {
    let last = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await fetch(`${base}/pair/verify?code=wrong-${attempt}`, {
        headers: { 'X-Real-IP': '198.51.100.9', 'X-Forwarded-For': `203.0.113.${attempt}`, 'CF-Connecting-IP': `192.0.2.${attempt}` },
      });
      last = response.status;
    }
    assert.equal(last, 429);
  });
});
