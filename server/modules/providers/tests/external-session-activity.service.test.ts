import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  sessionsDb,
} from '@/modules/database/index.js';
import {
  parseExternalJsonlActivity,
  parseExternalJsonlActivityEvidence,
  readExternalSessionActivityDetailed,
  readExternalSessionActivityEvidenceDetailed,
  resolveExternalSessionActivity,
  toExternalSessionDisplayActivity,
} from '@/modules/providers/services/external-session-activity.service.js';

const line = (value: unknown) => JSON.stringify(value);

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(join(tmpdir(), 'external-activity-db-'));
  closeConnection();
  process.env.DATABASE_PATH = join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('an ID without process-bound evidence cannot trigger a transcript lookup', async () => {
  let calls = 0;
  const result = await resolveExternalSessionActivity({ kind: 'claude', providerSessionId: 'candidate' }, {
    getAppSession: () => { calls++; return null; },
  });
  assert.equal(calls, 0);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.appSession, null);
});

test('a Codex pane has no transcript activity, whatever ID it carries', async () => {
  let calls = 0;
  const result = await resolveExternalSessionActivity(
    { kind: 'codex', providerSessionId: 'thread', binding: 'observed' },
    { getAppSession: () => { calls++; return null; } },
  );
  assert.equal(calls, 0);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.status === 'unavailable' ? result.reasonCode : null, 'unsupported_session_kind');
});

test('Claude activity distinguishes tool execution, questions, and completed turns', () => {
  assert.equal(parseExternalJsonlActivity('claude', line({
    type: 'assistant',
    message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] },
  })), 'running');
  assert.equal(parseExternalJsonlActivity('claude', line({
    type: 'assistant',
    message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'AskUserQuestion' }] },
  })), 'asking_user');
  assert.equal(parseExternalJsonlActivity('claude', line({
    type: 'assistant',
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
  })), 'waiting_user');
});
test('Claude result evidence requires an exact success subtype', () => {
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('claude', line({ type: 'result', subtype: ' SUCCESS ' })),
    { activity: 'waiting_user', terminalOutcome: 'reply_ready' },
  );
  for (const subtype of ['error', 'cancelled', 'interrupted']) {
    assert.deepEqual(
      parseExternalJsonlActivityEvidence('claude', line({ type: 'result', subtype })),
      { activity: 'waiting_user', terminalOutcome: 'failed' },
      subtype,
    );
  }
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('claude', line({ type: 'result', subtype: 'unknown' })),
    { activity: 'unknown', terminalOutcome: 'unknown' },
  );
});

test('Claude turn_duration closes an interrupted input without creating a completion outcome', () => {
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('claude', [
      line({
        type: 'assistant',
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', name: 'AskUserQuestion' }],
        },
      }),
      line({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
        },
      }),
      line({ type: 'system', subtype: 'turn_duration' }),
    ].join('\n')),
    { activity: 'waiting_user', terminalOutcome: 'none' },
  );
  assert.equal(parseExternalJsonlActivity('claude', [
    line({ type: 'system', subtype: 'turn_duration' }),
    line({ type: 'user', message: { role: 'user', content: 'new turn' } }),
  ].join('\n')), 'running');
});

test('Claude compact summaries leave the session ready without emitting a reply completion', () => {
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('claude', [
      line({ type: 'system', subtype: 'compact_boundary' }),
      line({
        type: 'user',
        isCompactSummary: true,
        message: { role: 'user', content: 'Compacted conversation context' },
      }),
      line({
        type: 'user',
        isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>internal</local-command-caveat>' },
      }),
      line({
        type: 'user',
        message: { role: 'user', content: '<command-name>/compact</command-name>' },
      }),
      line({
        type: 'user',
        message: { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' },
      }),
    ].join('\n')),
    { activity: 'waiting_user', terminalOutcome: 'none' },
  );
});

test('Claude API overloaded responses are promoted to ERROR evidence', () => {
  const overloaded = {
    type: 'error',
    error: {
      details: null,
      type: 'overloaded_error',
      message: 'Overloaded',
    },
    request_id: 'req_011CdWwUjREwRBPM8SAkFNMR',
  };

  assert.deepEqual(
    parseExternalJsonlActivityEvidence('claude', line(overloaded)),
    { activity: 'waiting_user', terminalOutcome: 'failed' },
  );
  assert.equal(toExternalSessionDisplayActivity({
    status: 'resolved',
    activity: 'waiting_user',
    terminalOutcome: 'failed',
    appSession: null,
    transcriptEnded: false,
  }), 'error');
});

