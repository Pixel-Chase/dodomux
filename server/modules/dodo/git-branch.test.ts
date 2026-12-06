import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { clearGitBranchCache, readGitBranch } from './git-branch.js';

test('readGitBranch resolves standard .git directories, nested subdirectories, detached HEADs, and worktrees', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dodomux-git-branch-'));
  t.after(async () => {
    clearGitBranchCache();
    await fs.rm(root, { recursive: true, force: true });
  });

  // Non-git directory returns empty string.
  const plainDir = path.join(root, 'plain');
  await fs.mkdir(plainDir, { recursive: true });
  assert.equal(await readGitBranch(plainDir, 1000), '');

  // Standard .git directory + nested subdirectory ascent.
  const repoDir = path.join(root, 'repo');
  const nestedDir = path.join(repoDir, 'packages', 'web');
  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
  await fs.mkdir(nestedDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/pwa-mobile-ux\n', 'utf8');
  assert.equal(await readGitBranch(nestedDir, 1000), 'feat/pwa-mobile-ux');

  // Cached within TTL, refreshed once expired.
  await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n', 'utf8');
  assert.equal(await readGitBranch(nestedDir, 1001), 'feat/pwa-mobile-ux');
  clearGitBranchCache();
  assert.equal(await readGitBranch(nestedDir, 20_000), '@a1b2c3d');

  // Git worktree `.git` pointer file (relative gitdir).
  const wtMetaDir = path.join(repoDir, '.git', 'worktrees', 'mobile');
  const wtWorkingDir = path.join(root, 'worktree-mobile');
  await fs.mkdir(wtMetaDir, { recursive: true });
  await fs.mkdir(wtWorkingDir, { recursive: true });
  await fs.writeFile(path.join(wtMetaDir, 'HEAD'), 'ref: refs/heads/fix/sticky-ctrl\n', 'utf8');
  const relGitDir = path.relative(wtWorkingDir, wtMetaDir);
  await fs.writeFile(path.join(wtWorkingDir, '.git'), `gitdir: ${relGitDir}\n`, 'utf8');
  assert.equal(await readGitBranch(wtWorkingDir, 30_000), 'fix/sticky-ctrl');
});
