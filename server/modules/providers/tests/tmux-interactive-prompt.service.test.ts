import assert from 'node:assert/strict';
import test from 'node:test';

import {
  answerTmuxInteractivePrompt,
  getTmuxInteractivePrompt,
  parseTmuxInteractivePrompt,
  submitTmuxInteractiveCustomResponse,
} from '@/modules/providers/services/tmux-interactive-prompt.service.js';
import type { TmuxRunner } from '@/modules/providers/services/tmux-runner.service.js';
import { createVerifiedTmuxActionTarget } from '@/modules/providers/services/tmux-fresh-verifier.service.js';

test('parses Codex questions and command approvals from the active TUI', () => {
  const update = parseTmuxInteractivePrompt('codex', `
  ✨ Update available! 0.146.0 -> 0.146.1

  Release notes: https://github.com/openai/codex/releases/latest

› 1. Update now (runs \`npm install -g @openai/codex\`)
  2. Skip
  3. Skip until next version

  Press enter to continue
`);
  assert.equal(update?.kind, 'question');
  assert.equal(update?.question, 'Choose how to continue');
  assert.deepEqual(update?.options.map((option) => option.label), [
    'Update now (runs `npm install -g @openai/codex`)',
    'Skip',
    'Skip until next version',
  ]);

  const question = parseTmuxInteractivePrompt('codex', `
Question 1/1 (1 unanswered)
Which export format should we use?

› 1. ONNX               Export a portable ONNX model.
  2. TensorRT           Build an NVIDIA TensorRT engine.
  3. RKNN               Build an RKNN model.
  4. None of the above  Optionally, add details in notes (tab).

tab to add notes | enter to submit answer | esc to interrupt
`);
  assert.equal(question?.kind, 'question');
  assert.equal(question?.question, 'Which export format should we use?');
  assert.deepEqual(question?.options.map((option) => option.label), [
    'ONNX',
    'TensorRT',
    'RKNN',
  ]);
  assert.equal(question?.options[0]?.description, 'Export a portable ONNX model.');
  assert.equal(question?.customOptionNumber, 4);

  const approval = parseTmuxInteractivePrompt('codex', `
Would you like to run the following command?

Environment: local
$ curl -I https://example.com

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with curl
  3. No, and tell Codex what to do differently (esc)

Press enter to confirm or esc to cancel
`);
  assert.equal(approval?.kind, 'approval');
  assert.equal(approval?.options.length, 3);
  assert.match(approval?.body ?? '', /curl -I/);
});

test('parses Codex asynchronous Questions after the native question stack is opened', () => {
  const prompt = parseTmuxInteractivePrompt('codex', `
Which accelerator?

› 1. CUDA
  2. CPU
  3. NPU
  4. Other

enter submit   ctrl + ] skip
option 1/4   shift + → main prompt
`);
  assert.equal(prompt?.kind, 'question');
  assert.equal(prompt?.question, 'Which accelerator?');
  assert.deepEqual(prompt?.options.map((option) => option.label), ['CUDA', 'CPU', 'NPU']);
  assert.equal(prompt?.customOptionNumber, 4);
  assert.equal(parseTmuxInteractivePrompt('codex', `
Why this backend?

enter submit   ctrl + ] skip
shift + → main prompt
`), null);
});

test('answers a Codex pre-chat menu with its native cursor and Enter keys', async () => {
  const screen = `
  ✨ Update available! 0.146.0 -> 0.146.1

› 1. Update now
  2. Skip
  3. Skip until next version

  Press enter to continue
`;
  const prompt = parseTmuxInteractivePrompt('codex', screen);
  assert.ok(prompt);
  const calls: string[][] = [];
  const run: TmuxRunner = async (args) => {
    calls.push(args);
    if (args.includes('capture-pane')) return { code: 0, output: screen };
    if (args.includes('display-message')) return { code: 0, output: '$7\t@8\t%9\n' };
    return { code: 0, output: '' };
  };
  const target = createVerifiedTmuxActionTarget(
    {
      socketPath: '/tmp/dodomux-interactive-test.sock',
      sessionId: '$7',
      windowId: '@8',
      paneId: '%9',
    },
    { pid: 42, startedAtMs: 1234 },
    'codex',
    null,
  );

  await answerTmuxInteractivePrompt(target, prompt.id, [2], run);
  assert.deepEqual(
    calls.filter((args) => args.includes('send-keys')).map((args) => args.at(-1)),
    ['Down', 'Enter'],
  );
});

test('does not treat a passive Codex update banner as an active menu', () => {
  const prompt = parseTmuxInteractivePrompt('codex', `
╭─────────────────────────────────────────────────╮
│ ✨ Update available! 0.146.0 -> 0.146.1          │
│ Run npm install -g @openai/codex to update.     │
╰─────────────────────────────────────────────────╯

╭───────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.146.0)                │
│ model: gpt-5.6-sol                        │
╰───────────────────────────────────────────╯

› Improve documentation in @filename
`);
  assert.equal(prompt, null);
});

