import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { ClaudeQuotaError } from '@/modules/status/index.js';

import type { ProviderQuota, ServerStatusResponse } from '../../shared/server-status.js';

import { createDodoStatusRouter, type DodoStatusDeps } from './dodo-status.js';

const STATUS: ServerStatusResponse = {
  generatedAt: 1,
  system: {
    cpu: { usagePercent: 23, cores: 8, loadAverage: [0.6, 0.34, 0.38] },
    memory: { totalBytes: 100, availableBytes: 66, usedBytes: 34, usedPercent: 34 },
    disks: [{ id: 'system', totalBytes: 100, usedBytes: 17, freeBytes: 83, usedPercent: 17 }],
    network: { rxBytesPerSecond: 1, txBytesPerSecond: 2 },
    uptimeSeconds: 3,
    environment: 'wsl',
  },
  quotas: {
    claude: { provider: 'claude', state: 'disabled', capture: 'off', capturedAt: null, windows: [] },
    codex: { provider: 'codex', state: 'waiting', capturedAt: null, windows: [] },
  },
};

async function start(deps: Partial<DodoStatusDeps>): Promise<{ base: string; server: Server }> {
  const app = express();
  app.use(express.json());
  app.use('/api/dodo/status', createDodoStatusRouter(deps));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dodo/status`, server };
}

const stop = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

function fakeClaude(overrides: Partial<DodoStatusDeps['claude']> = {}) {
  const calls: string[] = [];
  let state: ProviderQuota = { provider: 'claude', state: 'disabled', capture: 'off', capturedAt: null, windows: [] };
  return {
    calls,
    claude: {
      enable: async () => {
        calls.push('enable');
        state = { ...state, state: 'waiting', capture: 'on' };
      },
      disable: async () => {
        calls.push('disable');
        state = { ...state, state: 'disabled', capture: 'off' };
      },
      read: async () => state,
      ...overrides,
    },
  };
}

test('GET returns the status uncached', async () => {
  const { base, server } = await start({ status: { read: async () => STATUS } });
  try {
    const res = await fetch(base);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    assert.deepEqual(await res.json(), STATUS);
  } finally {
    await stop(server);
  }
});

test('legacy clients cannot read or re-enable Claude hooks', async context => {
  const { base, server } = await start({});
  context.after(() => stop(server));
  const url = base + '/claude-hooks';
  assert.equal((await fetch(url)).status, 404);
  const response = await fetch(url, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true, respond: true }),
  });
  assert.equal(response.status, 404);
});

test('a failing read answers 500 without details', async () => {
  const { base, server } = await start({ status: { read: async () => { throw new Error('/proc/secret'); } } });
  const original = console.error;
  console.error = () => {};
  try {
    const res = await fetch(base);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.code, 'STATUS_UNAVAILABLE');
    assert.ok(!JSON.stringify(body).includes('/proc'));
  } finally {
    console.error = original;
    await stop(server);
  }
});

test('claude-quota reports the capture, turns it on and off and returns the new Claude quota', async () => {
  const fake = fakeClaude();
  const { base, server } = await start({ claude: fake.claude });
  try {
    const put = (body: unknown) => fetch(`${base}/claude-quota`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const before = await fetch(`${base}/claude-quota`);
    assert.equal(before.status, 200);
    assert.equal((await before.json()).claude.capture, 'off');

    const on = await put({ enabled: true });
    assert.equal(on.status, 200);
    assert.deepEqual((await on.json()).claude, { provider: 'claude', state: 'waiting', capture: 'on', capturedAt: null, windows: [] });
    const off = await put({ enabled: false });
    assert.equal((await off.json()).claude.capture, 'off');
    assert.deepEqual(fake.calls, ['enable', 'disable']);

    for (const bad of [{}, { enabled: 'yes' }, { enabled: 1 }]) {
      const res = await put(bad);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).code, 'INVALID_REQUEST');
    }
    assert.deepEqual(fake.calls, ['enable', 'disable'], 'an invalid request changes nothing');
  } finally {
    await stop(server);
  }
});

test('unreadable Claude settings answer 409 with the reason', async () => {
  const fake = fakeClaude({
    enable: async () => {
      throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Claude Code settings are not valid JSON; DodoMux left them unchanged.');
    },
  });
  const { base, server } = await start({ claude: fake.claude });
  try {
    const res = await fetch(`${base}/claude-quota`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), {
      error: 'Claude Code settings are not valid JSON; DodoMux left them unchanged.',
      code: 'CLAUDE_SETTINGS_UNREADABLE',
    });
  } finally {
    await stop(server);
  }
});

test('the Claude question hook is read and switched on request only', async (context) => {
  const calls: string[] = [];
  let capture: 'on' | 'off' = 'off';
  const { base, server } = await start({
    questions: {
      enable: async () => { calls.push('enable'); capture = 'on'; },
      disable: async () => { throw new ClaudeQuotaError('CLAUDE_SETTINGS_WRITE_FAILED', 'no'); },
      capture: async () => capture,
    },
  });
  context.after(() => stop(server));
  const url = base + '/claude-questions';
  const put = (body: unknown) => fetch(url, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.deepEqual(await (await fetch(url)).json(), { capture: 'off' });
  assert.equal((await put({ enabled: 'yes' })).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await put({ enabled: true })).json(), { capture: 'on' });
  const failed = await put({ enabled: false });
  assert.equal(failed.status, 500);
  assert.equal((await failed.json() as { code: string }).code, 'CLAUDE_SETTINGS_WRITE_FAILED');
});
