import express from 'express';

import {
  completionAppAlias,
  completionAppIdentityKey,
  completionExternalGenerationAlias,
  completionExternalGenerationIdentityFromSession,
  completionExternalGenerationIdentityKey,
  completionNotificationTargetsDb,
  notificationPreferencesDb,
  pushSubscriptionsDb,
  userDb,
} from '../modules/database/index.js';
import { getPublicKey } from '../services/vapid-keys.js';
import { getExternalCliSessionsDetailedFresh } from '../modules/providers/index.js';
import {
  completionTargetResolver,
  sendTestWebPush,
  wakeCompletionOutboxDispatcher,
} from '../modules/notifications/index.js';
import { isLocale } from '../../shared/i18n/locale.js';

const router = express.Router();
const lastTestPushByUser = new Map();
const TEST_PUSH_COOLDOWN_MS = 3_000;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// The phone asks for bell status as soon as its session list changes, and that
// list comes from a fresh scan. A cached or in-flight scan can predate a pane
// started a moment ago, which then reads as not_found and loses its bell.
const completionStatusDetailedDiscovery = (req) => (
  typeof req.app.locals.completionStatusDetailedDiscovery === 'function'
    ? req.app.locals.completionStatusDetailedDiscovery
    : getExternalCliSessionsDetailedFresh
);

const deviceState = (userId, endpoint) => {
  const registered = typeof endpoint === 'string' && endpoint.length > 0
    && pushSubscriptionsDb.getPushSubscriptions(userId).some((subscription) => subscription.endpoint === endpoint);
  return {
    supported: true,
    registered,
    setupRequired: notificationPreferencesDb.isCompletionWebPushSetupRequired(userId),
    reason: registered ? null : (typeof endpoint === 'string' && endpoint.length > 0
      ? 'endpoint_not_registered'
      : 'device_endpoint_missing'),
  };
};

const boundedString = (value, maximum) => typeof value === 'string' && value.length > 0 && value.length <= maximum;

const validPushEndpoint = (endpoint) => {
  if (!boundedString(endpoint, 2048)) return false;
  try {
    const url = new URL(endpoint);
    // HTTP is allowed only for localhost browser-test subscriptions.
    return (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))
      && !url.username && !url.password;
  } catch {
    return false;
  }
};

const validBase64UrlKey = (key) => {
  if (!boundedString(key, 512) || !/^[A-Za-z0-9_-]+$/.test(key)) return false;
  const decoded = Buffer.from(key, 'base64url');
  return decoded.length > 0 && decoded.toString('base64url') === key;
};

const validExternalDescriptorSession = (session) => isRecord(session)
  && boundedString(session.kind, 32)
  && isRecord(session.tmux)
  && boundedString(session.tmux.socketPath, 1024)
  && boundedString(session.tmux.sessionId, 512)
  && boundedString(session.tmux.windowId, 128)
  && boundedString(session.tmux.paneId, 128)
  && Number.isSafeInteger(session.agentPid) && session.agentPid > 0
  && Number.isFinite(session.startedAtMs) && session.startedAtMs > 0;
const externalCompletionKinds = new Set(['claude', 'codex']);
const validDetailedExternalSession = (session) => isRecord(session)
  && boundedString(session.kind, 32)
  && (!externalCompletionKinds.has(session.kind) || validExternalDescriptorSession(session));

router.get('/access', (req, res) => {
  res.json({
    authMode: 'passkey',
    canManage: true,
    currentIdentity: req.user?.username ?? 'owner',
    role: 'owner',
    owner: req.user?.username ?? 'owner',
    users: []
  });
});

// ===============================
// User Interface & Push Locale
// ===============================

router.get('/locale', (req, res) => {
  try {
    const stored = userDb.getStoredLocale(req.user.id);
    res.json({
      locale: userDb.getLocale(req.user.id),
      configured: stored !== null,
    });
  } catch (error) {
    console.error('Error fetching user locale:', error);
    res.status(500).json({ error: 'Failed to fetch user locale' });
  }
});

router.put('/locale', (req, res) => {
  try {
    const { locale } = req.body || {};
    if (!isLocale(locale)) {
      return res.status(400).json({ error: 'Invalid locale', code: 'INVALID_LOCALE' });
    }
    userDb.updateLocale(req.user.id, locale);
    res.json({ success: true, locale });
  } catch (error) {
    console.error('Error saving user locale:', error);
    res.status(500).json({ error: 'Failed to save user locale' });
  }
});