test('parses Claude questions, command approvals, and plan approval without transcript data', () => {
  const question = parseTmuxInteractivePrompt('claude', `
☐ Dataset

Which evaluation dataset should we use?

❯ 1. LM-O
     Occlusion benchmark.
  2. YCB-V
     Household objects.
  3. T-LESS
     Texture-less objects.
  4. Type something.
────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`);
  assert.equal(question?.kind, 'question');
  assert.equal(question?.question, 'Which evaluation dataset should we use?');
  assert.deepEqual(question?.options.map((option) => option.label), [
    'LM-O',
    'YCB-V',
    'T-LESS',
  ]);
  assert.equal(question?.customOptionNumber, 4);

  const approval = parseTmuxInteractivePrompt('claude', `
Bash command

  curl -I https://example.com
  Fetch HTTP headers.

This command requires approval

Do you want to proceed?
❯ 1. Yes
  2. Yes, and don’t ask again for: curl *
  3. No

Esc to cancel · Tab to amend · ctrl+e to explain
`);
  assert.equal(approval?.kind, 'approval');
  assert.deepEqual(approval?.options.map((option) => option.label), [
    'Yes',
    'Yes, and don’t ask again for: curl *',
    'No',
  ]);

  const dangerousRmApproval = parseTmuxInteractivePrompt('claude', `
Bash command

  cd /tmp/empty && rm -rf * .
  Remove generated files from an empty scratch directory

│ Dangerous rm operation on statically-unresolvable target: /workspace/*

Do you want to proceed?
❯ 1. Yes
  2. No

Esc to cancel · Tab to amend
`);
  assert.equal(dangerousRmApproval?.kind, 'approval');
  assert.match(dangerousRmApproval?.body ?? '', /Dangerous rm operation/);
  assert.deepEqual(dangerousRmApproval?.options.map((option) => option.label), [
    'Yes',
    'No',
  ]);

  const plan = parseTmuxInteractivePrompt('claude', `
Ready to code?

Here is Claude's plan:
Add a heading to the README file.

Claude has written up a plan and is ready to execute. Would you like to proceed?

❯ 1. Yes, auto-accept edits
  2. Yes, manually approve edits
  3. No, refine with Ultraplan on Claude Code on the web
  4. Tell Claude what to change
     shift+tab to approve with this feedback
`);
  assert.equal(plan?.kind, 'plan');
  assert.equal(plan?.customOptionNumber, 4);
  assert.match(plan?.body ?? '', /README/);
});

test('parses Claude multi-select questions', () => {
  const prompt = parseTmuxInteractivePrompt('claude', `
☐ Checks

Which checks should run?

❯ 1. [ ] Lint
  2. [x] Tests
  3. [ ] Build
  4. Type something.
────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`);
  assert.equal(prompt?.kind, 'question');
  assert.equal(prompt?.multiSelect, true);
  assert.deepEqual(prompt?.options.map((option) => option.label), ['Lint', 'Tests', 'Build']);
});

test('public multi-select prompts expose currently checked choices as one-based numbers', async () => {
  const screen = `
☐ Checks

Which checks should run?

❯ 1. [ ] Lint
  2. [x] Tests
  3. [ ] Build
  4. Type something.
────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
  const target = createVerifiedTmuxActionTarget(
    { socketPath: '/tmp/dodomux-interactive-test.sock', sessionId: '$7', windowId: '@8', paneId: '%9' },
    { pid: 42, startedAtMs: 1234 },
    'claude',
    null,
  );
  const run: TmuxRunner = async (args) => {
    if (args.includes('capture-pane')) return { code: 0, output: screen };
    if (args.includes('display-message')) return { code: 0, output: '$7\t@8\t%9\n' };
    return { code: 0, output: '' };
  };

  const prompt = await getTmuxInteractivePrompt(target, run);
  assert.deepEqual(prompt?.checkedChoiceNumbers, [2]);
});

test('does not mistake ordinary transcript text for an active prompt', () => {
  assert.equal(
    parseTmuxInteractivePrompt('claude', 'No response requested. The task is complete.'),
    null,
  );
  assert.equal(
    parseTmuxInteractivePrompt('codex', 'You approved the command and it finished.'),
    null,
  );
  assert.equal(parseTmuxInteractivePrompt('codex', `
Would you like to run the following command?
› 1. Yes, proceed
  2. No, and tell Codex what to do differently
Press enter to confirm or esc to cancel

• Command completed successfully.
› Ask Codex to do something
`), null);
});

test('prompt id remains stable while the native cursor and checked state change', () => {
  const screen = (cursor: number, tests: ' ' | 'x') => `
☐ Checks

Which checks should run?

${cursor === 1 ? '❯' : ' '} 1. [x] Lint
${cursor === 2 ? '❯' : ' '} 2. [${tests}] Tests
${cursor === 3 ? '❯' : ' '} 3. [ ] Build
  4. Type something.
────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
  const first = parseTmuxInteractivePrompt('claude', screen(1, ' '));
  const second = parseTmuxInteractivePrompt('claude', screen(2, 'x'));
  assert.ok(first);
  assert.equal(first.multiSelect, true);
  assert.equal(first.id, second?.id);
});

const codexApprovalScreen = (command: string) => `
Would you like to run the following command?

Environment: local
$ ${command}

› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)

Press enter to confirm or esc to cancel
`;

