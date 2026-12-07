import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import express from 'express';

// The spawn route runs `tmux new-session`; a fixture tmux on PATH records the
// call and can be told to fail, so no real tmux server is touched.
const fixtureBin = await mkdtemp(path.join(os.tmpdir(), 'dodomux-spawn-routes-bin-'));
const tmuxLog = path.join(fixtureBin, 'tmux.log');
await writeFile(path.join(fixtureBin, 'tmux'), `#!/bin/sh
printf '%s\\n' "$*" >> "${tmuxLog}"
case "$*" in
  *new-session*) if [ -n "$DODOMUX_TEST_SPAWN_FAIL" ]; then exit 1; fi ;;
  *display-message*) printf '/tmp/tmux-1000/default\\t$4\\t@1\\t%%9\\n' ;;
esac
exit 0
`);
await chmod(path.join(fixtureBin, 'tmux'), 0o755);
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH ?? ''}`;
process.env.DATABASE_PATH = path.join(fixtureBin, 'db.sqlite');

const { default: providerRoutes } = await import('../provider.routes.js');

let server: Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/providers', providerRoutes);
  app.use((error: { statusCode?: number; code?: string; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(Number(error.statusCode) || 500).json({ error: error.message, code: error.code ?? 'INTERNAL_ERROR' });
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  baseUrl = `http://127.0.0.1:${address.port}/api/providers`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

async function spawn(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/sessions/external/spawn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function assertError(response: { status: number; body: Record<string, unknown> }, status: number, code: string): void {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.code, code);
}

async function withHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dodomux-spawn-home-'));
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  try {
    return await run(home);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }
}

test('spawn rejects bad names, CLIs and full-access requests before touching tmux', async () => {
  await writeFile(tmuxLog, '');
  assertError(await spawn({ name: 'contract', cli: 'claude', codexRuntime: 'shared' }), 400, 'INVALID_CODEX_RUNTIME');
  assertError(await spawn({ name: 'contract', cli: 'codex', codexRuntime: 'invalid' }), 400, 'INVALID_CODEX_RUNTIME');
  assertError(await spawn({ name: 'company', cwd: '~' }), 400, 'INVALID_SPAWN_NAME');
  assertError(await spawn({ name: 'my.proj', cwd: '~' }), 400, 'INVALID_SPAWN_NAME');
  assertError(await spawn({ name: 'contract', cwd: '~', cli: 'cursor' }), 400, 'INVALID_CLI');
  assertError(await spawn({ name: 'contract', cwd: ' ' }), 400, 'EMPTY_CWD');
  assertError(await spawn({ name: 'contract', cwd: '~', cli: 'codex', fullAccess: 'yes' }), 400, 'INVALID_FULL_ACCESS');
  assertError(await spawn({ name: 'contract', cwd: '~', cli: 'claude', prompt: 123 }), 400, 'INVALID_PROMPT');
  assertError(await spawn({ name: 'contract', cwd: '~', cli: 'claude', prompt: 'bad\0byte' }), 400, 'INVALID_PROMPT');
  assertError(await spawn({ name: 'contract', cwd: '~', cli: 'claude', prompt: 'x'.repeat(16_001) }), 400, 'INVALID_PROMPT');
  process.env.DODOMUX_DISABLE_FULL_ACCESS = '1';
  try {
    assertError(await spawn({ name: 'contract', cwd: '~', cli: 'codex', fullAccess: true }), 403, 'FULL_ACCESS_DISABLED');
  } finally {
    delete process.env.DODOMUX_DISABLE_FULL_ACCESS;
  }
  assert.doesNotMatch(await readFile(tmuxLog, 'utf8'), /new-session/);
});

