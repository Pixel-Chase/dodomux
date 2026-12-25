import assert from 'node:assert/strict';
import test from 'node:test';

import { enrichClaudePrompt, readOnlyPrompt } from './claude-prompt.js';
import type { DodoPendingPrompt } from './dodo-takeover.js';

test('only enrich the exact question in order, preserving the screen action and custom choice', () => {
  const prompt: DodoPendingPrompt = { id: 'id', kind: 'question', title: '', question: 'Select database?',
    options: [{ label: 'SQLite' }, { label: 'Postgres' }], multiSelect: false, body: null,
    customOptionNumber: 3, checkedChoiceNumbers: [] };
  const q = { question: 'Project A. Select database?', options: [
    { label: 'SQLite', description: 'Local', preview: 'example' }, { label: 'Postgres' },
  ] };
  const input = { tool: 'AskUserQuestion', questions: [q] };
  const result = enrichClaudePrompt(prompt, input);
  assert.equal(result.options[0].preview, 'example');
  assert.equal(result.question, q.question);
  assert.equal(result.customOptionNumber, 3);
  assert.equal(result.id, prompt.id);
  assert.equal(enrichClaudePrompt(prompt, { ...input, questions: [q, q] }), prompt);
  assert.equal(enrichClaudePrompt({ ...prompt, options: [...prompt.options].reverse() }, input).question, prompt.question);
  assert.match(readOnlyPrompt(input)!, /Local/);
});

test('plan and approval hints need screen corroboration; missing plan text never reads a file', () => {
  const prompt: DodoPendingPrompt = { id: 'menu', kind: 'plan', title: 'Ready to code?', question: 'Proceed?',
    options: [], body: 'Add a sample line to the test file.', checkedChoiceNumbers: [], customOptionNumber: null, multiSelect: false };
  const plan = '# Proposed work\n\nAdd a sample line to the test file.';
  assert.equal(enrichClaudePrompt(prompt, { tool: 'ExitPlanMode', plan }).body, plan);
  assert.equal(enrichClaudePrompt(prompt, { tool: 'ExitPlanMode', plan: 'something else' }), prompt);
  const approval = { ...prompt, kind: 'approval' as const, body: 'Bash command\necho 1' };
  assert.equal(enrichClaudePrompt(approval, { tool: 'Bash', command: 'echo 1' }).toolDetail, 'echo 1');
  assert.equal(enrichClaudePrompt(approval, { tool: 'Bash', command: 'echo 2' }), approval);
  assert.equal(readOnlyPrompt({ tool: 'ExitPlanMode' }), undefined);
});
