import { pushSubscriptionsDb, userDb } from '@/modules/database/index.js';

import type { CodexTask } from '../../../../shared/codex-tasks.js';
import { previewText } from '../../../../shared/notification-preview.js';

import { previewOrNull, previewsEnabled } from './notification-preview.service.js';
import { notifyCodexTask } from './notification-orchestrator.service.js';
import { tmuxInputNotificationsEnabled } from './tmux-input-notification.service.js';
import { setWaitingCount } from './waiting-count.service.js';

/**
 * Push notifications for shared Codex tasks (threads loaded in the Codex
 * app-server, see `server/modules/codex-tasks`):
 * - a task starts waiting for an approval or an answer;
 * - a running or waiting task finishes its turn, or ends with an error.
 *
 * The monitor only reads the task list. It never subscribes to a thread, so
 * watching cannot keep a thread loaded or change who receives its requests.
 * The first reading after a start (or after a pause) only records what is
 * already there, so a restart does not repeat pushes. A task that is already
 * idle when it first appears is not announced.
 */

export type CodexTaskPush = {
  taskId: string;
  title: string;
  event: 'wait' | 'done' | 'error';
  /** Distinguishes two pushes of the same kind about the same task. */
  occurrence: number;
};

export function createCodexTaskMonitor(deps: {
  read: () => Promise<CodexTask[]>;
  push: (push: CodexTaskPush) => void;
}): { tick(): Promise<void>; reset(): void } {
  let seen = new Map<string, CodexTask['status']>();
  let primed = false;
  let occurrences = 0;

  return {
    /** Forgets every task: the next reading is a baseline again. */
    reset() {
      seen = new Map();
      primed = false;
      setWaitingCount('codex', 0);
    },
    async tick() {
      // A failed read throws before any state changes: the task list of an
      // unreachable daemon is unknown, not empty.
      const tasks = await deps.read();
      setWaitingCount('codex', tasks.filter((task) => task.status === 'WAIT').length);
      const next = new Map<string, CodexTask['status']>();
      for (const task of tasks) {
        const before = seen.get(task.id);
        next.set(task.id, task.status);
        if (!primed || before === task.status) continue;
        const wasActive = before === 'RUN' || before === 'WAIT';
        let event: CodexTaskPush['event'] | null = null;
        if (task.status === 'WAIT') event = 'wait';
        else if (wasActive && task.status === 'READY') event = 'done';
        else if (wasActive && task.status === 'ERROR') event = 'error';
        if (event) deps.push({ taskId: task.id, title: task.title, event, occurrence: (occurrences += 1) });
      }
      seen = next;
      primed = true;
    },
  };
}

/**
 * Checks every few seconds while this server has a device to notify. Without
 * one (or with live notifications switched off) it does not contact the Codex
 * daemon at all. stop() ends it on shutdown.
 */
export function startCodexTaskMonitor(
  read: () => Promise<CodexTask[]>,
  /** The agent's latest words in a task, read without subscribing to it. */
  latestReply: (taskId: string) => Promise<string | null>,
  intervalMs = 5_000,
): { stop(): void } {
  let userId: number | null = null;
  const monitor = createCodexTaskMonitor({
    read,
    push: (push) => {
      const owner = userId;
      if (owner == null) return;
      if (push.event === 'error' || !previewsEnabled(owner)) return notifyCodexTask({ userId: owner, ...push });
      void previewOrNull(async () => previewText(await latestReply(push.taskId)))
        .then((preview) => notifyCodexTask({ userId: owner, ...push, preview }))
        .catch(() => {});
    },
  });
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      userId = tmuxInputNotificationsEnabled() ? (userDb.getFirstUser()?.id ?? null) : null;
      if (userId == null || !pushSubscriptionsDb.getSubscriptions(userId).length) {
        monitor.reset();
        return;
      }
      await monitor.tick();
    } catch {
      // An offline or unsupported daemon is the normal case on a machine that
      // does not run one; the Codex tab reports it. Keep the last reading.
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}
