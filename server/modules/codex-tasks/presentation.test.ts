import assert from 'node:assert/strict';
import test from 'node:test';

import { taskPrompt, taskResponse } from './presentation.js';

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
