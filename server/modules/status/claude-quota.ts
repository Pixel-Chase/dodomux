import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ProviderQuota, QuotaWindow } from '../../../shared/server-status.js';

/**
 * Claude usage limits through Claude Code's status line.
 *
 * Claude Code hands its status-line command a JSON description of the
 * session after each reply; for subscribers it includes `rate_limits` (the
 * 5-hour and 7-day windows). Nothing else in Claude Code's local files
 * carries those numbers, and DodoMux never reads Claude credentials or calls
 * Anthropic on its own.
 *
 * Turning the capture on (only ever on the user's request) points
 * `statusLine` in the user's Claude Code settings at a small shell script
 * DodoMux writes. That script hands the input to a capture script in the
 * background, which keeps only the percentages and reset times, and then
 * runs the user's previous status-line command, if there was one, so the
 * status line looks as before. Turning it off puts the previous `statusLine`
 * back exactly. Both scripts live in DodoMux's data folder and are rewritten
 * at every server start, so an upgrade that moves the Node.js runtime does
 * not leave Claude Code running a stale path.
 */

export const STATUSLINE_MARKER = '# dodomux-claude-statusline v1';

export class ClaudeQuotaError extends Error {
  readonly code: 'CLAUDE_SETTINGS_UNREADABLE' | 'CLAUDE_SETTINGS_WRITE_FAILED';
  readonly statusCode: number;

  constructor(code: ClaudeQuotaError['code'], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ClaudeQuotaError';
    this.code = code;
    this.statusCode = code === 'CLAUDE_SETTINGS_UNREADABLE' ? 409 : 500;
  }
}

export type ClaudeQuotaPaths = {
  settingsFile: string;
  dir: string;
  wrapper: string;
  capture: string;
  state: string;
  snapshot: string;
};

export function claudeQuotaPaths(options: { homeDir: string; claudeConfigDir?: string | null }): ClaudeQuotaPaths {
  const configDir = options.claudeConfigDir?.trim() || path.join(options.homeDir, '.claude');
  const dir = path.join(options.homeDir, '.dodomux', 'claude-statusline');
  return {
    settingsFile: path.join(configDir, 'settings.json'),
    dir,
    wrapper: path.join(dir, 'statusline.sh'),
    capture: path.join(dir, 'capture.mjs'),
    state: path.join(dir, 'state.json'),
    snapshot: path.join(dir, 'rate-limits.json'),
  };
}

/** POSIX single-quoting: safe for any string inside `sh -c`. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Runs as `node capture.mjs <snapshot>` with the status-line JSON on stdin.
 * It keeps only the limit windows (percent used, reset time, spend period)
 * and the times it saw them, never paths, ids or usage amounts. It must stay
 * dependency-free: it runs outside the DodoMux server.
 */
