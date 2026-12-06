import { relative, sep, isAbsolute } from 'node:path';

import type { ProviderConnectionIssue } from '../../../../../shared/provider-connection.js';
import type { ExternalSpawnCli } from '../../../../../shared/external-cli-spawn.js';
import type { TmuxPaneIdentity } from '../../../../../shared/tmux.js';
import { tmuxPaneIdentityKey } from '../../../../../shared/tmux.js';

/**
 * Discovers every tmux pane. Claude Code and Codex are surfaced with native
 * transcript ids when they can be proven; a pane running GJC is skipped (see
 * isGjcProcessArgs). SSH and shell panes (including owner-configured
 * custom CLIs with observed process metadata) stay terminal-only; they have no
 * provider-native identity or control integration.
 */

export const TMUX_FIELD_SEP = '\t';

export const CODEX_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CODEX_RESUME_THREAD_RE = /(?:^|\s)resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/i;

export const CLAUDE_RESUME_SESSION_RE = /(?:^|\s)--resume(?:=|\s+)([0-9a-f]{8}-[0-9a-f-]{27,})(?=\s|$)/i;

export const TRANSCRIPT_FILE_SESSION_ID_RE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export const CODEX_ROLLOUT_FILE_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export const MAX_RUNTIME_DESCRIPTORS = 2_048;

/** Runtime receipts read per pane subtree when resolving a Claude pane. */
export const MAX_CLAUDE_PANE_RECEIPTS = 64;

/** Receipt files scanned when following a parked Claude conversation. */
export const MAX_CLAUDE_PARKED_RECEIPTS = 512;

/** `<tmux session>:@<window>.%<pane>`, exactly as Claude writes it in a receipt. */
export const CLAUDE_RECEIPT_PANE_TAG_RE = /^[^\u0000]{1,256}:@\d{1,10}\.%\d{1,10}$/;

/** A Claude background job id: the leading segment of that job's session id. */
export const CLAUDE_RECEIPT_JOB_ID_RE = /^[0-9a-f-]{6,64}$/i;

/** Immutable /proc start ticks of the receipt's pid, used as its generation. */
export const CLAUDE_RECEIPT_PROC_START_RE = /^\d{1,20}$/;

/**
 * The per-process receipt Claude writes to `~/.claude/sessions/<pid>.json`.
 * One pane holds several of them once it runs background jobs: the interactive
 * TUI, its daemon, and each background runtime. Only the fields DodoMux can
 * verify are kept — a pane identity the receipt itself declares, the process
 * generation, and the job ids that tie a parked conversation to the runtime
 * that now owns it.
 */
export type ClaudeRuntimeReceipt = {
  sessionId: string;
  cwd: string;
  kind: 'interactive' | 'bg' | null;
  tmux: string | null;
  jobId: string | null;
  parkedJobId: string | null;
  procStart: string | null;
};

export type ExternalLocalCliKind = ExternalSpawnCli;

export type ExternalCliKind = ExternalLocalCliKind | 'ssh' | 'shell';

/**
 * How strongly a pane's `providerSessionId` is tied to the process in it.
 *   'tagged'   — DodoMux wrote the id onto the pane when it spawned the agent.
 *   'observed' — the running process itself names the session: a resume id in
 *                its argv, a per-pid runtime receipt, or a transcript it holds
 *                open (read through /proc).
 *   'inferred' — the id was guessed from cwd plus a time window and can point
 *                at a different TUI in the same folder. Approvals and other
 *                session-addressed actions must not act on such a link; the
 *                user answers in the terminal (attach) instead.
 */
export type ExternalSessionBinding = 'tagged' | 'observed' | 'inferred';

export type ExternalCliSession = {
  tmuxName: string;
  tmux: TmuxPaneIdentity;
  kind: ExternalCliKind;
  providerSessionId?: string;
  /** Present exactly when `providerSessionId` is. */
  binding?: ExternalSessionBinding;
  cwd?: string;
  agentPid?: number;
  startedAtMs?: number;
  /** DodoMux launched this pane with the provider's dangerous startup mode. */
  fullAccess?: boolean;
  /** Optional user-defined pane alias stored in tmux `@dodomux_alias`. */
  alias?: string;
  connectionIssue?: ProviderConnectionIssue;
};

export type ExternalCliSessionsDetailedResult = {
  ok: boolean;
  sessions: ExternalCliSession[];
};

export type ExternalCliSessionInferenceRetryBackoff = {
  attemptableSessions(sessions: ExternalCliSession[]): ExternalCliSession[];
  recordResults(
    sessions: ExternalCliSession[],
    attemptedSessions: Iterable<ExternalCliSession>,
  ): void;
};

export type ExternalCliSessionInferenceRetryBackoffOptions = {
  now?: () => number;
  retryBackoffMs?: number;
};

export function isUnresolvedExternalLocalCliSession(
  session: ExternalCliSession,
): session is ExternalCliSession & { kind: ExternalLocalCliKind } {
  return session.kind !== 'ssh'
    && session.kind !== 'shell'
    && !session.providerSessionId
    && !session.connectionIssue;
}

export function externalSessionInferenceKey(session: ExternalCliSession): string {
  return [
    tmuxPaneIdentityKey(session.tmux),
    session.kind,
    session.agentPid ?? '',
    session.startedAtMs ?? '',
  ].join('\0');
}