test('prompt id changes when the approval body changes', () => {
  const first = parseTmuxInteractivePrompt('codex', codexApprovalScreen('curl -I https://example.com'));
  const second = parseTmuxInteractivePrompt('codex', codexApprovalScreen('git push --force origin main'));
  assert.ok(first);
  assert.ok(second);
  assert.notEqual(first.id, second.id);
});

test('answers are rejected as stale when a same-shaped prompt with a different body replaces the original', async () => {
  const original = parseTmuxInteractivePrompt('codex', codexApprovalScreen('curl -I https://example.com'));
  assert.ok(original);
  const replacement = codexApprovalScreen('git push --force origin main');
  const calls: string[][] = [];
  const run: TmuxRunner = async (args) => {
    calls.push(args);
    if (args.includes('capture-pane')) return { code: 0, output: replacement };
    if (args.includes('display-message')) return { code: 0, output: '$7\t@8\t%9\n' };
    return { code: 0, output: '' };
  };
  const target = createVerifiedTmuxActionTarget(
    {
      socketPath: '/tmp/dodomux-interactive-test.sock',
      sessionId: '$7',
      windowId: '@8',
      paneId: '%9',
    },
    { pid: 42, startedAtMs: 1234 },
    'codex',
    null,
  );

  await assert.rejects(
    answerTmuxInteractivePrompt(target, original.id, [1], run),
    (error: { code?: string }) => error.code === 'TMUX_INTERACTIVE_PROMPT_STALE',
  );
  assert.equal(calls.some((args) => args.includes('send-keys')), false);
});

