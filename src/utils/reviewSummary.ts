/**
 * Reads the body of a `review` prompt, the answers a Claude Code question form
 * is about to submit, as the server copied it from the screen:
 *
 *   ⚠ Some questions are unanswered
 *   ● Which language?
 *   → Rust
 *
 * Returns null when the body does not have that shape, so the caller shows the
 * text as it is instead of a partial list.
 */
export type ReviewSummary = {
  warning: string | null;
  items: Array<{ question: string; answer: string }>;
};

export function parseReviewSummary(body: string | null): ReviewSummary | null {
  if (!body) return null;
  let warning: string | null = null;
  const items: ReviewSummary['items'] = [];
  let pending: string | null = null;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const question = line.match(/^●\s+(.+)$/u);
    const answer = line.match(/^→\s+(.+)$/u);
    if (question) {
      if (pending !== null) return null;
      pending = question[1];
    } else if (answer) {
      if (pending === null) return null;
      items.push({ question: pending, answer: answer[1] });
      pending = null;
    } else if (/^⚠/u.test(line) && warning === null && items.length === 0 && pending === null) {
      warning = line.replace(/^⚠\s*/u, '');
    } else {
      return null;
    }
  }
  return pending === null && items.length > 0 ? { warning, items } : null;
}