// Shapes recorded from Claude Code 2.1.346 transcripts (paths and ids shortened).
const humanPrompt = (text: string, timestamp = '2026-12-13T09:20:00.000Z') => line({
  type: 'user',
  origin: { kind: 'human' },
  timestamp,
  message: { role: 'user', content: text },
});
const toolCall = (id: string, name: string, input: Record<string, unknown> = {}) => line({
  type: 'assistant',
  message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (id: string, toolUseResult: Record<string, unknown>, timestamp = '2026-12-13T09:26:22.137Z') => line({
  type: 'user',
  timestamp,
  toolUseResult,
  message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: 'started' }] },
});
const backgroundShell = (toolId: string, taskId: string, timestamp?: string) => [
  toolCall(toolId, 'Bash', { command: 'glab ci status --live', run_in_background: true }),
  toolResult(toolId, { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId }, timestamp),
];
const taskNotice = (taskId: string, status?: string) => [
  '<task-notification>',
  `<task-id>${taskId}</task-id>`,
  '<output-file>/tmp/tasks/out.output</output-file>',
  ...(status ? [`<status>${status}</status>`] : ['<event>job lint success</event>']),
  '<summary>Background command "glab ci status" completed (exit code 0)</summary>',
  '</task-notification>',
].join('\n');
const endTurn = (text: string) => [
  line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } }),
  line({ type: 'system', subtype: 'turn_duration' }),
];
const parseLines = (lines: string[], options?: Parameters<typeof parseExternalJsonlActivityEvidence>[2]) => (
  parseExternalJsonlActivityEvidence('claude', lines.join('\n'), options)
);

test('an ended Claude turn reports the background shell it still waits on', () => {
  const waiting = [
    humanPrompt('fix the pipeline'),
    ...backgroundShell('toolu_bg', 'b9bq5devk'),
    ...endTurn('Pushed. Waiting for the pipeline in the background.'),
  ];
  assert.deepEqual(parseLines(waiting), {
    activity: 'waiting_user',
    terminalOutcome: 'reply_ready',
    backgroundTasks: 1,
  });

  // The end arrives as a user row, or queued while the agent is busy.
  const endings = [
    line({
      type: 'user',
      origin: { kind: 'task-notification', producer: 'session-task' },
      message: { role: 'user', content: taskNotice('b9bq5devk', 'completed') },
    }),
    line({ type: 'queue-operation', operation: 'enqueue', content: taskNotice('b9bq5devk', 'failed') }),
    line({ type: 'attachment', attachment: { type: 'queued_command', prompt: taskNotice('b9bq5devk', 'killed') } }),
    toolCall('toolu_stop', 'TaskStop', { task_id: 'b9bq5devk' }),
  ];
  for (const ending of endings) {
    assert.equal(parseLines([...waiting, ending]).backgroundTasks, undefined, ending);
  }

  // A notice without a status (a Monitor event) or for another task ends nothing.
  assert.equal(parseLines([
    ...waiting,
    line({ type: 'queue-operation', operation: 'enqueue', content: taskNotice('b9bq5devk') }),
    line({ type: 'queue-operation', operation: 'enqueue', content: taskNotice('bother000', 'completed') }),
  ]).backgroundTasks, 1);
});

test('Claude waits for asynchronous agents and successfully resumed agents, not finished or failed ones', () => {
  const launched = [
    humanPrompt('check this'),
    toolCall('launch', 'Agent'),
    toolResult('launch', { isAsync: true, status: 'async_launched', agentId: 'worker' }),
    ...endTurn('Working.'),
  ];
  assert.equal(parseLines(launched).backgroundTasks, 1);
  const finished = [...launched, line({ type: 'user', origin: { kind: 'task-notification' },
    message: { role: 'user', content: taskNotice('worker', 'completed') } })];
  assert.equal(parseLines(finished).backgroundTasks, undefined);
  const resumed = [...finished, toolCall('send', 'SendMessage', { to: 'worker' }),
    toolResult('send', { success: true, resumedAgentId: 'worker', revivedAgentId: 'worker' }), ...endTurn('Checking again.')];
  assert.equal(parseLines(resumed).backgroundTasks, 1);
  assert.equal(parseLines([...resumed, toolCall('stop', 'TaskStop', { task_id: 'worker' })]).backgroundTasks, undefined);
  assert.equal(parseLines([...resumed, humanPrompt('unrelated')]).backgroundTasks, undefined);
  for (const result of [{ status: 'completed', agentId: 'worker' }, { success: false, resumedAgentId: 'worker' }]) {
    assert.equal(parseLines([...finished, toolResult('send', result)]).backgroundTasks, undefined);
  }
});

