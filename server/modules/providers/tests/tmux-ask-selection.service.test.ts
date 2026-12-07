import assert from 'node:assert/strict';
import test from 'node:test';

import {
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
