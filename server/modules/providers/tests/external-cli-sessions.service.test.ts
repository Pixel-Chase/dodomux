import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  applyInferredProviderSessionIds,
  assignFreshCodexThreadIds,
  assignFreshIndexedProviderSessionIds,
  assignUniqueIndexedProviderSessionIds,
  classifyExternalSessions,
  claudeReceiptPaneLocation,
  buildExternalCliTmuxSpawnArgs,
  externalCliFullAccessArgs,
  spawnExternalCliSession,
  buildExternalCliRuntimePath,
  createExternalCliSessionDiscovery,
  createExternalCliSessionInferenceRetryBackoff,
  extractCodexThreadIdFromRolloutPath,
  extractCodexResumeThreadId,
  extractExternalResumeSessionId,
  extractContainedTranscriptSessionId,
  isCodexRuntimeProcess,
  isClaudeRuntimeProcess,
  isRunningProcess,
  normalizeExternalPaneOutput,
  parseClaudeRuntimeSession,
  parseExternalPanes,
  parseProcessStartTime,
  parsePsTree,
  selectClaudePaneReceipt,
  selectObservedCodexThread,
  selectParkedClaudeReceipt,
  selectPrimaryCodexProcessPid,
  resolveExternalCliExecutable,
  withoutNodeModulesBins,
} from '@/modules/providers/services/external-cli-sessions.service.js';
import { inferClaudeSessionIds } from '@/modules/providers/services/external-cli-sessions/provider-runtime-inference.js';

const TMUX_SOCKET_PATH = '/tmp/tmux-1000/default';

function tmux(sessionId: string, windowId: string, paneId: string) {
  return { socketPath: TMUX_SOCKET_PATH, sessionId, windowId, paneId };
}

function tmuxTargetKey(identity: { socketPath: string; sessionId: string; windowId: string; paneId: string }) {
  return `${identity.socketPath}\0${identity.sessionId}\0${identity.windowId}\0${identity.paneId}`;
}
test('external CLI discovery distinguishes an unavailable scan from a confirmed empty result', async () => {
  const emptyDiscovery = createExternalCliSessionDiscovery({
    discover: async () => ({ ok: true, sessions: [] }),
  });
  assert.deepEqual(await emptyDiscovery.getExternalCliSessionsDetailed(), {
    ok: true,
    sessions: [],
  });
  assert.deepEqual(await emptyDiscovery.getExternalCliSessions(), []);

  const unavailableDiscovery = createExternalCliSessionDiscovery({
    discover: async () => {
      throw new Error('tmux unavailable');
    },
  });
  assert.deepEqual(await unavailableDiscovery.getExternalCliSessionsDetailed(), {
    ok: false,
    sessions: [],
  });
  assert.deepEqual(await unavailableDiscovery.getExternalCliSessions(), []);
});

test('external CLI discovery refreshes only after its one-second TTL expires', async () => {
  let nowMs = 1_000;
  let scanCount = 0;
  const discovery = createExternalCliSessionDiscovery({
    now: () => nowMs,
    discover: async () => {
      scanCount += 1;
      return { ok: true, sessions: [] };
    },
  });

  await discovery.getExternalCliSessionsDetailed();
  await discovery.getExternalCliSessionsDetailed();
  nowMs += 999;
  await discovery.getExternalCliSessionsDetailed();
  assert.equal(scanCount, 1);

  nowMs += 1;
  await discovery.getExternalCliSessionsDetailed();
  assert.equal(scanCount, 2);
});

test('fresh detailed discovery bypasses a completed display-cache result', async () => {
  let freshScans = 0;
  const freshSession = {
    tmuxName: 'fresh',
    tmux: tmux('$8', '@8', '%8'),
    kind: 'shell' as const,
  };
  const discovery = createExternalCliSessionDiscovery({
    discover: async () => ({ ok: true, sessions: [] }),
    discoverFresh: async () => {
      freshScans += 1;
      return { ok: true, sessions: [freshSession] };
    },
  });

  assert.deepEqual(await discovery.getExternalCliSessionsDetailed(), {
    ok: true,
    sessions: [],
  });
  assert.deepEqual(await discovery.getExternalCliSessionsDetailedFresh(), {
    ok: true,
    sessions: [freshSession],
  });
  assert.equal(freshScans, 1);
});

test('external CLI discovery shares one in-flight scan across concurrent callers', async () => {
  let scanCount = 0;
  let releaseScan!: () => void;
  const scanPending = new Promise<void>((resolve) => {
    releaseScan = resolve;
  });
  const discovery = createExternalCliSessionDiscovery({
    discover: async () => {
      scanCount += 1;
      await scanPending;
      return { ok: true, sessions: [] };
    },
  });

  const first = discovery.getExternalCliSessionsDetailed();
  const second = discovery.getExternalCliSessionsDetailed();
  await Promise.resolve();
  assert.equal(scanCount, 1);

  releaseScan();
  assert.deepEqual(await first, { ok: true, sessions: [] });
  assert.deepEqual(await second, { ok: true, sessions: [] });
});

test('external CLI inference backs off unresolved panes and invalidates resolved or restarted generations', () => {
  let nowMs = 0;
  const retryBackoff = createExternalCliSessionInferenceRetryBackoff({
    now: () => nowMs,
  });
  const unresolved = {
    tmuxName: 'claude',
    tmux: tmux('$901', '@901', '%901'),
    kind: 'claude' as const,
    agentPid: 901,
    startedAtMs: 1_000,
  };

  assert.deepEqual(retryBackoff.attemptableSessions([unresolved]), [unresolved]);
  retryBackoff.recordResults([unresolved], [unresolved]);
  nowMs = 29_999;
  assert.deepEqual(retryBackoff.attemptableSessions([unresolved]), []);

  const resolved = { ...unresolved, providerSessionId: 'claude-session-901' };
  retryBackoff.recordResults([resolved], []);
  assert.deepEqual(retryBackoff.attemptableSessions([unresolved]), [unresolved]);

  retryBackoff.recordResults([unresolved], [unresolved]);
  const restarted = { ...unresolved, agentPid: 902, startedAtMs: 2_000 };
  assert.deepEqual(retryBackoff.attemptableSessions([restarted]), [restarted]);
});

test('parseProcessStartTime reads the portable ps lstart format used on macOS', () => {
  assert.equal(
    parseProcessStartTime('Wed Jul 22 23:16:35 2026\n'),
    new Date('2026-07-22T23:16:35').getTime(),
  );
  assert.equal(parseProcessStartTime('not a process time'), null);
});

test('Codex process selection accepts the npm wrapper and native child pair', () => {
  assert.equal(isCodexRuntimeProcess({
    comm: 'node',
    args: 'node /opt/homebrew/bin/codex',
  }), true);
  assert.equal(isCodexRuntimeProcess({
    comm: '/opt/homebrew/li',
    args: '/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/bin/codex',
  }), true);
  assert.equal(selectPrimaryCodexProcessPid([89009, 89076]), 89009);
  assert.equal(selectPrimaryCodexProcessPid([]), null);
});

