import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CLAUDE_FALLBACK_MODEL_ALIASES,
  isClaudeModelValue,
  type ClaudeModelCatalog,
  type ClaudeModelEntry,
} from '../../../../shared/claude-models.js';

/**
 * The models Claude Code offers in its `/model` picker, read from Claude Code
 * itself instead of a list compiled into DodoMux.
 *
 * Claude Code answers an `initialize` control request on its headless
 * stream-json interface (the one the Agent SDK uses) with that list. The probe
 * starts `claude` without a session file, hooks or MCP servers, sends only
 * `initialize` and stops it once the answer arrives: no model is called, no
 * pane is touched and no transcript is written. Only the version and the
 * models are kept; the rest of the answer (the account among it) is dropped.
 *
 * The list is cached in memory. It is read again after 24 hours, when the
 * `claude` binary on PATH changes (an upgrade), and when a pane runs a model
 * the list does not know. A failed read keeps the last good list; with none,
 * the long-standing aliases are offered.
 */

export const CLAUDE_MODEL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
const UNKNOWN_MODEL_REFRESH_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 64;

export const CLAUDE_MODEL_PROBE_ARGS: readonly string[] = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--settings', '{"disableAllHooks":true}',
];

export type ClaudeModelProbeResult = { claudeVersion: string | null; models: ClaudeModelEntry[] };
export type ClaudeModelProbe = () => Promise<ClaudeModelProbeResult>;

export type ClaudeModelCatalogService = {
  /** The cached list, read from Claude Code first when there is none yet. */
  get(): Promise<ClaudeModelCatalog>;
  /** A model a pane runs. A full id the list does not know reads the list again. */
  noteObservedModel(model: string): void;
};

const clip = (value: string, max: number): string => (value.length > max ? value.slice(0, max) : value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Keeps the fields DodoMux shows; drops any entry whose value is not a plain alias or id. */
export function parseClaudeModelList(raw: unknown): ClaudeModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const models: ClaudeModelEntry[] = [];
  for (const item of raw) {
    if (models.length >= MAX_MODELS) break;
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const value = text(entry.value);
    if (!isClaudeModelValue(value) || seen.has(value)) continue;
    seen.add(value);
    const resolvedModel = text(entry.resolvedModel);
    models.push({
      value,
      resolvedModel: isClaudeModelValue(resolvedModel) ? resolvedModel : '',
      displayName: clip(text(entry.displayName) || value, 80),
      description: clip(text(entry.description), 200),
      overflow: entry.overflow === true,
    });
  }
  return models;
}

function parseClaudeVersion(raw: unknown): string | null {
  const value = text(raw);
  return /^[\w.+-]{1,40}$/.test(value) ? value : null;
}

/**
 * Asks the `claude` on PATH for its models over the headless control protocol.
 * Rejects when it is missing, answers with an error, or does not answer in time.
 */
export function probeClaudeModels(options: {
  command?: string;
  args?: readonly string[];
  timeoutMs?: number;
  cwd?: string;
} = {}): Promise<ClaudeModelProbeResult> {
  const requestId = `dodomux-models-${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const child = spawn(options.command ?? 'claude', [...(options.args ?? CLAUDE_MODEL_PROBE_ARGS)], {
      cwd: options.cwd ?? os.tmpdir(),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let settled = false;
    let buffered = '';
    let received = 0;

    const stop = () => {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 2_000).unref();
      }
    };
    const finish = (error: Error | null, result?: ClaudeModelProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      if (error) reject(error);
      else resolve(result as ClaudeModelProbeResult);
    };
    const timer = setTimeout(() => finish(new Error('Claude Code did not list its models in time.')), options.timeoutMs ?? PROBE_TIMEOUT_MS);

    const handleLine = (line: string) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const envelope = message as { type?: unknown; response?: { subtype?: unknown; request_id?: unknown; response?: unknown } };
      if (envelope?.type !== 'control_response' || envelope.response?.request_id !== requestId) return;
      if (envelope.response.subtype !== 'success') {
        finish(new Error('Claude Code refused to list its models.'));
        return;
      }
      const body = (envelope.response.response ?? {}) as Record<string, unknown>;
      const models = parseClaudeModelList(body.models);
      if (models.length === 0) {
        finish(new Error('Claude Code listed no models.'));
        return;
      }
      finish(null, { claudeVersion: parseClaudeVersion(body.claude_code_version), models });
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      received += Buffer.byteLength(chunk);
      if (received > MAX_PROBE_OUTPUT_BYTES) {
        finish(new Error('Claude Code wrote too much output while listing models.'));
        return;
      }
      buffered += chunk;
      let newline = buffered.indexOf('\n');
      while (newline !== -1 && !settled) {
        handleLine(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
    });
    child.on('error', (error) => finish(error));
    // 'close' comes after stdout is drained, so an answer written just before exiting still counts.
    child.on('close', () => finish(new Error('Claude Code exited before listing its models.')));
    // A closed pipe after the answer is expected; it must not crash the server.
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } })}\n`);
  });
}

