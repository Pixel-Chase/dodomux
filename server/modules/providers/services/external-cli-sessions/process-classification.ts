import { spawn } from 'node:child_process';
import { basename } from 'node:path';

import { recordHostCommand } from '../host-command-metrics.service.js';
import { tmuxPaneIdentityKey } from '../../../../../shared/tmux.js';

import type { ClaudeRuntimeReceipt, ExternalCliKind, ExternalCliSession, ExternalLocalCliKind, ExternalPane, ProcessTreeEntry, ExternalSessionBinding } from './contracts-and-resume.js';
import { CLAUDE_RECEIPT_JOB_ID_RE, CLAUDE_RECEIPT_PANE_TAG_RE, CLAUDE_RECEIPT_PROC_START_RE, CLAUDE_SESSION_ID_RE, CODEX_THREAD_ID_RE, extractExternalResumeSessionId } from './contracts-and-resume.js';
import type { CustomProcessEvidence, CustomTerminalAgentDetectionOptions } from './custom-terminal-agents.js';
import { couldMatchCustomCommand, isCustomTerminalShellInvocation, matchesCustomTerminalAgent, readCustomProcessEvidence, readCustomTerminalAgents } from './custom-terminal-agents.js';


function receiptText(value: unknown, pattern: RegExp): string | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && pattern.test(text) ? text : null;
}

/**
 * Parses one `~/.claude/sessions/<pid>.json` receipt. The pid binding is the
 * authorization; every other field is optional evidence that older Claude
 * builds may omit, so an unreadable field degrades to null rather than
 * discarding a receipt that is otherwise proven.
 */
export function parseClaudeRuntimeSession(
  value: unknown,
  expectedPid: number,
): ClaudeRuntimeReceipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const receipt = value as {
    pid?: unknown; sessionId?: unknown; cwd?: unknown;
    kind?: unknown; tmux?: unknown; jobId?: unknown; parkedJobId?: unknown; procStart?: unknown;
  };
  if (
    receipt.pid !== expectedPid
    || typeof receipt.sessionId !== 'string'
    || !CLAUDE_SESSION_ID_RE.test(receipt.sessionId)
    || typeof receipt.cwd !== 'string'
    || !receipt.cwd.trim()
  ) {
    return null;
  }
  return {
    sessionId: receipt.sessionId,
    cwd: receipt.cwd,
    kind: receipt.kind === 'interactive' || receipt.kind === 'bg' ? receipt.kind : null,
    tmux: receiptText(receipt.tmux, CLAUDE_RECEIPT_PANE_TAG_RE),
    jobId: receiptText(receipt.jobId, CLAUDE_RECEIPT_JOB_ID_RE),
    parkedJobId: receiptText(receipt.parkedJobId, CLAUDE_RECEIPT_JOB_ID_RE),
    procStart: receiptText(receipt.procStart, CLAUDE_RECEIPT_PROC_START_RE),
  };
}

/**
 * True when a `ps` command line is the GJC (gajae-code) agent: native `gjc`,
 * or bun/node running its entry point. DodoMux does not support GJC, but GJC
 * can run Claude Code or Codex as a child process; recognizing it keeps such a
 * pane from being mistaken for (and driven as) a Claude or Codex pane. Only
 * argv[0], or argv[1] behind bun/node, counts; GJC's own `skills` inventory
 * probe never owns an interactive pane.
 */
export function isGjcProcessArgs(args: string): boolean {
  const tokens = args.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const head = basename(tokens[0]);
  const entryIndex = head === 'gjc' ? 0
    : (head === 'bun' || head === 'node') && tokens.length > 1
      && (basename(tokens[1]) === 'gjc' || tokens[1].includes('@gajae-code/coding-agent')) ? 1 : -1;
  if (entryIndex < 0) return false;
  return tokens[entryIndex + 1] !== 'skills';
}

export function processCliKind(proc: Pick<ProcessTreeEntry, 'comm' | 'args'>): ExternalLocalCliKind | 'gjc' | 'ssh' | null {
  const comm = proc.comm.toLowerCase();
  const argv = proc.args ?? '';
  const executable = (name: string): boolean => (
    comm === name
    || new RegExp(`(?:^|\\s)(?:\\S*/)?${name.replace('-', '\\-')}(?=\\s|$)`, 'i').test(argv)
  );
  if (isGjcProcessArgs(argv.trim() || proc.comm)) return 'gjc';
  if (executable('claude')) return 'claude';
  if (executable('codex')) return 'codex';
  if (executable('ssh')) return 'ssh';
  return null;
}

export function isInteractiveShellProcess(proc: ProcessTreeEntry | undefined): boolean {
  return Boolean(proc && /^(?:ba|da|z|k)?sh$|^(?:fish|nu)$/.test(proc.comm.toLowerCase()));
}

export function isCodexRuntimeProcess(
  proc: Pick<ProcessTreeEntry, 'comm' | 'args'>,
): boolean {
  return processCliKind(proc) === 'codex'
    && !proc.args?.includes(' app-server')
    && !proc.args?.includes('code-mode');
}