test('Claude receipt inference recognizes argv-wrapped Claude runtimes', () => {
  assert.equal(isClaudeRuntimeProcess({
    comm: 'node',
    args: 'node /opt/homebrew/bin/claude --resume session-id',
  }), true);
  assert.equal(isClaudeRuntimeProcess({
    comm: 'node',
    args: 'node /opt/homebrew/bin/codex',
  }), false);
});

test('external CLI resolution excludes app-local npm shims', async () => {
  const searchPath = [
    '/app/node_modules/.bin',
    '/Users/test/.local/bin',
    '/opt/homebrew/bin',
  ].join(':');
  assert.equal(
    withoutNodeModulesBins(searchPath),
    ['/Users/test/.local/bin', '/opt/homebrew/bin'].join(':'),
  );

  const checked: string[] = [];
  const resolved = await resolveExternalCliExecutable('codex', {
    path: searchPath,
    platform: 'darwin',
    isExecutable: async (candidate) => {
      checked.push(candidate);
      return candidate === '/opt/homebrew/bin/codex';
    },
  });

  assert.equal(resolved, '/opt/homebrew/bin/codex');
  assert.deepEqual(checked, [
    '/Users/test/.local/bin/codex',
    '/opt/homebrew/bin/codex',
  ]);
});

test('external CLI runtime PATH restores user Node and Bun launchers under systemd', () => {
  assert.equal(
    buildExternalCliRuntimePath(
      ['/app/node_modules/.bin', '/usr/bin'].join(':'),
      '/home/test',
      '/opt/node/bin/node',
      '/custom/bin/codex',
    ),
    [
      '/custom/bin',
      '/home/test/.local/bin',
      '/home/test/.bun/bin',
      '/home/test/.cargo/bin',
      '/home/test/.npm-global/bin',
      '/opt/node/bin',
      '/usr/bin',
    ].join(':'),
  );
});

test('detached external CLI spawns receive a stable initial terminal grid', () => {
  assert.deepEqual(
    buildExternalCliTmuxSpawnArgs(
      '/home/user/.local/bin/codex',
      'probe',
      '/workspace',
      '/runtime/bin:/usr/bin',
    ),
    [
      'new-session', '-d',
      '-x', '120', '-y', '40',
      '-e', 'PATH=/runtime/bin:/usr/bin',
      '-s', 'probe',
      '-c', '/workspace',
      '/usr/bin/env', 'PATH=/runtime/bin:/usr/bin', '/home/user/.local/bin/codex',
    ],
  );
});

test('full-access startup uses only the audited interactive CLI flags', () => {
  const fullAccessClis = ['claude', 'codex'] as const;
  assert.deepEqual(
    Object.fromEntries(fullAccessClis.map((cli) => [
      cli,
      externalCliFullAccessArgs(cli, true),
    ])),
    {
      claude: ['--dangerously-skip-permissions'],
      codex: ['--dangerously-bypass-approvals-and-sandbox'],
    },
  );
  assert.deepEqual(externalCliFullAccessArgs('codex', false), []);
  assert.throws(
    () => externalCliFullAccessArgs('cursor' as never, true),
    /does not support full-access interactive startup/,
  );
  assert.deepEqual(
    buildExternalCliTmuxSpawnArgs(
      '/home/user/.local/bin/codex',
      'probe',
      '/workspace',
      '/runtime/bin:/usr/bin',
      externalCliFullAccessArgs('codex', true),
    ).slice(-2),
    ['/home/user/.local/bin/codex', '--dangerously-bypass-approvals-and-sandbox'],
  );
});

test('normalizeExternalPaneOutput removes control bytes and bounds the pane tail', () => {
  assert.equal(
    normalizeExternalPaneOutput('old\r\n\u0000Trust this folder?\u0007\n1. Yes\n', 24),
    'Trust this folder?\n1. Yes'.slice(-24),
  );
});

test('normalizeExternalPaneOutput preserves SGR colors while removing unsafe controls', () => {
  assert.equal(
    normalizeExternalPaneOutput('\u001b[38;5;33mBlue\u001b[0m\u0000\u0007\n'),
    '\u001b[38;5;33mBlue\u001b[0m',
  );
});

test('extractContainedTranscriptSessionId accepts only JSONL transcripts under the provider root', () => {
  const id = '019f8d69-4efd-7000-a246-c93853b87288';
  assert.equal(
    extractContainedTranscriptSessionId(
      '/home/user/.omp/agent/sessions',
      `/home/user/.omp/agent/sessions/-workspace-app/start_${id}.jsonl`,
    ),
    id,
  );
  assert.equal(
    extractContainedTranscriptSessionId(
      '/home/user/.omp/agent/sessions',
      `/home/user/.omp/agent/other/start_${id}.jsonl`,
    ),
    null,
  );
  assert.equal(
    extractContainedTranscriptSessionId(
      '/home/user/.omp/agent/sessions',
      '/home/user/.omp/agent/sessions/-workspace-app/not-a-session.jsonl',
    ),
    null,
  );
});
test('parseExternalPanes splits exact identity<TAB>name<TAB>pid<TAB>pane_current_command', () => {
  const out = parseExternalPanes('/tmp/tmux-1000/default\t$113501\t@113501\t%113501\tpatina\t113501\tclaude\t\t\t\t\n/tmp/tmux-1000/default\t$360992\t@360992\t%360992\ttest\t360992\tnode\t\t\t\t\n\nbad-line\n');
  assert.deepEqual(out, [
    { name: 'patina', tmux: tmux('$113501', '@113501', '%113501'), pid: 113501, command: 'claude' },
    { name: 'test', tmux: tmux('$360992', '@360992', '%360992'), pid: 360992, command: 'node' },
  ]);
});

test('parseExternalPanes reads DodoMux provider/session tags for freshly spawned panes', () => {
  const out = parseExternalPanes(
    '/tmp/tmux-1000/default\t$710\t@710\t%710\tcodex-work\t710\tnode\t\t/workspace\tcodex\t019f848f_ff71_77f0\t1\n'
    + '/tmp/tmux-1000/default\t$711\t@711\t%711\tomp-work\t711\tnode\t\t/workspace\tomp\t019f848f_ff71_77f1\t\n',
  );
  assert.deepEqual(out, [{
    name: 'codex-work',
    tmux: tmux('$710', '@710', '%710'),
    pid: 710,
    command: 'node',
    cwd: '/workspace',
    taggedKind: 'codex',
    taggedSessionId: '019f848f_ff71_77f0',
    fullAccess: true,
  }, {
    // A tag for an agent DodoMux does not support is ignored.
    name: 'omp-work',
    tmux: tmux('$711', '@711', '%711'),
    pid: 711,
    command: 'node',
    cwd: '/workspace',
    taggedSessionId: '019f848f_ff71_77f1',
  }]);
});

