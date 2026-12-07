import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { listWorkspaceFiles } from './workspace-files.js';

test('workspace listing returns direct children, sorted directories first, and paginates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dodo-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', '示例 file.ts'), '123');
  await Promise.all(Array.from({ length: 80 }, (_, index) => writeFile(join(root, 'file' + index), '')));
  await symlink(tmpdir(), join(root, 'outside'));
  const first = await listWorkspaceFiles(root, root, '');
  assert.deepEqual(first.entries[0], { name: 'src', kind: 'directory' });
  assert.equal(first.entries.length, 80);
  assert.equal(first.hasMore, true);
  const last = await listWorkspaceFiles(root, root, '', 1);
  assert.equal(last.entries.length, 1);
  assert.equal(last.hasMore, false);
  assert.ok(![...first.entries, ...last.entries].some(item => item.name === 'outside'));
  assert.deepEqual(await listWorkspaceFiles(root, root, 'src'), {
    entries: [{ name: '示例 file.ts', kind: 'file', size: 3 }], hasMore: false,
  });
  for (const invalid of ['outside', 'missing', '../', '/src', 'src/..', 'file0']) {
    await assert.rejects(listWorkspaceFiles(root, root, invalid), error => error instanceof Error && !error.message.includes(root));
  }
  await assert.rejects(listWorkspaceFiles(root, tmpdir(), ''), { code: 'WORKSPACE_UNAVAILABLE' });
});