test('an enqueued task result cannot turn the previous intermediate reply into a completion', () => {
  const queued = [humanPrompt('start'), ...backgroundShell('shell', 'task'), ...endTurn('Waiting.'),
    line({ type: 'queue-operation', operation: 'enqueue', content: taskNotice('task', 'completed') })];
  assert.deepEqual(parseLines(queued), { activity: 'running', terminalOutcome: 'none' });
  assert.deepEqual(parseLines([...queued, ...endTurn('Final.')]), { activity: 'waiting_user', terminalOutcome: 'reply_ready' });
});

test('a large tool response cannot hide a pending task from the reply check', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'dodo-background-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const jsonlPath = join(dir, 'activity.jsonl');
  const lines = [humanPrompt('start'), ...backgroundShell('shell', 'task'),
    toolResult('large', { stdout: 'a'.repeat(300_000) }), ...endTurn('Waiting.')];
  const read = async () => {
    await writeFile(jsonlPath, lines.join('\n') + '\n');
    const result = await readExternalSessionActivityEvidenceDetailed({ kind: 'claude', providerSessionId: 'native', jsonlPath });
    assert.equal(result.status, 'resolved');
    return result.evidence;
  };
  assert.equal((await read()).backgroundTasks, 1);
  lines.push(humanPrompt('new'), ...endTurn('Done.'));
  assert.equal((await read()).backgroundTasks, undefined);
});

test('only non-persistent Monitor watches count among tool results with a taskId', () => {
  const monitor = (persistent: boolean) => [
    humanPrompt('watch the deploy'),
    toolCall('toolu_monitor', 'Monitor', { description: 'deploy', timeout_ms: 900000, command: 'poll' }),
    toolResult('toolu_monitor', { taskId: 'bdo93h43f', timeoutMs: 900000, persistent }),
    ...endTurn('Watching the deploy.'),
  ];
  assert.equal(parseLines(monitor(false)).backgroundTasks, 1);
  assert.equal(parseLines(monitor(true)).backgroundTasks, undefined);
  assert.equal(parseLines([
    ...monitor(false),
    line({ type: 'queue-operation', operation: 'enqueue', content: taskNotice('bdo93h43f') }),
  ]).backgroundTasks, 1);
  assert.equal(parseLines([
    ...monitor(false),
    line({ type: 'queue-operation', operation: 'enqueue', content: taskNotice('bdo93h43f', 'completed') }),
  ]).backgroundTasks, undefined);

  // The task list also answers with a `taskId`.
  assert.equal(parseLines([
    humanPrompt('plan it'),
    toolCall('toolu_task', 'TaskUpdate', { taskId: '3', status: 'completed' }),
    toolResult('toolu_task', { success: true, taskId: '3', updatedFields: ['status'] }),
    ...endTurn('Done.'),
  ]).backgroundTasks, undefined);
});