test('parseExternalPanes reads transcript id and cwd from the extended tmux format', () => {
  const out = parseExternalPanes(
    '/tmp/tmux-1000/default\t$700\t@700\t%700\tnative\t700\tnode\t\t/workspace\t\t\n/tmp/tmux-1000/default\t$701\t@701\t%701\tmobile\t701\tnode\t019f848f-ff71-77f0-8623-08625d24f037\t/workspace/mobile\t\t\n',
  );
  assert.deepEqual(out, [
    { name: 'native', tmux: tmux('$700', '@700', '%700'), pid: 700, command: 'node', cwd: '/workspace' },
    {
      name: 'mobile',
      tmux: tmux('$701', '@701', '%701'),
      pid: 701,
      command: 'node',
      codexThreadId: '019f848f-ff71-77f0-8623-08625d24f037',
      cwd: '/workspace/mobile',
    },
  ]);
});

test('assignFreshCodexThreadIds pairs fresh threads one-to-one by cwd and start time', () => {
  const assigned = assignFreshCodexThreadIds(
    [
      { targetKey: tmuxTargetKey(tmux('$101', '@101', '%101')), cwd: '/workspace', startedAtMs: 1_000 },
      { targetKey: tmuxTargetKey(tmux('$102', '@102', '%102')), cwd: '/workspace', startedAtMs: 2_000 },
      { targetKey: tmuxTargetKey(tmux('$103', '@103', '%103')), cwd: '/other', startedAtMs: 1_500 },
    ],
    [
      { id: 'thread-first', cwd: '/workspace', createdAtMs: 1_100 },
      { id: 'thread-other', cwd: '/other', createdAtMs: 1_600 },
      { id: 'thread-second', cwd: '/workspace', createdAtMs: 2_100 },
      { id: 'unrelated', cwd: '/missing', createdAtMs: 2_200 },
    ],
  );
  assert.deepEqual([...assigned], [
    [tmuxTargetKey(tmux('$101', '@101', '%101')), 'thread-first'],
    [tmuxTargetKey(tmux('$103', '@103', '%103')), 'thread-other'],
    [tmuxTargetKey(tmux('$102', '@102', '%102')), 'thread-second'],
  ]);
});

test('assignFreshCodexThreadIds ignores threads outside the launch window', () => {
  const assigned = assignFreshCodexThreadIds(
    [{ targetKey: tmuxTargetKey(tmux('$104', '@104', '%104')), cwd: '/workspace', startedAtMs: 1_000 }],
    [{ id: 'too-late', cwd: '/workspace', createdAtMs: 2_001 }],
    1_000,
  );
  assert.equal(assigned.size, 0);
});

test('extractCodexThreadIdFromRolloutPath accepts only contained rollout JSONL files', () => {
  const id = '019fb3d1-08f9-7ab0-a87e-5986efb405d4';
  assert.equal(
    extractCodexThreadIdFromRolloutPath(
      `/home/user/.codex/sessions/2026/07/31/rollout-2026-07-31T01-17-28-${id}.jsonl`,
      '/home/user/.codex/sessions',
    ),
    id,
  );
  assert.equal(
    extractCodexThreadIdFromRolloutPath(
      `/home/user/other/rollout-2026-07-31T01-17-28-${id}.jsonl`,
      '/home/user/.codex/sessions',
    ),
    null,
  );
  assert.equal(
    extractCodexThreadIdFromRolloutPath(
      `/home/user/.codex/sessions/2026/07/31/not-a-rollout-${id}.jsonl`,
      '/home/user/.codex/sessions',
    ),
    null,
  );
});

test('selectObservedCodexThread follows new and resumed rollouts without a launch window', () => {
  const processKey = 'pane-process-generation';
  const first = selectObservedCodexThread({
    processKey,
    threads: [{ id: 'old', modifiedAtMs: 10 }],
  });
  assert.equal(first.selectedId, 'old');

  const opened = selectObservedCodexThread({
    processKey,
    threads: [
      { id: 'old', modifiedAtMs: 10 },
      { id: 'new-days-later', modifiedAtMs: 20 },
    ],
    previous: first,
  });
  assert.equal(opened.selectedId, 'new-days-later');

  const resumedOld = selectObservedCodexThread({
    processKey,
    threads: [
      { id: 'old', modifiedAtMs: 30 },
      { id: 'new-days-later', modifiedAtMs: 20 },
    ],
    previous: opened,
  });
  assert.equal(resumedOld.selectedId, 'old');
});

test('selectObservedCodexThread resets state for a restarted process generation', () => {
  const previous = selectObservedCodexThread({
    processKey: 'old-process',
    threads: [{ id: 'old-thread', modifiedAtMs: 100 }],
  });
  const restarted = selectObservedCodexThread({
    processKey: 'new-process',
    threads: [
      { id: 'old-thread', modifiedAtMs: 100 },
      { id: 'new-thread', modifiedAtMs: 200 },
    ],
    previous,
  });
  assert.equal(restarted.selectedId, 'new-thread');
});

test('selectObservedCodexThread prefers current file activity over a stale launch hint', () => {
  const selected = selectObservedCodexThread({
    processKey: 'live-process',
    launchThreadId: 'stale-tag',
    threads: [
      { id: 'stale-tag', modifiedAtMs: 100 },
      { id: 'current-thread', modifiedAtMs: 200 },
    ],
  });
  assert.equal(selected.selectedId, 'current-thread');
});

test('runtime transcript evidence overrides stale tags but fallback inference does not', () => {
  const session = {
    tmuxName: 'codex',
    tmux: tmux('$105', '@105', '%105'),
    kind: 'codex' as const,
    providerSessionId: 'stale-tag',
  };
  const targetKey = tmuxTargetKey(session.tmux);
  assert.equal(
    applyInferredProviderSessionIds(
      [session],
      new Map([[targetKey, 'runtime-thread']]),
      new Set([targetKey]),
    )[0].providerSessionId,
    'runtime-thread',
  );
  assert.equal(
    applyInferredProviderSessionIds(
      [session],
      new Map([[targetKey, 'fresh-fallback']]),
    )[0].providerSessionId,
    'stale-tag',
  );
});

test('applied ids carry a binding grade: process-scoped sources are observed, cwd/time guesses are inferred', () => {
  const session = { tmuxName: 'omp', tmux: tmux('$106', '@106', '%106'), kind: 'omp' as const, cwd: '/workspace' };
  const targetKey = tmuxTargetKey(session.tmux);
  const observed = applyInferredProviderSessionIds([session], new Map([[targetKey, 'open-transcript']]), new Set([targetKey]))[0];
  assert.equal(observed.providerSessionId, 'open-transcript');
  assert.equal(observed.binding, 'observed');
  const inferred = applyInferredProviderSessionIds([session], new Map([[targetKey, 'recent-in-cwd']]))[0];
  assert.equal(inferred.providerSessionId, 'recent-in-cwd');
  assert.equal(inferred.binding, 'inferred');
  // A runtime observation upgrades an inferred link; a later guess never downgrades an observed one.
  const upgraded = applyInferredProviderSessionIds([inferred], new Map([[targetKey, 'open-transcript']]), new Set([targetKey]))[0];
  assert.equal(upgraded.binding, 'observed');
  const kept = applyInferredProviderSessionIds([observed], new Map([[targetKey, 'recent-in-cwd']]))[0];
  assert.deepEqual([kept.providerSessionId, kept.binding], ['open-transcript', 'observed']);
  // A connection issue strips the id and its grade together.
  const broken = applyInferredProviderSessionIds([{ ...inferred, connectionIssue: 'socket_unreachable' as never }], new Map())[0];
  assert.equal('providerSessionId' in broken || 'binding' in broken, false);
});

