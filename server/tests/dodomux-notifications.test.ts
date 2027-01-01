import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-notify-')), 'db.sqlite');
const { initializeDatabase, completionNotificationTargetsDb, userDb } = await import('../modules/database/index.js');
await initializeDatabase();
const { autoWatchAgentSessionsEnabled, ensureAutoWatched } = await import(
  '../modules/notifications/services/completion-target-resolver.service.js'
);

const owner = userDb.createUser('owner', 'disabled:passkey-only');
const ownerId = Number(owner.id);

test('discovered sessions are watched for the owner, idempotently', () => {
  const target = completionNotificationTargetsDb.createTarget('generation:test-1', 'external_generation', ['alias-1']);
  assert.equal(completionNotificationTargetsDb.getWatch(ownerId, target.id), false);

  const watched = ensureAutoWatched(target, 'alias-1', ownerId, true);
  assert.equal(completionNotificationTargetsDb.getWatch(ownerId, target.id), true);
  assert.equal(watched.revision, target.revision + 1);

  const again = ensureAutoWatched(watched, 'alias-1', ownerId, true);
  assert.equal(again.revision, watched.revision, 'an already watched target is left untouched');
});

test('auto-watch can be switched off and then leaves targets alone', () => {
  const target = completionNotificationTargetsDb.createTarget('generation:test-2', 'external_generation', ['alias-2']);
  ensureAutoWatched(target, 'alias-2', ownerId, false);
  assert.equal(completionNotificationTargetsDb.getWatch(ownerId, target.id), false);
  assert.equal(autoWatchAgentSessionsEnabled({}), true);
  assert.equal(autoWatchAgentSessionsEnabled({ DODOMUX_NOTIFY_ALL_SESSIONS: '0' }), false);
});

const { dodoSessionHref, dodoSessionId } = await import('../modules/dodo/session-id.js');
const { completionPayload, createExternalTurnMonitor } = await import(
  '../modules/notifications/services/external-turn-monitor.service.js'
);
const { buildNotificationPayload, createNotificationEvent } = await import(
  '../modules/notifications/services/notification-orchestrator.service.js'
);

const paneTmux = { socketPath: '/tmp/tmux-1000/default', sessionId: '$5', windowId: '@3', paneId: '%12' };

test('the phone session id is URL-safe, stable and keeps tmux servers apart', () => {
  const id = dodoSessionId(paneTmux);
  assert.match(id, /^[0-9a-f]{8}-5-3-12$/);
  assert.equal(dodoSessionId({ ...paneTmux }), id);
  assert.equal(encodeURIComponent(id), id);
  assert.notEqual(dodoSessionId({ ...paneTmux, socketPath: '/tmp/tmux-1000/other' }), id);
  assert.notEqual(dodoSessionId({ ...paneTmux, paneId: '%13' }), id);
  assert.equal(dodoSessionHref(paneTmux), `/session/${id}`);
  assert.ok(!id.includes('tmux-1000'), 'the socket path itself is not revealed');
});

test('a reply-ready notification opens the pane it is about', () => {
  const payload = completionPayload({ tmuxName: 'api', tmux: paneTmux, kind: 'codex' } as never);
  assert.equal(payload.navigation.href, dodoSessionHref(paneTmux));
  assert.equal(payload.title, 'api');
});

test('an input-required notification carries the pane link, and none without one', () => {
  const withLink = buildNotificationPayload(createNotificationEvent({
    provider: 'claude',
    sessionId: 'transcript-uuid',
    kind: 'action_required',
    code: 'input.required',
    meta: { sessionName: 'api' },
    href: dodoSessionHref(paneTmux),
  }));
  assert.equal(withLink.navigation?.href, dodoSessionHref(paneTmux));

  const withoutLink = buildNotificationPayload(createNotificationEvent({
    provider: 'claude',
    sessionId: 'transcript-uuid',
    kind: 'action_required',
    code: 'input.required',
  }));
  assert.equal(withoutLink.navigation, undefined);
});

test('the turn monitor links an action-required push to the waiting pane', async () => {
  const { completionExternalGenerationIdentityFromSession, completionExternalGenerationIdentityKey } = await import(
    '../modules/database/index.js'
  );
  const session = { tmuxName: 'api', tmux: paneTmux, kind: 'claude', binding: 'observed', providerSessionId: 'test-thread', agentPid: 4242, startedAtMs: 1_000 };
  const generationIdentityKey = completionExternalGenerationIdentityKey(
    completionExternalGenerationIdentityFromSession(session as never)!,
  );
  let activity: 'running' | 'asking_user' = 'running';
  const pushed: Array<{ href: string; sessionId: string }> = [];
  const monitor = createExternalTurnMonitor({
    getDetailed: async () => ({ ok: true, sessions: [session] }) as never,
    resolve: async () => ({
      status: 'resolved',
      activity,
      terminalOutcome: 'none',
      evidenceCursor: `cursor-${activity}`,
      evidenceDigest: `digest-${activity}`,
      appSession: { session_id: 'app-session' },
      transcriptEnded: false,
    }) as never,
    resolveTargets: (() => [{
      generationIdentityKey,
      generationTargetId: 1,
      appSessionId: 'app-session',
      target: { alias: 'alias-pane', watched: true },
    }]) as never,
    getUserId: () => ownerId,
    observeGeneration: () => ({ state: 'running', sequence: 1, replay: false, stateRevision: 1 }) as never,
    createTerminalDecision: () => ({ status: 'baselined', decisionIds: [] }) as never,
    listGenerationTargets: () => [],
    touchObservedGenerations: () => undefined,
    listStaleGenerationCandidates: () => [],
    pruneStaleGenerationCandidates: () => 0,
    generationCount: () => 0,
    notifyActionRequired: (args) => { pushed.push({ href: args.href, sessionId: args.sessionId }); },
  });

  await monitor.tick();
  activity = 'asking_user';
  await monitor.tick();
  assert.deepEqual(pushed, [{ href: dodoSessionHref(paneTmux), sessionId: 'app-session' }]);
});

