import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  ClaudeSessionsProvider,
  clearClaudeHistoryCache,
  splitClaudeToolResultContent,
  stripSystemReminderBlocks,
} from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { unwrapClaudePastedContent } from '@/modules/providers/list/claude/claude-transcript-content.js';

test('Claude pasted-content envelopes expose only their user-visible text', () => {
  const observed = '\n\n<pasted_content id="5c52">\n같은 방법을 pose Q20에 적용해서 확인해보자.\n</pasted_content id="5c52">\n';
  assert.equal(
    unwrapClaudePastedContent(observed),
    '같은 방법을 pose Q20에 적용해서 확인해보자.',
  );

  const multiple = [
    'before',
    '<pasted_content id="first_1">',
    'first pasted block',
    '</pasted_content id="first_1">',
    'between',
    '<pasted_content id="second-2">',
    'second pasted block',
    '</pasted_content id="second-2">',
    'after',
  ].join('\n');
  assert.equal(
    unwrapClaudePastedContent(multiple),
    ['before', 'first pasted block', 'between', 'second pasted block', 'after'].join('\n'),
  );
});

test('Claude pasted-content envelopes fail closed when their ids do not match', () => {
  const malformed = '<pasted_content id="first">\nkeep this literal\n</pasted_content id="second">';
  assert.equal(unwrapClaudePastedContent(malformed), malformed);
});

test('a system reminder the model repeats at the end of its reply stays out of the bubble', () => {
  const provider = new ClaudeSessionsProvider();
  // Recorded from Claude Code 2.1.346: the model wrote the block itself (`madeBy: model`).
  const reply = (text: string) => provider.normalizeMessage({
    type: 'assistant',
    uuid: 'echoed-reminder',
    timestamp: '2026-12-13T09:26:23.628Z',
    message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  }, 'claude-session');

  const echoed = reply('修复已推送。后台正在建 MR 并等分支流水线。\n\n<system-reminder>\nWaiting for background task b9bq5devk.\n</system-reminder>');
  assert.equal(echoed.length, 1);
  assert.equal(echoed[0]?.content, '修复已推送。后台正在建 MR 并等分支流水线。');
  assert.deepEqual(reply('<system-reminder>Waiting for background task b9bq5devk.</system-reminder>'), []);

  const stringContent = provider.normalizeMessage({
    type: 'assistant',
    uuid: 'echoed-reminder-string',
    message: { role: 'assistant', content: 'Done.\n<system-reminder>\nnote\n</system-reminder>' },
  }, 'claude-session');
  assert.equal(stringContent[0]?.content, 'Done.');
});

test('a reply that quotes the system-reminder tag keeps it', () => {
  const inline = 'Claude Code wraps notes in `<system-reminder>` tags.';
  assert.equal(stripSystemReminderBlocks(inline), inline);
  const fenced = [
    'An injected note looks like this:',
    '```xml',
    '<system-reminder>',
    'Waiting for background task b1.',
    '</system-reminder>',
    '```',
    'It is not part of the reply.',
  ].join('\n');
  assert.equal(stripSystemReminderBlocks(fenced), fenced);
  const tildeFence = ['~~~~', '<system-reminder>x</system-reminder>', '~~~', 'still code', '~~~~'].join('\n');
  assert.equal(stripSystemReminderBlocks(tildeFence), tildeFence);
  // An unclosed block is left as written.
  const unclosed = 'text\n<system-reminder>\nno end';
  assert.equal(stripSystemReminderBlocks(unclosed), unclosed);
  // A block between paragraphs goes; the paragraphs stay.
  assert.equal(
    stripSystemReminderBlocks('first\n\n<system-reminder>\nx\n</system-reminder>\n\nsecond'),
    'first\n\n\nsecond',
  );
});

test('Claude message normalization hides native pasted-content markup', () => {
  const provider = new ClaudeSessionsProvider();
  const messages = provider.normalizeMessage({
    type: 'user',
    uuid: 'pasted-user-message',
    timestamp: '2026-09-19T13:56:30.703Z',
    message: {
      role: 'user',
      content: '\n\n<pasted_content id="5c52">\nvisible prompt\n</pasted_content id="5c52">\n',
    },
  }, 'claude-session');

  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.role, 'user');
  assert.equal(messages[0]?.content, 'visible prompt');
});