test('assignFreshIndexedProviderSessionIds pairs unique disk transcripts newest-first', () => {
  const assigned = assignFreshIndexedProviderSessionIds(
    [
      { tmuxName: 'first', tmux: tmux('$201', '@201', '%201'), kind: 'omp', cwd: '/workspace', startedAtMs: 10_000 },
      { tmuxName: 'second', tmux: tmux('$202', '@202', '%202'), kind: 'omp', cwd: '/workspace', startedAtMs: 20_000 },
    ],
    [
      { id: 'session-first', kind: 'omp', cwd: '/workspace', createdAtMs: 10_500, diskDiscovered: true },
      { id: 'session-second', kind: 'omp', cwd: '/workspace', createdAtMs: 20_500, diskDiscovered: true },
    ],
    60_000,
    30_000,
  );
  assert.deepEqual([...assigned], [
    [tmuxTargetKey(tmux('$202', '@202', '%202')), 'session-second'],
    [tmuxTargetKey(tmux('$201', '@201', '%201')), 'session-first'],
  ]);
});

test('assignFreshIndexedProviderSessionIds rejects stale, app-created, and ambiguous candidates', () => {
  const process = [{ tmuxName: 'work', tmux: tmux('$301', '@301', '%301'), kind: 'opencode' as const, cwd: '/workspace', startedAtMs: 10_000 }];
  assert.equal(assignFreshIndexedProviderSessionIds(process, [
    { id: 'stale', kind: 'opencode', cwd: '/workspace', createdAtMs: 8_000, diskDiscovered: true },
    { id: 'app-row', kind: 'opencode', cwd: '/workspace', createdAtMs: 10_500, diskDiscovered: false },
  ], 60_000, 30_000).size, 0);

  assert.equal(assignFreshIndexedProviderSessionIds(process, [
    { id: 'candidate-a', kind: 'opencode', cwd: '/workspace', createdAtMs: 10_500, diskDiscovered: true },
    { id: 'candidate-b', kind: 'opencode', cwd: '/workspace', createdAtMs: 11_000, diskDiscovered: true },
  ], 60_000, 30_000).size, 0);
});

test('assignUniqueIndexedProviderSessionIds binds one late transcript to one long-running TUI', () => {
  const process = [{
    tmuxName: 'opencode',
    tmux: tmux('$302', '@302', '%302'),
    kind: 'opencode' as const,
    cwd: '/workspace',
    startedAtMs: 10_000,
  }];
  const assigned = assignUniqueIndexedProviderSessionIds(process, [{
    id: 'late-session',
    kind: 'opencode',
    cwd: '/workspace',
    createdAtMs: 80_000,
    diskDiscovered: true,
  }], new Map(), 90_000);
  assert.equal(assigned.get(tmuxTargetKey(process[0].tmux)), 'late-session');
});

test('assignUniqueIndexedProviderSessionIds rejects candidates with missing or tied update evidence', () => {
  const process = [{
    tmuxName: 'opencode',
    tmux: tmux('$303', '@303', '%303'),
    kind: 'opencode' as const,
    cwd: '/workspace',
    startedAtMs: 10_000,
  }];
  assert.equal(assignUniqueIndexedProviderSessionIds(process, [
    { id: 'session-a', kind: 'opencode', cwd: '/workspace', createdAtMs: 80_000, diskDiscovered: true },
    { id: 'session-b', kind: 'opencode', cwd: '/workspace', createdAtMs: 81_000, diskDiscovered: true },
  ], new Map(), 90_000).size, 0);

  assert.equal(assignUniqueIndexedProviderSessionIds(process, [
    {
      id: 'session-a',
      kind: 'opencode',
      cwd: '/workspace',
      createdAtMs: 80_000,
      updatedAtMs: 89_000,
      diskDiscovered: true,
    },
    {
      id: 'session-b',
      kind: 'opencode',
      cwd: '/workspace',
      createdAtMs: 81_000,
      updatedAtMs: 89_000,
      diskDiscovered: true,
    },
  ], new Map(), 90_000).size, 0);
});

test('assignUniqueIndexedProviderSessionIds refuses recency inference across concurrent TUIs in one cwd', () => {
  const processes = [
    {
      tmuxName: 'opencode-a',
      tmux: tmux('$305', '@305', '%305'),
      kind: 'opencode' as const,
      cwd: '/workspace',
      startedAtMs: 10_000,
    },
    {
      tmuxName: 'opencode-b',
      tmux: tmux('$306', '@306', '%306'),
      kind: 'opencode' as const,
      cwd: '/workspace',
      startedAtMs: 20_000,
    },
  ];
  const sessions = [
    {
      id: 'session-a',
      kind: 'opencode' as const,
      cwd: '/workspace',
      createdAtMs: 80_000,
      updatedAtMs: 88_000,
      diskDiscovered: true,
    },
    {
      id: 'session-b',
      kind: 'opencode' as const,
      cwd: '/workspace',
      createdAtMs: 81_000,
      updatedAtMs: 89_000,
      diskDiscovered: true,
    },
  ];

  assert.equal(assignUniqueIndexedProviderSessionIds(processes, sessions, new Map(), 90_000).size, 0);
});

test('assignUniqueIndexedProviderSessionIds counts fresh and direct peers before late inference', () => {
  const unresolved = {
    tmuxName: 'opencode-unresolved',
    tmux: tmux('$307', '@307', '%307'),
    kind: 'opencode' as const,
    cwd: '/workspace',
    startedAtMs: 10_000,
  };
  const freshPeer = {
    tmuxName: 'opencode-fresh',
    tmux: tmux('$308', '@308', '%308'),
    kind: 'opencode' as const,
    cwd: '/workspace',
    startedAtMs: 20_000,
  };
  const candidate = {
    id: 'late-session',
    kind: 'opencode' as const,
    cwd: '/workspace',
    createdAtMs: 80_000,
    updatedAtMs: 89_000,
    diskDiscovered: true,
  };
  const freshTargetKey = tmuxTargetKey(freshPeer.tmux);
  const withFreshPeer = assignUniqueIndexedProviderSessionIds(
    [unresolved, freshPeer],
    [candidate],
    new Map([[freshTargetKey, 'fresh-session']]),
    90_000,
  );
  assert.equal(withFreshPeer.get(tmuxTargetKey(unresolved.tmux)), undefined);
  assert.equal(withFreshPeer.get(freshTargetKey), 'fresh-session');

  const directPeer = { ...freshPeer, providerSessionId: 'direct-session' };
  const withDirectPeer = assignUniqueIndexedProviderSessionIds(
    [unresolved],
    [candidate],
    new Map(),
    90_000,
    [unresolved, directPeer],
  );
  assert.equal(withDirectPeer.size, 0);
});

