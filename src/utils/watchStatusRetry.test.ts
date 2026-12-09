import assert from 'node:assert/strict';
import test from 'node:test';

import { nextWatchStatusRetryDelay, watchStatusIncomplete } from './watchStatusRetry';

const claude = { id: 'claude-1', provider: 'claude' };
const codex = { id: 'codex-1', provider: 'codex' };

test('a Claude session without a bell makes the status incomplete', () => {
  assert.equal(watchStatusIncomplete([claude], { 'claude-1': { eligible: true } }), false);
  assert.equal(watchStatusIncomplete([claude], { 'claude-1': { eligible: false } }), true);
  // The answer predates the session: it has no entry at all.
  assert.equal(watchStatusIncomplete([claude], {}), true);
});

test('Codex panes never have a bell and never ask again', () => {
  assert.equal(watchStatusIncomplete([codex], { 'codex-1': { eligible: false } }), false);
  assert.equal(watchStatusIncomplete([codex, claude], { 'codex-1': { eligible: false }, 'claude-1': { eligible: true } }), false);
});

test('a failed request is incomplete only when there are sessions to show', () => {
  assert.equal(watchStatusIncomplete([codex], null), true);
  assert.equal(watchStatusIncomplete([], null), false);
});

test('retries back off and then stop', () => {
  assert.deepEqual([0, 1, 2, 3].map(nextWatchStatusRetryDelay), [2_000, 6_000, 15_000, null]);
});
