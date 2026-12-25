import assert from 'node:assert/strict';
import test from 'node:test';

import { matchClaudeStatus, waitId } from '../services/claude-runtime-status.js';

test('receipt status requires exact interactive process, pane, session and generation', () => {
  const sessionId = '6cf75b99-e950-4ca0-b6f1-fc4bcd5269fd';
  const receipt = { sessionId, kind: 'interactive', cwd: '/tmp', pid: 15, tmux: 'original:@2.%4', procStart: '111',
    status: 'waiting', statusUpdatedAt: 321, waitingFor: 'input needed' };
  const target = { kind: 'claude', providerSessionId: sessionId, binding: 'observed',
    process: { pid: 15, startedAtMs: 200 }, tmux: { socketPath: '/tmp/test', sessionId: '$1', windowId: '@2', paneId: '%4' } } as const;
  const live = matchClaudeStatus(target, receipt, 111, 200)!;
  assert.equal(live.status, 'waiting');
  for (const mismatch of [{ pid: 14 }, { procStart: '222' }, { status: 'other' }, { tmux: 'x:@1.%4' },
    { sessionId: '0' + sessionId.slice(1) }, { kind: 'bg' }, { parkedJobId: 'abcdef' }]) {
    assert.equal(matchClaudeStatus(target, { ...receipt, ...mismatch }, 111, 200), null);
  }
  assert.equal(matchClaudeStatus({ ...target, binding: null }, receipt, 111, 200), null);
  assert.equal(matchClaudeStatus(target, receipt, 111, 201), null);
  assert.notEqual(waitId(live.identity, 'same'), waitId({ ...live.identity, stamp: 322 }, 'same'));
});
