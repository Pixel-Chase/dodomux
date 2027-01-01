import { notificationPreferencesDb } from '@/modules/database/index.js';
import { askQuestionsOf } from '@/modules/dodo/index.js';
import { readClaudeStatus, sessionsService, type ClaudeActivityTarget } from '@/modules/providers/index.js';
import { claudeQuestions } from '@/modules/status/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

import type { ReplyPreview } from '../../../../shared/i18n/push-messages.js';
import { previewQuestion, previewText } from '../../../../shared/notification-preview.js';

/**
 * What a notification may quote, only after the user turned previews on. A
 * missing preview never holds back or changes the notification itself.
 */

const PREVIEW_TIMEOUT_MS = 2_500;
const HISTORY_LIMIT = 300;
const MAX_REMEMBERED = 100;

export function previewsEnabled(userId: number): boolean {
  try {
    return notificationPreferencesDb.getPreferences(userId).previews;
  } catch {
    return false;
  }
}

/** The value, or null once it fails or takes too long. */
export async function previewOrNull<T>(read: () => Promise<T | null>, timeoutMs = PREVIEW_TIMEOUT_MS): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The agent's last words, if they answer the latest prompt, and the time since that prompt. */
export function replyPreviewOf(messages: readonly NormalizedMessage[]): ReplyPreview | null {
  const isPrompt = (message: NormalizedMessage) => message.kind === 'text' && message.role === 'user'
    && !message.isLocalCommand && !message.isLocalCommandStdout && !message.isCompactSummary;
  const promptAt = messages.findLastIndex(isPrompt);
  const reply = messages.slice(promptAt + 1)
    .findLast((message) => message.kind === 'text' && message.role === 'assistant' && Boolean(message.content?.trim()));
  const text = previewText(reply?.displayText ?? reply?.content);
  if (!reply || !text) return null;
  const durationMs = promptAt < 0 ? Number.NaN : Date.parse(reply.timestamp) - Date.parse(messages[promptAt].timestamp);
  return { text, ...(durationMs >= 60_000 ? { durationMs } : {}) };
}

export async function readClaudeReply(appSessionId: string): Promise<ReplyPreview | null> {
  return replyPreviewOf((await sessionsService.fetchHistoryPage(appSessionId, { limit: HISTORY_LIMIT, before: null })).messages);
}

/** The question this exact wait is about, from the opt-in question hook. */
export async function readClaudeQuestion(target: ClaudeActivityTarget): Promise<string | null> {
  const { kind, tmux, process, binding, providerSessionId } = target;
  const live = await readClaudeStatus({ kind, tmux, process, binding, providerSessionId });
  if (live?.status !== 'waiting') return null;
  const asked = await claudeQuestions.read({
    pid: process.pid, procStart: live.procStart, sessionId: providerSessionId, waitingSince: live.statusUpdatedAt,
  });
  const questions = asked && askQuestionsOf('AskUserQuestion', { questions: asked.questions });
  return questions && previewQuestion(questions);
}

/**
 * Previews of queued replies, by outbox id. They stay in memory: conversation
 * text is not copied into the database, and a retry after a restart sends the
 * plain notification.
 */
const replies = new Map<number, Promise<ReplyPreview | null>>();

export function rememberReplyPreview(outboxId: number, preview: Promise<ReplyPreview | null>): void {
  replies.set(outboxId, preview);
  if (replies.size > MAX_REMEMBERED) replies.delete(replies.keys().next().value!);
}

export async function replyPreview(outboxId: number): Promise<ReplyPreview | null> {
  return (await replies.get(outboxId)) ?? null;
}
