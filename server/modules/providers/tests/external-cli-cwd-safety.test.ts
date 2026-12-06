import assert from 'node:assert/strict';
import test from 'node:test';
import { lstat, mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ensureHomeCwd } from '@/modules/providers/services/external-cli-sessions/inference-and-spawn.js';

async function fixture(prefix: string): Promise<{ root: string; home: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  await mkdir(home);
  return { root, home: await realpath(home) };
}

function recordingIo() {
  const mkdirCalls: string[] = [];
  return {
    realpath: (pathname: string) => realpath(pathname),
    lstat: (pathname: string) => lstat(pathname),
    stat: (pathname: string) => stat(pathname),
    mkdir: async (pathname: string) => {
      mkdirCalls.push(pathname);
    },
    mkdirCalls,
  };
}

const unixTest = process.platform === 'win32' ? test.skip : test;

unixTest('ensureHomeCwd accepts an existing directory below HOME without creating anything', async () => {
  const { root, home } = await fixture('dodomux-cwd-existing-');
  try {
    const target = path.join(home, 'work', 'repo');
    await mkdir(target, { recursive: true });
    const io = recordingIo();
    assert.equal(await ensureHomeCwd(target, home, io), target);
    assert.deepEqual(io.mkdirCalls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

unixTest('ensureHomeCwd fails closed for a missing directory instead of creating it', async () => {
  const { root, home } = await fixture('dodomux-cwd-missing-');
  try {
    const io = recordingIo();
    assert.equal(await ensureHomeCwd(path.join(home, 'first', 'second'), home, io), null);
    assert.deepEqual(io.mkdirCalls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

unixTest('ensureHomeCwd rejects a path that reaches its directory through a symlink', async () => {
  const { root, home } = await fixture('dodomux-cwd-symlink-');
  try {
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(home, 'link'));
    assert.equal(await ensureHomeCwd(path.join(home, 'link'), home, recordingIo()), null);

    const inside = path.join(home, 'real');
    await mkdir(inside);
    await symlink(inside, path.join(home, 'alias'));
    assert.equal(await ensureHomeCwd(path.join(home, 'alias'), home, recordingIo()), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

unixTest('ensureHomeCwd rejects lexical HOME escapes, relative paths and NUL bytes', async () => {
  const { root, home } = await fixture('dodomux-cwd-escape-');
  try {
    assert.equal(await ensureHomeCwd(path.join(home, '..'), home, recordingIo()), null);
    assert.equal(await ensureHomeCwd('relative/dir', home, recordingIo()), null);
    assert.equal(await ensureHomeCwd(`${home}/a\0b`, home, recordingIo()), null);
    assert.equal(await ensureHomeCwd(root, home, recordingIo()), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

unixTest('ensureHomeCwd rejects a regular file', async () => {
  const { root, home } = await fixture('dodomux-cwd-file-');
  try {
    const file = path.join(home, 'notes.txt');
    await (await import('node:fs/promises')).writeFile(file, 'x');
    assert.equal(await ensureHomeCwd(file, home, recordingIo()), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