test('assignUniqueIndexedProviderSessionIds limits updated-time tie-breaking to OpenCode', () => {
  for (const kind of ['cursor', 'omp'] as const) {
    const process = {
      tmuxName: kind,
      tmux: tmux(`$${kind}`, `@${kind}`, `%${kind}`),
      kind,
      cwd: '/workspace',
      startedAtMs: 10_000,
    };
    const candidates = [
      {
        id: `${kind}-older`,
        kind,
        cwd: '/workspace',
        createdAtMs: 80_000,
        updatedAtMs: 88_000,
        diskDiscovered: true,
      },
      {
        id: `${kind}-newer`,
        kind,
        cwd: '/workspace',
        createdAtMs: 81_000,
        updatedAtMs: 89_000,
        diskDiscovered: true,
      },
    ];

    assert.equal(assignUniqueIndexedProviderSessionIds([process], candidates, new Map(), 90_000).size, 0);
  }
});

test('parsePsTree parses pid,ppid,comm rows and tolerates the header', () => {
  const out = parsePsTree('    PID    PPID COMM\n      1       0 systemd\n 360992    1278 node\n1731394 1731329 codex\n');
  assert.deepEqual(out, [
    { pid: 1, ppid: 0, comm: 'systemd' },
    { pid: 360992, ppid: 1278, comm: 'node' },
    { pid: 1731394, ppid: 1731329, comm: 'codex' },
  ]);
});

test('parsePsTree optionally preserves argv from ps args', () => {
  const out = parsePsTree(' 700 100 bun bun /home/user/.bun/bin/gjc\n');
  assert.deepEqual(out, [
    { pid: 700, ppid: 100, comm: 'bun', args: 'bun /home/user/.bun/bin/gjc' },
  ]);
});

test('extractCodexResumeThreadId reads native `codex resume <uuid>` argv', () => {
  assert.equal(
    extractCodexResumeThreadId('node /home/user/bin/codex resume 019f7b07-3def-7501-a53f-f519c88dd722'),
    '019f7b07-3def-7501-a53f-f519c88dd722',
  );
  assert.equal(extractCodexResumeThreadId('codex --remote ws://127.0.0.1:4518'), null);
});

test('extractExternalResumeSessionId recognizes the Claude and Codex resume forms', () => {
  assert.equal(
    extractExternalResumeSessionId('claude', 'claude --resume 92869134-b4df-453e-b3a6-ed1d750d69d9'),
    '92869134-b4df-453e-b3a6-ed1d750d69d9',
  );
  assert.equal(
    extractExternalResumeSessionId('codex', 'codex resume 019f7b07-3def-7501-a53f-f519c88dd722'),
    '019f7b07-3def-7501-a53f-f519c88dd722',
  );
  assert.equal(extractExternalResumeSessionId('claude', 'claude --version'), null);
  assert.equal(extractExternalResumeSessionId('codex', 'codex --resume 019f848f_ff71_77f0'), null);
});

test('parseClaudeRuntimeSession accepts the PID-bound native Claude receipt', () => {
  const sessionId = '92869134-b4df-453e-b3a6-ed1d750d69d9';
  assert.deepEqual(
    parseClaudeRuntimeSession({
      pid: 1443735,
      sessionId,
      cwd: '/workspace/project',
      kind: 'interactive',
    }, 1443735),
    {
      sessionId,
      cwd: '/workspace/project',
      kind: 'interactive',
      tmux: null,
      jobId: null,
      parkedJobId: null,
      procStart: null,
    },
  );
  assert.equal(
    parseClaudeRuntimeSession({ pid: 1443736, sessionId, cwd: '/workspace/project' }, 1443735),
    null,
  );
  assert.equal(
    parseClaudeRuntimeSession({ pid: 1443735, sessionId: '../../bad', cwd: '/workspace/project' }, 1443735),
    null,
  );
});

test('parseClaudeRuntimeSession keeps the pane identity, generation and parked job of a receipt', () => {
  const sessionId = '423c8f5f-26f3-4f94-8488-7f84e00eeead';
  assert.deepEqual(
    parseClaudeRuntimeSession({
      pid: 3864372,
      sessionId,
      cwd: '/workspace/project',
      kind: 'interactive',
      tmux: 'Topk-Design:@19.%19',
      parkedJobId: 'b5f0de92',
      procStart: '70737698',
    }, 3864372),
    {
      sessionId,
      cwd: '/workspace/project',
      kind: 'interactive',
      tmux: 'Topk-Design:@19.%19',
      jobId: null,
      parkedJobId: 'b5f0de92',
      procStart: '70737698',
    },
  );
  // Optional evidence a build writes in an unusable shape degrades to null;
  // the pid-bound receipt itself stays valid.
  const malformed = parseClaudeRuntimeSession({
    pid: 3864372,
    sessionId,
    cwd: '/workspace/project',
    kind: 'detached',
    tmux: 'Topk-Design',
    parkedJobId: '../../escape',
    procStart: 'not-a-tick',
  }, 3864372);
  assert.deepEqual(
    malformed,
    { sessionId, cwd: '/workspace/project', kind: null, tmux: null, jobId: null, parkedJobId: null, procStart: null },
  );
});

test('claudeReceiptPaneLocation is the window and pane part of the name Claude writes into its receipt', () => {
  // Claude writes `Topk-Design:@19.%19`; the session part is a startup snapshot.
  assert.equal(claudeReceiptPaneLocation({ tmux: tmux('$19', '@19', '%19') }), '@19.%19');
});

function claudeReceipt(
  pid: number,
  overrides: Partial<{
    sessionId: string;
    cwd: string;
    kind: 'interactive' | 'bg' | null;
    tmux: string | null;
    jobId: string | null;
    parkedJobId: string | null;
    procStart: string | null;
  }> = {},
) {
  return {
    pid,
    receipt: {
      sessionId: '423c8f5f-26f3-4f94-8488-7f84e00eeead',
      cwd: '/workspace/project',
      kind: 'interactive' as 'interactive' | 'bg' | null,
      tmux: null as string | null,
      jobId: null as string | null,
      parkedJobId: null as string | null,
      procStart: null as string | null,
      ...overrides,
    },
  };
}

test('selectClaudePaneReceipt picks the pane owner out of a subtree of background runtimes', () => {
  // A Claude pane that spawned its daemon holds a receipt per runtime: the TUI,
  // the daemon, and every background pty host. Only the TUI names the pane.
  const owner = claudeReceipt(3864372, { tmux: 'Topk-Design:@19.%19', parkedJobId: 'b5f0de92' });
  const selected = selectClaudePaneReceipt({
    paneLocation: '@19.%19',
    runtimePidCount: 7,
    candidates: [
      claudeReceipt(3871559, { kind: 'bg', jobId: 'b5f0de92', sessionId: '149bf64c-47ff-4ffd-af56-7476b7d91681' }),
      owner,
      claudeReceipt(3871564, { kind: 'bg', jobId: '3c486c2a', sessionId: '3c486c2a-5fb8-4153-8a0c-279f3947ebe0' }),
    ],
  });
  assert.equal(selected, owner);
});

