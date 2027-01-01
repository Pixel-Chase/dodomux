import type { DiscoveryCollector } from '@/modules/providers/index.js';

/** How many sessions wait for the user: the number on the app icon. */
const counts = { claude: 0, codex: 0 };

export function setWaitingCount(provider: keyof typeof counts, count: number): void {
  counts[provider] = count;
}

export function waitingCount(provider?: keyof typeof counts): number {
  return provider ? counts[provider] : counts.claude + counts.codex;
}

/** Must be subscribed before the input notifications, so a push carries the new number. */
export function trackClaudeWaiting(collector: Pick<DiscoveryCollector, 'onSnapshot'>): () => void {
  return collector.onSnapshot((snapshot) => {
    setWaitingCount('claude', snapshot.rows.filter((row) => (
      row.kind === 'claude' && row.presence === 'present' && !row.connectionIssue && row.runtime === 'waiting'
    )).length);
  });
}
