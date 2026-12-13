import test from 'node:test';
import assert from 'node:assert/strict';

import type { NormalizedMessage } from '../shared/types';
import {
  backgroundWaitCount,
  mapSessionStatus,
  summarizeToolInput,
  TOOL_LIMIT,
  toMobileTurns,
} from '../modules/dodo/mobile-transcript';

const base = { sessionId: 's', timestamp: '2026-12-05T10:00:00.000Z', provider: 'claude' } as const;
const msg = (partial: Partial<NormalizedMessage> & Pick<NormalizedMessage, 'id' | 'kind'>): NormalizedMessage =>
  ({ ...base, ...partial }) as NormalizedMessage;

test('text, thinking, tool and error messages become mobile turns; tool_result rows are folded away', () => {
  const turns = toMobileTurns([
    msg({ id: 'u1', kind: 'text', role: 'user', content: 'run the tests' }),
    msg({ id: 'th', kind: 'thinking', content: 'Let me check package.json first.' }),
    msg({
      id: 't1',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'npm test', description: 'Run tests' },
      toolResult: { content: '42 passing', isError: false },
    }),
    msg({ id: 'r1', kind: 'tool_result', content: '42 passing' }),
    msg({ id: 'a1', kind: 'text', role: 'assistant', content: 'All **42** tests pass.' }),
    msg({ id: 'e1', kind: 'error', content: 'rate limited' }),
    msg({ id: 's1', kind: 'status', content: 'compacting' }),
    msg({ id: 'blank', kind: 'text', role: 'assistant', content: '   ' }),
  ]);

  assert.deepEqual(turns.map((t) => [t.id, t.kind, t.role]), [
    ['u1', 'text', 'user'],
    ['th', 'thinking', 'assistant'],
    ['t1', 'tool', 'tool'],
    ['a1', 'text', 'assistant'],
    ['e1', 'error', 'assistant'],
  ]);
  const tool = turns[2]!;
  assert.equal(tool.toolName, 'Bash');
  assert.equal(tool.toolSummary, 'npm test');
  assert.deepEqual(tool.toolResult, { content: '42 passing', isError: false, truncated: false });
  assert.match(tool.toolInput ?? '', /"command": "npm test"/);
});

test('a background-task notification becomes a notice turn carrying its status, not a user turn', () => {
  const turns = toMobileTurns([
    msg({ id: 'n1', kind: 'task_notification', status: 'completed', summary: 'Background command "wait for CI" completed (exit code 0)' }),
    msg({ id: 'n2', kind: 'task_notification', status: 'failed', summary: 'x'.repeat(TOOL_LIMIT + 50) }),
    msg({ id: 'n3', kind: 'task_notification', summary: '' }),
  ]);

  assert.deepEqual(turns[0], {
    id: 'n1',
    kind: 'notice',
    role: 'assistant',
    content: 'Background command "wait for CI" completed (exit code 0)',
    timestamp: base.timestamp,
    noticeStatus: 'completed',
  });
  assert.equal(turns[1]?.noticeStatus, 'failed');
  assert.equal(turns[1]?.content, `${'x'.repeat(TOOL_LIMIT)}\n…`);
  assert.deepEqual([turns[2]?.kind, turns[2]?.content, turns[2]?.noticeStatus], ['notice', '', undefined]);
});

test('Codex string inputs and argv arrays are summarized into one readable line', () => {
  assert.equal(summarizeToolInput('Bash', '{"command":"git status"}'), 'git status');
  assert.equal(summarizeToolInput('exec_command', { cmd: ['bash', '-lc', 'rg -n TODO src'] }), 'rg -n TODO src');
  assert.equal(summarizeToolInput('Edit', JSON.stringify({ file_path: '/repo/src/app.ts', old_string: 'a', new_string: 'b' })), '/repo/src/app.ts');
  assert.equal(summarizeToolInput('apply_patch', '*** Begin Patch\n*** Update File: a.ts\n'), '*** Begin Patch');
  assert.equal(summarizeToolInput('TodoWrite', { todos: [{}, {}, {}] }), '3 item(s)');
  assert.equal(summarizeToolInput('Read', { file_path: `/x/${'a'.repeat(400)}` }).length, 160);
});

