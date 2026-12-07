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

test('a candidate or ungraded ID cannot trigger a transcript lookup', async () => {
  for (const binding of ['inferred', undefined] as const) {
    let calls = 0;
    const result = await resolveExternalSessionActivity({ kind: 'codex', providerSessionId: 'candidate', binding }, {
      getAppSession: () => { calls++; return null; },
    });
    assert.equal(calls, 0);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.appSession, null);
  }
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

test('Codex activity uses explicit task lifecycle events and request_user_input', () => {
  assert.equal(parseExternalJsonlActivity('codex', [
    line({ type: 'event_msg', payload: { type: 'task_complete' } }),
    line({ type: 'event_msg', payload: { type: 'task_started' } }),
  ].join('\n')), 'running');
  assert.equal(parseExternalJsonlActivity('codex', line({
    type: 'response_item',
    payload: { type: 'function_call', name: 'request_user_input' },
  })), 'asking_user');
  assert.equal(parseExternalJsonlActivity('codex', line({
    type: 'event_msg',
    payload: { type: 'task_complete' },
  })), 'waiting_user');
});

test('Codex interrupted turns return to READY without a completion or failure outcome', () => {
  const interrupted = {
    type: 'event_msg',
    payload: { type: 'turn_aborted', reason: 'interrupted' },
  };
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('codex', [
      line({ type: 'event_msg', payload: { type: 'task_started' } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'assistant' } }),
      line(interrupted),
    ].join('\n')),
    { activity: 'waiting_user', terminalOutcome: 'none' },
  );
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('codex', line({
      type: 'turn_aborted',
      reason: 'interrupted',
    })),
    { activity: 'waiting_user', terminalOutcome: 'none' },
  );
});

test('all external provider parsers classify running, waiting, asking, and unknown evidence', () => {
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
    {
      kind: 'codex' as const,
      evidence: {
        running: line({ type: 'event_msg', payload: { type: 'task_started' } }),
        waiting_user: line({ type: 'event_msg', payload: { type: 'task_complete' } }),
        asking_user: line({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input' } }),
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

test('Codex asynchronous Question is cleared by terminal outcomes and exact framed replies', () => {
  const question = line({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'AgentMessage',
        id: 'async-1',
        delivery: 'async',
        questions: [{ title: 'Which accelerator?', options: ['CUDA', 'CPU'] }],
      },
    },
  });
  const complete = line({ type: 'event_msg', payload: { type: 'task_complete' } });
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('codex', `${question}\n${complete}`),
    { activity: 'waiting_user', terminalOutcome: 'reply_ready' },
  );
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('codex', `${question}\n${line({ type: 'turn_failed' })}`),
    { activity: 'waiting_user', terminalOutcome: 'failed' },
  );
  assert.deepEqual(
    parseExternalJsonlActivityEvidence('codex', `${question}\n${line({ type: 'turn_aborted' })}`),
    { activity: 'waiting_user', terminalOutcome: 'none' },
  );

  const reply = line({
    type: 'event_msg',
    payload: { type: 'user_message', message: '> Which accelerator?\n\nCUDA' },
  });
  assert.equal(parseExternalJsonlActivity('codex', `${question}\n${reply}`), 'running');

  const responseItemReply = line({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '> Which accelerator?\n\nCUDA' }],
    },
  });
  assert.equal(parseExternalJsonlActivity('codex', `${question}\n${responseItemReply}`), 'running');

  const completedItemReply = line({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'UserMessage',
        content: [{ type: 'text', text: '> Which accelerator?\n\nCUDA' }],
      },
    },
  });
  assert.equal(parseExternalJsonlActivity('codex', `${question}\n${completedItemReply}`), 'running');

  assert.equal(
    parseExternalJsonlActivity('codex', `${complete}\n${question}`),
    'asking_user',
    'a new question after a terminal boundary starts a new pending state',
  );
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
    session: { kind: 'claude' | 'codex'; providerSessionId: string };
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
      name: 'Codex rollout path',
      session: { kind: 'codex', providerSessionId: 'provider-session' },
      dependencies: {
        getAppSession: () => null,
        resolveCodexRolloutPath: async () => {
          throw new Error('path unavailable');
        },
      },
      reasonCode: 'codex_rollout_unavailable',
    },
    {
      name: 'Codex synchronization',
      session: { kind: 'codex', providerSessionId: 'provider-session' },
      dependencies: {
        getAppSession: () => null,
        resolveCodexRolloutPath: async () => '/tmp/rollout.jsonl',
        synchronizeCodexRollout: async () => {
          throw new Error('sync unavailable');
        },
      },
      reasonCode: 'codex_synchronization_unavailable',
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
test('standalone Codex uses the production resolver path while Claude fails closed', async () => {
  const appSession = {
    session_id: 'codex-app',
    project_path: '/workspace/project',
    jsonl_path: '/private/codex.jsonl',
    custom_name: null,
  };
  for (const kind of ['codex'] as const) {
    let appLookups = 0;
    const result = await resolveExternalSessionActivity(
      { kind, binding: 'observed', providerSessionId: `${kind}-native-id` },
      {
        getAppSession: () => {
          appLookups += 1;
          return kind === 'codex' && appLookups > 1 ? appSession : null;
        },
        resolveCodexRolloutPath: async () => '/private/rollout.jsonl',
        synchronizeCodexRollout: async () => undefined,
        readActivityEvidence: async (input) => {
          assert.equal(input.jsonlPath, kind === 'codex' ? appSession.jsonl_path : null, kind);
          return {
            status: 'resolved',
            evidence: {
              activity: 'waiting_user',
              terminalOutcome: 'reply_ready',
              evidenceCursor: `${kind}-cursor`,
              evidenceDigest: `${kind}-digest`,
            },
          };
        },
        readTranscriptEnded: async () => ({ status: 'resolved', transcriptEnded: false }),
      },
    );
    assert.equal(result.status, 'resolved', kind);
    assert.equal(result.terminalOutcome, 'reply_ready', kind);
    assert.doesNotMatch(JSON.stringify(result), /native-id|\/private\//, kind);
  }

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

