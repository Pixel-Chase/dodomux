import * as webPush from 'web-push';

import {
  notificationPreferencesDb,
  pushSubscriptionsDb,
  sessionsDb,
} from '@/modules/database/index.js';

const KIND_TO_PREF_KEY = {
  action_required: 'actionRequired',
  stop: 'stop',
  // tmux 라이브(외부 구동) coding-agent 세션의 턴 완료 — 웹 구동 완료(stop)와 분리
  // 토글: tmux 옆에서 작업 중일 땐 이것만 끌 수 있어야 한다.
  live_stop: 'liveStop',
  error: 'error',
  status_alert: 'statusAlerts'
};

const PROVIDER_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
  system: 'System'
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

function buildNotificationPayload(event) {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP = {
    'permission.required': normalizedEvent.meta?.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'input.required': 'Input required — the tmux session is waiting for you',
    'run.stopped': normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.failed': normalizedEvent.meta?.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'live.turn_end': normalizedEvent.meta?.stopReason === 'error'
      ? 'Turn ended with an error in the tmux session'
      : 'Reply ready — the tmux session finished its turn',
    'task.input_required': 'Input required — the task is waiting for you',
    'task.turn_end': 'Reply ready — the task finished its turn',
    'task.failed': 'The task ended with an error',
    'agent.notification': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'status.alert': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'The server status needs your attention',
    'push.enabled': 'Push notifications are now enabled!'
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  const message = CODE_MAP[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'DodoMux',
    // A status alert names its subject itself ("Codex weekly usage limit reached …").
    body: normalizedEvent.kind === 'status_alert' ? message : `${providerLabel}: ${message}`,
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
        : `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}
function sendWebPushPayload(userId, payload) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();

  const serializedPayload = JSON.stringify(payload);
  return Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload
      )
    )
  ).then((results) => {
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const statusCode = result.reason?.statusCode;
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscriptionForUser(userId, subscriptions[index].endpoint);
        } else {
          console.error('Web push send error:', result.reason);
        }
      }
    });
  });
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

  const payload = buildNotificationPayload(normalizedEvent);
  void sendWebPushPayload(userId, payload).catch((err) => {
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
 * @param {{ userId: number, provider: string, sessionId?: string | null, sessionName?: string | null, occurrenceKey?: string | null, href?: string | null }} args
 */
function notifyInputRequired({
  userId,
  provider,
  sessionId = null,
  sessionName = null,
  occurrenceKey = null,
  href = null,
}) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'action_required',
      code: 'input.required',
      meta: { sessionName },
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
 * @param {{ userId: number, provider: 'claude' | 'codex' | 'system', key: string, message: string, occurrence: string }} args
 */
function notifyStatusAlert({ userId, provider, key, message, occurrence }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      kind: 'status_alert',
      code: 'status.alert',
      meta: { message, sessionName: 'DodoMux', tag: `dodomux-status:${key}` },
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
 * @param {{ userId: number, taskId: string, title: string, event: 'wait' | 'done' | 'error', occurrence: number }} args
 */
function notifyCodexTask({ userId, taskId, title, event, occurrence }) {
  const wait = event === 'wait';
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider: 'codex',
      kind: wait ? 'action_required' : 'stop',
      code: wait ? 'task.input_required' : event === 'error' ? 'task.failed' : 'task.turn_end',
      meta: { sessionName: title || 'Codex', tag: `dodomux-codex-task:${taskId}` },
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
 *
 * @param {number} userId
 * @returns {Promise<{ subscriptionCount: number, sent: number, failed: number }>}
 */
async function sendTestWebPush(userId) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) {
    return { subscriptionCount: 0, sent: 0, failed: 0 };
  }
  const payload = {
    title: 'DodoMux',
    body: 'Test notification — Web Push is working on this device.',
    navigation: { href: '/#/settings', title: 'DodoMux' },
    data: {
      code: 'push.test',
      provider: 'system',
      tag: `dodomux-push-test:${Date.now()}`,
    },
  };
  const serializedPayload = JSON.stringify(payload);
  const results = await Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth,
          },
        },
        serializedPayload,
      ),
    ),
  );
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
      pushSubscriptionsDb.removeSubscriptionForUser(userId, subscriptions[index].endpoint);
    }
  });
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