/**
 * Backs off failed native-id inference per fixed pane/process generation.
 * Resolved, removed, and restarted sessions discard their prior retry state.
 */
export function createExternalCliSessionInferenceRetryBackoff(
  options: ExternalCliSessionInferenceRetryBackoffOptions = {},
): ExternalCliSessionInferenceRetryBackoff {
  const now = options.now ?? Date.now;
  const requestedRetryBackoffMs = options.retryBackoffMs;
  const retryBackoffMs = typeof requestedRetryBackoffMs === 'number'
    && Number.isFinite(requestedRetryBackoffMs)
    && requestedRetryBackoffMs >= 0
    ? requestedRetryBackoffMs
    : 30_000;
  const retryAtMsByKey = new Map<string, number>();

  const reconcile = (sessions: ExternalCliSession[]): void => {
    const activeUnresolvedKeys = new Set<string>();
    for (const session of sessions) {
      if (session.kind === 'ssh' || session.kind === 'shell') continue;
      const key = externalSessionInferenceKey(session);
      if (session.providerSessionId) {
        retryAtMsByKey.delete(key);
      } else {
        activeUnresolvedKeys.add(key);
      }
    }
    for (const key of retryAtMsByKey.keys()) {
      if (!activeUnresolvedKeys.has(key)) retryAtMsByKey.delete(key);
    }
  };

  return {
    attemptableSessions(sessions) {
      reconcile(sessions);
      const currentMs = now();
      return sessions.filter((session) => {
        if (!isUnresolvedExternalLocalCliSession(session)) return false;
        return (retryAtMsByKey.get(externalSessionInferenceKey(session)) ?? 0) <= currentMs;
      });
    },
    recordResults(sessions, attemptedSessions) {
      reconcile(sessions);
      const attemptedKeys = new Set(
        [...attemptedSessions].map((session) => externalSessionInferenceKey(session)),
      );
      const retryAtMs = now() + retryBackoffMs;
      for (const session of sessions) {
        if (!isUnresolvedExternalLocalCliSession(session)) continue;
        const key = externalSessionInferenceKey(session);
        if (attemptedKeys.has(key)) retryAtMsByKey.set(key, retryAtMs);
      }
    },
  };
}

export type ExternalPane = {
  name: string;
  tmux: TmuxPaneIdentity;
  pid: number;
  command: string;
  codexThreadId?: string;
  cwd?: string;
  taggedKind?: ExternalLocalCliKind;
  taggedSessionId?: string;
  fullAccess?: boolean;
  alias?: string;
};

export type ProcessTreeEntry = {
  pid: number;
  ppid: number;
  comm: string;
  args?: string;
};

export type FreshCodexProcess = { targetKey: string; cwd: string; startedAtMs: number };

export type FreshCodexThread = { id: string; cwd: string; createdAtMs: number };

export type OpenCodexThread = { id: string; modifiedAtMs: number };

export type CodexThreadObservationState = {
  processKey: string;
  selectedId: string | null;
  modifiedAtById: Map<string, number>;
};

export type FreshIndexedProviderSession = {
  id: string;
  kind: ExternalLocalCliKind;
  cwd: string;
  createdAtMs: number;
  updatedAtMs?: number;
  diskDiscovered: boolean;
};

/** Extracts the native Codex thread id from `codex resume <uuid>` argv. */
export function extractCodexResumeThreadId(processArgs: string | undefined): string | null {
  return processArgs?.match(CODEX_RESUME_THREAD_RE)?.[1] ?? null;
}

export function extractExternalResumeSessionId(
  kind: ExternalLocalCliKind,
  processArgs: string | undefined,
): string | null {
  if (!processArgs) return null;
  if (kind === 'claude') return processArgs.match(CLAUDE_RESUME_SESSION_RE)?.[1] ?? null;
  if (kind === 'codex') return extractCodexResumeThreadId(processArgs);
  return null;
}

/** Assigns each newly-created native thread to the closest preceding tmux Codex process. */
export function assignFreshCodexThreadIds(
  processes: FreshCodexProcess[],
  threads: FreshCodexThread[],
  windowMs = 10 * 60 * 1000,
): Map<string, string> {
  const assigned = new Map<string, string>();
  for (const thread of [...threads].sort((a, b) => a.createdAtMs - b.createdAtMs)) {
    const eligible = processes.filter((process) => (
      !assigned.has(process.targetKey)
      && process.cwd === thread.cwd
      && thread.createdAtMs >= process.startedAtMs - 5_000
      && thread.createdAtMs <= process.startedAtMs + windowMs
    ));
    const preceding = eligible
      .filter((process) => process.startedAtMs <= thread.createdAtMs)
      .sort((a, b) => b.startedAtMs - a.startedAtMs);
    const owner = preceding[0]
      ?? eligible.sort((a, b) => a.startedAtMs - b.startedAtMs)[0];
    if (owner) {
      assigned.set(owner.targetKey, thread.id);
    }
  }
  return assigned;
}

export function extractCodexThreadIdFromRolloutPath(
  filePath: string,
  sessionsRoot: string,
): string | null {
  const normalizedPath = filePath.endsWith(' (deleted)')
    ? filePath.slice(0, -' (deleted)'.length)
    : filePath;
  const rel = relative(sessionsRoot, normalizedPath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return CODEX_ROLLOUT_FILE_RE.exec(normalizedPath.split(sep).at(-1) ?? '')?.[1] ?? null;
}
