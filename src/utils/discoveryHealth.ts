/**
 * Whether the server could read tmux, across list refreshes. "Unknown" means
 * the last scan failed: the sessions DodoMux last saw are kept, but nothing
 * says whether they still exist, and an empty list is not "no sessions".
 */
export type DiscoveryHealth = Readonly<{
  /** When the current run of failed scans began; null while scans succeed. */
  unknownSinceMs: number | null;
  /** When the last list response arrived. */
  checkedAtMs: number;
}>;

export type DiscoveryNotice = 'none' | 'unknown' | 'sustained';

/** After this long without a readable tmux, the notice stops saying "just now". */
export const SUSTAINED_DISCOVERY_FAILURE_MS = 30_000;

export const INITIAL_DISCOVERY_HEALTH: DiscoveryHealth = Object.freeze({ unknownSinceMs: null, checkedAtMs: 0 });

export function nextDiscoveryHealth(previous: DiscoveryHealth, unknown: boolean, nowMs: number): DiscoveryHealth {
  return {
    unknownSinceMs: unknown ? previous.unknownSinceMs ?? nowMs : null,
    checkedAtMs: nowMs,
  };
}

export function discoveryNoticeFor(health: DiscoveryHealth): DiscoveryNotice {
  if (health.unknownSinceMs === null) return 'none';
  return health.checkedAtMs - health.unknownSinceMs >= SUSTAINED_DISCOVERY_FAILURE_MS ? 'sustained' : 'unknown';
}

export function discoveryNoticeMessageKey(notice: Exclude<DiscoveryNotice, 'none'>) {
  return notice === 'sustained' ? 'list.unknownSustained' as const : 'list.unknown' as const;
}

/**
 * What the terminal list shows where its rows go. With no session known and
 * tmux unreadable, the list says that instead of "no sessions found".
 */
export type TerminalListBody = 'rows' | 'loading' | 'unknown' | 'empty';

export function terminalListBody(input: {
  loaded: boolean;
  notice: DiscoveryNotice;
  knownCount: number;
  visibleCount: number;
}): TerminalListBody {
  if (input.visibleCount > 0) return 'rows';
  if (!input.loaded) return 'loading';
  if (input.notice !== 'none' && input.knownCount === 0) return 'unknown';
  return 'empty';
}