test('a new human prompt or a newer agent process leaves earlier Claude background tasks behind', () => {
  const earlier = [
    humanPrompt('start the dev server', '2026-12-13T08:00:00.000Z'),
    ...backgroundShell('toolu_dev', 'bdevserve', '2026-12-13T08:00:05.000Z'),
    ...endTurn('Dev server is up.'),
  ];
  assert.equal(parseLines(earlier).backgroundTasks, 1);

  const later = [
    ...earlier,
    humanPrompt('now fix the test', '2026-12-13T09:00:00.000Z'),
    ...backgroundShell('toolu_ci', 'bcirun000', '2026-12-13T09:05:00.000Z'),
    ...endTurn('Waiting for CI.'),
  ];
  assert.equal(parseLines(later).backgroundTasks, 1);
  // A notice, an interruption, or a slash command is not a new prompt.
  assert.equal(parseLines([
    ...earlier,
    line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
    line({ type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>' } }),
    line({ type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: taskNotice('bother000', 'completed') } }),
  ]).backgroundTasks, 1);

  // A resumed session runs under a new process; the old one took its tasks along.
  const restartedAtMs = Date.parse('2026-12-13T08:30:00.000Z');
  assert.equal(parseLines(earlier, { agentStartedAtMs: restartedAtMs }).backgroundTasks, undefined);
  assert.equal(parseLines(later, { agentStartedAtMs: restartedAtMs }).backgroundTasks, 1);
});

test('the resolver bounds background tasks by the pane process start and reports their count', async () => {
  let seenStart: number | undefined;
  const resolved = await resolveExternalSessionActivity(
    { kind: 'claude', binding: 'observed', providerSessionId: 'provider-session', startedAtMs: 1_700_000_000_000 },
    {
      getAppSession: () => ({
        session_id: 'app-session',
        project_path: '/workspace/project',
        jsonl_path: '/tmp/transcript.jsonl',
        custom_name: null,
      }),
      readActivityEvidence: async (input) => {
        seenStart = input.agentStartedAtMs;
        return {
          status: 'resolved',
          evidence: {
            activity: 'waiting_user',
            terminalOutcome: 'reply_ready',
            backgroundTasks: 2,
            evidenceCursor: 'cursor',
            evidenceDigest: 'digest',
          },
        };
      },
      readTranscriptEnded: async () => ({ status: 'resolved', transcriptEnded: false }),
    },
  );
  assert.equal(seenStart, 1_700_000_000_000);
  assert.equal(resolved.status === 'resolved' ? resolved.backgroundTasks : null, 2);
});

test('the Claude parser classifies running, waiting, asking, and unknown evidence', () => {
  const jsonlCases = [
    {
      kind: 'claude' as const,
      evidence: {
        running: line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] } }),
        waiting_user: line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [] } }),
        asking_user: line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'AskUserQuestion' }] } }),
        unknown: 'not-json',
      },
    },
  ];

  for (const { kind, evidence } of jsonlCases) {
    for (const [expected, value] of Object.entries(evidence)) {
      assert.equal(parseExternalJsonlActivity(kind, value), expected, kind);
    }
  }

});

test('default app-session lookup resolves qualified session metadata through the project join', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createSession(
      'native-session',
      'claude',
      '/workspace/project',
      'External session',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '/tmp/transcript.jsonl',
    );
    const resolved = await resolveExternalSessionActivity(
      { kind: 'claude', binding: 'observed', providerSessionId: 'native-session' },
      {
        readActivityEvidence: async () => ({
          status: 'resolved',
          evidence: {
            activity: 'waiting_user',
            terminalOutcome: 'reply_ready',
            evidenceCursor: 'cursor',
            evidenceDigest: 'digest',
          },
        }),
        readTranscriptEnded: async () => ({ status: 'resolved', transcriptEnded: false }),
      },
    );
    assert.equal(resolved.status, 'resolved');
    assert.deepEqual(resolved.appSession, {
      session_id: 'native-session',
      project_path: '/workspace/project',
      custom_name: 'External session',
    });
  });
});
test('resolver returns app metadata for readable evidence and fails closed for unavailable sources', async () => {
  const appSession = {
    session_id: 'app-session',
    project_path: '/workspace/project',
    jsonl_path: '/tmp/transcript.jsonl',
    custom_name: 'External session',
  };
  const resolved = await resolveExternalSessionActivity(
    { kind: 'claude', binding: 'observed', providerSessionId: 'provider-session' },
    {
      getAppSession: () => appSession,
      readActivityEvidence: async (input) => {
        assert.equal(input.jsonlPath, appSession.jsonl_path);
        return {
          status: 'resolved',
          evidence: {
            activity: 'waiting_user',
            terminalOutcome: 'reply_ready',
            evidenceCursor: 'test-cursor',
            evidenceDigest: 'test-digest',
          },
        };
      },
      readTranscriptEnded: async () => ({ status: 'resolved', transcriptEnded: false }),
    },
  );
  assert.deepEqual(resolved, {
    status: 'resolved',
    activity: 'waiting_user',
    terminalOutcome: 'reply_ready',
    evidenceCursor: 'test-cursor',
    evidenceDigest: 'test-digest',
    appSession: {
      session_id: appSession.session_id,
      project_path: appSession.project_path,
      custom_name: appSession.custom_name,
    },
    transcriptEnded: false,
  });
  const resolvedJson = JSON.stringify(resolved);
  assert.doesNotMatch(resolvedJson, /provider-session/);
  assert.doesNotMatch(resolvedJson, /\/tmp\/transcript\.jsonl/);

  const unavailableCases: Array<{
    name: string;
    session: { kind: 'claude'; providerSessionId: string };
    dependencies: Parameters<typeof resolveExternalSessionActivity>[1];
    reasonCode: string;
  }> = [
    {
      name: 'app session database',
      session: { kind: 'claude', providerSessionId: 'provider-session' },
      dependencies: {
        getAppSession: () => {
          throw new Error('database unavailable');
        },
      },
      reasonCode: 'app_session_lookup_unavailable',
    },
    {
      name: 'transcript read',
      session: { kind: 'claude', providerSessionId: 'provider-session' },
      dependencies: {
        getAppSession: () => appSession,
        readActivityEvidence: async () => ({
          status: 'unavailable',
          activity: 'unknown',
          reasonCode: 'transcript_read_unavailable',
        }),
        readTranscriptEnded: async () => ({ status: 'resolved', transcriptEnded: false }),
      },
      reasonCode: 'transcript_read_unavailable',
    },
  ];

  for (const unavailableCase of unavailableCases) {
    const result = await resolveExternalSessionActivity(
      { ...unavailableCase.session, binding: 'observed' },
      unavailableCase.dependencies,
    );
    assert.equal(result.status, 'unavailable', unavailableCase.name);
    assert.equal(result.activity, 'unknown', unavailableCase.name);
    assert.equal(result.transcriptEnded, false, unavailableCase.name);
    assert.equal(
      result.status === 'unavailable' ? result.reasonCode : null,
      unavailableCase.reasonCode,
      unavailableCase.name,
    );
  }
});
test('a Claude pane whose transcript is not indexed fails closed', async () => {
  for (const kind of ['claude'] as const) {
    const result = await resolveExternalSessionActivity(
      { kind, binding: 'observed', providerSessionId: `${kind}-native-id` },
      { getAppSession: () => null },
    );
    assert.equal(result.status, 'unavailable', kind);
    assert.equal(result.status === 'unavailable' ? result.reasonCode : null, 'app_session_unavailable', kind);
  }
});