test('Claude multi-select answers reconcile checked options and submit through the review tab', async () => {
  const screen = `
☐ Checks

Which checks should run?

❯ 1. [ ] Lint
  2. [x] Tests
  3. [ ] Build
  4. Type something.
────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
  const prompt = parseTmuxInteractivePrompt('claude', screen);
  assert.ok(prompt);
  const calls: string[][] = [];
  const run: TmuxRunner = async (args) => {
    calls.push(args);
    if (args.includes('capture-pane')) return { code: 0, output: screen };
    if (args.includes('display-message')) return { code: 0, output: '$7\t@8\t%9\n' };
    return { code: 0, output: '' };
  };
  const target = createVerifiedTmuxActionTarget(
    {
      socketPath: '/tmp/dodomux-interactive-test.sock',
      sessionId: '$7',
      windowId: '@8',
      paneId: '%9',
    },
    { pid: 42, startedAtMs: 1234 },
    'claude',
    null,
  );

  await answerTmuxInteractivePrompt(target, prompt.id, [1, 3], run);
  assert.deepEqual(
    calls.filter((args) => args.includes('send-keys')).map((args) => args.at(-1)),
    ['Enter', 'Down', 'Enter', 'Down', 'Enter', 'Right', 'Enter'],
  );
});

test('Claude edit and fetch permission dialogs are recognized as approvals', () => {
  const edit = parseTmuxInteractivePrompt('claude', `
Edit file
╭──────────────────────────────────────╮
│ src/app.ts                           │
│  12 -  const port = 3000;            │
│  12 +  const port = 3001;            │
╰──────────────────────────────────────╯
Do you want to make this edit to app.ts?
❯ 1. Yes
  2. Yes, allow all edits during this session (shift+tab)
  3. No, and tell Claude what to do differently (esc)

Esc to cancel · Tab to amend
`);
  assert.equal(edit?.kind, 'approval');
  assert.equal(edit?.question, 'Do you want to make this edit to app.ts?');
  assert.deepEqual(edit?.options.map((option) => option.label), [
    'Yes',
    'Yes, allow all edits during this session (shift+tab)',
    'No, and tell Claude what to do differently (esc)',
  ]);
  assert.match(edit?.body ?? '', /const port = 3001/);

  const fetchPrompt = parseTmuxInteractivePrompt('claude', `
Fetch
  https://example.com/docs

Do you want to allow Claude to fetch this content?
❯ 1. Yes
  2. Yes, and don't ask again for example.com
  3. No, and tell Claude what to do differently (esc)

Esc to cancel · Tab to amend
`);
  assert.equal(fetchPrompt?.kind, 'approval');
});

test('a Do-you-want question in agent output is not mistaken for a live dialog', () => {
  assert.equal(parseTmuxInteractivePrompt('claude', `
● Do you want to proceed?
  1. Yes
  2. No

✻ Thinking…
`), null);
  assert.equal(parseTmuxInteractivePrompt('claude', `
Do you want to proceed with the migration?
❯ 1. Run it now
  2. Later

Esc to cancel · Tab to amend
`), null);
});

// Screens captured from Claude Code 2.1.337 (AskUserQuestion forms, plan approval).

const CLAUDE_FORM_MULTI_CHECKED = `
❯ Ask me three questions.
────────────────────────────────────────
←  ☒ Lang  ☒ Checks  ☐ Deploy  ✔ Submit  →

Which checks should run?

  1. [✔] Lint
         Static analysis and style checks
  2. [ ] Tests
         Run the unit and integration test suite
❯ 3. [✔] Build
         Compile the project to verify it builds
  4. [ ] Type something
     Next
────────────────────────────────────────
  5. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`;

const CLAUDE_FORM_NEXT_FOCUSED = `
❯ Ask me three questions.
────────────────────────────────────────
←  ☒ Lang  ☒ Checks  ☐ Deploy  ✔ Submit  →

Which checks should run?

  1. [✔] Lint
         Static analysis and style checks
  2. [ ] Tests
         Run the unit and integration test suite
  3. [✔] Build
         Compile the project to verify it builds
  4. [ ] Type something
❯    Next
────────────────────────────────────────
  5. Chat about this

Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to cancel
`;

const CLAUDE_FORM_SINGLE_ANSWERED = `
❯ Ask me three questions.
────────────────────────────────────────
←  ☒ Lang  ☒ Checks  ☒ Deploy  ✔ Submit  →

Deploy target?

  1. Staging
     Pre-production environment for verification
  2. Production ✔
     Live environment serving real users
❯ 3. Type something.
────────────────────────────────────────
  4. Chat about this

Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to cancel
`;

const CLAUDE_FORM_REVIEW = `
❯ Ask me three questions.
────────────────────────────────────────
←  ☒ Lang  ☒ Checks  ☒ Deploy  ✔ Submit  →

Review your answers

 ● Which language?
   → Rust
 ● Which checks should run?
   → Lint, Build
 ● Deploy target?
   → Production

❯ 1. Submit answers
  2. Cancel


`;

const CLAUDE_ONE_QUESTION_MULTI_CHECKED = `
❯ Ask me one question.
────────────────────────────────────────
←  ☒ Checks  ✔ Submit  →

Which checks should run?

  1. [✔] Lint
         Static analysis and style checks
  2. [ ] Tests
         Run the unit and integration test suite
❯ 3. [✔] Build
         Compile the project to verify it builds
  4. [ ] Type something
     Submit
────────────────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;

function claudeTarget() {
  return createVerifiedTmuxActionTarget(
    { socketPath: '/tmp/dodomux-interactive-test.sock', sessionId: '$7', windowId: '@8', paneId: '%9' },
    { pid: 42, startedAtMs: 1234 },
    'claude',
    null,
  );
}

/** A tmux runner that serves `screen` and records every key sent. */
function keyRecorder(screen: string): { run: TmuxRunner; keys: () => string[] } {
  const calls: string[][] = [];
  const run: TmuxRunner = async (args) => {
    calls.push(args);
    if (args.includes('capture-pane')) return { code: 0, output: screen };
    if (args.includes('display-message')) return { code: 0, output: '$7\t@8\t%9\n' };
    return { code: 0, output: '' };
  };
  return {
    run,
    keys: () => calls.filter((args) => args.includes('send-keys')).map((args) => args.at(-1) ?? ''),
  };
}

test('parses the questions of a Claude Code 2.1.337 question form', () => {
  const multi = parseTmuxInteractivePrompt('claude', CLAUDE_FORM_MULTI_CHECKED);
  assert.equal(multi?.question, 'Which checks should run?');
  assert.equal(multi?.multiSelect, true);
  assert.deepEqual(multi?.options.map((option) => option.label), ['Lint', 'Tests', 'Build']);
  assert.deepEqual(multi?.checkedOptionIndices, [0, 2]);

  // The cursor on the unnumbered "Next" row is still the same prompt.
  const nextFocused = parseTmuxInteractivePrompt('claude', CLAUDE_FORM_NEXT_FOCUSED);
  assert.equal(nextFocused?.id, multi?.id);

  // A returning tab marks its earlier answer with ✔; the label stays the option's own.
  const single = parseTmuxInteractivePrompt('claude', CLAUDE_FORM_SINGLE_ANSWERED);
  assert.equal(single?.multiSelect, false);
  assert.deepEqual(single?.options.map((option) => option.label), ['Staging', 'Production']);
  assert.equal(single?.customOptionNumber, 3);
  assert.deepEqual(single?.checkedOptionIndices, [1]);
  assert.equal(
    single?.id,
    parseTmuxInteractivePrompt('claude', CLAUDE_FORM_SINGLE_ANSWERED.replace('Production ✔', 'Production'))?.id,
  );
});

test('a multi-select question of a several-question form advances with its Next row, never Right', async () => {
  const prompt = parseTmuxInteractivePrompt('claude', CLAUDE_FORM_MULTI_CHECKED);
  assert.ok(prompt);
  const recorder = keyRecorder(CLAUDE_FORM_MULTI_CHECKED);
  // Lint and Build are checked and the cursor is on Build: keep only Tests.
  await answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [2], recorder.run);
  assert.deepEqual(recorder.keys(), ['Up', 'Up', 'Enter', 'Down', 'Enter', 'Down', 'Enter', 'Down', 'Down', 'Enter']);

  const focused = keyRecorder(CLAUDE_FORM_NEXT_FOCUSED);
  await answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [1, 3], focused.run);
  assert.deepEqual(focused.keys(), ['Enter']);
});

test('a Next row alone keeps a multi-select answer off the Right key', async () => {
  // Without a tab bar the form would count as one question; "Next" still says more follow.
  const screen = CLAUDE_FORM_MULTI_CHECKED.replace('←  ☒ Lang  ☒ Checks  ☐ Deploy  ✔ Submit  →\n', '');
  const prompt = parseTmuxInteractivePrompt('claude', screen);
  assert.ok(prompt);
  const recorder = keyRecorder(screen);
  await answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [1, 3], recorder.run);
  assert.deepEqual(recorder.keys(), ['Down', 'Down', 'Enter']);
});

