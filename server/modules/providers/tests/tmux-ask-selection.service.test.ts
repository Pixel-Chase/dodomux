import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLAUDE_ASK_HINT_RE,
  parseClaudeAskCustomInputScreen,
  parseClaudeAskSelectionScreen,
} from '@/modules/providers/services/tmux-ask-selection.service.js';

const question = {
  question: '테스트 선택',
  options: [{ label: '승인' }, { label: '계속' }, { label: '거부' }],
};

test('Claude selector parser maps transcript options without exposing Chat about this', () => {
  const claude = `
 ☐ Test

테스트 선택

❯ 1. 승인
     Approve once.
  2. 계속
     Continue safely.
  3. 거부
     Reject the request.
  4. Type something.
────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
  assert.deepEqual(parseClaudeAskSelectionScreen(claude, question, 2), {
    action: 'option',
    delta: 2,
    label: '거부',
  });
  assert.deepEqual(parseClaudeAskSelectionScreen(claude, question, 3), {
    action: 'other',
    delta: 3,
    label: 'Direct input',
  });
  assert.equal(parseClaudeAskSelectionScreen(claude, question, -1)?.action, 'cancel');
  assert.equal(
    parseClaudeAskSelectionScreen(claude.replace('테스트 선택', '다른 질문'), question, 0),
    null,
  );
});

test('the custom answer parser fails closed unless the Claude input is active', () => {
  assert.equal(parseClaudeAskCustomInputScreen(`
테스트 선택
  1. 승인
  2. 계속
  3. 거부
❯ 4. Type something.
  5. Chat about this
Enter to select · ↑/↓ to navigate · ctrl+g to edit in VS Code · Esc to cancel
`, question), true);
  assert.equal(parseClaudeAskCustomInputScreen(`
테스트 선택
❯ 1. 승인
  2. 계속
  3. 거부
  4. Type something.
  5. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel
`, question), false);
});

test('Claude Code 2.1.337 "Type something." input is recognized in one- and several-question forms', () => {
  const deploy = { question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Production' }] };
  const screen = (tabs: string, navigate: string, focused: boolean) => `
────────────────────────────────────────
${tabs}

Deploy target?

  1. Staging
     Pre-production environment for verification
  2. Production
     Live environment serving real users
${focused ? '❯' : ' '} 3. Type something.
────────────────────────────────────────
  4. Chat about this

Enter to select · ${navigate} to navigate · ${focused ? 'ctrl+g to edit in Vim · ' : ''}Esc to cancel
`;
  assert.equal(parseClaudeAskCustomInputScreen(screen(' ☐ Deploy', '↑/↓', true), deploy), true);
  assert.equal(
    parseClaudeAskCustomInputScreen(screen('←  ☒ Lang  ☐ Deploy  ✔ Submit  →', 'Tab/Arrow keys', true), deploy),
    true,
  );
  assert.equal(parseClaudeAskCustomInputScreen(screen(' ☐ Deploy', '↑/↓', false), deploy), false);
});

test('the question hint is recognized in its Claude Code 2.1.337 and 2.1.340 forms only', () => {
  for (const hint of [
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
    'Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to cancel',
    '↑/↓ to navigate · Enter to select · Esc to cancel',
    '↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel',
    '↑/↓ to navigate · ←/→ to switch · Space to toggle · Esc to cancel',
    '↑/↓ to navigate · Enter to confirm · Esc to cancel',
    '↑/↓ to navigate · Enter to submit · ctrl+g to edit in Vim · Esc to cancel',
  ]) {
    assert.match(hint, CLAUDE_ASK_HINT_RE);
  }
  for (const other of [
    'Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel',
    'Enter to confirm · Esc to cancel',
    '↑/↓ to navigate · Enter to select',
  ]) {
    assert.doesNotMatch(other, CLAUDE_ASK_HINT_RE);
  }
});

test('Claude Code 2.1.340 "Type something else" input is recognized without a Chat row', () => {
  const pizza = {
    question: 'Which toppings do you want on the pizza today, given that we are ordering for a large group?',
    options: [{ label: 'Cheese' }, { label: 'Olives' }],
  };
  const screen = (focused: boolean) => `
────────────────────────────────────────
  Ask · Toppings

  │ Which toppings do you want on the pizza today, given that we are
  │ ordering for a large group?
  ${focused ? ' ' : '❯'} 1. Cheese
       Classic mozzarella topping.
    2. Olives
       Briny, salty slices.
  ${focused ? '❯' : ' '} 3. Type something else

  ↑/↓ to navigate · ${focused ? 'Enter to submit · ctrl+g to edit in Vim' : 'Enter to select'} · Esc to cancel
`;
  assert.equal(parseClaudeAskCustomInputScreen(screen(true), pizza), true);
  assert.equal(parseClaudeAskCustomInputScreen(screen(false), pizza), false);
  assert.equal(parseClaudeAskCustomInputScreen(screen(true), { ...pizza, question: 'Another question?' }), false);
  // A row after the free-text row other than 2.1.337's "Chat about this" is not this menu.
  assert.equal(
    parseClaudeAskCustomInputScreen(screen(true).replace('3. Type something else', '3. Type something else\n    4. Something'), pizza),
    false,
  );
});