test('selectClaudePaneReceipt keeps the single-runtime rule for receipts without a pane identity', () => {
  const legacy = claudeReceipt(1443735);
  assert.equal(
    selectClaudePaneReceipt({ paneLocation: '@1.%1', runtimePidCount: 1, candidates: [legacy] }),
    legacy,
  );
  // More than one runtime and nothing claiming the pane stays unresolved, so
  // the pane falls back to verified terminal attach.
  assert.equal(
    selectClaudePaneReceipt({
      paneLocation: '@1.%1',
      runtimePidCount: 2,
      candidates: [legacy, claudeReceipt(1443736)],
    }),
    null,
  );
  // A readable receipt cannot stand in for a second runtime whose receipt is
  // missing: the pane owner is uncertain, so it fails closed.
  assert.equal(
    selectClaudePaneReceipt({ paneLocation: '@1.%1', runtimePidCount: 3, candidates: [legacy] }),
    null,
  );
});

test('selectClaudePaneReceipt fails closed when two interactive receipts claim one pane', () => {
  assert.equal(
    selectClaudePaneReceipt({
      paneLocation: '@19.%19',
      runtimePidCount: 2,
      candidates: [
        claudeReceipt(3864372, { tmux: 'Topk-Design:@19.%19' }),
        claudeReceipt(3864999, { tmux: 'Topk-Design:@19.%19' }),
      ],
    }),
    null,
  );
  // A receipt claiming a different pane never resolves this one.
  assert.equal(
    selectClaudePaneReceipt({
      paneLocation: '@19.%19',
      runtimePidCount: 1,
      candidates: [claudeReceipt(3887427, { tmux: 'Codex-Mobile:@20.%20' })],
    }),
    null,
  );
});

test('selectClaudePaneReceipt ignores the session name Claude recorded at startup', () => {
  // The pane is now in session `代码重构` ($0). Claude recorded the name once,
  // at startup, and the session may have been renamed since (DodoMux's own
  // rename does that), or tmux may have named the pane through DodoMux's view
  // session because the phone's full terminal was open.
  const paneLocation = claudeReceiptPaneLocation({ tmux: tmux('$0', '@0', '%0') });
  for (const tag of [
    '代码重构:@0.%0',
    'claude-dodomux-9sl7ar:@0.%0', // the name before a rename
    'dodomux-view-0-0-v:@0.%0', // the phone's full-terminal view session
    'mirror:@0.%0', // a session grouped by hand
  ]) {
    const owner = claudeReceipt(2165321, { tmux: tag });
    assert.equal(selectClaudePaneReceipt({ paneLocation, runtimePidCount: 1, candidates: [owner] }), owner, tag);
    // Background runtimes in the same pane still lose to the TUI's receipt.
    assert.equal(
      selectClaudePaneReceipt({
        paneLocation,
        runtimePidCount: 2,
        candidates: [claudeReceipt(2165400, { kind: 'bg', jobId: 'b5f0de92' }), owner],
      }),
      owner,
      tag,
    );
  }
});

test('selectClaudePaneReceipt rejects a receipt naming another window or pane', () => {
  const paneLocation = claudeReceiptPaneLocation({ tmux: tmux('$3', '@7', '%9') });
  for (const tag of ['work:@7.%8', 'work:@8.%9', 'work:@7.%90', 'work:@70.%9']) {
    assert.equal(
      selectClaudePaneReceipt({ paneLocation, runtimePidCount: 1, candidates: [claudeReceipt(51, { tmux: tag })] }),
      null,
      tag,
    );
  }
});

test('selectClaudePaneReceipt fails closed when two receipts claim the pane under different session names', () => {
  assert.equal(
    selectClaudePaneReceipt({
      paneLocation: claudeReceiptPaneLocation({ tmux: tmux('$3', '@7', '%9') }),
      runtimePidCount: 2,
      candidates: [
        claudeReceipt(61, { tmux: 'work:@7.%9' }),
        claudeReceipt(62, { tmux: 'dodomux-view-3-9-v:@7.%9' }),
      ],
    }),
    null,
  );
});

test('inferClaudeSessionIds binds panes whose receipt names an old or grouped session', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'dodomux-claude-receipt-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const cwd = path.join(home, 'project');
  await mkdir(cwd);
  await mkdir(path.join(home, '.claude', 'sessions'), { recursive: true });
  const writeReceipt = (pid: number, sessionId: string, tmuxTag: string) => writeFile(
    path.join(home, '.claude', 'sessions', `${pid}.json`),
    JSON.stringify({ pid, sessionId, cwd, kind: 'interactive', tmux: tmuxTag }),
  );

  // Spawned panes run Claude as the pane process itself.
  const panes = [
    // Spawned while the phone's full terminal was open.
    { name: 'claude-dodomux-9sl7ar', tmux: tmux('$0', '@0', '%0'), pid: 4242, command: 'claude', cwd },
    // Renamed after Claude started.
    { name: '代码重构', tmux: tmux('$1', '@1', '%1'), pid: 4343, command: 'claude', cwd },
    // Its receipt names another pane, so it stays unbound.
    { name: 'notes', tmux: tmux('$2', '@2', '%2'), pid: 4444, command: 'claude', cwd },
  ];
  await writeReceipt(4242, 'db4ff45b-c374-4be9-85dd-c76e77095fed', 'dodomux-view-0-0-v:@0.%0');
  await writeReceipt(4343, '423c8f5f-26f3-4f94-8488-7f84e00eeead', 'claude-dodomux-x1y2z3:@1.%1');
  await writeReceipt(4444, '149bf64c-47ff-4ffd-af56-7476b7d91681', 'notes:@2.%3');

  const resolved = await inferClaudeSessionIds({
    sessions: panes.map((pane) => ({ tmuxName: pane.name, tmux: pane.tmux, kind: 'claude' as const })),
    panes,
    procs: panes.map((pane) => ({ pid: pane.pid, ppid: 1, comm: 'claude', args: 'claude' })),
  });
  assert.deepEqual(
    new Map(resolved),
    new Map([
      [tmuxTargetKey(panes[0].tmux), 'db4ff45b-c374-4be9-85dd-c76e77095fed'],
      [tmuxTargetKey(panes[1].tmux), '423c8f5f-26f3-4f94-8488-7f84e00eeead'],
    ]),
  );
});

test('isRunningProcess separates a live pid from one an exited runtime left behind', async () => {
  // The parked receipt's pid is read off disk, so a receipt outliving its
  // process must not satisfy the job-id chain on builds that write no
  // generation. This process is the live case.
  assert.equal(isRunningProcess(process.pid), true);

  const child = spawn(process.execPath, ['-e', '']);
  const exitedPid = child.pid;
  assert.ok(exitedPid !== undefined);
  // 'close' fires after Node reaps the child, so the pid is fully gone rather
  // than a zombie that would still answer signal 0.
  await new Promise<void>((resolve) => { child.on('close', () => resolve()); });
  assert.equal(isRunningProcess(exitedPid), false);
});

