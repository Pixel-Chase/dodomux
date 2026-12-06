import { userDb } from '@/modules/database/index.js';
import { serverStatusService } from '@/modules/status/index.js';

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
  message: string;
  /** Distinguishes two pushes about the same subject (e.g. its exhaustion and its reset). */
  occurrence: string;
};

type Tracked =
  | { kind: 'quota'; provider: QuotaProvider; window: QuotaWindow }
  | { kind: 'resource' };

const PROVIDER_NAMES: Record<QuotaProvider, string> = { claude: 'Claude', codex: 'Codex' };

function windowName(window: QuotaWindow): string {
  if (window.id === 'spend_limit') return window.period ? `${window.period} spend` : 'spend';
  const minutes = window.windowMinutes;
  if (minutes === 7 * 24 * 60) return 'weekly';
  if (minutes != null && minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}-day`;
  if (minutes != null && minutes % 60 === 0) return `${minutes / 60}-hour`;
  return minutes != null ? `${minutes}-minute` : '';
}

/** "5d 8h", "1h 48m", "12m": push text is English, like the server's other notifications. */
export function formatDurationShort(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
  return `${rest}m`;
}

function quotaSubject(provider: QuotaProvider, window: QuotaWindow): string {
  return [PROVIDER_NAMES[provider], windowName(window), 'usage limit'].filter(Boolean).join(' ');
}

function startedMessage(alert: StatusAlert, now: number): string {
  switch (alert.kind) {
    case 'quota': {
      const { resetsAt } = alert.window;
      const reset = resetsAt != null && resetsAt > now ? ` · resets in ${formatDurationShort(resetsAt - now)}` : '';
      return `${quotaSubject(alert.provider, alert.window)} reached${reset}`;
    }
    case 'disk':
      return `${alert.disk.id === 'home' ? 'Home' : 'System'} disk is ${Math.round(alert.disk.usedPercent)}% full — agents may fail to write files`;
    case 'memory':
      return `Memory is ${Math.round(alert.usedPercent)}% used — agents may be stopped`;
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
              deps.push({
                provider: tracked.provider,
                key,
                message: `${quotaSubject(tracked.provider, tracked.window)} has reset — agents can continue`,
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
          deps.push({
            provider: alert.kind === 'quota' ? alert.provider : 'system',
            key: alert.key,
            message: startedMessage(alert, at),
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