export function isClaudeRuntimeProcess(
  proc: Pick<ProcessTreeEntry, 'comm' | 'args'>,
): boolean {
  return processCliKind(proc) === 'claude';
}

/**
 * Foreground-aware process classification. A pane with a GJC process anywhere
 * in its tree is skipped (see isGjcProcessArgs). Agents must own the pane foreground (or carry
 * a DodoMux spawn tag); Codex additionally supports its observed node-wrapper
 * shape. This keeps background/batch agents inside app panes out of the UI.
 */
export function classifyExternalSessions(args: {
  panes: ExternalPane[];
  procs: ProcessTreeEntry[];
}): ExternalCliSession[] {
  const children = new Map<number, number[]>();
  const procByPid = new Map<number, ProcessTreeEntry>();
  for (const proc of args.procs) {
    procByPid.set(proc.pid, proc);
    const siblings = children.get(proc.ppid) ?? [];
    siblings.push(proc.pid);
    children.set(proc.ppid, siblings);
  }

  const priority: Array<Exclude<ExternalCliKind, 'shell'>> = ['claude', 'codex', 'ssh'];
  const result: ExternalCliSession[] = [];
  for (const pane of args.panes) {

    const kinds = new Set<ExternalLocalCliKind | 'gjc' | 'ssh'>();
    const taggedKinds = new Set<ExternalLocalCliKind>();
    const sessionIds = new Map<ExternalLocalCliKind, Set<string>>();
    if (pane.taggedKind) {
      taggedKinds.add(pane.taggedKind);
      kinds.add(pane.taggedKind);
      if (pane.taggedSessionId) {
        sessionIds.set(pane.taggedKind, new Set([pane.taggedSessionId]));
      }
    }
    if (pane.codexThreadId && CODEX_THREAD_ID_RE.test(pane.codexThreadId)) {
      kinds.add('codex');
      sessionIds.set('codex', new Set([pane.codexThreadId]));
    }

    const subtreeKinds: Array<{
      kind: ExternalLocalCliKind | 'gjc' | 'ssh';
      proc: ProcessTreeEntry;
    }> = [];
    for (const pid of descendants(pane.pid, children)) {
      const proc = procByPid.get(pid);
      if (!proc) continue;
      const kind = processCliKind(proc);
      if (kind) subtreeKinds.push({ kind, proc });
    }
    if (subtreeKinds.some(({ kind }) => kind === 'gjc')) continue;

    const paneRootProcess = procByPid.get(pane.pid);
    const foregroundKind = processCliKind({ comm: pane.command })
      ?? (paneRootProcess ? processCliKind(paneRootProcess) : null);
    if (foregroundKind) {
      kinds.add(foregroundKind);
    } else if (
      pane.command.toLowerCase() === 'node'
      && subtreeKinds.some(({ kind }) => kind === 'codex')
    ) {
      kinds.add('codex');
    }

    const acceptedKinds = new Set<ExternalLocalCliKind>([
      ...taggedKinds,
      ...[...kinds].filter(
        (kind): kind is ExternalLocalCliKind => kind !== 'gjc' && kind !== 'ssh',
      ),
    ]);
    for (const { kind, proc } of subtreeKinds) {
      if (kind === 'gjc' || kind === 'ssh' || !acceptedKinds.has(kind)) continue;
      const providerSessionId = extractExternalResumeSessionId(kind, proc.args);
      if (!providerSessionId) continue;
      const ids = sessionIds.get(kind) ?? new Set<string>();
      ids.add(providerSessionId);
      sessionIds.set(kind, ids);
    }

    const kind = priority.find((candidate) => (
      taggedKinds.has(candidate as ExternalLocalCliKind) || kinds.has(candidate)
    )) ?? 'shell';
    const ids = kind === 'ssh' || kind === 'shell' ? [] : [...(sessionIds.get(kind) ?? [])];
    const agentPid = subtreeKinds.find((entry) => entry.kind === kind)?.proc.pid;
    // A single id came either from the DodoMux spawn tag on the pane or from
    // the agent's own argv; both are process-bound, but only the former was
    // written by us.
    const binding: ExternalSessionBinding = (pane.taggedKind === kind && pane.taggedSessionId === ids[0])
      || (kind === 'codex' && pane.codexThreadId === ids[0])
      ? 'tagged'
      : 'observed';
    result.push({
      tmuxName: pane.name,
      tmux: pane.tmux,
      kind,
      ...(ids.length === 1 ? { providerSessionId: ids[0], binding } : {}),
      ...(pane.cwd ? { cwd: pane.cwd } : {}),
      ...(agentPid !== undefined ? { agentPid } : {}),
      ...(pane.fullAccess && pane.taggedKind === kind ? { fullAccess: true } : {}),
      ...(pane.alias ? { alias: pane.alias } : {}),
    });
  }
  return result.sort((a, b) => (
    a.tmuxName.localeCompare(b.tmuxName)
    || a.tmux.windowId.localeCompare(b.tmux.windowId)
    || a.tmux.paneId.localeCompare(b.tmux.paneId)
  ));
}

