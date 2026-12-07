import { homedir } from 'node:os';
import { join } from 'node:path';
import { readdir, readlink, realpath } from 'node:fs/promises';

import Database from 'better-sqlite3';

import { processStartMs } from '../process-start-time.service.js';
import { tmuxPaneIdentityKey } from '../../../../../shared/tmux.js';

import type { ExternalCliSession, ProcessTreeEntry } from './contracts-and-resume.js';
import { MAX_RUNTIME_DESCRIPTORS, extractCodexThreadIdFromRolloutPath } from './contracts-and-resume.js';
import { isCodexRuntimeProcess } from './process-classification.js';
import { isCodexMainThreadMetadata } from './session-correlation.js';

export async function readOpenCodexThreads(
  pid: number,
  sessionsRoot: string,
): Promise<string[]> {
  const threads = new Set<string>();
  const fdRoot = `/proc/${pid}/fd`;
  const descriptors = await readdir(fdRoot).catch(() => []);
  if (descriptors.length > MAX_RUNTIME_DESCRIPTORS) return [];
  const targets = await Promise.all(
    descriptors.map(
      (descriptor) => readlink(join(fdRoot, descriptor)).catch(() => null),
    ),
  );
  for (const target of targets) {
    if (!target) return [];
    const threadId = extractCodexThreadIdFromRolloutPath(target, sessionsRoot);
    if (!threadId) continue;
    if (target.endsWith(' (deleted)')) return [];
    threads.add(threadId);
  }
  if (threads.size !== 1) return [];

  let db: Database.Database | null = null;
  try {
    db = new Database(join(homedir(), '.codex', 'state_5.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    const readMetadata = db.prepare(`
      SELECT source, thread_source, agent_role
      FROM threads
      WHERE id = ?
      LIMIT 1
    `);
    return [...threads.values()].filter((thread) => (
      isCodexMainThreadMetadata(readMetadata.get(thread) as {
        source?: unknown;
        thread_source?: unknown;
        agent_role?: unknown;
      } | undefined)
    ));
  } catch {
    return [...threads];
  } finally {
    db?.close();
  }
}

/**
 * Binds each pane only to the one rollout held by its current TUI runtime.
 */
export async function inferOpenCodexThreadIds(args: {
  sessions: ExternalCliSession[];
  procs: ProcessTreeEntry[];
}): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const sessionsRoot = await realpath(join(homedir(), '.codex', 'sessions')).catch(() => null);
  if (!sessionsRoot) return resolved;
  const processes = new Map(args.procs.map((proc) => [proc.pid, proc]));
  for (const session of args.sessions) {
    if (session.kind !== 'codex' || !session.agentPid || !session.startedAtMs) continue;
    let runtime = processes.get(session.agentPid);
    // npm launches the native executable as a child of its Node wrapper.
    if (runtime && /^node(?:js)?$/.test(runtime.comm)) {
      const children = args.procs.filter((proc) => proc.ppid === session.agentPid && isCodexRuntimeProcess(proc));
      if (children.length > 1) continue;
      runtime = children[0] ?? runtime;
    }
    if (!runtime || !isCodexRuntimeProcess(runtime)) continue;
    const runtimeStart = await processStartMs(runtime.pid);
    if (runtimeStart === null) continue;
    const threads = await readOpenCodexThreads(runtime.pid, sessionsRoot);
    if (threads.length === 1 && await processStartMs(runtime.pid) === runtimeStart
      && await processStartMs(session.agentPid) === session.startedAtMs) {
      resolved.set(tmuxPaneIdentityKey(session.tmux), threads[0]);
    }
  }
  return resolved;
}
