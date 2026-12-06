import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { generateDisplayName } from '@/modules/projects/services/display-name.service.js';

test('generateDisplayName prefers package.json and caches the read', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dodomux-display-name-'));
  try {
    await writeFile(path.join(tempRoot, 'package.json'), JSON.stringify({ name: 'first-name' }), 'utf8');
    assert.equal(await generateDisplayName(path.basename(tempRoot), tempRoot), 'first-name');

    // A change inside the TTL window serves the cached name instead of
    // re-reading the file on every index pass.
    await writeFile(path.join(tempRoot, 'package.json'), JSON.stringify({ name: 'second-name' }), 'utf8');
    assert.equal(await generateDisplayName(path.basename(tempRoot), tempRoot), 'first-name');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('generateDisplayName falls back to the last folder name', async () => {
  assert.equal(await generateDisplayName('-nonexistent-dodomux-x-api', '/nonexistent-dodomux-x/api'), 'api');
});
