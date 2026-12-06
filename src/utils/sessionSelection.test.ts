import test from 'node:test';
import assert from 'node:assert/strict';

import type { DodoSession } from '../types/dodo';

import { keepSelectedTarget, selectionState, snapshotTarget } from './sessionSelection';

function session(overrides: Partial<DodoSession> = {}): DodoSession {
  return {
    id: 'a1b2c3d4-1-1-1',
    tmux: { socketPath: '/tmp/tmux-1000/default', sessionId: '$1', windowId: '@1', paneId: '%1', sessionName: 'work' },
    generation: { pid: 48210, startedAtMs: 1733350200000 },
    activeForegroundProcess: 'claude',
    lineageVerified: true,
    ...overrides,
  } as DodoSession;
}

test('the chosen target is snapshotted once and does not follow list refreshes', () => {
  const opened = session();
  const selected = keepSelectedTarget(null, opened);
  assert.deepEqual(selected, snapshotTarget(opened));
  assert.equal(selectionState(selected, opened), 'current');

  // The agent was restarted in the same pane: same session id, new process.
  const restarted = session({ generation: { pid: 51000, startedAtMs: 1733353800000 } });
  const kept = keepSelectedTarget(selected, restarted);
  assert.equal(kept, selected);
  assert.equal(selectionState(kept, restarted), 'replaced');

  // Only an explicit choice binds input to the new process.
  assert.equal(selectionState(snapshotTarget(restarted), restarted), 'current');
});

test('a pid reused with another start time is a different process', () => {
  const opened = session();
  const reused = session({ generation: { pid: 48210, startedAtMs: 1733350200001 } });
  assert.equal(selectionState(snapshotTarget(opened), reused), 'replaced');
});

test('opening another session takes a new snapshot; a vanished session keeps the old one', () => {
  const first = session();
  const second = session({ id: 'a1b2c3d4-2-2-2', tmux: { ...first.tmux, sessionId: '$2', windowId: '@2', paneId: '%2' } });
  const selected = snapshotTarget(first);
  assert.equal(selectionState(selected, second), 'none');
  assert.deepEqual(keepSelectedTarget(selected, second), snapshotTarget(second));

  // The session is missing from one refresh and comes back restarted.
  assert.equal(keepSelectedTarget(selected, null), selected);
  assert.equal(selectionState(selected, null), 'none');
  assert.equal(selectionState(selected, session({ generation: { pid: 7, startedAtMs: 9 } })), 'replaced');
});

test('an unverified lineage is never current', () => {
  const unverified = session({ lineageVerified: false });
  assert.equal(selectionState(snapshotTarget(unverified), unverified), 'replaced');
});