test('spawn starts the agent in an existing directory under HOME and refuses a missing one', async () => {
  await withHome(async (home) => {
    await mkdir(path.join(home, 'projects', 'api'), { recursive: true });
    await writeFile(tmuxLog, '');
    const response = await spawn({
      name: 'claude-work',
      cwd: '~/projects/api',
      cli: 'claude',
      prompt: '-p fix login bug',
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.success, true);
    const data = response.body.data as { sessionId?: string; hasPrompt?: boolean };
    assert.equal(data.hasPrompt, true);
    assert.match(String(data.sessionId), /^[0-9a-f]{8}-4-1-9$/);
    const calls = await readFile(tmuxLog, 'utf8');
    // The CLI is started by its resolved path when installed, by name otherwise,
    // and `--` separates the initial prompt so leading dashes cannot inject flags.
    assert.match(calls, /new-session .* -s claude-work -c \S*\/projects\/api .*[\s/]claude -- -p fix login bug\n/);
    assert.match(calls, /set-option -t claude-work @dodomux_cli_kind claude/);

    // A missing directory is never created on the agent's behalf.
    assertError(await spawn({ name: 'missing', cwd: '~/projects/missing', cli: 'codex' }), 400, 'INVALID_CWD');
    await assert.rejects(stat(path.join(home, 'projects', 'missing')));
  });
});

test('spawn refuses directories outside HOME, symlink escapes and uncreatable paths', async () => {
  await withHome(async (home) => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'dodomux-spawn-outside-'));
    await symlink(outside, path.join(home, 'escape'));
    assertError(await spawn({ name: 'traversal', cwd: '../escape' }), 400, 'INVALID_CWD');
    assertError(await spawn({ name: 'symlink', cwd: '~/escape/nested' }), 400, 'INVALID_CWD');
    assertError(await spawn({ name: 'outside', cwd: path.join(outside, 'nested') }), 400, 'INVALID_CWD');

    const blocked = path.join(home, 'blocked');
    await mkdir(blocked);
    await chmod(blocked, 0o500);
    try {
      assertError(await spawn({ name: 'blocked', cwd: '~/blocked/nested' }), 400, 'INVALID_CWD');
    } finally {
      await chmod(blocked, 0o700);
    }
  });
});

test('a failed tmux new-session becomes a 409', async () => {
  await withHome(async () => {
    process.env.DODOMUX_TEST_SPAWN_FAIL = '1';
    try {
      assertError(await spawn({ name: 'spawn-conflict', cwd: '~', cli: 'codex' }), 409, 'EXTERNAL_CLI_SPAWN_FAILED');
    } finally {
      delete process.env.DODOMUX_TEST_SPAWN_FAIL;
    }
  });
});

test('directory suggestions stay under HOME', async () => {
  await withHome(async (home) => {
    await mkdir(path.join(home, 'projects', 'api'), { recursive: true });
    const response = await fetch(`${baseUrl}/fs/dir-suggestions?prefix=${encodeURIComponent('proj')}`);
    const body = await response.json() as {
      success: boolean;
      data: { home: string; suggestions: unknown[]; fullAccessEnabled: boolean };
    };
    assert.equal(response.status, 200);
    assert.equal(body.data.home, home);
    assert.equal(body.data.fullAccessEnabled, true);
    assert.ok(JSON.stringify(body.data.suggestions).includes('projects'));

    process.env.DODOMUX_DISABLE_FULL_ACCESS = '1';
    try {
      const disabledRes = await fetch(`${baseUrl}/fs/dir-suggestions?prefix=`);
      const disabledBody = await disabledRes.json() as { data: { fullAccessEnabled: boolean } };
      assert.equal(disabledBody.data.fullAccessEnabled, false);
    } finally {
      delete process.env.DODOMUX_DISABLE_FULL_ACCESS;
    }
    const escape = await fetch(`${baseUrl}/fs/dir-suggestions?prefix=${encodeURIComponent('/etc/')}`);
    const escaped = await escape.json() as { data?: { suggestions: unknown[] } };
    assert.ok(!JSON.stringify(escaped).includes('passwd'));
  });
});
