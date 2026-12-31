import assert from 'node:assert/strict';
import test from 'node:test';

import type { TranscriptTurn } from '../types/dodo';

import { groupTranscriptTurns } from './groupTranscriptTurns';

function makeToolTurn(
  id: string,
  overrides: Partial<TranscriptTurn> = {},
): TranscriptTurn {
  return {
    id,
    kind: 'tool',
    role: 'tool',
    content: '',
    timestamp: '2026-12-06T00:00:00.000Z',
    toolName: 'Read',
    toolResult: { content: 'ok', isError: false, truncated: false },
    ...overrides,
  };
}

test('a question the user answered is never folded into a tool group', () => {
  const entries = groupTranscriptTurns([
    makeToolTurn('a'),
    makeToolTurn('b'),
    makeToolTurn('ask', { toolName: 'AskUserQuestion', askQuestions: [{ question: 'Q', multiSelect: false, options: [{ label: 'A' }] }] }),
    makeToolTurn('c'),
    makeToolTurn('d'),
  ]);
  assert.deepEqual(entries.map((entry) => entry.type === 'turn' ? entry.turn.id : entry.turns.length), [2, 'ask', 2]);
});

test('groupTranscriptTurns collapses 2+ consecutive succeeded image-free tool turns and keeps errors/running/images expanded', () => {
  const turns: TranscriptTurn[] = [
    { id: 'u1', kind: 'text', role: 'user', content: 'hi', timestamp: '2026-12-06T00:00:00Z' },
    makeToolTurn('t1', { toolName: 'Read' }),
    makeToolTurn('t2', { toolName: 'Grep' }),
    makeToolTurn('t3', { toolName: 'Glob' }),
    // Error tool breaks the group and stays standalone.
    makeToolTurn('t4', {
      toolName: 'Bash',
      toolResult: { content: 'exit 1', isError: true, truncated: false },
    }),
    // Single succeeded tool is not wrapped in a group.
    makeToolTurn('t5', { toolName: 'Read' }),
    // Running tool (no result yet) stays standalone.
    makeToolTurn('t6', { toolName: 'Bash', toolResult: null }),
    makeToolTurn('t7', { toolName: 'Edit' }),
    // Tool with image output stays standalone so preview is never hidden.
    makeToolTurn('t8', {
      toolName: 'view_image',
      toolImages: [{ index: 0, mediaType: 'image/png', bytes: 1024 }],
    }),
    makeToolTurn('t9', { imageCount: 1 }),
    makeToolTurn('t10'),
  ];

  const grouped = groupTranscriptTurns(turns);
  assert.deepEqual(
    grouped.map((entry) =>
      entry.type === 'tool-group'
        ? `group:${entry.turns.map((t) => t.id).join(',')}`
        : `turn:${entry.turn.id}`,
    ),
    ['turn:u1', 'group:t1,t2,t3', 'turn:t4', 'turn:t5', 'turn:t6', 'turn:t7', 'turn:t8', 'turn:t9', 'turn:t10'],
  );
});