test('a several-question form without a Next row is refused before any key is sent', async () => {
  const screen = CLAUDE_FORM_MULTI_CHECKED.replace('     Next\n', '');
  const prompt = parseTmuxInteractivePrompt('claude', screen);
  assert.ok(prompt);
  const recorder = keyRecorder(screen);
  await assert.rejects(
    answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [1], recorder.run),
    { code: 'TMUX_INTERACTIVE_CHOICE_UNSUPPORTED' },
  );
  assert.deepEqual(recorder.keys(), []);
});

test('a one-question Claude Code 2.1.337 multi-select still submits through the review tab', async () => {
  const prompt = parseTmuxInteractivePrompt('claude', CLAUDE_ONE_QUESTION_MULTI_CHECKED);
  assert.ok(prompt);
  assert.deepEqual(prompt.checkedOptionIndices, [0, 2]);
  const recorder = keyRecorder(CLAUDE_ONE_QUESTION_MULTI_CHECKED);
  await answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [1, 3], recorder.run);
  assert.deepEqual(recorder.keys(), ['Right', 'Enter']);
});

test('the review of a Claude question form is a prompt that submits or declines it', async () => {
  const review = parseTmuxInteractivePrompt('claude', CLAUDE_FORM_REVIEW);
  assert.equal(review?.kind, 'review');
  assert.equal(review?.question, 'Review your answers');
  assert.deepEqual(review?.options.map((option) => option.label), ['Submit answers', 'Cancel']);
  assert.match(review?.body ?? '', /Which checks should run\?\n→ Lint, Build/);

  const unanswered = parseTmuxInteractivePrompt('claude', `
────────────────────────────────────────
←  ☒ Checks  ☐ Deploy  ✔ Submit  →

Review your answers

⚠ Some questions are unanswered

 ● Which checks should run?
   → Lint

❯ 1. Submit answers
  2. Cancel
`);
  assert.match(unanswered?.body ?? '', /Some questions are unanswered/);

  assert.ok(review);
  const submit = keyRecorder(CLAUDE_FORM_REVIEW);
  await answerTmuxInteractivePrompt(claudeTarget(), review.id, [1], submit.run);
  assert.deepEqual(submit.keys(), ['Enter']);

  // Cancel uses the review's own Cancel row.
  const cancel = keyRecorder(CLAUDE_FORM_REVIEW);
  assert.deepEqual(
    await answerTmuxInteractivePrompt(claudeTarget(), review.id, [0], cancel.run),
    { action: 'cancel' },
  );
  assert.deepEqual(cancel.keys(), ['Down', 'Enter']);
});

test('a review-like summary that is no longer the live menu is not a prompt', () => {
  assert.equal(parseTmuxInteractivePrompt('claude', `${CLAUDE_FORM_REVIEW}
● Thanks, I will use Rust.
────────────────────────────────────────
❯ 
────────────────────────────────────────
`), null);
  assert.equal(parseTmuxInteractivePrompt('claude', CLAUDE_FORM_REVIEW.replace('✔ Submit', 'Submit')), null);
});

test('parses the Claude Code 2.1.337 plan approval', () => {
  const screen = `
  ────────────────────────────────────────
   Ready to code?
   Here is Claude's plan:

  ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
   1. Create notes.md in the working directory.
   2. Write one line: hello.
  ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌





  ────────────────────────────────────────
   Would you like to proceed?

   ❯ 1. Yes, and use auto mode
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback

   ctrl+g to edit in Vim · …notes-plan.md
`;
  const plan = parseTmuxInteractivePrompt('claude', screen);
  assert.equal(plan?.kind, 'plan');
  assert.equal(plan?.question, 'Would you like to proceed?');
  assert.deepEqual(plan?.options.map((option) => option.label), [
    'Yes, and use auto mode',
    'Yes, manually approve edits',
    'Tell Claude what to change',
  ]);
  assert.equal(plan?.customOptionNumber, 3);
  assert.equal(plan?.body, "Ready to code?\nHere is Claude's plan:\n\n1. Create notes.md in the working directory.\n2. Write one line: hello.");

  // The short question alone, without the plan above it, is not a plan approval.
  assert.equal(parseTmuxInteractivePrompt('claude', screen.replace('Ready to code?', 'Notes')), null);
});

test('a Claude approval above a session-named input border is still the live dialog', () => {
  const approval = parseTmuxInteractivePrompt('claude', `
● Write(notes.md)
────────────────────────────────────────
 Create file
 notes.md
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  1 hello
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to create notes.md?
 ❯ 1. Yes
   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this
      session (shift+tab)
   3. No

 Esc to cancel · Tab to amend · ctrl+x r to report unwanted prompt
──────────────────────────────────────── create-and-verify-notes ─
`);
  assert.equal(approval?.kind, 'approval');
  assert.equal(approval?.question, 'Do you want to create notes.md?');
  assert.equal(approval?.options.length, 3);
});