/**
 * Names the `claude` executable on PATH by its real path, size and mtime, so an
 * upgrade (a new version directory, or a rewritten binary) is noticed. Null
 * when there is none.
 */
export function claudeBinaryFingerprint(pathValue = process.env.PATH ?? ''): string | null {
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'claude');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const real = fs.realpathSync(candidate);
      const stat = fs.statSync(real);
      if (!stat.isFile()) continue;
      return `${real}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch {
      // Not here; keep looking along PATH.
    }
  }
  return null;
}

/** The values the switch route accepts: Claude Code's own list, or the fallback aliases. */
export function allowedClaudeModelValues(catalog: ClaudeModelCatalog): ReadonlySet<string> {
  return catalog.source === 'claude'
    ? new Set(catalog.models.map((model) => model.value))
    : new Set<string>(CLAUDE_FALLBACK_MODEL_ALIASES);
}

export function createClaudeModelCatalogService(options: {
  probe?: ClaudeModelProbe;
  fingerprint?: () => string | null;
  now?: () => number;
} = {}): ClaudeModelCatalogService {
  const probe = options.probe ?? (() => probeClaudeModels());
  const fingerprint = options.fingerprint ?? (() => claudeBinaryFingerprint());
  const now = options.now ?? Date.now;

  let cached: { catalog: ClaudeModelCatalog; fetchedAtMs: number; fingerprint: string | null } | null = null;
  let lastFailureAtMs: number | null = null;
  let lastUnknownRefreshAtMs: number | null = null;
  let inflight: Promise<void> | null = null;

  const inFailureBackoff = () => lastFailureAtMs !== null && now() - lastFailureAtMs < RETRY_AFTER_FAILURE_MS;

  const refresh = (): Promise<void> => {
    if (inflight) return inflight;
    const binary = fingerprint();
    inflight = probe()
      .then((result) => {
        const fetchedAtMs = now();
        cached = {
          catalog: {
            source: 'claude',
            claudeVersion: result.claudeVersion,
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            models: result.models,
          },
          fetchedAtMs,
          fingerprint: binary,
        };
        lastFailureAtMs = null;
      })
      .catch(() => {
        lastFailureAtMs = now();
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  return {
    async get() {
      if (!cached) {
        if (!inFailureBackoff()) await refresh();
      } else if (
        !inFailureBackoff()
        && (now() - cached.fetchedAtMs >= CLAUDE_MODEL_CATALOG_TTL_MS || fingerprint() !== cached.fingerprint)
      ) {
        // Serve the list in hand; the next request gets the new one.
        void refresh();
      }
      return cached?.catalog ?? { source: 'fallback', claudeVersion: null, fetchedAt: null, models: [] };
    },

    noteObservedModel(model) {
      // Only once the list was asked for: reading a transcript never starts Claude Code on its own.
      if (!cached) return;
      const value = model.trim();
      if (!value.startsWith('claude-') || !isClaudeModelValue(value)) return;
      if (cached.catalog.models.some((entry) => entry.value === value || entry.resolvedModel === value)) return;
      if (inFailureBackoff()) return;
      if (lastUnknownRefreshAtMs !== null && now() - lastUnknownRefreshAtMs < UNKNOWN_MODEL_REFRESH_MS) return;
      lastUnknownRefreshAtMs = now();
      void refresh();
    },
  };
}

export const claudeModelCatalogService = createClaudeModelCatalogService();
