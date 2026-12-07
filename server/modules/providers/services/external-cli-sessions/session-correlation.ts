import { parseHostDiscoveryPanes, parseHostDiscoveryProcesses } from '../host-discovery-snapshot.service.js';
import { tmuxPaneIdentityKey } from '../../../../../shared/tmux.js';

import type { ExternalCliSession, ExternalLocalCliKind, ExternalPane, FreshIndexedProviderSession, ProcessTreeEntry } from './contracts-and-resume.js';

export function isCodexMainThreadMetadata(metadata: {
  source?: unknown;
  thread_source?: unknown;
  agent_role?: unknown;
} | undefined): boolean {
  if (!metadata) return true;
  return metadata.thread_source !== 'subagent'
    && metadata.agent_role == null
    && (
      typeof metadata.source !== 'string'
      || !metadata.source.trimStart().startsWith('{"subagent"')
    );
}

/**
 * Binds fresh disk-discovered transcripts only when each process has one
 * unambiguous candidate. Newest processes claim first so two sequential
 * launches in one cwd still pair one-to-one.
 */
export function assignFreshIndexedProviderSessionIds(
  processes: ExternalCliSession[],
  sessions: FreshIndexedProviderSession[],
  windowMs = 10 * 60 * 1000,
  nowMs = Date.now(),
): Map<string, string> {
  const assigned = new Map<string, string>();
  const claimed = new Set<string>();
  const orderedProcesses = [...processes].sort(
    (a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0),
  );

  for (const process of orderedProcesses) {
    if (
      process.kind === 'ssh'
      || typeof process.cwd !== 'string'
      || typeof process.startedAtMs !== 'number'
    ) {
      continue;
    }
    const startedAtMs = process.startedAtMs;
    const candidates = sessions.filter((session) => (
      session.diskDiscovered
      && session.kind === process.kind
      && session.cwd === process.cwd
      && !claimed.has(`${session.kind}:${session.id}`)
      && session.createdAtMs >= startedAtMs - 1_000
      && session.createdAtMs <= startedAtMs + windowMs
      && session.createdAtMs <= nowMs + 5_000
    ));
    if (candidates.length !== 1) {
      continue;
    }
    const candidate = candidates[0];
    assigned.set(tmuxPaneIdentityKey(process.tmux), candidate.id);
    claimed.add(`${candidate.kind}:${candidate.id}`);
  }
  return assigned;
}

/**
 * A long-running TUI can create its first transcript well after the fresh
 * launch window. Bind it only when the full live process set has one process
 * for the exact provider + cwd; direct and fresh peers must still block inference.
 */
export function assignUniqueIndexedProviderSessionIds(
  processes: ExternalCliSession[],
  sessions: FreshIndexedProviderSession[],
  alreadyAssigned: ReadonlyMap<string, string>,
  nowMs = Date.now(),
  allProcesses: readonly ExternalCliSession[] = processes,
): Map<string, string> {
  const assigned = new Map(alreadyAssigned);
  const claimed = new Set(assigned.values());

  for (const process of processes) {
    const targetKey = tmuxPaneIdentityKey(process.tmux);
    if (assigned.has(targetKey)
      || process.kind === 'ssh'
      || typeof process.cwd !== 'string'
      || typeof process.startedAtMs !== 'number') {
      continue;
    }
    const startedAtMs = process.startedAtMs;
    const peers = allProcesses.filter((candidate) => (
      candidate.kind === process.kind
      && candidate.cwd === process.cwd
    ));
    if (peers.length !== 1) {
      continue;
    }
    const candidates = sessions.filter((session) => (
      session.diskDiscovered
      && session.kind === process.kind
      && session.cwd === process.cwd
      && !claimed.has(session.id)
      && session.createdAtMs >= startedAtMs - 1_000
      && session.createdAtMs <= nowMs + 5_000
    ));
    let candidate: FreshIndexedProviderSession | undefined;
    if (candidates.length === 1) {
      [candidate] = candidates;
    }
    if (!candidate) {
      continue;
    }
    assigned.set(targetKey, candidate.id);
    claimed.add(candidate.id);
  }
  return assigned;
}

/** Parses pane identity and DodoMux's optional provider/session user-options. */
export function parseExternalPanes(output: string): ExternalPane[] {
  return parseHostDiscoveryPanes(output).map((pane) => ({
    name: pane.name,
    tmux: pane.tmux,
    pid: pane.pid,
    command: pane.command,
    ...(pane.codexThreadId ? { codexThreadId: pane.codexThreadId } : {}),
    ...(pane.cwd ? { cwd: pane.cwd } : {}),
    ...(pane.taggedKind && ['claude', 'codex'].includes(pane.taggedKind)
      ? { taggedKind: pane.taggedKind as ExternalLocalCliKind }
      : {}),
    ...(pane.taggedSessionId ? { taggedSessionId: pane.taggedSessionId } : {}),
    ...(pane.fullAccess ? { fullAccess: true } : {}),
    ...(pane.alias ? { alias: pane.alias } : {}),
  }));
}

/** Parses `ps -eo pid,ppid,comm[,args]` output (header tolerated). */
export function parsePsTree(output: string): ProcessTreeEntry[] {
  return parseHostDiscoveryProcesses(output);
}
