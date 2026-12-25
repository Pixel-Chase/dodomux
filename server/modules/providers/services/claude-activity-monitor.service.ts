import { paneSubscriptionKey } from '../../../../shared/tmux.js';

import type { DiscoveryCollector, DiscoveryRow } from './discovery-collector.service.js';
import { observeTmuxInputActivity } from './tmux-input-occurrence.service.js';

export type ClaudeActivityTarget = DiscoveryRow & {
  kind: 'claude';
  process: NonNullable<DiscoveryRow['process']>;
  providerSessionId: string;
};

/** Hooks wake discovery. Only a verified busy → waiting transition sends a push. */
export function watchClaudeActivity(
  collector: Pick<DiscoveryCollector, 'onSnapshot'>,
  onInputRequired: (target: ClaudeActivityTarget, occurrenceKey: string) => void,
) {
  let previous = new Map<string, DiscoveryRow['runtime']>();
  return collector.onSnapshot(snapshot => {
    const next = new Map<string, DiscoveryRow['runtime']>();
    for (const row of snapshot.rows) {
      if (row.kind !== 'claude' || !row.process || !row.providerSessionId || row.binding !== 'observed' ||
          row.presence !== 'present' || row.connectionIssue || !row.runtime) continue;
      const key = paneSubscriptionKey(row.lane, row.tmux, row.process) + ':' + row.providerSessionId;
      next.set(key, row.runtime);
      if (row.runtime === previous.get(key) || row.runtime === 'idle') continue;
      const occurrence = observeTmuxInputActivity({
        provider: row.kind, providerSessionId: row.providerSessionId, tmux: row.tmux, process: row.process,
      }, 'receipt', row.runtime === 'waiting');
      if (row.runtime === 'waiting' && previous.get(key) === 'busy' && occurrence) {
        try {
          onInputRequired({ ...row, kind: row.kind, process: row.process, providerSessionId: row.providerSessionId }, occurrence);
        } catch { /* A notification must not disrupt discovery. */ }
      }
    }
    previous = next;
  });
}