export const CAPTURE_SCRIPT = [
  "import fs from 'node:fs';",
  '',
  'const target = process.argv[2];',
  'const MIN_REWRITE_MS = 60000;',
  "const PERIODS = new Set(['daily', 'weekly', 'monthly']);",
  "const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);",
  "const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);",
  '',
  'function pickWindow(raw) {',
  '  if (!isRecord(raw) || !isNumber(raw.used_percentage) || !isNumber(raw.resets_at)) return undefined;',
  '  const window = { used_percentage: raw.used_percentage, resets_at: raw.resets_at };',
  "  if (typeof raw.period === 'string' && PERIODS.has(raw.period)) window.period = raw.period;",
  '  return window;',
  '}',
  '',
  'function capture(raw) {',
  '  let input;',
  '  try { input = JSON.parse(raw); } catch { return; }',
  '  if (!target || !isRecord(input)) return;',
  '  const now = Date.now();',
  '  let previous = {};',
  '  try {',
  "    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));",
  '    if (isRecord(parsed) && parsed.version === 1) previous = parsed;',
  '  } catch {}',
  '  const next = { ...previous, version: 1, seenAt: now };',
  '  let changed = false;',
  '  if (isRecord(input.rate_limits)) {',
  '    const windows = {};',
  "    for (const key of ['five_hour', 'seven_day', 'spend_limit']) {",
  '      const window = pickWindow(input.rate_limits[key]);',
  '      if (window) windows[key] = window;',
  '    }',
  '    if (Object.keys(windows).length > 0) {',
  '      changed = JSON.stringify(windows) !== JSON.stringify(previous.rateLimits);',
  '      next.rateLimits = windows;',
  '      next.rateLimitsAt = now;',
  '      delete next.unrecognizedAt;',
  '    } else {',
  '      changed = !previous.unrecognizedAt;',
  '      next.unrecognizedAt = now;',
  '    }',
  '  } else if (isRecord(input.context_window) && input.context_window.current_usage != null) {',
  '    changed = !previous.noRateLimitsAt;',
  '    next.noRateLimitsAt = now;',
  '  }',
  "  if (!changed && isNumber(previous.seenAt) && now - previous.seenAt < MIN_REWRITE_MS) return;",
  "  const temp = target + '.' + process.pid + '.tmp';",
  '  fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });',
  '  fs.renameSync(temp, target);',
  '}',
  '',
  "let raw = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => {",
  '  raw += chunk;',
  '  if (raw.length > 1048576) process.exit(0);',
  '});',
  "process.stdin.on('end', () => {",
  '  try { capture(raw); } catch {}',
  '});',
  '',
].join('\n');

/**
 * The command Claude Code runs. The capture runs in the background so it
 * never delays the status line; without Node.js (e.g. after `dodo uninstall`
 * removed the runtime) it is skipped and the previous command still runs.
 */
export function buildStatuslineWrapper(options: {
  nodePath: string;
  capturePath: string;
  snapshotPath: string;
  originalCommand: string | null;
}): string {
  const lines = [
    '#!/bin/sh',
    STATUSLINE_MARKER,
    '# Written by DodoMux to read Claude usage limits from the status line input.',
    '# Turn "Claude usage" off in DodoMux settings (or run `dodo uninstall`) to restore the previous status line.',
    'input=$(cat)',
    `node=${shQuote(options.nodePath)}`,
    `capture=${shQuote(options.capturePath)}`,
    'if [ -x "$node" ] && [ -f "$capture" ]; then',
    `  printf '%s' "$input" | "$node" "$capture" ${shQuote(options.snapshotPath)} >/dev/null 2>&1 &`,
    'fi',
  ];
  if (options.originalCommand) {
    lines.push(`printf '%s' "$input" | /bin/sh -c ${shQuote(options.originalCommand)}`);
  }
  lines.push('');
  return lines.join('\n');
}