// ===============================
// Notification Preferences
// ===============================

router.get('/notification-preferences', async (req, res) => {
  try {
    const preferences = notificationPreferencesDb.getPreferences(req.user.id);
    res.json({ success: true, preferences });
  } catch (error) {
    console.error('Error fetching notification preferences:', error);
    res.status(500).json({ error: 'Failed to fetch notification preferences' });
  }
});

router.put('/notification-preferences', async (req, res) => {
  try {
    const update = notificationPreferencesDb.updateCompletionPreferencesAndDeliveryState(
      req.user.id, req.body || {}, Date.now(),
    );
    if (update.wakeDispatcher) wakeCompletionOutboxDispatcher();
    res.json({ success: true, preferences: update.preferences });
  } catch (error) {
    console.error('Error saving notification preferences:', error);
    res.status(500).json({ error: 'Failed to save notification preferences' });
  }
});

router.post('/completion-notifications/status', async (req, res) => {
  try {
    const body = isRecord(req.body) ? req.body : {};
    const descriptors = body.descriptors ?? [];
    if (!Array.isArray(descriptors) || descriptors.length > 200) {
      return res.status(400).json({ error: 'descriptors must be an array of at most 200 items' });
    }

    const requested = new Map();
    for (const descriptor of descriptors) {
      if (!isRecord(descriptor)) return res.status(400).json({ error: 'Each descriptor must be an object' });
      if (descriptor.kind === 'app'
        && boundedString(descriptor.provider, 128) && boundedString(descriptor.sessionId, 512)) {
        const identity = { provider: descriptor.provider, sessionId: descriptor.sessionId };
        requested.set(completionAppIdentityKey(identity), {
          alias: completionAppAlias(identity), kind: 'app', ...identity,
        });
        continue;
      }
      if (descriptor.kind === 'external_generation' && validExternalDescriptorSession(descriptor.session)) {
        const identity = completionExternalGenerationIdentityFromSession(descriptor.session);
        if (identity) {
          requested.set(completionExternalGenerationIdentityKey(identity), {
            alias: completionExternalGenerationAlias(identity), kind: 'external_generation',
          });
          continue;
        }
      }
      return res.status(400).json({ error: 'Invalid completion notification descriptor' });
    }

    const externalRequested = [...requested.values()].some(
      (descriptor) => descriptor.kind === 'external_generation',
    );
    let externalByAlias = new Map();
    if (externalRequested) {
      let detailed;
      try {
        detailed = await completionStatusDetailedDiscovery(req)();
      } catch {
        return res.status(503).json({ error: 'discovery_unavailable' });
      }
      if (!isRecord(detailed) || detailed.ok !== true
        || !Array.isArray(detailed.sessions)
        || !detailed.sessions.every(validDetailedExternalSession)) {
        return res.status(503).json({ error: 'discovery_unavailable' });
      }
      const externalStatuses = completionTargetResolver.resolveExternalStatuses(detailed, req.user.id);
      externalByAlias = new Map(externalStatuses.map((status) => [status.alias, status]));
    }

    const targets = [];
    for (const [, descriptor] of requested) {
      if (descriptor.kind === 'app') {
        targets.push(completionTargetResolver.resolveAppDescriptor({
          provider: descriptor.provider,
          sessionId: descriptor.sessionId,
        }, req.user.id));
        continue;
      }
      targets.push(externalByAlias.get(descriptor.alias) ?? {
        alias: descriptor.alias,
        mappingState: 'none',
        reason: 'not_found',
      });
    }

    res.json({
      globalPaused: notificationPreferencesDb.isCompletionGlobalPaused(req.user.id),
      targets,
      device: deviceState(req.user.id, body.deviceEndpoint),
    });
  } catch (error) {
    console.error('Error fetching completion notification status:', error);
    res.status(500).json({ error: 'Failed to fetch completion notification status' });
  }
});