test('selectParkedClaudeReceipt follows the job id a parked pane receipt declares', () => {
  const parked = claudeReceipt(3871559, {
    kind: 'bg',
    jobId: 'b5f0de92',
    sessionId: '149bf64c-47ff-4ffd-af56-7476b7d91681',
  });
  const candidates = [
    claudeReceipt(3864372, { tmux: 'Topk-Design:@19.%19', parkedJobId: 'b5f0de92' }),
    parked,
    claudeReceipt(3871564, { kind: 'bg', jobId: '3c486c2a' }),
  ];
  assert.equal(selectParkedClaudeReceipt(candidates, 'b5f0de92'), parked);
  assert.equal(selectParkedClaudeReceipt(candidates, 'deadbeef'), null);
  // An interactive receipt is never a background job, whatever id it carries.
  assert.equal(
    selectParkedClaudeReceipt([claudeReceipt(3864372, { jobId: 'b5f0de92' })], 'b5f0de92'),
    null,
  );
  // Two runtimes answering to one job id is ambiguous and stays unresolved.
  assert.equal(
    selectParkedClaudeReceipt(
      [parked, claudeReceipt(3871999, { kind: 'bg', jobId: 'b5f0de92' })],
      'b5f0de92',
    ),
    null,
  );
});

test('classifyExternalSessions auto-links a native Codex resume process to its transcript', () => {
  const result = classifyExternalSessions({
    panes: [{ name: 'native', tmux: tmux('$700', '@700', '%700'), pid: 700, command: 'node' }],
    procs: [
      { pid: 700, ppid: 1, comm: 'zsh', args: '-zsh' },
      { pid: 701, ppid: 700, comm: 'node', args: 'node /home/user/bin/codex resume 019f7b07-3def-7501-a53f-f519c88dd722' },
      { pid: 702, ppid: 701, comm: 'codex', args: '/vendor/codex resume 019f7b07-3def-7501-a53f-f519c88dd722' },
    ],
  });
  assert.deepEqual(result, [{
    tmuxName: 'native',
    tmux: tmux('$700', '@700', '%700'),
    kind: 'codex',
    providerSessionId: '019f7b07-3def-7501-a53f-f519c88dd722', binding: 'observed',
    agentPid: 701,
  }]);
});

test('classifyExternalSessions trusts a valid DodoMux spawn tag through a node launcher', () => {
  const result = classifyExternalSessions({
    panes: [{
      name: 'codex-fresh',
      tmux: tmux('$1100', '@1100', '%1100'),
      pid: 1100,
      command: 'node',
      taggedKind: 'codex',
      taggedSessionId: 'codex_tagged_123',
      fullAccess: true,
      cwd: '/workspace',
    }],
    procs: [{ pid: 1100, ppid: 1, comm: 'node', args: 'node wrapper.js' }],
  });
  assert.deepEqual(result, [{
    tmuxName: 'codex-fresh',
    tmux: tmux('$1100', '@1100', '%1100'),
    kind: 'codex',
    providerSessionId: 'codex_tagged_123', binding: 'tagged',
    cwd: '/workspace',
    fullAccess: true,
  }]);
});

test('classifyExternalSessions: claude pane by pane_current_command (실측 shape)', () => {
  const result = classifyExternalSessions({
    panes: [{ name: 'patina', tmux: tmux('$113501', '@113501', '%113501'), pid: 113501, command: 'claude' }],
    procs: [{ pid: 113501, ppid: 1, comm: 'claude' }],
  });
  assert.deepEqual(result, [{ tmuxName: 'patina', tmux: tmux('$113501', '@113501', '%113501'), kind: 'claude', agentPid: 113501 }]);
});

test('classifyExternalSessions: codex surfaces as node pane + codex descendant (실측 shape)', () => {
  const result = classifyExternalSessions({
    panes: [{ name: 'test', tmux: tmux('$360992', '@360992', '%360992'), pid: 360992, command: 'node' }],
    procs: [
      { pid: 360992, ppid: 1278, comm: 'node' },
      { pid: 1731329, ppid: 360992, comm: 'node' },
      { pid: 1731394, ppid: 1731329, comm: 'codex' },
    ],
  });
  assert.deepEqual(result, [{ tmuxName: 'test', tmux: tmux('$360992', '@360992', '%360992'), kind: 'codex', agentPid: 1731394 }]);
});

test('classifyExternalSessions: tagged Codex pane exposes its transcript thread id', () => {
  const result = classifyExternalSessions({
    panes: [{
      name: 'mobile',
      tmux: tmux('$700', '@700', '%700'),
      pid: 700,
      command: 'node',
      codexThreadId: '019f848f-ff71-77f0-8623-08625d24f037',
    }],
    procs: [
      { pid: 700, ppid: 1, comm: 'node' },
      { pid: 701, ppid: 700, comm: 'codex' },
    ],
  });
  assert.deepEqual(result, [{
    tmuxName: 'mobile',
    tmux: tmux('$700', '@700', '%700'),
    kind: 'codex',
    providerSessionId: '019f848f-ff71-77f0-8623-08625d24f037', binding: 'tagged',
    agentPid: 701,
  }]);
});

test('classifyExternalSessions: gjc excludes only its exact pane (live lane contract)', () => {
  const result = classifyExternalSessions({
    panes: [
      { name: 'flask', tmux: tmux('$357', '@357', '%357760'), pid: 357760, command: 'gjc' },
      { name: 'flask', tmux: tmux('$357', '@357', '%357761'), pid: 357761, command: 'claude' },
      { name: 'stock', tmux: tmux('$61685', '@61685', '%61685'), pid: 61685, command: 'claude' },
    ],
    procs: [
      { pid: 357760, ppid: 1, comm: 'gjc' },
      { pid: 357761, ppid: 1, comm: 'claude' },
      { pid: 61685, ppid: 1, comm: 'claude' },
    ],
  });
  assert.deepEqual(result, [
    { tmuxName: 'flask', tmux: tmux('$357', '@357', '%357761'), kind: 'claude', agentPid: 357761 },
    { tmuxName: 'stock', tmux: tmux('$61685', '@61685', '%61685'), kind: 'claude', agentPid: 61685 },
  ]);
});

test('classifyExternalSessions: ssh tunnels surface as attach-only ssh rows (실측: company)', () => {
  const result = classifyExternalSessions({
    panes: [{ name: 'company', tmux: tmux('$3318360', '@3318360', '%3318360'), pid: 3318360, command: 'ssh' }],
    procs: [{ pid: 3318360, ppid: 1, comm: 'ssh' }],
  });
  assert.deepEqual(result, [{ tmuxName: 'company', tmux: tmux('$3318360', '@3318360', '%3318360'), kind: 'ssh', agentPid: 3318360 }]);
});

test('classifyExternalSessions: plain shell panes surface as attach-only rows', () => {
  const result = classifyExternalSessions({
    panes: [{ name: 'scratch', tmux: tmux('$400', '@400', '%400'), pid: 400, command: 'zsh' }],
    procs: [{ pid: 400, ppid: 1, comm: 'zsh' }],
  });
  assert.deepEqual(result, [{ tmuxName: 'scratch', tmux: tmux('$400', '@400', '%400'), kind: 'shell' }]);
});