test('large tool payloads and failed results are clipped and flagged for the phone', () => {
  const [turn] = toMobileTurns([
    msg({
      id: 't',
      kind: 'tool_use',
      toolName: 'Bash',
      toolInput: { command: 'cat big.log' },
      toolResult: { content: 'x'.repeat(TOOL_LIMIT * 3), isError: true },
    }),
  ]);
  assert.equal(turn!.toolResult?.isError, true);
  assert.equal(turn!.toolResult?.truncated, true);
  assert.ok((turn!.toolResult?.content.length ?? 0) <= TOOL_LIMIT + 2);
});

test('image-only user turns are kept with an image count', () => {
  const [turn] = toMobileTurns([msg({ id: 'img', kind: 'text', role: 'user', content: '', images: [{ data: 'x' }] })]);
  assert.equal(turn!.imageCount, 1);
});

test('mapSessionStatus derives RUN / WAIT / READY / ERROR from activity and approvals', () => {
  assert.equal(mapSessionStatus({ pendingPrompt: true, activity: 'running' }), 'WAIT');
  assert.equal(mapSessionStatus({ pendingPrompt: false, activity: 'running' }), 'RUN');
  assert.equal(mapSessionStatus({ pendingPrompt: false, activity: 'asking_user' }), 'WAIT');
  assert.equal(mapSessionStatus({ pendingPrompt: false, activity: 'waiting_user', terminalOutcome: 'failed' }), 'ERROR');
  assert.equal(mapSessionStatus({ pendingPrompt: false, activity: 'waiting_user', terminalOutcome: 'reply_ready' }), 'READY');
  assert.equal(mapSessionStatus({ pendingPrompt: false }), 'READY');
});

test('an ended turn that waits on background tasks keeps the session running', () => {
  const waiting = { pendingPrompt: false, activity: 'waiting_user', terminalOutcome: 'reply_ready', backgroundTasks: 2 } as const;
  assert.equal(mapSessionStatus(waiting), 'RUN');
  assert.equal(backgroundWaitCount(waiting), 2);
  assert.equal(backgroundWaitCount({ ...waiting, terminalOutcome: 'none' }), 2);

  // A menu on screen, a failed turn, or a turn still in progress is not a background wait.
  for (const input of [
    { ...waiting, pendingPrompt: true },
    { ...waiting, terminalOutcome: 'failed' as const },
    { ...waiting, activity: 'running' as const },
    { ...waiting, activity: 'asking_user' as const },
  ]) {
    assert.equal(backgroundWaitCount(input), 0, JSON.stringify(input));
  }
  assert.equal(mapSessionStatus({ ...waiting, pendingPrompt: true }), 'WAIT');
  assert.equal(mapSessionStatus({ ...waiting, terminalOutcome: 'failed' }), 'ERROR');

  for (const backgroundTasks of [0, -1, 1.5, Number.NaN, undefined]) {
    assert.equal(backgroundWaitCount({ ...waiting, backgroundTasks }), 0, String(backgroundTasks));
    assert.equal(mapSessionStatus({ ...waiting, backgroundTasks }), 'READY', String(backgroundTasks));
  }
});

