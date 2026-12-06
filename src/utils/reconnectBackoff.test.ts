import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeReconnectDelayMs,
  isGenerationLineageSafe,
} from './reconnectBackoff';

test('computeReconnectDelayMs starts sub-second and caps at 12s', () => {
  assert.equal(computeReconnectDelayMs(0), 400);
  assert.equal(computeReconnectDelayMs(1), 800);
  assert.equal(computeReconnectDelayMs(2), 1600);
  assert.equal(computeReconnectDelayMs(10), 12_000);
});

test('isGenerationLineageSafe fails closed when AI agent exits to zsh/bash or changes PID', () => {
  const tmux = {
    socketPath: '/tmp/tmux-1000/default',
    sessionId: '$1',
    windowId: '@1',
    paneId: '%1',
  };
  const gen = { pid: 48210, startedAtMs: 1733350200000 };

  assert.equal(
    isGenerationLineageSafe({
      expectedTmux: tmux,
      actualTmux: tmux,
      expectedGeneration: gen,
      actualGeneration: gen,
      activeForegroundProcess: 'claude',
      lineageVerified: true,
    }),
    true,
  );

  // Exited to bare zsh shell -> MUST fail closed
  assert.equal(
    isGenerationLineageSafe({
      expectedTmux: tmux,
      actualTmux: tmux,
      expectedGeneration: gen,
      actualGeneration: gen,
      activeForegroundProcess: 'zsh',
      lineageVerified: true,
    }),
    false,
  );

  // Different process generation PID -> MUST fail closed
  assert.equal(
    isGenerationLineageSafe({
      expectedTmux: tmux,
      actualTmux: tmux,
      expectedGeneration: gen,
      actualGeneration: { pid: 59001, startedAtMs: 1733350999000 },
      activeForegroundProcess: 'claude',
      lineageVerified: true,
    }),
    false,
  );
});
