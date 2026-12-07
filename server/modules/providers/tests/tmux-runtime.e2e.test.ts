import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import {
  completionExternalGenerationIdentityFromSession,
  completionExternalGenerationIdentityKey,
} from '@/modules/database/index.js';
import { createExternalTurnMonitor } from '@/modules/notifications/index.js';
import {
  assertTmuxPaneIdentity,
  killTmuxPane,
  readTmuxPaneIdentity,
  readTmuxProcessGeneration,
  sendTmuxProcessAction,
  sendToTmuxPane,
} from '@/modules/providers/services/tmux-pane-actions.service.js';
import {
  assertFreshExternalTmuxTarget,
  createVerifiedTmuxActionTarget,
} from '@/modules/providers/services/tmux-fresh-verifier.service.js';
import { createTmuxE2EHarness } from '@/modules/providers/tests/support/tmux-e2e-harness.js';
import { AppError } from '@/shared/utils.js';

import {
  type TmuxPaneIdentity,
} from '../../../../shared/tmux.js';
const isWindows = process.platform === 'win32';
const tmuxE2ESkip = isWindows
  ? 'Production tmux discovery is supported on Unix hosts.'
  : spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status !== 0
    && 'The real-tmux E2E harness requires tmux on PATH.';
function externalActionTarget(
  tmux: TmuxPaneIdentity,
  pid = 42,
  startedAtMs = 1,
) {
  return createVerifiedTmuxActionTarget(tmux, { pid, startedAtMs }, 'codex', 'e2e');
}

async function waitForDiscovered(
  harness: Awaited<ReturnType<typeof createTmuxE2EHarness>>,
  sessionName: string,
  sessionId: string,
  timeoutMs = 8_000,
): Promise<{ tmux: TmuxPaneIdentity; process: { pid: number; startedAtMs: number } }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = (await harness.discoverFromFreshProcess()).find((session) => (
      session.tmuxName === sessionName && session.tmux.sessionId === sessionId
      && session.agentPid !== undefined && session.startedAtMs !== undefined
    ));
    if (match) return { tmux: match.tmux, process: { pid: match.agentPid!, startedAtMs: match.startedAtMs! } };
    await delay(25);
  }
  throw new Error(`Timed out waiting for discovered tmux target ${sessionName} ${sessionId}`);
}

function isGenerationMismatch(error: unknown): boolean {
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'TMUX_PROCESS_GENERATION_MISMATCH');
  assert.equal(error.statusCode, 409);
  return true;
}


test('live tmux actions require exact pane and process generations', () => {
  assert.throws(
    () => readTmuxPaneIdentity(undefined),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'TMUX_PANE_IDENTITY_REQUIRED');
      assert.equal(error.statusCode, 400);
      return true;
    },
  );
  assert.throws(
    () => readTmuxProcessGeneration({ pid: 42, startedAtMs: 0 }),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'INVALID_TMUX_PROCESS_GENERATION');
      assert.equal(error.statusCode, 400);
      return true;
    },
  );
});

