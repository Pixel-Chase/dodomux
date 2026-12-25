import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeHooks } from '@/modules/status/index.js';

import type { ClaudePrompt } from '../../shared/claude-prompt.js';

import { claudePrompt, hookDecision, readOnlyPrompt } from './claude-prompt.js';

const questions = [
  { question: 'Database?', multiSelect: false, options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
  { question: 'Checks?', multiSelect: true, options: [{ label: 'Lint' }, { label: 'Build' }] },
];
const form: ClaudePrompt = { kind: 'question', questions, id: 'hook.test' };

test('a complete form maps choices to original labels and supports free text', () => {
  assert.deepEqual(hookDecision(form, { behavior: 'allow', answers: [[0], [0, 1]] }),
    { behavior: 'allow', answers: { 'Database?': 'SQLite', 'Checks?': 'Lint, Build' } });
  assert.deepEqual(hookDecision(form, { behavior: 'allow', answers: ['Other', [1]] }),
    { behavior: 'allow', answers: { 'Database?': 'Other', 'Checks?': 'Build' } });
  for (const answers of [undefined, [[1]], [[0, 1], [0]], [[2], [0]], [[-1], [1]], [[1], [1, 1]],
    [[1], []], [' ', [1]], { 'Database?': 'anything' }]) {
    assert.equal(hookDecision(form, { behavior: 'allow', answers }), null);
  }
});

test('plan feedback denies the current request and can never add persistent permissions', () => {
  const plan = { id: 'hook.test', kind: 'plan', title: 'ExitPlanMode', toolDetail: 'draft' } as const;
  assert.deepEqual(hookDecision(plan, { behavior: 'deny', message: 'Revise this' }), { behavior: 'deny', message: 'Revise this' });
  assert.equal(hookDecision(plan, { behavior: 'allow', message: 'Revise this' }), null);
  assert.deepEqual(hookDecision(plan, { behavior: 'allow', updatedPermissions: ['anything'] }), { behavior: 'allow' });
  assert.equal(hookDecision(plan, { choices: [1] }), null);
});

test('an observation without a live request is read-only, including after service restart', t => {
  const identity = { pid: 1, ticks: '2', socket: 'test', session: 'dfa45b17-1dd1-47cc-8b06-73e817ec1e44', pane: '%2', stamp: 4 };
  const live = { status: 'waiting', waitingFor: 'input needed', identity } as const;
  const store = claudeHooks.store;
  t.after(() => store.clear());
  store.receive({ ...identity, status: 'waiting', event: 'PermissionRequest', tool: 'AskUserQuestion', questions });
  assert.match(readOnlyPrompt(store.read(identity)!)!, /SQLite/);
  assert.equal(claudePrompt(live), null);
  store.clear();
  assert.equal(claudePrompt(live), null);
});