type ClaudeSettings = { value: Record<string, unknown>; original: string | null; mode: number | null };
type IntegrationState = { version: 1; original: unknown; enabledAt: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export async function readClaudeSettings(file: string): Promise<ClaudeSettings> {
  let text: string;
  let mode: number | null = null;
  try {
    text = await fs.readFile(file, 'utf8');
    mode = (await fs.stat(file)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { value: {}, original: null, mode: null };
    throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Claude Code settings could not be read.', { cause: error });
  }
  let value: unknown;
  try {
    value = text.trim() ? JSON.parse(text) : {};
  } catch (error) {
    throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Claude Code settings are not valid JSON; DodoMux left them unchanged.', { cause: error });
  }
  if (!isRecord(value)) {
    throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Claude Code settings are not a JSON object; DodoMux left them unchanged.');
  }
  return { value, original: text, mode };
}

/** Writes beside the target and renames, so Claude Code never reads half a file. */
export async function writeFileAtomic(file: string, content: string, mode: number): Promise<void> {
  const temp = `${file}.dodomux-${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode });
    await fs.chmod(temp, mode);
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function readJsonFile(file: string): Promise<{ found: boolean; value: unknown; valid: boolean }> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return { found: false, value: null, valid: false };
  }
  try {
    return { found: true, value: JSON.parse(text), valid: true };
  } catch {
    return { found: true, value: null, valid: false };
  }
}

const WINDOW_MINUTES: Record<string, number | null> = { five_hour: 5 * 60, seven_day: 7 * 24 * 60, spend_limit: null };

/** The capture script's snapshot as the phone's quota, judged at `now`. */
export function claudeQuotaFromSnapshot(snapshot: unknown, now: number): ProviderQuota {
  const base = { provider: 'claude' as const, capture: 'on' as const };
  if (!isRecord(snapshot) || snapshot.version !== 1) return { ...base, state: 'unreadable', capturedAt: null, windows: [] };
  const rateLimits = snapshot.rateLimits;
  if (isRecord(rateLimits)) {
    const windows: QuotaWindow[] = [];
    for (const id of ['five_hour', 'seven_day', 'spend_limit']) {
      const raw = rateLimits[id];
      if (!isRecord(raw) || typeof raw.used_percentage !== 'number' || typeof raw.resets_at !== 'number') continue;
      const resetsAt = raw.resets_at * 1000;
      const period = raw.period === 'daily' || raw.period === 'weekly' || raw.period === 'monthly' ? raw.period : undefined;
      windows.push({
        id,
        windowMinutes: WINDOW_MINUTES[id] ?? null,
        ...(period ? { period } : {}),
        usedPercent: Math.max(0, raw.used_percentage),
        resetsAt,
        expired: resetsAt <= now,
        exhausted: raw.used_percentage >= 100,
      });
    }
    if (windows.length > 0) {
      return {
        ...base,
        state: 'ok',
        capturedAt: typeof snapshot.rateLimitsAt === 'number' ? snapshot.rateLimitsAt : null,
        windows,
      };
    }
  }
  const seenAt = typeof snapshot.seenAt === 'number' ? snapshot.seenAt : null;
  if (typeof snapshot.unrecognizedAt === 'number') return { ...base, state: 'unreadable', capturedAt: seenAt, windows: [] };
  if (typeof snapshot.noRateLimitsAt === 'number') return { ...base, state: 'unsupported', capturedAt: seenAt, windows: [] };
  return { ...base, state: 'waiting', capturedAt: null, windows: [] };
}

export type ClaudeQuotaDeps = {
  homeDir: () => string;
  claudeConfigDir: () => string | null;
  nodePath: () => string;
  now: () => number;
};

export type ClaudeQuotaIntegration = {
  read(): Promise<ProviderQuota>;
  /** Installs the capture. Idempotent; the previous status line is kept for `disable`. */
  enable(): Promise<void>;
  /** Restores the previous status line (when the current one is DodoMux's) and removes DodoMux's files. */
  disable(): Promise<void>;
  /** Rewrites the scripts when the capture is on, e.g. after an upgrade moved the Node.js runtime. */
  repair(): Promise<boolean>;
  paths(): ClaudeQuotaPaths;
};

export const writeSettings = async (settingsFile: string, settings: ClaudeSettings): Promise<void> => {
  try {
    // Do not replace a symlink or overwrite edits made while scripts were installed.
    const info = await fs.lstat(settingsFile).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info ? !info.isFile() || (info.mode & 0o777) !== settings.mode ||
        await fs.readFile(settingsFile, 'utf8') !== settings.original : settings.original !== null) {
      throw new Error('Claude settings changed during the update.');
    }
    await fs.mkdir(path.dirname(settingsFile), { recursive: true });
    await writeFileAtomic(settingsFile, `${JSON.stringify(settings.value, null, 2)}\n`, settings.mode ?? 0o600);
  } catch (error) {
    throw new ClaudeQuotaError('CLAUDE_SETTINGS_WRITE_FAILED', 'Claude Code settings could not be written.', { cause: error });
  }
};

// Quota capture and event hooks share one settings file and one writer queue.
let queue: Promise<unknown> = Promise.resolve();
export const serialized = <T>(task: () => Promise<T>): Promise<T> => {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
};

export function createClaudeQuotaIntegration(overrides: Partial<ClaudeQuotaDeps> = {}): ClaudeQuotaIntegration {
  const deps: ClaudeQuotaDeps = {
    homeDir: () => os.homedir(),
    claudeConfigDir: () => process.env.CLAUDE_CONFIG_DIR ?? null,
    nodePath: () => process.execPath,
    now: () => Date.now(),
    ...overrides,
  };
  const paths = () => claudeQuotaPaths({ homeDir: deps.homeDir(), claudeConfigDir: deps.claudeConfigDir() });

  const isDodoStatusLine = (statusLine: unknown, files: ClaudeQuotaPaths): boolean => {
    if (!isRecord(statusLine) || typeof statusLine.command !== 'string') return false;
    const command = statusLine.command.trim();
    return command === shQuote(files.wrapper) || command === files.wrapper;
  };

  const readState = async (files: ClaudeQuotaPaths): Promise<IntegrationState | null> => {
    const state = await readJsonFile(files.state);
    return state.valid && isRecord(state.value) && state.value.version === 1 ? state.value as IntegrationState : null;
  };

  const writeScripts = async (files: ClaudeQuotaPaths, original: unknown): Promise<void> => {
    const originalCommand = isRecord(original) && typeof original.command === 'string' && original.command.trim()
      ? original.command
      : null;
    await fs.mkdir(files.dir, { recursive: true, mode: 0o700 });
    await fs.chmod(files.dir, 0o700);
    await writeFileAtomic(files.capture, CAPTURE_SCRIPT, 0o600);
    await writeFileAtomic(
      files.wrapper,
      buildStatuslineWrapper({
        nodePath: deps.nodePath(),
        capturePath: files.capture,
        snapshotPath: files.snapshot,
        originalCommand,
      }),
      0o700,
    );
  };

  return {
    paths,

    async read() {
      const files = paths();
      let settings: ClaudeSettings;
      try {
        settings = await readClaudeSettings(files.settingsFile);
      } catch {
        return { provider: 'claude', state: 'unreadable', capture: 'unknown', capturedAt: null, windows: [] };
      }
      if (!isDodoStatusLine(settings.value.statusLine, files)) {
        return { provider: 'claude', state: 'disabled', capture: 'off', capturedAt: null, windows: [] };
      }
      const snapshot = await readJsonFile(files.snapshot);
      if (!snapshot.found) return { provider: 'claude', state: 'waiting', capture: 'on', capturedAt: null, windows: [] };
      return claudeQuotaFromSnapshot(snapshot.valid ? snapshot.value : null, deps.now());
    },

    enable: () => serialized(async () => {
      const files = paths();
      const settings = await readClaudeSettings(files.settingsFile);
      const current = settings.value.statusLine;
      if (isDodoStatusLine(current, files)) {
        await writeScripts(files, (await readState(files))?.original ?? null);
        return;
      }
      const state: IntegrationState = { version: 1, original: current === undefined ? null : current, enabledAt: deps.now() };
      await writeScripts(files, state.original);
      await writeFileAtomic(files.state, `${JSON.stringify(state, null, 2)}\n`, 0o600);
      const padding = isRecord(current) && typeof current.padding === 'number' ? { padding: current.padding } : {};
      settings.value.statusLine = { type: 'command', command: shQuote(files.wrapper), ...padding };
      await writeSettings(files.settingsFile, settings);
    }),

    disable: () => serialized(async () => {
      const files = paths();
      const settings = await readClaudeSettings(files.settingsFile);
      if (isDodoStatusLine(settings.value.statusLine, files)) {
        const original = (await readState(files))?.original ?? null;
        if (original == null) delete settings.value.statusLine;
        else settings.value.statusLine = original;
        await writeSettings(files.settingsFile, settings);
      }
      // Only after the settings no longer point at the wrapper: removing it first would break the status line.
      await fs.rm(files.dir, { recursive: true, force: true });
    }),

    repair: () => serialized(async () => {
      const files = paths();
      let settings: ClaudeSettings;
      try {
        settings = await readClaudeSettings(files.settingsFile);
      } catch {
        return false;
      }
      if (!isDodoStatusLine(settings.value.statusLine, files)) return false;
      await writeScripts(files, (await readState(files))?.original ?? null);
      return true;
    }),
  };
}