test('status alerts are a notification event of their own, on by default', async () => {
  const { notificationPreferencesDb } = await import('../modules/database/index.js');
  assert.equal(notificationPreferencesDb.getPreferences(ownerId).events.statusAlerts, true);
  const update = notificationPreferencesDb.updateCompletionPreferencesAndDeliveryState(ownerId, { events: { statusAlerts: false } }, Date.now());
  assert.equal(update.preferences.events.statusAlerts, false);
  assert.equal(update.preferences.events.actionRequired, true, 'other events keep their value');
  assert.equal(notificationPreferencesDb.getPreferences(ownerId).events.statusAlerts, false);
});

test('global user locale defaults to English and applies uniformly across all devices and outbox deliveries', async () => {
  const {
    completionNotificationOutboxDb,
    notificationPreferencesDb,
    pushSubscriptionsDb,
  } = await import('../modules/database/index.js');
  const { localizeCompletionPayload, sendTestWebPush } = await import('../modules/notifications/index.js');

  pushSubscriptionsDb.removeAllForUser(ownerId);
  pushSubscriptionsDb.createPushSubscription(ownerId, 'https://push.example/dev-phone', 'AQ', 'Ag');
  pushSubscriptionsDb.createPushSubscription(ownerId, 'https://push.example/dev-desktop', 'AQ', 'Ag');

  const sentBodies = async () => {
    const map = new Map<string, { title: string; body: string }>();
    const result = await sendTestWebPush(ownerId, {
      sendNotification: async (sub: { endpoint: string }, rawPayload: string) => {
        map.set(sub.endpoint, JSON.parse(rawPayload) as { title: string; body: string });
      },
    });
    return { result, map };
  };

  // Unset user locale defaults to English for every device.
  assert.equal(userDb.getStoredLocale(ownerId), null);
  assert.equal(userDb.getLocale(ownerId), 'en');
  const defaultPush = await sentBodies();
  assert.deepEqual(defaultPush.result, { subscriptionCount: 2, sent: 2, failed: 0 });
  assert.equal(defaultPush.map.get('https://push.example/dev-phone')?.body, 'Test notification — Web Push is working on this device.');
  assert.equal(defaultPush.map.get('https://push.example/dev-desktop')?.body, 'Test notification — Web Push is working on this device.');

  // Switching the global user locale to Chinese updates all subscribed devices uniformly.
  userDb.updateLocale(ownerId, 'zh');
  const zhPush = await sentBodies();
  assert.equal(zhPush.map.get('https://push.example/dev-phone')?.body, '测试通知 — 当前设备的网页推送工作正常。');
  assert.equal(zhPush.map.get('https://push.example/dev-desktop')?.body, '测试通知 — 当前设备的网页推送工作正常。');

  // Outbox deliveries resolve the owner's global locale at claim/dispatch time.
  const prefs = notificationPreferencesDb.getPreferences(ownerId);
  notificationPreferencesDb.updateCompletionPreferencesAndDeliveryState(
    ownerId,
    { ...prefs, channels: { ...prefs.channels, webPush: true } },
    Date.now(),
    true,
  );
  const target = completionNotificationTargetsDb.createTarget('generation:i18n-outbox', 'external_generation', ['alias-i18n']);
  ensureAutoWatched(target, 'alias-i18n', ownerId, true);
  completionNotificationTargetsDb.observeGeneration(target.id, 'cursor-1', 'running');
  const decision = completionNotificationOutboxDb.recordTerminalDecision({
    generationTargetId: target.id,
    evidenceCursor: 'cursor-2',
    eventCode: 'reply_ready',
    targetAliasSnapshot: 'alias-i18n',
    payload: completionPayload({ tmuxName: 'api', tmux: paneTmux, kind: 'claude' } as never),
    now: Date.now(),
  });
  assert.equal(decision.status, 'decided');

  const claimed = completionNotificationOutboxDb.claimDue(Date.now() + 1_000, 10);
  assert.equal(claimed.length, 2);
  for (const delivery of claimed) {
    assert.equal(delivery.locale, 'zh');
    const rendered = localizeCompletionPayload(delivery.payload, delivery.locale);
    assert.equal(rendered.body, 'Claude：回复已就绪');
    assert.equal('template' in rendered, false);
  }

  // Legacy outbox rows stored without a template keep their pre-rendered body untouched.
  const legacyRendered = localizeCompletionPayload({
    title: 'legacy-pane',
    body: 'Claude: Reply ready',
    tag: 'completion:legacy',
    navigation: { href: '/session/legacy', title: 'legacy-pane' },
  }, 'zh');
  assert.equal(legacyRendered.body, 'Claude: Reply ready');
});

test('a push names an unnamed tmux session like the session list does', () => {
  const title = (session: object) => completionPayload({ tmux: paneTmux, kind: 'claude', cwd: '/srv/shop/', ...session } as never).title;
  assert.equal(title({ tmuxName: '0' }), 'shop');
  assert.equal(title({ tmuxName: 'api' }), 'api');
  assert.equal(title({ tmuxName: '0', alias: 'My shop' }), 'My shop');
});