test('real tmux preserves pre-existing agents across fresh discovery processes and targets input exactly', {
  skip: tmuxE2ESkip,
  timeout: 30_000,
}, async (t) => {
  const harness = await createTmuxE2EHarness();
  t.after(() => harness.dispose());

  const alpha = await harness.startFakeCodex('e2e-alpha');
  const beta = await harness.startFakeCodex('e2e-beta', harness.workspace);
  await Promise.all([alpha.waitUntilReady(), beta.waitUntilReady()]);

  // Both agents exist before either short-lived discovery process starts. Running
  // discovery twice models a DodoMux process restart against the same tmux server.
  const firstDiscovery = await harness.discoverFromFreshProcess();
  const secondDiscovery = await harness.discoverFromFreshProcess();

  for (const sessions of [firstDiscovery, secondDiscovery]) {
    assert.deepEqual(
      sessions.map(({ tmuxName, kind, cwd }) => ({ tmuxName, kind, cwd })),
      [
        { tmuxName: 'e2e-alpha', kind: 'codex', cwd: harness.workspace },
        { tmuxName: 'e2e-beta', kind: 'codex', cwd: harness.workspace },
      ],
    );
  }
  assert.equal(await harness.hasSession('e2e-alpha'), true, 'discovery process exit must not own the tmux session');
  assert.equal(await harness.hasSession('e2e-beta'), true, 'same-cwd peer must remain independently addressable');

  const alphaTarget = firstDiscovery.find((session) => session.tmuxName === 'e2e-alpha');
  assert.ok(alphaTarget);
  const literalMessage = 'alpha only; $(not-a-shell) -Enter';
  await sendToTmuxPane(
    externalActionTarget(alphaTarget.tmux, alphaTarget.agentPid, alphaTarget.startedAtMs),
    literalMessage,
  );
  await alpha.waitForInput(literalMessage);
  await delay(100);
  assert.equal(
    (await beta.events()).some((event) => event.type === 'input'),
    false,
    'input for one tmux target must not leak to a same-cwd peer',
  );


  await assert.rejects(
    assertTmuxPaneIdentity({ ...alphaTarget.tmux, paneId: '%999999' }),
    (error) => error instanceof AppError && error.code === 'TMUX_PANE_GENERATION_MISMATCH',
  );
  assert.equal(await harness.hasSession('e2e-alpha'), true, 'a rejected target must not disturb a live session');
  assert.equal(await harness.hasSession('e2e-beta'), true, 'test completion must leave tmux ownership external to DodoMux');
});

test('real tmux interrupt cancels a running verified fake-agent turn and repeats on the same generation', {
  skip: tmuxE2ESkip,
  timeout: 30_000,
  concurrency: false,
}, async (t) => {
  const harness = await createTmuxE2EHarness();
  t.after(() => harness.dispose());

  const sessionName = 'e2e-interrupt';
  const agent = await harness.startFakeCodex(sessionName);
  await agent.waitUntilReady();
  const discovered = (await harness.discoverFromFreshProcess()).find(
    (session) => session.tmuxName === sessionName,
  );
  assert.ok(discovered);
  const target = await assertFreshExternalTmuxTarget(
    discovered.tmux,
    { pid: discovered.agentPid, startedAtMs: discovered.startedAtMs },
  );

  await sendToTmuxPane(target, '__fake_long_running_turn__');
  await agent.waitForTurnStarted();

  await sendTmuxProcessAction(target, 'interrupt');
  await agent.waitForInterrupt();
  await agent.waitForTurnInterrupted();
  await delay(1_100);
  const eventsAfterRunningTurnInterrupt = await agent.events();
  assert.equal(
    eventsAfterRunningTurnInterrupt.some((event) => event.type === 'turn_completed'),
    false,
    'interrupting a running turn must prevent its normal completion',
  );

  await sendTmuxProcessAction(target, 'interrupt');
  // Wait for the second interrupt to be recorded instead of sleeping: a fixed
  // delay made this assertion fail on slower CI runners (observed on Node 24).
  await agent.waitForInterrupt(2);
  assert.equal(
    (await agent.events()).filter((event) => event.type === 'interrupt').length,
    2,
    'same-generation interrupts are intentional repeatable user gestures',
  );
});