// Screens captured from Claude Code 2.1.337: an AskUserQuestion whose options
// carry previews (the focused option's preview stands beside the options).

const CLAUDE_PREVIEW_FIRST = `
────────────────────────────────────────
 ☐ Scroll

Which history view should we build?

❯ 1. Read-only view               ┌──────────────────────────────────────────┐
    (Recommended)                 │ +----------------------------------+     │
  2. tmux copy-mode               │ | $ build --watch                  |     │
                                  │ | > compiled 42 modules            |     │
                                  │ +----------------------------------+     │
                                  │ | HISTORY                          |     │
                                  │ | [12:01] server started           |     │
                                  │ | [12:03] tests passed (38/38)     |     │
                                  └──────────────────────────────────────────┘

                                  Notes: press n to add notes

────────────────────────────────────────
  Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel
`;

// "Chat about this" is focused; the previewed option keeps its ❯.
const CLAUDE_PREVIEW_CHAT_FOCUSED = `
────────────────────────────────────────
 ☐ Scroll

Which history view should we build?

  1. Read-only view               ┌──────────────────────────────────────────┐
    (Recommended)                 │ enter copy mode, then scroll             │
❯ 2. tmux copy-mode               │                                          │
                                  │ tmux copy-mode -e                        │
                                  │ scroll with mouse or PageUp              │
                                  │                                          │
                                  │ bind -T copy-mode-vi q send -X cancel    │
                                  └──────────────────────────────────────────┘

                                  Notes: press n to add notes

────────────────────────────────────────
❯ Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel
`;

// The same question in a 60-column window: the key hint wraps onto two lines.
const CLAUDE_PREVIEW_NARROW = `
────────────────────────────────────────
 ☐ Scroll

Which history view should we build?

❯ 1. Read-only view              ┌────────────────────────┐
    (Recommended)                │ +--------------------- │
  2. tmux copy-mode              │ -------------+         │
                                 │ | $ build --watch      │
                                 │              |         │
                                 │ | > compiled 42        │
                                 │ modules            |   │
                                 │ +--------------------- │
                                 │ -------------+         │
                                 └────────────────────────┘

                                 Notes: press n to add notes

────────────────────────────────────────
  Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · Esc to
cancel
`;

// The first of two questions, with Chinese labels (two columns per character).
const CLAUDE_PREVIEW_FORM_CJK = `
────────────────────────────────────────
←  ☐ 方案  ☐ 通知  ✔ Submit  →

滚动历史用哪种方案？

❯ 1. 只读历史视图（推荐）         ┌──────────────────────────────────────────┐
  2. tmux 复制模式                │ +----------------------------------+     │
                                  │ | $ build --watch                  |     │
                                  │ | 历史: [12:01] server started     |     │
                                  └──────────────────────────────────────────┘

                                  Notes: press n to add notes

────────────────────────────────────────
  Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel
`;

test('parses a Claude Code 2.1.337 question whose options carry previews', () => {
  const first = parseTmuxInteractivePrompt('claude', CLAUDE_PREVIEW_FIRST);
  assert.equal(first?.kind, 'question');
  assert.equal(first?.question, 'Which history view should we build?');
  assert.equal(first?.multiSelect, false);
  // A wrapped label is one option; previews and "Notes" are not options.
  assert.deepEqual(first?.options, [{ label: 'Read-only view (Recommended)' }, { label: 'tmux copy-mode' }]);
  assert.equal(first?.customOptionNumber, null);
  assert.equal(first?.selectedIndex, 0);
  assert.equal(first?.questionCount, 1);

  // The cursor and the window width do not change which prompt this is.
  const chat = parseTmuxInteractivePrompt('claude', CLAUDE_PREVIEW_CHAT_FOCUSED);
  assert.equal(chat?.id, first?.id);
  assert.equal(chat?.selectedIndex, 2);
  const narrow = parseTmuxInteractivePrompt('claude', CLAUDE_PREVIEW_NARROW);
  assert.equal(narrow?.id, first?.id);
  assert.equal(narrow?.selectedIndex, 0);

  const form = parseTmuxInteractivePrompt('claude', CLAUDE_PREVIEW_FORM_CJK);
  assert.equal(form?.question, '滚动历史用哪种方案？');
  assert.deepEqual(form?.options.map((option) => option.label), ['只读历史视图（推荐）', 'tmux 复制模式']);
  assert.equal(form?.questionCount, 2);
});

