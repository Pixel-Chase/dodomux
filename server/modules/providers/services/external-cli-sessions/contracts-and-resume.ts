import type { ProviderConnectionIssue } from '../../../../../shared/provider-connection.js';
import type { ExternalSpawnCli } from '../../../../../shared/external-cli-spawn.js';
import type { TmuxPaneIdentity } from '../../../../../shared/tmux.js';

/**
 * Discovers every tmux pane. Claude Code is surfaced with its native
 * transcript id when it can be proven. Codex panes are recognized but carry
 * no transcript identity: Codex work is followed through its app-server
 * (`server/modules/codex-tasks`), and the pane is a terminal. A pane running
 * GJC is skipped (see isGjcProcessArgs). SSH and shell panes (including
 * owner-configured custom CLIs with observed process metadata) stay
 * terminal-only; they have no provider-native identity or control integration.
 */

export const TMUX_FIELD_SEP = '\t';

export const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CLAUDE_RESUME_SESSION_RE = /(?:^|\s)--resume(?:=|\s+)([0-9a-f]{8}-[0-9a-f-]{27,})(?=\s|$)/i;

export const TRANSCRIPT_FILE_SESSION_ID_RE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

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
 * How a pane's `providerSessionId` is tied to the process in it. The only
 * accepted evidence is the running process naming the session itself: a
 * resume id in its argv, a per-pid runtime receipt, or a transcript it holds
 * open (read through /proc). Nothing is ever guessed from a working directory
 * or a time window, so there is no weaker level.
 */
export type ExternalSessionBinding = 'observed';

/** Only positive runtime evidence can authorize a pane's transcript. */
export function hasVerifiedTranscriptBinding(session: {
  binding?: ExternalSessionBinding | null;
  providerSessionId?: string | null;
}): boolean {
  return Boolean(session.providerSessionId) && session.binding === 'observed';
}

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

export type ExternalPane = {
  name: string;
  tmux: TmuxPaneIdentity;
  pid: number;
  command: string;
  cwd?: string;
  taggedKind?: ExternalLocalCliKind;
  fullAccess?: boolean;
  alias?: string;
};

export type ProcessTreeEntry = {
  pid: number;
  ppid: number;
  comm: string;
  args?: string;
};

/** The session a process was told to resume, from its argv. Claude Code only. */
export function extractExternalResumeSessionId(
  kind: ExternalLocalCliKind,
  processArgs: string | undefined,
): string | null {
  if (kind !== 'claude' || !processArgs) return null;
  return processArgs.match(CLAUDE_RESUME_SESSION_RE)?.[1] ?? null;
}
