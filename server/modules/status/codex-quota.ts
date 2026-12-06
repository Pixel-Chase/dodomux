import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ProviderQuota, QuotaWindow } from '../../../shared/server-status.js';

/**
 * Codex usage limits, read from the `token_count` events Codex writes into
 * its rollout files (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) after each
 * turn. The account's limits are the same for every session, so the newest
 * event of any session is the current reading. Nothing is sent to Codex and
 * no credential is read.
 */

export type CodexRateLimitEvent = {
  capturedAt: number;
  /** null: the event carries no limits (e.g. API-key billing). */
  rateLimits: { windows: Array<Omit<QuotaWindow, 'expired' | 'exhausted'>>; limitReached: boolean } | null;
  /** The event has limits whose shape was not recognized. */
  unreadable: boolean;
};

type RawWindow = { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown; resets_in_seconds?: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseWindow(id: string, raw: RawWindow, capturedAt: number): Omit<QuotaWindow, 'expired' | 'exhausted'> | null {
  if (typeof raw.used_percent !== 'number' || !Number.isFinite(raw.used_percent)) return null;
  const windowMinutes = typeof raw.window_minutes === 'number' && raw.window_minutes > 0 ? raw.window_minutes : null;
  let resetsAt: number | null = null;
  if (typeof raw.resets_at === 'number' && raw.resets_at > 0) {
    resetsAt = raw.resets_at * 1000;
  } else if (typeof raw.resets_in_seconds === 'number' && raw.resets_in_seconds >= 0) {
    // Older Codex versions reported the reset relative to the event.
    resetsAt = capturedAt + raw.resets_in_seconds * 1000;
  }
  return { id, windowMinutes, usedPercent: Math.max(0, raw.used_percent), resetsAt };
}

/** One rollout line, or null when it is not a `token_count` event. */
export function parseCodexRateLimitLine(line: string): CodexRateLimitEvent | null {
  if (!line.includes('"token_count"')) return null;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(entry) || !isRecord(entry.payload) || entry.payload.type !== 'token_count') return null;
  const capturedAt = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
  if (!Number.isFinite(capturedAt)) return null;
  const limits = entry.payload.rate_limits;
  if (limits == null) return { capturedAt, rateLimits: null, unreadable: false };
  if (!isRecord(limits)) return { capturedAt, rateLimits: null, unreadable: true };

  const windows: Array<Omit<QuotaWindow, 'expired' | 'exhausted'>> = [];
  let unrecognized = false;
  for (const id of ['primary', 'secondary'] as const) {
    const raw = limits[id];
    if (raw == null) continue;
    const window = isRecord(raw) ? parseWindow(id, raw, capturedAt) : null;
    if (window) windows.push(window);
    else unrecognized = true;
  }
  if (windows.length === 0) return { capturedAt, rateLimits: null, unreadable: unrecognized || !('primary' in limits) };
  return {
    capturedAt,
    rateLimits: { windows, limitReached: limits.rate_limit_reached_type != null },
    unreadable: false,
  };
}

/** The newest `token_count` event in a chunk of rollout text. */
export function latestCodexRateLimitEvent(text: string): CodexRateLimitEvent | null {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const event = parseCodexRateLimitLine(lines[index]);
    if (event) return event;
  }
  return null;
}