test('a preview question is answered from wherever its cursor is and offers no typed answer', async () => {
  const prompt = parseTmuxInteractivePrompt('claude', CLAUDE_PREVIEW_FIRST);
  assert.ok(prompt);

  const fromFirst = keyRecorder(CLAUDE_PREVIEW_FIRST);
  await answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [2], fromFirst.run);
  assert.deepEqual(fromFirst.keys(), ['Down', 'Enter']);

  const fromChat = keyRecorder(CLAUDE_PREVIEW_CHAT_FOCUSED);
  await answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [1], fromChat.run);
  assert.deepEqual(fromChat.keys(), ['Up', 'Up', 'Enter']);

  // In a form, Enter answers this question and opens the next (verified live).
  const form = parseTmuxInteractivePrompt('claude', CLAUDE_PREVIEW_FORM_CJK);
  assert.ok(form);
  const inForm = keyRecorder(CLAUDE_PREVIEW_FORM_CJK);
  await answerTmuxInteractivePrompt(claudeTarget(), form.id, [1], inForm.run);
  assert.deepEqual(inForm.keys(), ['Enter']);

  // There is no "Type something." row: a third choice is refused before any key.
  const custom = keyRecorder(CLAUDE_PREVIEW_FIRST);
  await assert.rejects(
    answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [3], custom.run),
    { code: 'TMUX_INTERACTIVE_CHOICE_INVALID' },
  );
  assert.deepEqual(custom.keys(), []);

  const cancel = keyRecorder(CLAUDE_PREVIEW_FIRST);
  await answerTmuxInteractivePrompt(claudeTarget(), prompt.id, [0], cancel.run);
  assert.deepEqual(cancel.keys(), ['Escape']);
});

test('a Claude question whose key hint wraps in a narrow window is still the live prompt', () => {
  const hint = 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel';
  assert.ok(CLAUDE_FORM_MULTI_CHECKED.includes(hint));
  const wrapped = CLAUDE_FORM_MULTI_CHECKED.replace(hint, 'Enter to select · Tab/Arrow keys to navigate · Esc to\ncancel');
  assert.equal(parseTmuxInteractivePrompt('claude', wrapped)?.id, parseTmuxInteractivePrompt('claude', CLAUDE_FORM_MULTI_CHECKED)?.id);
  assert.ok(parseTmuxInteractivePrompt('claude', wrapped));
  // Output below the wrapped hint means the menu is gone.
  assert.equal(parseTmuxInteractivePrompt('claude', `${wrapped}● Done\n`), null);
});

test('a preview question that no longer ends the screen is not a prompt', () => {
  assert.equal(parseTmuxInteractivePrompt('claude', `${CLAUDE_PREVIEW_FIRST}● Answered Claude's questions\n`), null);
  assert.equal(parseTmuxInteractivePrompt('claude', `${CLAUDE_PREVIEW_NARROW}● Answered Claude's questions\n`), null);
  // Two cursors on options and none on Chat is not a screen Claude Code draws.
  assert.equal(
    parseTmuxInteractivePrompt('claude', CLAUDE_PREVIEW_FIRST.replace('  2. tmux copy-mode', '❯ 2. tmux copy-mode')),
    null,
  );
});

// Screens captured from Codex 0.174 (request_user_input, request_user_input_async).

const CODEX_LAST_QUESTION = `
› Ask me two questions.
  Question 2/2 (1 unanswered)
  Which checks should run?

  › 1. Lint               Run static checks.
    2. Tests              Run the tests.
    3. Build              Run the build.
    4. None of the above  Optionally, add details in notes (tab)

  tab to add notes | enter to submit all | ←/→ to navigate questions | esc to interrupt
`;

const CODEX_ASYNC_PANEL = `
? Which region?
  • EU — Europe.
  • US — United States.
  • APAC — Asia-Pacific.
    ▸ Running sleep 90
• Working (41s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close
• Queued follow-up inputs
  Which region?
  › 1. EU — Europe.
    2. US — United States.
    3. APAC — Asia-Pacific.
    4. Other
  enter submit   ^] skip   shift+→ main prompt
`;

const CODEX_ASYNC_STACK = `
? Which region?
  • EU — Europe.
  • US — United States.
  • APAC — Asia-Pacific.
    ▸ Running sleep 90
• Working (35s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close
• Queued follow-up inputs
  ? 1 question · 5s
    shift+← to answer
────────────────────────────────────────
› Ask Codex to do anything
────────────────────────────────────────
  GPT-6.1-Sol xhigh · ~/work/demo · Ask for a region
  ← for agents · ? for shortcuts                               Plan mode · ⚠ 1 warning · f2 to view
`;

function codexTarget(thread: string | null = null) {
  return createVerifiedTmuxActionTarget(
    { socketPath: '/tmp/dodomux-interactive-test.sock', sessionId: '$7', windowId: '@8', paneId: '%9' },
    { pid: 42, startedAtMs: 1234 },
    'codex',
    null,
    thread,
    thread ? 'observed' : null,
  );
}

/** Serves each screen in turn (the last one repeats) and records keys and pasted text. */
function codexRecorder(...screens: string[]) {
  const calls: Array<{ args: string[]; input?: string }> = [];
  let captures = 0;
  const run: TmuxRunner = async (args, input) => {
    calls.push({ args, input });
    if (args.includes('capture-pane')) {
      const screen = screens[Math.min(captures, screens.length - 1)];
      captures += 1;
      return { code: 0, output: screen };
    }
    if (args.includes('display-message')) return { code: 0, output: '$7\t@8\t%9\n' };
    return { code: 0, output: '' };
  };
  return {
    run,
    keys: () => calls.filter(({ args }) => args.includes('send-keys')).map(({ args }) => args.at(-1) ?? ''),
    pasted: () => calls.filter(({ args }) => args.includes('load-buffer')).map(({ input }) => input),
  };
}

