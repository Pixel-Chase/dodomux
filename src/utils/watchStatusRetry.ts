/**
 * When to ask the server again for the bell status of the listed sessions.
 *
 * The status is otherwise read only when the session list changes, so an
 * answer that came too early (a pane started a moment ago, a request lost when
 * the app went to the background) would hide a session's bell for as long as
 * the session lives.
 */

/** Delays before each further request; after the last one the answer stands. */
export const WATCH_STATUS_RETRY_DELAYS_MS: readonly number[] = [2_000, 6_000, 15_000];

/**
 * A Claude session the server has seen always has a bell. One without, or a
 * failed request, means the answer is incomplete. Codex panes never have one.
 */
export function watchStatusIncomplete(
  sessions: ReadonlyArray<{ id: string; provider: string }>,
  bySessionId: Readonly<Record<string, { eligible: boolean } | undefined>> | null,
): boolean {
  if (!bySessionId) return sessions.length > 0;
  return sessions.some((session) => session.provider === 'claude' && !bySessionId[session.id]?.eligible);
}

/** The delay before the next request, or null once the retries are used up. */
export function nextWatchStatusRetryDelay(attempt: number): number | null {
  return WATCH_STATUS_RETRY_DELAYS_MS[attempt] ?? null;
}
