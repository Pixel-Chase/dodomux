import * as webPush from 'web-push';

import {
  notificationPreferencesDb,
  pushSubscriptionsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';

import {
  renderNotificationBody,
} from '../../../../shared/i18n/push-messages.js';

import { pushOptions, sessionPushTag } from './push-delivery.service.js';
import { waitingCount } from './waiting-count.service.js';

const KIND_TO_PREF_KEY = {
  action_required: 'actionRequired',
  stop: 'stop',
  // tmux 라이브(외부 구동) coding-agent 세션의 턴 완료 — 웹 구동 완료(stop)와 분리
  // 토글: tmux 옆에서 작업 중일 땐 이것만 끌 수 있어야 한다.
  live_stop: 'liveStop',
  error: 'error',
  status_alert: 'statusAlerts'
};

const recentEventKeys = new Map();
const DEDUPE_WINDOW_MS = 20000;
const seenInputOccurrences = new Set();

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(preferences, event) {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return eventEnabled;
}

function hasDuplicate(event) {
  if (event.code === 'input.required') {
    return Boolean(event.inputOccurrenceKey) && seenInputOccurrences.has(event.inputOccurrenceKey);
  }
  cleanupOldEventKeys();
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  return recentEventKeys.has(key);
}

function rememberDuplicate(event) {
  if (event.code === 'input.required') {
    if (event.inputOccurrenceKey) seenInputOccurrences.add(event.inputOccurrenceKey);
    return;
  }
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  recentEventKeys.set(key, Date.now());
}

function isDuplicate(event) {
  if (hasDuplicate(event)) return true;
  rememberDuplicate(event);
  return false;
}

function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false,
  inputOccurrenceKey = null,
  href = null,
}) {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    inputOccurrenceKey,
    href,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error) {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof error.message === 'string') {
    return error.message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName) {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function rowMatchesProvider(row, provider) {
  return row && (!provider || row.provider === provider);
}

function resolveSessionRow(sessionId, provider) {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = provider
    ? sessionsDb.getSessionByProviderSessionId(provider, sessionId)
    : null;
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession(event) {
  if (!event?.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id
  };
}

function resolveSessionName(event) {
  const explicitSessionName = normalizeSessionName(event.meta?.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

function buildNotificationPayload(event, locale = 'en') {
  const normalizedEvent = normalizeNotificationSession(event);
  const sessionName = resolveSessionName(normalizedEvent);
  const body = renderNotificationBody(normalizedEvent, locale);

  return {
    title: sessionName || 'DodoMux',
    body,
    // The session this push is about already waits, even if the next scan has not counted it.
    badgeCount: Math.max(waitingCount(), normalizedEvent.requiresUserAction ? 1 : 0),
    // In-app link the service worker opens on click; without one it opens the session list.
    ...(typeof normalizedEvent.href === 'string' && normalizedEvent.href.startsWith('/')
      ? { navigation: { href: normalizedEvent.href, title: sessionName || 'DodoMux' } }
      : {}),
    data: {
      sessionId: normalizedEvent.sessionId || null,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      tag: typeof normalizedEvent.meta?.tag === 'string'
        ? normalizedEvent.meta.tag
        : sessionPushTag(normalizedEvent.href) ?? `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}

function resolveUserLocale(userId) {
  try {
    return userDb.getLocale(userId);
  } catch {
    return 'en';
  }
}

function sendWebPushPayload(
  userId,
  subscriptions,
  payload,
  { sendNotification = webPush.sendNotification, pushClass = 'info' } = {},
) {
  if (!subscriptions.length) return Promise.resolve({ sent: 0, failed: 0 });
  const serializedPayload = JSON.stringify(payload);

  return Promise.allSettled(
    subscriptions.map((sub) =>
      sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload,
        pushOptions(pushClass, payload.data.tag)
      )
    )
  ).then((results) => {
    let sent = 0;
    let failed = 0;
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        sent += 1;
        return;
      }
      failed += 1;
      const statusCode = result.reason?.statusCode;
      if (statusCode === 410 || statusCode === 404) {
        if (pushSubscriptionsDb.removeSubscriptionForUser(userId, subscriptions[index].endpoint)) {
          console.warn('[Web Push] Subscription removed: HTTP', statusCode);
        }
      } else {
        console.error('[Web Push] Delivery failed:', Number.isInteger(statusCode) ? statusCode : 'transport_error');
      }
    });
    return { sent, failed };
  });
}

function sendWebPushEvent(userId, normalizedEvent) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();
  const locale = resolveUserLocale(userId);
  const payload = buildNotificationPayload(normalizedEvent, locale);
  const pushClass = normalizedEvent.requiresUserAction ? 'waiting' : normalizedEvent.kind === 'stop' ? 'reply' : 'info';
  return sendWebPushPayload(userId, subscriptions, payload, { pushClass });
}

function notifyUserIfEnabled({ userId, event }) {
  if (!userId || !event) {
    return;
  }

  const normalizedEvent = normalizeNotificationSession(event);
  const preferences = notificationPreferencesDb.getPreferences(userId);
  if (!isNotificationEventEnabled(preferences, normalizedEvent)) {
    return;
  }
  if (isDuplicate(normalizedEvent)) {
    return;
  }

  if (!preferences?.channels?.webPush) {
    return;
  }

  void sendWebPushEvent(userId, normalizedEvent).catch((err) => {
    console.error('Web push send error:', err);
  });
}

/**
 * @param {{ userId: number, provider: string, sessionId?: string | null, error: unknown, sessionName?: string | null }} args
 */
function notifyRunFailed({ userId, provider, sessionId = null, error, sessionName = null }) {
  const errorMessage = normalizeErrorMessage(error);

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`
    })
  });
}

/**
 * A tmux-driven agent has stopped running and is waiting for a choice,
 * approval, or direct answer. Per-session watch policy is checked by the
 * producer because external generations and app sessions use different
 * durable target identities.
 *
 * `href` is the phone's link to the waiting pane (see dodoSessionHref).
 *
 * @param {{ userId: number, provider: string, sessionId?: string | null, sessionName?: string | null, occurrenceKey?: string | null, href?: string | null, preview?: string | null }} args
 */
function notifyInputRequired({
  userId,
  provider,
  sessionId = null,
  sessionName = null,
  occurrenceKey = null,
  href = null,
  preview = null,
}) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'action_required',
      code: 'input.required',
      meta: { sessionName, preview },
      severity: 'warning',
      requiresUserAction: true,
      inputOccurrenceKey: occurrenceKey,
      href,
    }),
  });
}