test('the last question of a Codex 0.174 question form ("enter to submit all") is a prompt', () => {
  const prompt = parseTmuxInteractivePrompt('codex', CODEX_LAST_QUESTION);
  assert.equal(prompt?.question, 'Which checks should run?');
  assert.deepEqual(prompt?.options.map((option) => option.label), ['Lint', 'Tests', 'Build']);
  assert.equal(prompt?.customOptionNumber, 4);
});

test('a Codex 0.174 asynchronous question splits its options and offers Other', () => {
  const prompt = parseTmuxInteractivePrompt('codex', CODEX_ASYNC_PANEL);
  assert.equal(prompt?.question, 'Which region?');
  assert.deepEqual(prompt?.options, [
    { label: 'EU', description: 'Europe.' },
    { label: 'US', description: 'United States.' },
    { label: 'APAC', description: 'Asia-Pacific.' },
  ]);
  assert.equal(prompt?.customOptionNumber, 4);
});

test('a Codex asynchronous Other answer is typed only into the focused, empty Other row', async () => {
  const prompt = parseTmuxInteractivePrompt('codex', CODEX_ASYNC_PANEL);
  assert.ok(prompt);
  const otherFocused = CODEX_ASYNC_PANEL
    .replace('› 1. EU — Europe.', '  1. EU — Europe.')
    .replace('    4. Other', '  › 4. Other');

  const choose = codexRecorder(CODEX_ASYNC_PANEL);
  assert.deepEqual(
    await answerTmuxInteractivePrompt(codexTarget(), prompt.id, [4], choose.run),
    { action: 'other' },
  );
  assert.deepEqual(choose.keys(), ['Down', 'Down', 'Down']);

  const submit = codexRecorder(otherFocused);
  await submitTmuxInteractiveCustomResponse(codexTarget(), prompt.id, 'Mars', submit.run);
  assert.deepEqual(submit.pasted(), ['Mars']);
  assert.deepEqual(submit.keys(), ['Enter']);

  // Text someone already typed in the terminal is never appended to.
  await answerTmuxInteractivePrompt(codexTarget(), prompt.id, [4], codexRecorder(CODEX_ASYNC_PANEL).run);
  const typed = codexRecorder(otherFocused.replace('› 4. Other', '› 4. Ma'));
  await assert.rejects(
    submitTmuxInteractiveCustomResponse(codexTarget(), prompt.id, 'Mars', typed.run),
    { code: 'TMUX_INTERACTIVE_PROMPT_STALE' },
  );
  assert.deepEqual(typed.pasted(), []);
  assert.deepEqual(typed.keys(), []);
});

test('a direct-input screen cannot restore a cached question from a previous Codex thread', async () => {
  const prompt = parseTmuxInteractivePrompt('codex', CODEX_LAST_QUESTION);
  assert.ok(prompt);
  const screen = [
    prompt.question, 'None of the above', '› Add notes', 'tab or esc to clear notes | enter to submit answer',
  ].join('\n');
  const first = codexTarget('first');
  await answerTmuxInteractivePrompt(first, prompt.id, [4], codexRecorder(CODEX_LAST_QUESTION).run);
  assert.equal((await getTmuxInteractivePrompt(first, codexRecorder(screen).run))?.id, prompt.id);
  const next = codexTarget('next');
  const recorder = codexRecorder(screen);
  await assert.rejects(submitTmuxInteractiveCustomResponse(next, prompt.id, 'answer', recorder.run),
    { code: 'TMUX_INTERACTIVE_PROMPT_STALE' });
  assert.deepEqual(recorder.pasted(), []);
  assert.equal(await getTmuxInteractivePrompt(next, recorder.run), null);
});

test('a queued Codex question summary opens with Shift+Left and cannot be cancelled', async () => {
  const recorder = codexRecorder(CODEX_ASYNC_STACK);
  const prompt = await getTmuxInteractivePrompt(codexTarget(), recorder.run);
  assert.equal(prompt?.question, 'Codex has 1 queued question');
  assert.deepEqual(prompt?.options.map((option) => option.label), ['Open to answer']);
  assert.equal(prompt?.cancellable, false);
  assert.ok(prompt);

  // The elapsed-time counter does not change the prompt.
  assert.equal(parseTmuxInteractivePrompt('codex', CODEX_ASYNC_STACK.replace('· 5s', '· 12s'))?.id, prompt.id);

  const cancel = codexRecorder(CODEX_ASYNC_STACK);
  await assert.rejects(
    answerTmuxInteractivePrompt(codexTarget(), prompt.id, [0], cancel.run),
    { code: 'TMUX_INTERACTIVE_CHOICE_INVALID' },
  );
  assert.deepEqual(cancel.keys(), []);

  const open = codexRecorder(CODEX_ASYNC_STACK);
  await answerTmuxInteractivePrompt(codexTarget(), prompt.id, [1], open.run);
  assert.deepEqual(open.keys(), ['S-Left']);
});

test('a queued-question summary that is not right above the composer is not a prompt', () => {
  assert.equal(parseTmuxInteractivePrompt('codex', CODEX_ASYNC_STACK.replace(
    '    shift+← to answer\n',
    '    shift+← to answer\n• Answered.\n',
  )), null);
  assert.equal(parseTmuxInteractivePrompt('codex', CODEX_ASYNC_STACK.replace('? 1 question · 5s', 'Queued')), null);
});