test('real tmux external monitor notifies once per observed Claude turn and rebaselines restarts', {
  skip: tmuxE2ESkip,
  timeout: 30_000,
}, async (t) => {
  const harness = await createTmuxE2EHarness();
  t.after(() => harness.dispose());

  let activity: 'running' | 'waiting_user' = 'running';
  let lastActivity: 'running' | 'waiting_user' | null = null;
  let turnOrdinal = 0;
  let observedState: 'unobserved' | 'running' | 'terminal' = 'unobserved';
  const terminalDecisions = new Map<string, number>();
  let discoveredSessions: Awaited<ReturnType<typeof harness.discoverFromFreshProcess>> = [];
  const notifications: Array<{ completionKey: string }> = [];
  const monitor = createExternalTurnMonitor({
    getDetailed: async () => ({ ok: true, sessions: discoveredSessions }),
    resolve: async () => {
      if (activity === 'running' && lastActivity !== 'running') turnOrdinal += 1;
      lastActivity = activity;
      return {
        status: 'resolved' as const,
        activity,
        terminalOutcome: activity === 'waiting_user' ? 'reply_ready' as const : 'none' as const,
        evidenceCursor: `${turnOrdinal}:${activity}`,
        evidenceDigest: `claude-${turnOrdinal}:${activity}`,
        appSession: null,
        transcriptEnded: false,
      };
    },
    resolveTargets: ((detailed: { sessions: typeof discoveredSessions }) => detailed.sessions.map((session: (typeof discoveredSessions)[number]) => {
      const identity = completionExternalGenerationIdentityFromSession(session)!;
      return {
        generationIdentityKey: completionExternalGenerationIdentityKey(identity),
        generationTargetId: 1,
        appSessionId: null,
        target: { alias: 'e2e-claude' },
      };
    })) as never,
    observeGeneration: (_targetId, _cursor, observation) => {
      observedState = observation === 'running' ? 'running' : 'terminal';
      return {
        state: observedState,
        sequence: observation === 'running' ? turnOrdinal : null,
        replay: false,
        stateRevision: turnOrdinal,
      };
    },
    createTerminalDecision: (input) => {
      const existing = terminalDecisions.get(input.evidenceCursor);
      if (existing !== undefined) return { status: 'replay', decisionIds: [existing] };
      if (observedState !== 'running') return { status: 'baselined', decisionIds: [] };
      const id = terminalDecisions.size + 1;
      terminalDecisions.set(input.evidenceCursor, id);
      notifications.push({ completionKey: input.evidenceCursor });
      observedState = 'terminal';
      return { status: 'decided', decisionIds: [id] };
    },
    getUserId: () => 1,
    // Every durable dependency is stubbed: falling through to the real
    // database made this test pass only after another test had opened it.
    listGenerationTargets: () => [],
    touchObservedGenerations: () => undefined,
    listStaleGenerationCandidates: () => [],
    pruneStaleGenerationCandidates: () => 0,
    generationCount: () => 0,
  });

  async function startBoundClaude(thread: string) {
    const name = 'e2e-external-notify';
    const agent = await harness.startFakeClaudeWithTranscript(name, thread);
    await agent.waitUntilReady();
    const live = await waitForDiscovered(harness, name, await harness.getSessionId(name));
    const verified = await assertFreshExternalTmuxTarget(live.tmux, live.process);
    await sendToTmuxPane(verified, 'open the fixture transcript');
    await agent.waitForTranscript();
  }
  await startBoundClaude('01900000-0000-7000-8000-000000000001');
  discoveredSessions = await harness.discoverFromFreshProcess();

  await monitor.tick();
  assert.equal(notifications.length, 0, 'running baseline must not replay a completion');
  activity = 'waiting_user';
  await monitor.tick();
  await monitor.tick();
  assert.equal(notifications.length, 1, 'repeated waiting snapshots must emit once');

  activity = 'running';
  await monitor.tick();
  activity = 'waiting_user';
  await monitor.tick();
  assert.equal(notifications.length, 2, 'the next observed turn receives a new completion');

  await harness.killSession('e2e-external-notify');
  discoveredSessions = [];
  await monitor.tick();
  assert.equal(monitor.generationCount(), 0);

  await startBoundClaude('01900000-0000-7000-8000-000000000002');
  discoveredSessions = await harness.discoverFromFreshProcess();
  await monitor.tick();
  assert.equal(notifications.length, 2, 'a restarted process waiting on first sight is a silent baseline');

  activity = 'running';
  await monitor.tick();
  activity = 'waiting_user';
  await monitor.tick();
  assert.equal(notifications.length, 3);
  assert.notEqual(notifications[1]?.completionKey, notifications[2]?.completionKey);
});

