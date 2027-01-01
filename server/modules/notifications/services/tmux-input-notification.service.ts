import {
  userDb,
} from '@/modules/database/index.js';
import type {
  ExternalCliSession,
  ClaudeActivityTarget,
} from '@/modules/providers/index.js';
import { dodoSessionHref, sessionTitle } from '@/modules/dodo/index.js';

import { readProductEnv } from '../../../../shared/product-env.js';

import { completionTargetResolver } from './completion-target-resolver.service.js';
import { previewOrNull, previewsEnabled, readClaudeQuestion } from './notification-preview.service.js';
import { notifyInputRequired } from './notification-orchestrator.service.js';

/** Receipt-derived INPUT notifications follow the live monitor kill switch. */
export function tmuxInputNotificationsEnabled(): boolean {
  return readProductEnv('LIVE_NOTIFY') !== '0';
}

/**
 * Routes a Claude receipt RUN -> INPUT edge through the same durable target used
 * by the session bell.
 */
export function notifyTmuxInputRequiredIfWatched(
  target: ClaudeActivityTarget,
  occurrenceKey: string,
): void {
  if (!tmuxInputNotificationsEnabled()) return;
  let userId: number | null;
  try {
    userId = userDb.getFirstUser()?.id ?? null;
  } catch {
    return;
  }
  if (userId == null) return;

  const session: ExternalCliSession = {
    tmuxName: target.tmuxName,
    tmux: target.tmux,
    kind: target.kind,
    agentPid: target.process.pid,
    startedAtMs: target.process.startedAtMs,
    binding: target.binding,
    ...(target.providerSessionId ? { providerSessionId: target.providerSessionId } : {}),
  };
  let resolution;
  try {
    [resolution] = completionTargetResolver.resolveDetailedScan({ ok: true, sessions: [session] }, userId);
  } catch {
    return;
  }
  if (!resolution?.target.watched) return;
  const send = (preview: string | null) => notifyInputRequired({
    userId,
    preview,
    provider: target.kind,
    sessionId: resolution.appSessionId ?? resolution.target.alias,
    sessionName: sessionTitle(target.tmuxName, target.cwd ?? undefined, target.kind, target.tmux.paneId, target.alias),
    occurrenceKey,
    href: resolution.appSessionId ? dodoSessionHref(target.tmux) : dodoSessionHref(target.tmux) + '?tab=terminal',
  });
  if (!previewsEnabled(userId)) return send(null);
  void previewOrNull(() => readClaudeQuestion(target)).then(send).catch(() => {});
}
