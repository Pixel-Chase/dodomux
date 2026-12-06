import assert from 'node:assert/strict';
import test from 'node:test';

import { parseReviewSummary } from './reviewSummary';

test('reads the answers of a Claude question form review', () => {
  assert.deepEqual(
    parseReviewSummary('● Which language?\n→ Rust\n● Which checks should run?\n→ Lint, Build'),
    {
      warning: null,
      items: [
        { question: 'Which language?', answer: 'Rust' },
        { question: 'Which checks should run?', answer: 'Lint, Build' },
      ],
    },
  );
});

test('keeps the unanswered warning shown above the answers', () => {
  assert.deepEqual(
    parseReviewSummary('⚠ Some questions are unanswered\n● Which checks should run?\n→ Lint'),
    { warning: 'Some questions are unanswered', items: [{ question: 'Which checks should run?', answer: 'Lint' }] },
  );
});

test('refuses a body of another shape so it is shown as plain text', () => {
  assert.equal(parseReviewSummary(null), null);
  assert.equal(parseReviewSummary(''), null);
  assert.equal(parseReviewSummary('● Which language?'), null);
  assert.equal(parseReviewSummary('→ Rust'), null);
  assert.equal(parseReviewSummary('● A?\n● B?\n→ x'), null);
  assert.equal(parseReviewSummary('● A?\n→ x\nsomething else'), null);
  assert.equal(parseReviewSummary('⚠ Some questions are unanswered'), null);
});
