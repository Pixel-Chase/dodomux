import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveRunningStage } from './runningStage';

test('deriveRunningStage inspects only turns after the latest user message', () => {
  assert.deepEqual(deriveRunningStage(undefined), { kind: 'running' });
  assert.deepEqual(deriveRunningStage([]), { kind: 'running' });

  // Previous turn had tools and assistant text, then user just sent a new prompt.
  assert.deepEqual(
    deriveRunningStage([
      { role: 'user', kind: 'text' },
      { role: 'tool', kind: 'tool', toolName: 'Bash' },
      { role: 'assistant', kind: 'text' },
      { role: 'user', kind: 'text' },
    ]),
    { kind: 'running' },
  );
});

test('deriveRunningStage distinguishes thinking, active tool execution, and streaming replies', () => {
  assert.deepEqual(
    deriveRunningStage([
      { role: 'user', kind: 'text' },
      { role: 'assistant', kind: 'thinking' },
    ]),
    { kind: 'thinking' },
  );

  assert.deepEqual(
    deriveRunningStage([
      { role: 'user', kind: 'text' },
      { role: 'assistant', kind: 'thinking' },
      { role: 'tool', kind: 'tool', toolName: 'Read' },
    ]),
    { kind: 'tool', toolName: 'Read' },
  );

  // Once the tool has a result, the agent is reasoning about the output until text starts.
  assert.deepEqual(
    deriveRunningStage([
      { role: 'user', kind: 'text' },
      { role: 'tool', kind: 'tool', toolName: 'Read', toolResult: { content: 'ok', isError: false } },
    ]),
    { kind: 'thinking' },
  );

  assert.deepEqual(
    deriveRunningStage([
      { role: 'user', kind: 'text' },
      { role: 'tool', kind: 'tool', toolName: 'Read', toolResult: { content: 'ok', isError: false } },
      { role: 'assistant', kind: 'text' },
    ]),
    { kind: 'responding' },
  );
});
