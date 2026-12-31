import assert from 'node:assert/strict';
import test from 'node:test';

import { answerText, isAnsweredOption } from './askAnswer';

const ask = (answer: string | undefined, multiSelect = false) => ({
  question: 'Q', multiSelect, answer, options: [{ label: 'Red' }, { label: 'Dark Red' }, { label: 'Blue, navy' }],
});
const marked = (question: ReturnType<typeof ask>) =>
  question.options.filter((option) => isAnsweredOption(question, option.label)).map((option) => option.label);

test('marks the chosen option and prints nothing twice', () => {
  assert.deepEqual(marked(ask('Red')), ['Red']);
  assert.equal(answerText(ask('Red')), null);
});

test('several choices are matched as whole labels', () => {
  const question = ask('Dark Red, Blue, navy', true);
  assert.deepEqual(marked(question), ['Dark Red', 'Blue, navy']);
  assert.equal(answerText(question), 'Dark Red, Blue, navy');
});

test('own text is printed, and an unanswered question marks nothing', () => {
  assert.deepEqual(marked(ask('Red or so')), []);
  assert.equal(answerText(ask('Red or so')), 'Red or so');
  assert.deepEqual(marked(ask(undefined, true)), []);
  assert.equal(answerText(ask(undefined)), null);
});