export function codexQuotaFromEvents(events: CodexRateLimitEvent[], now: number): ProviderQuota {
  const sorted = [...events].sort((a, b) => b.capturedAt - a.capturedAt);
  const latest = sorted[0];
  if (!latest) return { provider: 'codex', state: 'waiting', capturedAt: null, windows: [] };
  const withLimits = sorted.find((event) => event.rateLimits);
  if (!withLimits?.rateLimits) {
    return { provider: 'codex', state: latest.unreadable ? 'unreadable' : 'unsupported', capturedAt: latest.capturedAt, windows: [] };
  }
  if (latest !== withLimits && !latest.rateLimits) {
    // The account stopped reporting limits after the last reading.
    return { provider: 'codex', state: latest.unreadable ? 'unreadable' : 'unsupported', capturedAt: latest.capturedAt, windows: [] };
  }
  const { windows, limitReached } = withLimits.rateLimits;
  const mostUsed = Math.max(...windows.map((window) => window.usedPercent));
  return {
    provider: 'codex',
    state: 'ok',
    capturedAt: withLimits.capturedAt,
    windows: windows.map((window) => ({
      ...window,
      expired: window.resetsAt != null && window.resetsAt <= now,
      exhausted: window.usedPercent >= 100 || (limitReached && window.usedPercent === mostUsed),
    })),
  };
}

export type CodexQuotaReaderDeps = {
  codexHome: () => string;
  now: () => number;
};

const DAYS_TO_SCAN = 21;
const FILES_TO_SCAN = 12;
const TAIL_BYTES = 2 * 1024 * 1024;

async function readDirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

/** Rollout files of the most recent day folders, newest first by modification time. */
async function recentRolloutFiles(sessionsDir: string): Promise<Array<{ file: string; mtimeMs: number; size: number }>> {
  const dayDirs: string[] = [];
  const byNameDesc = (names: string[]) => names.filter((name) => /^\d+$/.test(name)).sort((a, b) => Number(b) - Number(a));
  for (const year of byNameDesc(await readDirSafe(sessionsDir))) {
    for (const month of byNameDesc(await readDirSafe(path.join(sessionsDir, year)))) {
      for (const day of byNameDesc(await readDirSafe(path.join(sessionsDir, year, month)))) {
        dayDirs.push(path.join(sessionsDir, year, month, day));
        if (dayDirs.length >= DAYS_TO_SCAN) break;
      }
      if (dayDirs.length >= DAYS_TO_SCAN) break;
    }
    if (dayDirs.length >= DAYS_TO_SCAN) break;
  }
  const files: Array<{ file: string; mtimeMs: number; size: number }> = [];
  for (const dir of dayDirs) {
    for (const name of await readDirSafe(dir)) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      try {
        const stats = await fs.stat(file);
        if (stats.isFile()) files.push({ file, mtimeMs: stats.mtimeMs, size: stats.size });
      } catch {
        // Removed between listing and stat.
      }
    }
    // Day folders are newest first: once enough files exist, older days cannot hold newer events.
    if (files.length >= FILES_TO_SCAN) break;
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, FILES_TO_SCAN);
}

async function readTail(file: string, size: number): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    // A tail that starts mid-file begins with a partial line.
    return size > length ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    await handle.close();
  }
}

export type CodexQuotaReader = { read(): Promise<ProviderQuota> };

export function createCodexQuotaReader(overrides: Partial<CodexQuotaReaderDeps> = {}): CodexQuotaReader {
  const deps: CodexQuotaReaderDeps = {
    codexHome: () => process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'),
    now: () => Date.now(),
    ...overrides,
  };
  // Unchanged files are not read again: the phone polls every few seconds.
  const cache = new Map<string, { mtimeMs: number; size: number; event: CodexRateLimitEvent | null }>();

  return {
    async read() {
      const files = await recentRolloutFiles(path.join(deps.codexHome(), 'sessions'));
      const events: CodexRateLimitEvent[] = [];
      const live = new Set<string>();
      for (const { file, mtimeMs, size } of files) {
        live.add(file);
        const cached = cache.get(file);
        let event = cached && cached.mtimeMs === mtimeMs && cached.size === size ? cached.event : undefined;
        if (event === undefined) {
          try {
            event = latestCodexRateLimitEvent(await readTail(file, size));
          } catch {
            event = null;
          }
          cache.set(file, { mtimeMs, size, event });
        }
        if (event) events.push(event);
      }
      for (const file of cache.keys()) if (!live.has(file)) cache.delete(file);
      return codexQuotaFromEvents(events, deps.now());
    },
  };
}
