import assert from 'node:assert/strict';
import test from 'node:test';

import { taskMessage, taskPrompt, taskResponse } from './presentation.js';
import { skillText } from './skills.js';

test('questions retain their allowed choices and incomplete permission requests stay with the original client', () => {
  const q = taskPrompt('q', 'item/tool/requestUserInput', {
    questions: [
      { id: 'pick', question: 'Which?', options: [{ label: 'one', description: 'first' }] },
      { id: 'more', question: 'Why?', options: null },
    ],
  });
  assert.equal(taskResponse(q, { pick: 'other', more: 'yes' }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(taskResponse(q, { pick: 'one', more: 'because' }))), {
    answers: { pick: { answers: ['one'] }, more: { answers: ['because'] } },
  });
  assert.equal(taskResponse(taskPrompt('x', 'item/permissions/requestApproval', {}), 'accept'), null);
});

test('permission grants use only the request held by the server and expire with the turn', () => {
  const original = { network: { enabled: true }, fileSystem: null };
  const prompt = taskPrompt('p', 'item/permissions/requestApproval', { permissions: original });
  assert.deepEqual(taskResponse(prompt, 'accept'), { permissions: { network: { enabled: true } }, scope: 'turn' });
  assert.deepEqual(taskResponse(prompt, 'decline'), { permissions: {}, scope: 'turn' });
  assert.equal(taskResponse(prompt, { permissions: original, scope: 'session' }), null);
});

test('Codex tool results distinguish running, declined, nonzero exits and image output', () => {
  const command = { id: 'c', type: 'commandExecution' };
  assert.equal(taskMessage('turn', { ...command, status: 'inProgress' })?.toolResult, undefined);
  assert.equal(taskMessage('turn', { ...command, status: 'declined' })?.toolResult?.isError, true);
  assert.equal(taskMessage('turn', { ...command, status: 'completed', exitCode: 1 })?.toolResult?.isError, true);
  const image = taskMessage('turn', {
    id: 'm', type: 'mcpToolCall', status: 'completed', result: { content: [{ type: 'image' }] },
  });
  assert.equal(image?.imageCount, 1);
  assert.equal(image?.toolResult?.isError, false);
});

test('skill references keep the draft text, disambiguate steering and hide source links in phone history', () => {
  const skill = { name: 'plug:review', path: '/private/space and (parens)/SKILL.md' };
  const link = '[$plug:review](/private/space%20and%20%28parens%29/SKILL.md)';
  assert.equal(skillText('  plain text  ', [], false), '  plain text  ');
  assert.equal(skillText('', [skill], false), '$plug:review');
  assert.equal(skillText('Use $plug:review.', [skill], false), 'Use $plug:review.');
  const text = skillText('Use $plug:review.', [skill], true);
  assert.equal(text, 'Use ' + link + '.');
  assert.equal(taskMessage('turn', {
    type: 'userMessage', id: 'msg', content: [{ type: 'text', text }, { type: 'skill', ...skill }],
  })?.content, 'Use $plug:review.');
});
