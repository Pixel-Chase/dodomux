import {
  completionNotificationOutboxDb,
  userDb,
} from '@/modules/database/index.js';
import {
  getExternalCliSessionsDetailed,
  onTranscriptChanged,
  resolveExternalSessionActivity,
  type ExternalCliSession,
  type ExternalCliSessionsDetailedResult,
} from '@/modules/providers/index.js';

import { readProductEnv } from '../../../../shared/product-env.js';

import { startEventDrivenMonitorLoop, TURN_MONITOR_FALLBACK_MS } from './event-driven-monitor-loop.service.js';
import { previewOrNull, previewsEnabled, readClaudeReply, rememberReplyPreview } from './notification-preview.service.js';
import { createExternalTurnMonitor } from './external-turn-monitor.service.js';

const EVENT_DRIVEN_PROVIDERS = new Set(['claude', 'codex']);

export type ExternalCompletionSessionRoster = ReadonlyMap<string, ExternalCliSession>;

export function startExternalTurnMonitor(
  intervalMs = TURN_MONITOR_FALLBACK_MS,
  getDetailed: () => Promise<ExternalCliSessionsDetailedResult> = getExternalCliSessionsDetailed,
): (() => void) | null {
  if (readProductEnv('LIVE_NOTIFY') === '0') return null;
  const monitor = createExternalTurnMonitor({
    getDetailed,
    resolve: resolveExternalSessionActivity,
    getUserId: () => {
      try {
        return userDb.getFirstUser()?.id ?? null;
      } catch {
        return null;
      }
    },
    createTerminalDecision: (input) => completionNotificationOutboxDb.recordTerminalDecision(input),
    onReplyQueued: (outboxIds, userId, appSessionId) => {
      if (!appSessionId || !previewsEnabled(userId)) return;
      const preview = previewOrNull(() => readClaudeReply(appSessionId));
      for (const id of outboxIds) rememberReplyPreview(id, preview);
    },
  });
  return startEventDrivenMonitorLoop({
    tick: monitor.tick,
    subscribe: onTranscriptChanged,
    accepts: (change) => EVENT_DRIVEN_PROVIDERS.has(change.provider),
    fallbackMs: intervalMs,
  });
}
