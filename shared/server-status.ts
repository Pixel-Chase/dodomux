/**
 * Contract of the phone's Status page (`GET /api/dodo/status`): how the
 * machine running the agents is doing, and how much Claude / Codex usage is
 * left before their limits reset.
 *
 * The thresholds and `collectStatusAlerts` live here so the page, the
 * session-list banner and the push monitor rank problems the same way.
 * Nothing in this contract carries a path, a host name or an address.
 */

export type StatusLevel = 'ok' | 'warning' | 'critical';

export type QuotaProvider = 'claude' | 'codex';

/**
 * - `ok`: windows were read (each one may still be `expired`).
 * - `disabled`: Claude only, the user has not turned the status-line capture on.
 * - `waiting`: turned on, but no agent reply has reported usage yet.
 * - `unsupported`: replies were seen without any usage limits (e.g. API-key billing).
 * - `unreadable`: the agent's data exists but its format was not recognized.
 */
export type QuotaState = 'ok' | 'disabled' | 'waiting' | 'unsupported' | 'unreadable';

export type QuotaWindow = {
  /** `five_hour`, `seven_day`, `spend_limit` (Claude) or `primary`, `secondary` (Codex). */
  id: string;
  /** Length of a rolling window in minutes; null for a spend period. */
  windowMinutes: number | null;
  /** The period of a gateway spend limit. */
  period?: 'daily' | 'weekly' | 'monthly';
  /** Share of the limit used, 0–100 (above 100 once a spend limit is exceeded). */
  usedPercent: number;
  /** When the window resets, epoch milliseconds. */
  resetsAt: number | null;
  /** The reset time has passed: the numbers predate the reset and are no longer current. */
  expired: boolean;
  /** The limit is used up (100 %, or the agent reported the limit as reached). */
  exhausted: boolean;
};

export type ProviderQuota = {
  provider: QuotaProvider;
  state: QuotaState;
  /**
   * Claude only: whether DodoMux's status-line capture is installed in the
   * user's Claude Code settings (`unknown` when those settings cannot be read).
   */
  capture?: 'on' | 'off' | 'unknown';
  /** When the agent reported these numbers, epoch milliseconds. */
  capturedAt: number | null;
  windows: QuotaWindow[];
};

export type DiskStatus = {
  /** `system`: the root filesystem; `home`: the one holding the home directory, when it is a different one. */
  id: 'system' | 'home';
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usedPercent: number;
};

export type SystemStatus = {
  cpu: {
    /** Busy share of all cores since the previous sample; null until two samples exist. */
    usagePercent: number | null;
    cores: number;
    loadAverage: [number, number, number];
  };
  memory: {
    totalBytes: number;
    availableBytes: number;
    usedBytes: number;
    usedPercent: number;
  } | null;
  disks: DiskStatus[];
  network: {
    rxBytesPerSecond: number;
    txBytesPerSecond: number;
  } | null;
  uptimeSeconds: number;
  /** `wsl`: memory and disk are those of the WSL virtual machine, not of Windows. */
  environment: 'wsl' | 'linux' | 'other';
};

export type ServerStatusResponse = {
  generatedAt: number;
  system: SystemStatus;
  quotas: {
    claude: ProviderQuota;
    codex: ProviderQuota;
  };
};

export const QUOTA_WARNING_PERCENT = 80;
export const RESOURCE_WARNING_PERCENT = 80;
export const RESOURCE_CRITICAL_PERCENT = 90;

/** How urgent a quota window is. An expired window says nothing current, so it is never an alert. */
export function quotaWindowLevel(window: QuotaWindow): StatusLevel {
  if (window.expired) return 'ok';
  if (window.exhausted || window.usedPercent >= 100) return 'critical';
  if (window.usedPercent >= QUOTA_WARNING_PERCENT) return 'warning';
  return 'ok';
}

export function resourceLevel(usedPercent: number): StatusLevel {
  if (usedPercent >= RESOURCE_CRITICAL_PERCENT) return 'critical';
  if (usedPercent >= RESOURCE_WARNING_PERCENT) return 'warning';
  return 'ok';
}

export type StatusAlert =
  | {
      kind: 'quota';
      key: string;
      level: Exclude<StatusLevel, 'ok'>;
      provider: QuotaProvider;
      window: QuotaWindow;
    }
  | {
      kind: 'disk';
      key: string;
      level: Exclude<StatusLevel, 'ok'>;
      disk: DiskStatus;
    }
  | {
      kind: 'memory';
      key: string;
      level: Exclude<StatusLevel, 'ok'>;
      usedPercent: number;
    };

const LEVEL_RANK: Record<StatusLevel, number> = { critical: 2, warning: 1, ok: 0 };

export function compareLevels(a: StatusLevel, b: StatusLevel): number {
  return LEVEL_RANK[b] - LEVEL_RANK[a];
}

/**
 * Every quota window, disk and memory reading at warning level or worse,
 * most severe first; quota problems come before resource problems of the
 * same level because they are what stops an agent outright.
 */
export function collectStatusAlerts(status: Pick<ServerStatusResponse, 'system' | 'quotas'>): StatusAlert[] {
  const alerts: StatusAlert[] = [];
  for (const quota of [status.quotas.claude, status.quotas.codex]) {
    if (quota.state !== 'ok') continue;
    for (const window of quota.windows) {
      const level = quotaWindowLevel(window);
      if (level === 'ok') continue;
      alerts.push({ kind: 'quota', key: `quota:${quota.provider}:${window.id}`, level, provider: quota.provider, window });
    }
  }
  for (const disk of status.system.disks) {
    const level = resourceLevel(disk.usedPercent);
    if (level !== 'ok') alerts.push({ kind: 'disk', key: `disk:${disk.id}`, level, disk });
  }
  if (status.system.memory) {
    const level = resourceLevel(status.system.memory.usedPercent);
    if (level !== 'ok') alerts.push({ kind: 'memory', key: 'memory', level, usedPercent: status.system.memory.usedPercent });
  }
  const kindRank = { quota: 0, disk: 1, memory: 2 } as const;
  return alerts.sort((a, b) => compareLevels(a.level, b.level) || kindRank[a.kind] - kindRank[b.kind]);
}
