import assert from 'node:assert/strict';
import test from 'node:test';

import type { PendingPrompt, TranscriptAskQuestion, TranscriptTurn } from '../types/dodo';

import { promptOptionDetails } from './promptOptionDetails';

const screenPrompt: PendingPrompt = {
  id: 'p1',
  kind: 'question',
  title: 'Question',
  question: 'Which history view should we build?',
  body: null,
  // The screen wraps "Read-only view" / "(Recommended)"; the parser joins them with a space.
  options: [{ label: 'Read-only view (Recommended)' }, { label: 'tmux copy-mode' }],
  multiSelect: false,
  checkedChoiceNumbers: [],
  customOptionNumber: null,
  cancellable: true,
};

const asked: TranscriptAskQuestion = {
  question: 'Which history view should we build?',
  header: 'Scroll',
  multiSelect: false,
  options: [
    { label: 'Read-only view (Recommended)', description: 'Native scroll', preview: '┌ live ┐\n│ ... │' },
    { label: 'tmux copy-mode', description: 'Scrolls the real pane', preview: 'tmux copy-mode -e', previewTruncated: true },
  ],
};

function askTurn(id: string, questions: TranscriptAskQuestion[], answered = false): TranscriptTurn {
  return {
    id,
    kind: 'tool',
    role: 'tool',
    content: '',
    timestamp: '2026-12-06T00:00:00.000Z',
    toolName: 'AskUserQuestion',
    askQuestions: questions,
    toolResult: answered ? { content: 'answered', isError: false, truncated: false } : null,
  };
}

const text: TranscriptTurn = {
  id: 't1', kind: 'text', role: 'assistant', content: 'Let me ask.', timestamp: '2026-12-06T00:00:00.000Z',
};

test('the pending AskUserQuestion call supplies descriptions and previews for the options on screen', () => {
  assert.deepEqual(promptOptionDetails(screenPrompt, [text, askTurn('a1', [asked])]), [
    { description: 'Native scroll', preview: '┌ live ┐\n│ ... │' },
    { description: 'Scrolls the real pane', preview: 'tmux copy-mode -e', previewTruncated: true },
  ]);
});

test('the matching question of a form is found, and a screen showing only the last line of a long question still matches', () => {
  const other: TranscriptAskQuestion = { question: '要不要加通知？', multiSelect: false, options: [{ label: '要' }, { label: '不要' }] };
  const long: TranscriptAskQuestion = { ...asked, question: 'Given the iOS limits we found today, which history view should we build?' };
  const details = promptOptionDetails(
    { ...screenPrompt, question: 'which history view should we build?' },
    [askTurn('a1', [other, long])],
  );
  assert.equal(details?.[1]?.preview, 'tmux copy-mode -e');
});

test('no details are shown unless the newest, unanswered call matches the screen exactly', () => {
  // Answered already: the screen must be showing something else.
  assert.equal(promptOptionDetails(screenPrompt, [askTurn('a1', [asked], true)]), null);
  // An older call matches, but the newest one is a different question.
  const newer: TranscriptAskQuestion = { ...asked, question: 'Something else?' };
  assert.equal(promptOptionDetails(screenPrompt, [askTurn('a1', [asked]), askTurn('a2', [newer])]), null);
  // Labels differ, are reordered, or one is missing.
  assert.equal(promptOptionDetails({ ...screenPrompt, options: [{ label: 'Read-only view' }, { label: 'tmux copy-mode' }] }, [askTurn('a1', [asked])]), null);
  assert.equal(promptOptionDetails({ ...screenPrompt, options: [...screenPrompt.options].reverse() }, [askTurn('a1', [asked])]), null);
  assert.equal(promptOptionDetails({ ...screenPrompt, options: screenPrompt.options.slice(0, 1) }, [askTurn('a1', [asked])]), null);
  // A multi-select on screen is not this single-select call.
  assert.equal(promptOptionDetails({ ...screenPrompt, multiSelect: true }, [askTurn('a1', [asked])]), null);
  // Approvals and plans never take question details; nor does a transcript without the call.
  assert.equal(promptOptionDetails({ ...screenPrompt, kind: 'approval' }, [askTurn('a1', [asked])]), null);
  assert.equal(promptOptionDetails(screenPrompt, [text]), null);
});