test('file caches invalidate same-size rewrites with preserved mtime', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dodomux-external-activity-'));
  const activityPath = join(directory, 'activity.jsonl');
  const timestamp = new Date('2020-01-01T00:00:00.000Z');

  try {
    assert.deepEqual(
      await readExternalSessionActivityDetailed({
        kind: 'claude',
        providerSessionId: 'provider-session',
        jsonlPath: activityPath,
      }),
      {
        status: 'unavailable',
        activity: 'unknown',
        reasonCode: 'transcript_read_unavailable',
      },
    );

    await writeFile(activityPath, 'not-json\n');
    assert.deepEqual(
      await readExternalSessionActivityDetailed({
        kind: 'claude',
        providerSessionId: 'provider-session',
        jsonlPath: activityPath,
      }),
      { status: 'resolved', activity: 'unknown' },
    );
    const waiting = `${line({ type: 'result', subtype: 'success' })}\n`;
    const running = `${line({ type: 'user' }).padEnd(waiting.length - 1, ' ')}\n`;
    assert.equal(Buffer.byteLength(waiting), Buffer.byteLength(running));

    await writeFile(activityPath, waiting);
    await utimes(activityPath, timestamp, timestamp);
    assert.deepEqual(
      await readExternalSessionActivityDetailed({
        kind: 'claude',
        providerSessionId: 'provider-session',
        jsonlPath: activityPath,
      }),
      { status: 'resolved', activity: 'waiting_user' },
    );

    await writeFile(activityPath, running);
    await utimes(activityPath, timestamp, timestamp);
    assert.deepEqual(
      await readExternalSessionActivityDetailed({
        kind: 'claude',
        providerSessionId: 'provider-session',
        jsonlPath: activityPath,
      }),
      { status: 'resolved', activity: 'running' },
    );

  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test('display activity promotes only confirmed terminal failures to error', () => {
  assert.equal(toExternalSessionDisplayActivity({
    status: 'resolved',
    activity: 'waiting_user',
    terminalOutcome: 'failed',
    appSession: null,
    transcriptEnded: false,
  }), 'error');
  assert.equal(toExternalSessionDisplayActivity({
    status: 'resolved',
    activity: 'waiting_user',
    terminalOutcome: 'reply_ready',
    appSession: null,
    transcriptEnded: false,
  }), 'waiting_user');
  assert.equal(toExternalSessionDisplayActivity({
    status: 'unavailable',
    activity: 'unknown',
    reasonCode: 'transcript_read_unavailable',
    appSession: null,
    transcriptEnded: false,
  }), 'unknown');
});

