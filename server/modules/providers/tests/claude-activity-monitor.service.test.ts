import assert from 'node:assert/strict';
import test from 'node:test';

import { watchClaudeActivity } from '../services/claude-activity-monitor.service.js';
import { createDiscoveryCollector } from '../services/discovery-collector.service.js';

test('receipt transitions trigger once, without a control client or screen capture', async t => {
  const tmux = { socketPath: '/test', sessionId: '$1', windowId: '@1', paneId: '%1' };
  let session = 'activity-demo';
  let pid = 42;
  let status: 'waiting' | 'busy' | 'idle' | null = 'waiting';
  const collector = createDiscoveryCollector({
    scanExternal: async () => ({ ok: true, sessions: [{
      tmux, agentPid: pid, startedAtMs: 120, kind: 'claude', tmuxName: 'demo', providerSessionId: session, binding: 'observed',
    }] }),
    readStatus: async () => status && ({
      status, waitingFor: null, identity: { pid, session, ticks: '1', pane: '%1', socket: '/test', stamp: 1 },
    }),
  });
  t.after(() => collector.dispose());
  const seen: string[] = [];
  const stop = watchClaudeActivity(collector, (_, key) => seen.push(key));
  await collector.tick();
  assert.equal(collector.currentSnapshot().rows[0].activity, 'asking_user');
  assert.equal(seen.length, 0);
  status = 'busy';
  await collector.tick();
  status = 'waiting';
  await collector.tick();
  await collector.tick();
  assert.equal(seen.length, 1);
  status = 'busy';
  await collector.tick();
  pid++;
  status = 'waiting';
  await collector.tick();
  status = 'busy';
  await collector.tick();
  session = 'another-binding';
  status = 'waiting';
  await collector.tick();
  assert.equal(seen.length, 1);
  status = null;
  await collector.tick();
  assert.equal(collector.currentSnapshot().rows[0].runtime, undefined);
  stop();
});
