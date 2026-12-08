import { userDb } from '@/modules/database/index.js';
import { serverStatusService } from '@/modules/status/index.js';

import { formatDuration } from '../../../../shared/i18n/duration.js';
import {
  renderStatusAlertMessage,
  type StatusAlertDescriptor,
  type StatusAlertWindowDescriptor,
} from '../../../../shared/i18n/push-messages.js';
import {
  collectStatusAlerts,
  type QuotaProvider,
  type QuotaWindow,
  type ServerStatusResponse,
  type StatusAlert,
} from '../../../../shared/server-status.js';

import { notifyStatusAlert } from './notification-orchestrator.service.js';

/**
 * Push notifications for the Status page's critical alerts:
 * - a Claude/Codex usage limit is used up, and later, once its reset time
 *   has passed, that the agents can continue;
 * - the disk or memory reached the critical level.
 *
 * Each alert is sent once when it starts. A resource alert is sent again only
 * after the reading fell below the warning level (so a disk hovering around
 * 90 % does not notify every minute). The first reading after a server start
 * only records what is already wrong, so a restart does not repeat pushes.
 */

export type StatusPush = {
  provider: QuotaProvider | 'system';
  key: string;
  /** Structured alert payload localized per subscribed device at delivery time. */
  alert: StatusAlertDescriptor;
  /** English fallback text for logs and legacy consumers. */
  message: string;
  /** Distinguishes two pushes about the same subject (e.g. its exhaustion and its reset). */
  occurrence: string;
};

type Tracked =
  | { kind: 'quota'; provider: QuotaProvider; window: QuotaWindow }
  | { kind: 'resource' };

/** "5d 8h", "1h 48m", "12m": English short duration kept for existing callers/tests. */
export function formatDurationShort(ms: number): string {
  return formatDuration(ms, 'en');
}

function windowDescriptor(window: QuotaWindow): StatusAlertWindowDescriptor {
  return {
    id: window.id,
    windowMinutes: window.windowMinutes,
    ...(window.period ? { period: window.period } : {}),
  };
}

function startedAlert(alert: StatusAlert, now: number): StatusAlertDescriptor {
  switch (alert.kind) {
    case 'quota': {
      const { resetsAt } = alert.window;
      return {
        kind: 'quota_reached',
        provider: alert.provider,
        window: windowDescriptor(alert.window),
        resetsInMs: resetsAt != null && resetsAt > now ? resetsAt - now : null,
      };
    }
    case 'disk':
      return {
        kind: 'disk_critical',
        diskId: alert.disk.id,
        usedPercent: alert.disk.usedPercent,
      };
    case 'memory':
      return {
        kind: 'memory_critical',
        usedPercent: alert.usedPercent,
      };
  }
}

export function createStatusAlertMonitor(deps: {
  read: () => Promise<Pick<ServerStatusResponse, 'system' | 'quotas'>>;
  push: (push: StatusPush) => void;
  now?: () => number;
}): { tick(): Promise<void> } {
  const now = deps.now ?? (() => Date.now());
  const active = new Map<string, Tracked>();
  let primed = false;
  let crossings = 0;

  return {
    async tick() {
      const status = await deps.read();
      const at = now();
      const alerts = collectStatusAlerts(status);
      const byKey = new Map(alerts.map((alert) => [alert.key, alert]));

      for (const [key, tracked] of active) {
        if (tracked.kind === 'quota') {
          const { resetsAt } = tracked.window;
          if (resetsAt != null && resetsAt <= at) {
            active.delete(key);
            if (primed) {
              const descriptor: StatusAlertDescriptor = {
                kind: 'quota_reset',
                provider: tracked.provider,
                window: windowDescriptor(tracked.window),
              };
              deps.push({
                provider: tracked.provider,
                key,
                alert: descriptor,
                message: renderStatusAlertMessage(descriptor, 'en'),
                occurrence: `reset:${resetsAt}`,
              });
            }
          } else if (byKey.get(key)?.level !== 'critical') {
            // No longer used up (or no longer read, e.g. the capture was turned off): forget it quietly.
            active.delete(key);
          }
        } else if (!byKey.has(key)) {
          // Back below the warning level: a new crossing notifies again.
          active.delete(key);
        }
      }

      for (const alert of alerts) {
        if (alert.level !== 'critical' || active.has(alert.key)) continue;
        if (alert.kind === 'quota') {
          active.set(alert.key, { kind: 'quota', provider: alert.provider, window: alert.window });
        } else {
          active.set(alert.key, { kind: 'resource' });
        }
        if (primed) {
          const descriptor = startedAlert(alert, at);
          deps.push({
            provider: alert.kind === 'quota' ? alert.provider : 'system',
            key: alert.key,
            alert: descriptor,
            message: renderStatusAlertMessage(descriptor, 'en'),
            occurrence: alert.kind === 'quota' ? `reached:${alert.window.resetsAt ?? 'unknown'}` : `crossing:${(crossings += 1)}`,
          });
        }
      }
      primed = true;
    },
  };
}

/** Checks once a minute (the readings change slowly); stop() ends it on shutdown. */
export function startStatusAlertMonitor(intervalMs = 60_000): { stop(): void } {
  const monitor = createStatusAlertMonitor({
    read: () => serverStatusService.read({ rates: false }),
    push: (push) => {
      let userId: number | null;
      try {
        userId = userDb.getFirstUser()?.id ?? null;
      } catch {
        return;
      }
      if (userId == null) return;
      notifyStatusAlert({ userId, ...push });
    },
  });
  let running = false;
  let reportedFailure = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await monitor.tick();
      reportedFailure = false;
    } catch (error) {
      if (!reportedFailure) console.warn('[status] the status alert check failed:', error);
      reportedFailure = true;
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void run(), 5_000);
  const timer = setInterval(() => void run(), intervalMs);
  first.unref();
  timer.unref();
  return {
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
