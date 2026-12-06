import assert from 'node:assert/strict';
import test from 'node:test';

import { isValidSpawnName } from '@/modules/providers/services/tmux-session-name.js';

test('isValidSpawnName accepts simple session tokens', () => {
  for (const ok of ['patina', 'magi-stock', 'feat_x', 'ab_c-1', 'company-api']) {
    assert.equal(isValidSpawnName(ok), true, ok);
  }
});

test('isValidSpawnName rejects unsafe names and the reserved "company"', () => {
  // tmux rewrites '.' and ':' to '_' when creating a session, so such a name
  // would never match the session that actually exists.
  for (const bad of ['company', 'Company', 'COMPANY', '', ' x', 'a b', 'a;b', 'a/b', '$(x)', '-lead', 'my.proj', 'a:b', 42, null, undefined]) {
    assert.equal(isValidSpawnName(bad as unknown), false, String(bad));
  }
});