/**
 * A Status page alert: a Claude/Codex usage limit used up or reset, or the
 * disk or memory nearly full. `key` names what the alert is about (e.g.
 * `quota:codex:primary`); it becomes the notification tag, so a reset
 * replaces the "used up" notification of the same window on the phone.
 *
 * @param {{ userId: number, provider: 'claude' | 'codex' | 'system', key: string, message?: string, alert?: import('../../../../shared/i18n/push-messages.js').StatusAlertDescriptor, occurrence: string }} args
 */
function notifyStatusAlert({ userId, provider, key, message, alert, occurrence }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      kind: 'status_alert',
      code: 'status.alert',
      meta: {
        ...(alert ? { statusAlert: alert } : {}),
        ...(message ? { message } : {}),
        sessionName: 'DodoMux',
        tag: `dodomux-status:${key}`,
      },
      severity: 'warning',
      dedupeKey: `status:${key}:${occurrence}`,
      href: '/#/status',
    }),
  });
}

/**
 * A shared Codex task (an app-server thread, not a tmux pane) started waiting
 * for the user, or finished its turn. One tag per task: a later push about the
 * same task replaces the earlier one on the phone. `sessionId` stays empty
 * because a thread id is not an app session and must not be resolved as one.
 *
 * @param {{ userId: number, taskId: string, title: string, event: 'wait' | 'done' | 'error', occurrence: number, preview?: string | null }} args
 */
function notifyCodexTask({ userId, taskId, title, event, occurrence, preview = null }) {
  const wait = event === 'wait';
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider: 'codex',
      kind: wait ? 'action_required' : 'stop',
      code: wait ? 'task.input_required' : event === 'error' ? 'task.failed' : 'task.turn_end',
      meta: { sessionName: title || 'Codex', tag: `dodomux-codex-task:${taskId}`, preview },
      severity: wait ? 'warning' : 'info',
      requiresUserAction: wait,
      dedupeKey: `codex-task:${taskId}:${event}:${occurrence}`,
      href: `/#/codex/${taskId}`,
    }),
  });
}

/**
 * Sends a safe diagnostic test push directly to all subscriptions registered
 * for the authenticated user, bypassing the 20s event deduplication window.
 * Localized using the user's persisted global locale (defaults to English).
 *
 * @param {number} userId
 * @param {{ sendNotification?: typeof webPush.sendNotification }} [options]
 * @returns {Promise<{ subscriptionCount: number, sent: number, failed: number }>}
 */
async function sendTestWebPush(userId, options = {}) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) {
    return { subscriptionCount: 0, sent: 0, failed: 0 };
  }
  const locale = resolveUserLocale(userId);
  const payload = {
    title: 'DodoMux',
    body: renderNotificationBody({ provider: 'system', kind: 'info', code: 'push.test' }, locale),
    navigation: { href: '/#/settings', title: 'DodoMux' },
    data: {
      code: 'push.test',
      provider: 'system',
      tag: `dodomux-push-test:${Date.now()}`,
    },
  };
  const { sent, failed } = await sendWebPushPayload(userId, subscriptions, payload, options);
  return { subscriptionCount: subscriptions.length, sent, failed };
}

export {
  buildNotificationPayload,
  createNotificationEvent,
  notifyUserIfEnabled,
  notifyRunFailed,
  notifyInputRequired,
  notifyStatusAlert,
  notifyCodexTask,
  sendTestWebPush,
};