test('tool images reach the phone as references, never as base64', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const messages: NormalizedMessage[] = [{
    id: 'm1',
    sessionId: 's',
    timestamp: '2026-12-06T00:00:00.000Z',
    provider: 'claude',
    kind: 'tool_use',
    toolName: 'Read',
    toolId: 'toolu_1',
    toolInput: { file_path: '/work/probe.png' },
    toolResult: { content: '', isError: false, images: [{ mediaType: 'image/png', data: png }] },
  }];
  const [turn] = toMobileTurns(messages);
  assert.equal(turn.toolSummary, '/work/probe.png');
  assert.equal(turn.toolId, 'toolu_1');
  assert.deepEqual(turn.toolImages, [{ index: 0, mediaType: 'image/png', bytes: 70 }]);
  assert.equal(JSON.stringify(turn).includes(png), false);

  const [plain] = toMobileTurns([{ ...messages[0], toolResult: { content: 'text', isError: false } }]);
  assert.equal(plain.toolImages, undefined);
  assert.equal(plain.toolId, undefined);
});

test('user turns expose commandName and renderable user image references without leaking base64 or reading paths', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const turns = toMobileTurns(
    [
      msg({
        id: 'u-inline',
        kind: 'text',
        role: 'user',
        content: '/frontend-design inspect this',
        commandName: '/frontend-design',
        images: [
          { data: `data:image/png;base64,${png}` },
          { path: '/tmp/dodomux-uploads/bucket/shot.webp' },
          { path: '/etc/outside.png' },
        ],
      }),
    ],
  );

  assert.equal(turns[0]?.commandName, '/frontend-design');
  assert.equal(turns[0]?.imageCount, 3);
  assert.deepEqual(turns[0]?.userImages, [
    { index: 0, mediaType: 'image/png' },
  ]);
  assert.equal(JSON.stringify(turns[0]).includes(png), false);
});

test('an AskUserQuestion turn carries every option preview even when its tool input is clipped', () => {
  const diagram = Array.from({ length: 30 }, (_, row) => `│ row ${row} ${'─'.repeat(40)} │`).join('\n');
  const [turn] = toMobileTurns([msg({
    id: 'q1',
    kind: 'tool_use',
    toolName: 'AskUserQuestion',
    toolInput: {
      questions: [{
        question: 'Which history view should we build?',
        header: 'Scroll',
        multiSelect: false,
        options: [
          { label: 'Read-only view (Recommended)', description: 'Native scroll', preview: diagram },
          { label: 'tmux copy-mode', description: 'Scrolls the real pane', preview: 'x'.repeat(5_000) },
          { label: 'Plain', description: 'No preview' },
          { description: 'an option without a label is dropped' },
        ],
      }, { question: 'not a question: no options' }],
    },
  })]);
  assert.equal(turn!.truncated, true, 'the JSON shown in the tool card is clipped');
  assert.deepEqual(turn!.askQuestions?.map((question) => question.question), ['Which history view should we build?']);
  const [first, second, third] = turn!.askQuestions![0]!.options;
  assert.equal(turn!.askQuestions![0]!.options.length, 3);
  assert.equal(first!.preview, diagram);
  assert.equal(first!.previewTruncated, undefined);
  assert.equal(second!.previewTruncated, true);
  assert.ok(second!.preview!.length < 5_000);
  assert.deepEqual(third, { label: 'Plain', description: 'No preview' });
});

test('only AskUserQuestion calls with readable questions get askQuestions', () => {
  const turns = toMobileTurns([
    msg({ id: 'b1', kind: 'tool_use', toolName: 'Bash', toolInput: { questions: [{ question: 'q', options: [{ label: 'a' }] }] } }),
    msg({ id: 'q1', kind: 'tool_use', toolName: 'AskUserQuestion', toolInput: { questions: 'not a list' } }),
    msg({ id: 'q2', kind: 'tool_use', toolName: 'AskUserQuestion', toolInput: '{"questions":[{"question":"From a string?","options":[{"label":"Yes"}]}]}' }),
  ]);
  assert.equal(turns[0]!.askQuestions, undefined);
  assert.equal(turns[1]!.askQuestions, undefined);
  assert.deepEqual(turns[2]!.askQuestions, [{ question: 'From a string?', multiSelect: false, options: [{ label: 'Yes' }] }]);
});