router.put('/completion-notifications', async (req, res) => {
  try {
    const mutation = req.body;
    if (!isRecord(mutation)
      || !boundedString(mutation.alias, 1024)
      || !Number.isInteger(mutation.expectedRevision) || mutation.expectedRevision < 0
      || !boundedString(mutation.mutationId, 128)
      || typeof mutation.watched !== 'boolean') {
      return res.status(400).json({ error: 'Invalid completion notification mutation' });
    }

    const result = completionNotificationTargetsDb.setWatch(req.user.id, mutation);
    if (!result.ok) {
      return res.status(result.reason === 'not_found' ? 404 : 409).json({
        error: result.reason,
        target: result.reason === 'revision_conflict' ? result.target : null,
        globalPaused: notificationPreferencesDb.isCompletionGlobalPaused(req.user.id),
        device: deviceState(req.user.id, req.body?.deviceEndpoint),
      });
    }
    res.json({
      target: result.target,
      globalPaused: result.globalPaused,
      device: deviceState(req.user.id, req.body?.deviceEndpoint),
    });
  } catch (error) {
    console.error('Error saving completion notification:', error);
    res.status(500).json({ error: 'Failed to save completion notification' });
  }
});
// ===============================
// Push Subscription Management
// ===============================

router.get('/push/vapid-public-key', async (req, res) => {
  try {
    const publicKey = getPublicKey();
    res.json({ publicKey });
  } catch (error) {
    console.error('Error fetching VAPID public key:', error);
    res.status(500).json({ error: 'Failed to fetch VAPID public key' });
  }
});

router.post('/push/subscribe', async (req, res) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!validPushEndpoint(endpoint) || !isRecord(keys)
      || !validBase64UrlKey(keys.p256dh) || !validBase64UrlKey(keys.auth)) {
      return res.status(400).json({ error: 'Invalid push subscription', code: 'INVALID_PUSH_SUBSCRIPTION' });
    }
    pushSubscriptionsDb.createPushSubscription(req.user.id, endpoint, keys.p256dh, keys.auth);
    const preferences = notificationPreferencesDb.getPreferences(req.user.id);
    const update = notificationPreferencesDb.updateCompletionPreferencesAndDeliveryState(
      req.user.id,
      { ...preferences, channels: { ...preferences.channels, webPush: true } },
      Date.now(),
      true,
    );
    if (update.wakeDispatcher) wakeCompletionOutboxDispatcher();
    res.json({ success: true, device: deviceState(req.user.id, endpoint) });
  } catch (error) {
    if (error?.code === 'endpoint_owned_by_another_user') {
      return res.status(409).json({ error: 'endpoint_owned_by_another_user' });
    }
    console.error('Error saving push subscription:', error);
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

router.post('/push/register', async (req, res) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!validPushEndpoint(endpoint) || !isRecord(keys)
      || !validBase64UrlKey(keys.p256dh) || !validBase64UrlKey(keys.auth)) {
      return res.status(400).json({ error: 'Invalid push subscription', code: 'INVALID_PUSH_SUBSCRIPTION' });
    }
    pushSubscriptionsDb.createPushSubscription(req.user.id, endpoint, keys.p256dh, keys.auth);
    res.json({ success: true, device: deviceState(req.user.id, endpoint) });
  } catch (error) {
    if (error?.code === 'endpoint_owned_by_another_user') {
      return res.status(409).json({ error: 'endpoint_owned_by_another_user' });
    }
    console.error('Error registering push subscription:', error);
    res.status(500).json({ error: 'Failed to register push subscription' });
  }
});

router.post('/push/unsubscribe', async (req, res) => {
  try {
    const { endpoint } = req.body || {};
    if (typeof endpoint !== 'string' || !endpoint) {
      return res.status(400).json({ error: 'Missing endpoint' });
    }
    pushSubscriptionsDb.deletePushSubscriptionForUser(req.user.id, endpoint);
    res.json({
      success: true,
      device: deviceState(req.user.id, endpoint),
    });
  } catch (error) {
    console.error('Error removing push subscription:', error);
    res.status(500).json({ error: 'Failed to remove push subscription' });
  }
});

router.post('/push/test', async (req, res) => {
  try {
    const now = Date.now();
    const lastSent = lastTestPushByUser.get(req.user.id) ?? 0;
    if (now - lastSent < TEST_PUSH_COOLDOWN_MS) {
      return res.status(429).json({
        error: 'Please wait a few seconds before sending another test notification.',
        code: 'PUSH_TEST_RATE_LIMITED',
      });
    }
    lastTestPushByUser.set(req.user.id, now);
    const result = await sendTestWebPush(req.user.id);
    if (result.subscriptionCount === 0) {
      return res.status(400).json({
        error: 'No push subscription is registered for this account.',
        code: 'NO_PUSH_SUBSCRIPTIONS',
      });
    }
    res.json({ success: result.sent > 0, ...result });
  } catch (error) {
    console.error('Error sending test push notification:', error);
    res.status(500).json({ error: 'Failed to send test push notification' });
  }
});

export default router;