test('a Claude background-task notification becomes a task notice, never a user message', () => {
  const provider = new ClaudeSessionsProvider();
  const content = [
    '<task-notification>',
    '<task-id>bvuz0oiiv</task-id>',
    '<tool-use-id>toolu_01Notify</tool-use-id>',
    '<output-file>/tmp/claude-1000/project/tasks/bvuz0oiiv.output</output-file>',
    '<status>completed</status>',
    '<summary>Background command "wait for CI" completed (exit code 0)</summary>',
    '</task-notification>',
  ].join('\n');
  const row = (extra: Record<string, unknown>, text: string) => provider.normalizeMessage({
    type: 'user',
    uuid: 'task-notification-row',
    timestamp: '2026-12-07T16:49:00.000Z',
    message: { role: 'user', content: text },
    ...extra,
  }, 'claude-session');

  const marked = row({ origin: { kind: 'task-notification', producer: 'session-task' } }, content);
  assert.deepEqual(
    marked.map((message) => [message.kind, message.role, message.status, message.summary]),
    [['task_notification', undefined, 'completed', 'Background command "wait for CI" completed (exit code 0)']],
  );
  const serialized = JSON.stringify(marked);
  assert.equal(serialized.includes('/tmp/claude-1000'), false);
  assert.equal(serialized.includes('toolu_01Notify'), false);

  // Transcripts without the origin marker are recognized by the tag alone.
  assert.equal(row({}, content)[0]?.kind, 'task_notification');

  // A marked row in an unknown shape keeps its text as the summary instead of a user bubble.
  const plain = row({ origin: { kind: 'task-notification' } }, 'Agent "review" finished');
  assert.deepEqual(plain.map((message) => [message.kind, message.summary]), [['task_notification', 'Agent "review" finished']]);

  // An ordinary prompt that merely mentions the tag is still the user's message.
  const typed = row({}, 'why does <task-notification> show up in the chat?');
  assert.deepEqual(typed.map((message) => [message.kind, message.role]), [['text', 'user']]);
});

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-provider-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('claude history starts after the latest tagged /clear command', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'claude-session-clear-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  const sessionId = 'claude-clear-history';
  const transcriptPath = path.join(tempRoot, `${sessionId}.jsonl`);
  const clearCommand = '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>';
  const rows = [
    { type: 'user', uuid: 'old-user', timestamp: '2026-07-09T00:00:01.000Z', sessionId, message: { role: 'user', content: [{ type: 'text', text: 'Old question' }] } },
    // A slightly later timestamp before the boundary proves file order, not
    // clock order, owns `/clear` segmentation.
    { type: 'assistant', uuid: 'old-assistant', timestamp: '2026-07-09T00:00:03.100Z', sessionId, message: { role: 'assistant', content: [{ type: 'text', text: 'Old answer' }] } },
    { type: 'user', uuid: 'clear-one', timestamp: '2026-07-09T00:00:03.000Z', sessionId, userType: 'external', message: { role: 'user', content: clearCommand } },
    { type: 'user', uuid: 'middle-user', timestamp: '2026-07-09T00:00:04.000Z', sessionId, message: { role: 'user', content: [{ type: 'text', text: 'Middle question' }] } },
    { type: 'user', uuid: 'clear-two', timestamp: '2026-07-09T00:00:05.000Z', sessionId, userType: 'external', message: { role: 'user', content: clearCommand } },
    { type: 'user', uuid: 'new-user', timestamp: '2026-07-09T00:00:06.000Z', sessionId, message: { role: 'user', content: [{ type: 'text', text: 'Explain /clear without running it' }] } },
    { type: 'assistant', uuid: 'new-assistant', timestamp: '2026-07-09T00:00:07.000Z', sessionId, message: { role: 'assistant', content: [{ type: 'text', text: 'New answer' }] } },
  ];
  await writeFile(transcriptPath, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`, 'utf8');

  try {
    await withIsolatedDatabase(async () => {
      sessionsDb.createSession(
        sessionId,
        'claude',
        workspacePath,
        undefined,
        undefined,
        undefined,
        transcriptPath,
      );
      const provider = new ClaudeSessionsProvider();

      const newest = await provider.fetchHistory(sessionId, { limit: 1 });
      assert.equal(newest.historyEpoch, 'claude:clear-two');
      assert.equal(newest.total, 2);
      assert.equal(newest.hasMore, true);
      assert.deepEqual(newest.messages.map(message => message.content), ['New answer']);

      const older = await provider.fetchHistory(sessionId, { limit: 1, offset: 1 });
      assert.equal(older.historyEpoch, 'claude:clear-two');
      assert.equal(older.hasMore, false);
      assert.deepEqual(older.messages.map(message => message.content), ['Explain /clear without running it']);

      await appendFile(transcriptPath, `${JSON.stringify({
        type: 'user',
        uuid: 'clear-three',
        timestamp: '2026-07-09T00:00:08.000Z',
        sessionId,
        userType: 'external',
        message: { role: 'user', content: clearCommand },
      })}\n`, 'utf8');
      const empty = await provider.fetchHistory(sessionId);
      assert.equal(empty.historyEpoch, 'claude:clear-three');
      assert.equal(empty.total, 0);
      assert.equal(empty.hasMore, false);
      assert.deepEqual(empty.messages, []);
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

type TranscriptRow = Record<string, unknown>;

/** A Claude transcript in an isolated database, with a count of normalized records. */
async function withCountedHistory(
  name: string,
  rows: TranscriptRow[],
  runTest: (context: {
    sessionId: string;
    transcriptPath: string;
    provider: ClaudeSessionsProvider;
    normalized: () => number;
    append: (...appended: TranscriptRow[]) => Promise<void>;
    /** What a reader with no cache gets for the same file. */
    uncached: () => Promise<Awaited<ReturnType<ClaudeSessionsProvider['fetchHistory']>>>;
  }) => Promise<void>,
): Promise<void> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `claude-history-${name}-`));
  const sessionId = `claude-history-${name}`;
  const transcriptPath = path.join(tempRoot, `${sessionId}.jsonl`);
  const serialize = (list: TranscriptRow[]) => list.map((row) => `${JSON.stringify({ sessionId, ...row })}\n`).join('');
  await writeFile(transcriptPath, serialize(rows), 'utf8');
  try {
    await withIsolatedDatabase(async () => {
      sessionsDb.createSession(sessionId, 'claude', path.join(tempRoot, 'workspace'), undefined, undefined, undefined, transcriptPath);
      clearClaudeHistoryCache();
      const provider = new ClaudeSessionsProvider();
      let count = 0;
      const normalize = provider.normalizeMessage.bind(provider);
      provider.normalizeMessage = (raw, id) => {
        count += 1;
        return normalize(raw, id);
      };
      await runTest({
        sessionId,
        transcriptPath,
        provider,
        normalized: () => {
          const value = count;
          count = 0;
          return value;
        },
        append: (...appended) => appendFile(transcriptPath, serialize(appended), 'utf8'),
        uncached: async () => {
          clearClaudeHistoryCache();
          const result = await new ClaudeSessionsProvider().fetchHistory(sessionId);
          clearClaudeHistoryCache();
          return result;
        },
      });
    });
  } finally {
    clearClaudeHistoryCache();
    await rm(tempRoot, { recursive: true, force: true });
  }
}

const second = (value: number) => new Date(Date.UTC(2026, 6, 9, 0, 0, value)).toISOString();
const userText = (index: number, text = `question ${index}`): TranscriptRow => ({
  type: 'user', uuid: `u${index}`, timestamp: second(index), message: { role: 'user', content: [{ type: 'text', text }] },
});
const assistantText = (index: number, text = `answer ${index}`): TranscriptRow => ({
  type: 'assistant', uuid: `a${index}`, timestamp: second(index), message: { role: 'assistant', content: [{ type: 'text', text }] },
});

test('rereading a Claude transcript only normalizes the records appended since the last read', { concurrency: false }, async () => {
  const rows = Array.from({ length: 1_000 }, (_, index) => (index % 2 === 0 ? userText(index) : assistantText(index)));
  await withCountedHistory('incremental', rows, async ({ sessionId, provider, normalized, append, uncached }) => {
    const first = await provider.fetchHistory(sessionId, { limit: 100 });
    assert.equal(first.messages.length, 100);
    assert.equal(first.total, 1_000);
    assert.equal(normalized(), 1_000);

    const unchanged = await provider.fetchHistory(sessionId, { limit: 100 });
    assert.deepEqual(unchanged, first);
    assert.equal(normalized(), 0);

    await append(userText(1_000, 'one more'));
    const appended = await provider.fetchHistory(sessionId, { limit: 100 });
    assert.equal(normalized(), 1);
    assert.equal(appended.total, 1_001);
    assert.equal(appended.messages.at(-1)?.content, 'one more');
    assert.equal(appended.messages[0]?.id, first.messages[1]?.id);

    assert.deepEqual(await provider.fetchHistory(sessionId), await uncached());
  });
});

test('an appended tool result is paired with the tool call that was already read', { concurrency: false }, async () => {
  const toolUse: TranscriptRow = {
    type: 'assistant', uuid: 'call', timestamp: second(2),
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] },
  };
  const toolResult: TranscriptRow = {
    type: 'user', uuid: 'result', timestamp: second(3), toolUseResult: { stdout: 'file.txt' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file.txt', is_error: false }] },
  };
  await withCountedHistory('pairing', [userText(1), toolUse], async ({ sessionId, provider, append, uncached }) => {
    const pending = await provider.fetchHistory(sessionId);
    assert.equal(pending.messages.find((message) => message.kind === 'tool_use')?.toolResult, undefined);

    await append(toolResult);
    const paired = await provider.fetchHistory(sessionId);
    assert.deepEqual(paired.messages.find((message) => message.kind === 'tool_use')?.toolResult, {
      content: 'file.txt', isError: false, toolUseResult: { stdout: 'file.txt' },
    });
    assert.equal(paired.total, 2);
    assert.deepEqual(paired, await uncached());
  });
});

test('a record that belongs earlier, a rewrite and a half-written line all match an uncached read', { concurrency: false }, async () => {
  await withCountedHistory('order', [userText(1), assistantText(5)], async ({ sessionId, transcriptPath, provider, normalized, append, uncached }) => {
    await provider.fetchHistory(sessionId);
    normalized();

    // Older than what was already read: the history is rebuilt in clock order.
    await append(assistantText(3, 'late arrival'));
    const resorted = await provider.fetchHistory(sessionId);
    assert.deepEqual(resorted.messages.map((message) => message.content), ['question 1', 'late arrival', 'answer 5']);
    // One attempt to append it, then the three records again.
    assert.equal(normalized(), 4);
    assert.deepEqual(resorted, await uncached());

    // Records that show nothing never force a rebuild, whatever their timestamp.
    await provider.fetchHistory(sessionId);
    normalized();
    await append({ type: 'custom-title', customTitle: 'named' }, userText(9));
    assert.equal((await provider.fetchHistory(sessionId)).total, 4);
    assert.equal(normalized(), 2);

    // A record still being written is not shown, then shown once.
    const partial = JSON.stringify({ sessionId, ...assistantText(10, 'finished') });
    await appendFile(transcriptPath, partial.slice(0, 40), 'utf8');
    assert.equal((await provider.fetchHistory(sessionId)).total, 4);
    await appendFile(transcriptPath, `${partial.slice(40)}\n`, 'utf8');
    const completed = await provider.fetchHistory(sessionId);
    assert.equal(completed.total, 5);
    assert.equal(completed.messages.at(-1)?.content, 'finished');
    assert.deepEqual(completed, await uncached());

    // The same path rewritten with other content (e.g. compaction) starts over.
    await writeFile(transcriptPath, `${JSON.stringify({ sessionId, ...userText(20, 'rewritten') })}\n`, 'utf8');
    const rewritten = await provider.fetchHistory(sessionId);
    assert.deepEqual(rewritten.messages.map((message) => message.content), ['rewritten']);
    assert.equal(rewritten.total, 1);
  });
});

test('subagent tools are reread when the subagent transcript changes', { concurrency: false }, async () => {
  const agentCall = (id: string): TranscriptRow => ({
    type: 'assistant', uuid: `agent-${id}`, timestamp: second(2),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] },
  });
  const rows: TranscriptRow[] = [
    { type: 'assistant', uuid: 'task', timestamp: second(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: {} }] } },
    {
      type: 'user', uuid: 'task-result', timestamp: second(4), toolUseResult: { agentId: 'abc' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_task', content: 'done' }] },
    },
  ];
  await withCountedHistory('subagent', rows, async ({ sessionId, transcriptPath, provider }) => {
    const agentPath = path.join(path.dirname(transcriptPath), 'agent-abc.jsonl');
    const subagentTools = async () => {
      const history = await provider.fetchHistory(sessionId);
      const tools = history.messages.find((message) => message.kind === 'tool_use')?.subagentTools as Array<{ toolId: string }> | undefined;
      return tools?.map((tool) => tool.toolId);
    };
    assert.equal(await subagentTools(), undefined);
    await writeFile(agentPath, `${JSON.stringify(agentCall('toolu_sub_1'))}\n`, 'utf8');
    assert.deepEqual(await subagentTools(), ['toolu_sub_1']);
    await appendFile(agentPath, `${JSON.stringify(agentCall('toolu_sub_2'))}\n`, 'utf8');
    assert.deepEqual(await subagentTools(), ['toolu_sub_1', 'toolu_sub_2']);
  });
});

test('copies of messages in Claude bookkeeping records are not shown again', { concurrency: false }, async () => {
  // Claude Code stores each API request next to the turns: the prompt, the
  // tool call and its result again, without uuid or timestamp.
  const requestCopy = (role: string, content: unknown[]): TranscriptRow => ({
    type: 'api-request-blob', hash: `hash-${role}-${JSON.stringify(content).length}`, message: { role, content },
  });
  const taskCall = { type: 'tool_use', id: 'toolu_task', name: 'Task', input: {} };
  const taskOutput = { type: 'tool_result', tool_use_id: 'toolu_task', content: 'done' };
  const rows: TranscriptRow[] = [
    userText(1, 'first prompt'),
    requestCopy('user', [{ type: 'text', text: 'first prompt' }]),
    { type: 'assistant', uuid: 'task', timestamp: second(2), message: { role: 'assistant', content: [taskCall] } },
    { type: 'user', uuid: 'task-result', timestamp: second(4), toolUseResult: { agentId: 'abc' }, message: { role: 'user', content: [taskOutput] } },
    requestCopy('assistant', [taskCall]),
    requestCopy('user', [taskOutput]),
    assistantText(5, 'final answer'),
  ];
  await withCountedHistory('request-copies', rows, async ({ sessionId, transcriptPath, provider, append, uncached }) => {
    const subagentCall = { type: 'tool_use', id: 'toolu_sub', name: 'Read', input: {} };
    await writeFile(path.join(path.dirname(transcriptPath), 'agent-abc.jsonl'), [
      { type: 'assistant', uuid: 'sub', timestamp: second(3), message: { role: 'assistant', content: [subagentCall] } },
      requestCopy('assistant', [subagentCall]),
    ].map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8');

    const shown = (history: Awaited<ReturnType<ClaudeSessionsProvider['fetchHistory']>>) => history.messages
      .filter((message) => message.kind !== 'tool_result')
      .map((message) => (message.kind === 'tool_use' ? `tool ${message.toolId}` : message.content));
    const history = await provider.fetchHistory(sessionId);
    assert.deepEqual(shown(history), ['first prompt', 'tool toolu_task', 'final answer']);
    const task = history.messages.find((message) => message.kind === 'tool_use');
    assert.deepEqual((task?.subagentTools as Array<{ toolId: string }>).map((tool) => tool.toolId), ['toolu_sub']);

    // A copy appended later is skipped on the incremental read as well.
    await append(requestCopy('assistant', [{ type: 'text', text: 'final answer' }]));
    const reread = await provider.fetchHistory(sessionId);
    assert.deepEqual(shown(reread), shown(history));
    assert.deepEqual(reread, await uncached());
  });
});

test('a Claude tool result keeps its images apart from its text', () => {
  // A real 1×1 PNG; Read of an image file stores exactly this block shape (Claude Code 2.1.337).
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } };
  assert.deepEqual(splitClaudeToolResultContent([image]), {
    content: '',
    images: [{ mediaType: 'image/png', data: png }],
  });
  // An MCP screenshot: text and image together.
  assert.deepEqual(splitClaudeToolResultContent([{ type: 'text', text: 'Took a screenshot' }, image]), {
    content: 'Took a screenshot',
    images: [{ mediaType: 'image/png', data: png }],
  });
  // Without an image, every shape keeps its previous form.
  assert.deepEqual(splitClaudeToolResultContent('plain output'), { content: 'plain output' });
  assert.deepEqual(splitClaudeToolResultContent([{ type: 'text', text: 'a' }]), {
    content: JSON.stringify([{ type: 'text', text: 'a' }]),
  });
  const svg = { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'PHN2Zz4=' } };
  assert.deepEqual(splitClaudeToolResultContent([svg]), { content: JSON.stringify([svg]) });
});