/** Optional exact-argv evidence enriches only existing shell rows, never providers. */
export async function classifyCustomTerminalSessions(
  args: { sessions: ExternalCliSession[]; panes: ExternalPane[]; procs: ProcessTreeEntry[] },
  options: CustomTerminalAgentDetectionOptions = {},
): Promise<ExternalCliSession[]> {
  const rules = readCustomTerminalAgents(options.env);
  if (!rules.length || (options.platform ?? process.platform) !== 'linux') return args.sessions;
  const procByPid = new Map(args.procs.map((proc) => [proc.pid, proc]));
  // A duplicate PID makes the snapshot ambiguous; never pick whichever entry won.
  if (procByPid.size !== args.procs.length) return args.sessions;
  const children = new Map<number, ProcessTreeEntry[]>();
  for (const proc of args.procs) {
    const siblings = children.get(proc.ppid) ?? [];
    siblings.push(proc);
    children.set(proc.ppid, siblings);
  }
  const candidates = new Map<ExternalCliSession, { root: ProcessTreeEntry; procs: ProcessTreeEntry[]; pane: ExternalPane }>();
  const panesByIdentity = new Map<string, ExternalPane[]>();
  for (const pane of args.panes) {
    const key = tmuxPaneIdentityKey(pane.tmux);
    panesByIdentity.set(key, [...(panesByIdentity.get(key) ?? []), pane]);
  }
  const readPids = new Set<number>();
  for (const session of args.sessions) {
    if (session.kind !== 'shell') continue;
    const panes = panesByIdentity.get(tmuxPaneIdentityKey(session.tmux)) ?? [];
    if (panes.length !== 1) continue;
    const pane = panes[0];
    const root = procByPid.get(pane.pid);
    if (!root) continue;
    const owned = isInteractiveShellProcess(root) ? children.get(root.pid) ?? [] : [root];
    // Pipelines and multiple shell jobs have no unique process owner in this
    // snapshot. Even an unreadable/unconfigured sibling must not be ignored.
    if (owned.length !== 1) continue;
    const possible = owned
      .filter((proc) => !processCliKind(proc) && couldMatchCustomCommand(proc.comm, rules));
    if (!possible.length) continue;
    candidates.set(session, { root, procs: possible, pane });
    readPids.add(root.pid);
    for (const proc of possible) readPids.add(proc.pid);
    if (readPids.size > 128) return args.sessions;
  }
  const evidence = new Map<number, CustomProcessEvidence | null>();
  const pending = [...readPids];
  await Promise.all(Array.from({ length: Math.min(8, pending.length) }, async () => {
    for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
      evidence.set(pid, await readCustomProcessEvidence(pid, options.readProcessRecord));
    }
  }));
  return args.sessions.map((session) => {
    const candidate = candidates.get(session);
    if (!candidate) return session;
    const root = evidence.get(candidate.root.pid);
    if (!root || root.ppid !== candidate.root.ppid) return session;
    const matches = candidate.procs.filter((proc) => {
      const observed = evidence.get(proc.pid);
      return observed && observed.ppid === proc.ppid
        && observed.pgid === observed.foregroundPgid
        && observed.tty === root.tty && observed.sid === root.sid
        && observed.foregroundPgid === root.foregroundPgid
        && (proc.pid === root.pid || observed.ppid === root.pid)
        && (proc.pid === root.pid || isCustomTerminalShellInvocation(candidate.root.comm, root.argv))
        && (proc.pid === root.pid || (root.ppid !== proc.pid && root.startTicks <= observed.startTicks))
        && [proc.comm, observed.argv[0].split('/').at(-1)].includes(candidate.pane.command)
        && couldMatchCustomCommand(proc.comm, [{ command: observed.argv[0], argv: [] }])
        && matchesCustomTerminalAgent(observed.argv, rules);
    });
    if (matches.length !== 1) return session;
    return { ...session, agentPid: matches[0].pid };
  });
}

export type ExternalCliSessionCommandRunner = (
  command: string,
  cmdArgs: string[],
  timeoutMs?: number,
) => Promise<string>;

export function runCommand(command: string, cmdArgs: string[], timeoutMs = 4000): Promise<string> {
  recordHostCommand(command, cmdArgs);
  return new Promise((resolve, reject) => {
    const child = spawn(command, cmdArgs, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`${command} timed out`));
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.on('error', (error) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(`${command} exited with code ${code ?? 'unknown'}`));
        }
      }
    });
  });
}

export function descendants(rootPid: number, children: ReadonlyMap<number, number[]>): number[] {
  const result: number[] = [];
  const seen = new Set<number>();
  const queue = [rootPid];
  while (queue.length > 0 && seen.size < 4096) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    result.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return result;
}

export function selectPrimaryCodexProcessPid(codexPids: readonly number[]): number | null {
  // `descendants` is breadth-first, so the first match is the CLI process that
  // owns any native Codex child. Current npm installs commonly expose both.
  return codexPids[0] ?? null;
}