test('classifyExternalSessions: local claude and ssh remain distinct panes in one session', () => {
  const result = classifyExternalSessions({
    panes: [
      { name: 'mixed', tmux: tmux('$500', '@500', '%500'), pid: 500, command: 'claude' },
      { name: 'mixed', tmux: tmux('$500', '@500', '%600'), pid: 600, command: 'ssh' },
    ],
    procs: [
      { pid: 500, ppid: 1, comm: 'claude' },
      { pid: 600, ppid: 1, comm: 'ssh' },
    ],
  });
  assert.deepEqual(result, [
    { tmuxName: 'mixed', tmux: tmux('$500', '@500', '%500'), kind: 'claude', agentPid: 500 },
    { tmuxName: 'mixed', tmux: tmux('$500', '@500', '%600'), kind: 'ssh', agentPid: 600 },
  ]);
});

test('classifyExternalSessions: a multi-pane session retains the actionable pane identity', () => {
  const result = classifyExternalSessions({
    panes: [
      { name: 'work', tmux: tmux('$100', '@100', '%100'), pid: 100, command: 'zsh' },
      { name: 'work', tmux: tmux('$100', '@100', '%200'), pid: 200, command: 'claude' },
    ],
    procs: [
      { pid: 100, ppid: 1, comm: 'zsh' },
      { pid: 200, ppid: 1, comm: 'claude' },
    ],
  });
  assert.deepEqual(result, [
    { tmuxName: 'work', tmux: tmux('$100', '@100', '%100'), kind: 'shell' },
    { tmuxName: 'work', tmux: tmux('$100', '@100', '%200'), kind: 'claude', agentPid: 200 },
  ]);
});

test('classifyExternalSessions keeps display names out of the pane identity contract', () => {
  const result = classifyExternalSessions({
    panes: [{ name: "label;$(not-a-shell)'", tmux: tmux('$300', '@300', '%300'), pid: 300, command: 'claude' }],
    procs: [{ pid: 300, ppid: 1, comm: 'claude' }],
  });
  assert.deepEqual(result, [{
    tmuxName: "label;$(not-a-shell)'",
    tmux: tmux('$300', '@300', '%300'),
    kind: 'claude',
    agentPid: 300,
  }]);
});

test('classifyExternalSessions: descendant BFS is cycle-guarded', () => {
  const result = classifyExternalSessions({
    panes: [{ name: 'loop', tmux: tmux('$1', '@1', '%1'), pid: 1, command: 'zsh' }],
    procs: [
      { pid: 1, ppid: 2, comm: 'zsh' },
      { pid: 2, ppid: 1, comm: 'claude' }, // artificial cycle
    ],
  });
  assert.deepEqual(result, [{ tmuxName: 'loop', tmux: tmux('$1', '@1', '%1'), kind: 'shell' }]);
});

test('classifyExternalSessions keeps background Oh My Pi workers out of a shell row', () => {
  const result = classifyExternalSessions({
    panes: [{ name: 'dodomux', tmux: tmux('$1200', '@1200', '%1200'), pid: 1200, command: 'bun', cwd: '/workspace/dodomux' }],
    procs: [
      { pid: 1200, ppid: 1, comm: 'bun', args: 'bun server/index.ts' },
      { pid: 1201, ppid: 1200, comm: 'node', args: 'node /usr/bin/omp --resume background_omp_123' },
    ],
  });
  assert.deepEqual(result, [{
    tmuxName: 'dodomux',
    tmux: tmux('$1200', '@1200', '%1200'),
    kind: 'shell',
    cwd: '/workspace/dodomux',
  }]);
});

test('classifyExternalSessions: sorted by tmux name for stable rendering', () => {
  const result = classifyExternalSessions({
    panes: [
      { name: 'zeta', tmux: tmux('$1', '@1', '%1'), pid: 1, command: 'claude' },
      { name: 'alpha', tmux: tmux('$2', '@2', '%2'), pid: 2, command: 'claude' },
    ],
    procs: [
      { pid: 1, ppid: 0, comm: 'claude' },
      { pid: 2, ppid: 0, comm: 'claude' },
    ],
  });
  assert.deepEqual(result.map((s) => s.tmuxName), ['alpha', 'zeta']);
});

test('external CLI spawns run tmux new-session through the resolved launch command', async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  await spawnExternalCliSession('codex', 'scoped', '/workspace', {
    launch: async () => ({ command: 'systemd-run', prefixArgs: ['--user', '--scope', '--collect', '--quiet', '--', 'tmux'] }),
    run: async (command, args) => { calls.push({ command, args }); return ''; },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, 'systemd-run');
  assert.deepEqual(calls[0].args.slice(0, 8), ['--user', '--scope', '--collect', '--quiet', '--', 'tmux', 'new-session', '-d'], 'session creation is wrapped in a transient scope');
  assert.deepEqual([calls[1].command, calls[1].args.slice(0, 3)], ['tmux', ['set-option', '-t', 'scoped']], 'tagging talks to the now-running server directly');
});

test('external CLI spawn appends full-access mode to the native command only when requested', async () => {
  const expectations = {
    claude: ['--dangerously-skip-permissions'],
    codex: ['--dangerously-bypass-approvals-and-sandbox'],
  } as const;

  for (const [cli, suffix] of Object.entries(expectations)) {
    const calls: Array<{ command: string; args: string[] }> = [];
    await spawnExternalCliSession(cli as keyof typeof expectations, `full-access-${cli}`, '/workspace', {
      fullAccess: true,
      launch: async () => ({ command: 'tmux', prefixArgs: [] }),
      run: async (command, args) => { calls.push({ command, args }); return ''; },
    });

    assert.deepEqual(calls[0]?.args.slice(-suffix.length), suffix);
    assert.equal(calls[1]?.args.at(-1), cli);
    assert.deepEqual(calls[2]?.args, [
      'set-option', '-t', 'full-access-' + cli, '@dodomux_full_access', '1',
    ]);
  }
});

test('external CLI spawn fails closed when the deployment disables full access', async () => {
  let launched = false;
  await assert.rejects(
    spawnExternalCliSession('codex', 'disabled-full-access', '/workspace', {
      fullAccess: true,
      environment: { DODOMUX_DISABLE_FULL_ACCESS: 'true' },
      launch: async () => { launched = true; return { command: 'tmux', prefixArgs: [] }; },
      run: async () => '',
    }),
    /disabled by the server deployment/,
  );
  assert.equal(launched, false);
});

test('external CLI spawn terminates option parsing with -- before an initial prompt', async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawned = await spawnExternalCliSession('codex', 'prompted-codex', '/workspace', {
    fullAccess: true,
    prompt: '  --model should-remain-literal-prompt  ',
    readPaneIdentity: true,
    launch: async () => ({ command: 'tmux', prefixArgs: [] }),
    run: async (command, args) => {
      calls.push({ command, args });
      if (args[0] === 'display-message') return '/tmp/tmux-1000/default\t$2\t@0\t%5\n';
      return '';
    },
  });
  assert.deepEqual(calls[0]?.args.slice(-3), [
    '--dangerously-bypass-approvals-and-sandbox',
    '--',
    '--model should-remain-literal-prompt',
  ]);
  assert.deepEqual(spawned.tmux, {
    socketPath: '/tmp/tmux-1000/default',
    sessionId: '$2',
    windowId: '@0',
    paneId: '%5',
  });
});