test('real tmux treats two agents in one session as independent pane targets', {
  skip: tmuxE2ESkip,
  timeout: 30_000,
}, async (t) => {
  const harness = await createTmuxE2EHarness();
  t.after(() => harness.dispose());

  const first = await harness.startFakeCodex('e2e-multipane');
  const second = await harness.startFakeCodexPane('e2e-multipane', harness.workspace);
  await Promise.all([first.waitUntilReady(), second.waitUntilReady()]);
  const firstPid = (await first.events()).find((event) => event.type === 'ready')?.pid;
  const secondPid = (await second.events()).find((event) => event.type === 'ready')?.pid;
  assert.ok(firstPid);
  assert.ok(secondPid);

  const panes = (await harness.discoverFromFreshProcess())
    .filter((session) => session.tmuxName === 'e2e-multipane');
  assert.equal(panes.length, 2);
  assert.equal(new Set(panes.map(({ tmux }) => tmux.sessionId)).size, 1);
  assert.equal(new Set(panes.map(({ tmux }) => tmux.paneId)).size, 2);

  const firstTarget = panes.find(({ agentPid }) => agentPid === firstPid);
  const secondTarget = panes.find(({ agentPid }) => agentPid === secondPid);
  assert.ok(firstTarget);
  assert.ok(secondTarget);

  const message = 'first pane only';
  await sendToTmuxPane(
    externalActionTarget(firstTarget.tmux, firstTarget.agentPid, firstTarget.startedAtMs),
    message,
  );
  await first.waitForInput(message);
  await delay(100);
  assert.equal(
    (await second.events()).some((event) => event.type === 'input'),
    false,
    'an exact-pane send must not leak to a sibling pane',
  );

  await killTmuxPane(
    externalActionTarget(firstTarget.tmux, firstTarget.agentPid, firstTarget.startedAtMs),
  );
  assert.equal(await harness.hasSession('e2e-multipane'), true, 'killing one pane must preserve the tmux session');
  const survivors = (await harness.discoverFromFreshProcess())
    .filter((session) => session.tmuxName === 'e2e-multipane');
  assert.deepEqual(survivors.map(({ tmux }) => tmux.paneId), [secondTarget.tmux.paneId]);
});

