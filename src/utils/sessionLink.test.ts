import test from 'node:test';
import assert from 'node:assert/strict';

import { sessionIdFromPath, sessionPath } from './sessionLink';

test('reads the session id of a session link', () => {
  assert.equal(sessionIdFromPath('/session/3fa1c2d0-5-3-12'), '3fa1c2d0-5-3-12');
  assert.equal(sessionIdFromPath('/session/3fa1c2d0-5-3-12/'), '3fa1c2d0-5-3-12');
  assert.equal(sessionIdFromPath('/session/3fa1c2d0-5-3-12?tab=terminal'), '3fa1c2d0-5-3-12');
});

test('round-trips any id through the address bar', () => {
  for (const id of ['3fa1c2d0-5-3-12', '%245_%403_%2512', 'a b/c']) {
    assert.equal(sessionIdFromPath(sessionPath(id)), id);
  }
});

test('ignores other paths and malformed links', () => {
  assert.equal(sessionIdFromPath('/'), null);
  assert.equal(sessionIdFromPath('/session/'), null);
  assert.equal(sessionIdFromPath('/session/a/b'), null);
  assert.equal(sessionIdFromPath('/settings'), null);
  assert.equal(sessionIdFromPath('/session/%E0%A4%A'), null);
});