test('real tmux rejects stale generation input and termination after same-name recreation', {
  skip: tmuxE2ESkip,
  timeout: 30_000,
}, async (t) => {
  const harness = await createTmuxE2EHarness();
  t.after(() => harness.dispose());

  // Keep the isolated tmux server alive while the target session is replaced;
  // generation ids are monotonic only within one server lifetime.
  const keeper = await harness.startFakeCodex('e2e-generation-keeper');
  await keeper.waitUntilReady();

  const sessionName = 'e2e-generation';
  const originalAgent = await harness.startFakeCodex(sessionName);
  await originalAgent.waitUntilReady();
  const originalTmuxId = await harness.getSessionId(sessionName);
  const original = await waitForDiscovered(harness, sessionName, originalTmuxId);
  await assertFreshExternalTmuxTarget(original.tmux, original.process);

  await harness.killSession(sessionName);
  const replacementAgent = await harness.startFakeCodex(sessionName);
  await replacementAgent.waitUntilReady();
  const replacementTmuxId = await harness.getSessionId(sessionName);
  assert.notEqual(replacementTmuxId, originalTmuxId, 'same-name replacement must receive a new tmux generation');
  const replacement = await waitForDiscovered(harness, sessionName, replacementTmuxId);
  await assertFreshExternalTmuxTarget(replacement.tmux, replacement.process);

  await assert.rejects(
    async () => {
      const stale = await assertFreshExternalTmuxTarget(original.tmux, original.process);
      await sendToTmuxPane(stale, 'stale generation input');
    },
    isGenerationMismatch,
  );
  await delay(100);
  assert.equal(
    (await replacementAgent.events()).some((event) => event.type === 'input'),
    false,
    'the replacement must not receive input authorized for the prior generation',
  );
  assert.equal(await harness.hasSession(sessionName), true);

  await assert.rejects(
    async () => {
      const stale = await assertFreshExternalTmuxTarget(original.tmux, original.process);
      await killTmuxPane(stale);
    },
    isGenerationMismatch,
  );
  assert.equal(
    await harness.hasSession(sessionName),
    true,
    'the replacement must survive termination authorized for the prior generation',
  );

  const currentMessage = 'current generation input';
  const replacementTarget = await assertFreshExternalTmuxTarget(replacement.tmux, replacement.process);
  await sendToTmuxPane(replacementTarget, currentMessage);
  await replacementAgent.waitForInput(currentMessage);
});
test('real tmux rejects stale process generations after respawning the same pane', {
  skip: tmuxE2ESkip,
  timeout: 30_000,
  concurrency: false,
}, async (t) => {
  const harness = await createTmuxE2EHarness();
  t.after(() => harness.dispose());

  const sessionName = 'e2e-same-pane-respawn';
  const originalAgent = await harness.startFakeCodex(sessionName);
  await originalAgent.waitUntilReady();
  const originalTarget = (await harness.discoverFromFreshProcess())
    .find((session) => session.tmuxName === sessionName);
  assert.ok(originalTarget);

  const replacementAgent = await harness.respawnFakeCodexPane(
    sessionName,
    originalTarget.tmux.paneId,
  );
  await replacementAgent.waitUntilReady();
  const replacementTarget = (await harness.discoverFromFreshProcess())
    .find((session) => session.tmuxName === sessionName);
  assert.ok(replacementTarget);
  const replacementPid = replacementTarget.agentPid;
  assert.ok(typeof replacementPid === 'number');
  assert.equal(replacementTarget.tmux.paneId, originalTarget.tmux.paneId);
  assert.notEqual(replacementPid, originalTarget.agentPid);

  const staleProcess = {
    pid: originalTarget.agentPid,
    startedAtMs: originalTarget.startedAtMs,
  };
  const staleMessage = 'stale same-pane generation input';
  const beforeStaleSend = await harness.capturePane(replacementTarget.tmux.paneId);
  await assert.rejects(
    async () => {
      const staleTarget = await assertFreshExternalTmuxTarget(originalTarget.tmux, staleProcess);
      await sendToTmuxPane(staleTarget, staleMessage);
    },
    isGenerationMismatch,
  );
  assert.equal(
    await harness.capturePane(replacementTarget.tmux.paneId),
    beforeStaleSend,
    'rejecting a stale send must leave pane bytes unchanged',
  );
  const beforeStaleInterrupt = await harness.capturePane(replacementTarget.tmux.paneId);
  const interruptCountBeforeStaleReplay = (await replacementAgent.events())
    .filter((event) => event.type === 'interrupt').length;
  await assert.rejects(
    async () => {
      const staleTarget = await assertFreshExternalTmuxTarget(originalTarget.tmux, staleProcess);
      await sendTmuxProcessAction(staleTarget, 'interrupt');
    },
    isGenerationMismatch,
  );
  assert.equal(
    await harness.capturePane(replacementTarget.tmux.paneId),
    beforeStaleInterrupt,
    'rejecting a stale interrupt replay must leave pane bytes unchanged',
  );
  assert.equal(
    (await replacementAgent.events()).filter((event) => event.type === 'interrupt').length,
    interruptCountBeforeStaleReplay,
    'rejecting a stale interrupt replay must not signal the replacement process',
  );

  const beforeStaleKill = await harness.capturePane(replacementTarget.tmux.paneId);
  await assert.rejects(
    async () => {
      const staleTarget = await assertFreshExternalTmuxTarget(originalTarget.tmux, staleProcess);
      await killTmuxPane(staleTarget);
    },
    isGenerationMismatch,
  );
  assert.equal(
    await harness.capturePane(replacementTarget.tmux.paneId),
    beforeStaleKill,
    'rejecting a stale termination must leave pane bytes unchanged',
  );
  assert.equal(
    (await replacementAgent.events()).some((event) => event.type === 'input'),
    false,
    'stale send authorization must not write to the replacement pane',
  );
  assert.doesNotThrow(() => process.kill(replacementPid, 0));
  assert.equal(await harness.hasSession(sessionName), true, 'the replacement session must survive stale actions');

  const currentTarget = await assertFreshExternalTmuxTarget(
    replacementTarget.tmux,
    { pid: replacementTarget.agentPid, startedAtMs: replacementTarget.startedAtMs },
  );
  const message = 'same pane replacement accepts current generation input';
  await sendToTmuxPane(currentTarget, message);
  await replacementAgent.waitForInput(message);
  await killTmuxPane(currentTarget);
  assert.equal(await harness.hasSession(sessionName), false, 'current generation termination must succeed');
});
