import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeHookTarget } from '@/modules/status/index.js';

import { hasVerifiedTranscriptBinding } from './external-cli-sessions/contracts-and-resume.js';
import { parseClaudeRuntimeSession } from './external-cli-sessions/process-classification.js';
import { parseProcStatStartTicks, processStartMs } from './process-start-time.service.js';
import type { VerifiedTmuxActionTarget } from './tmux-fresh-verifier.service.js';

type Target = Pick<VerifiedTmuxActionTarget, 'kind' | 'providerSessionId' | 'tmux' | 'process'> & {
  binding?: VerifiedTmuxActionTarget['binding'];
};

export function matchClaudeStatus(target: Target, raw: unknown, ticks: number | null, startedAtMs: number | null) {
  const { pid } = target.process;
  const receipt = parseClaudeRuntimeSession(raw, pid);
  if (target.kind !== 'claude' || !hasVerifiedTranscriptBinding(target) ||
      !receipt || receipt.kind !== 'interactive' || receipt.parkedJobId ||
      receipt.sessionId !== target.providerSessionId || ticks === null || receipt.procStart !== String(ticks) ||
      startedAtMs !== target.process.startedAtMs ||
      !receipt.tmux?.endsWith(':' + target.tmux.windowId + '.' + target.tmux.paneId)) return null;
  const { status, waitingFor, statusUpdatedAt } = raw as Record<string, unknown>;
  if (status !== 'idle' && status !== 'busy' && status !== 'waiting') return null;
  if (typeof statusUpdatedAt !== 'number' || !Number.isSafeInteger(statusUpdatedAt) || statusUpdatedAt <= 0) return null;
  const identity: ClaudeHookTarget = {
    pid, ticks: receipt.procStart, session: receipt.sessionId, pane: target.tmux.paneId,
    socket: target.tmux.socketPath, stamp: statusUpdatedAt,
  };
  return { status, waitingFor: typeof waitingFor === 'string' ? waitingFor : null, identity } as const;
}

export type ClaudeRuntimeStatus = NonNullable<ReturnType<typeof matchClaudeStatus>>;

/** Read the same PID receipt as claude agents --json, without spawning a CLI per pane. */
export async function readClaudeStatus(target: Target): Promise<ClaudeRuntimeStatus | null> {
  if (target.kind !== 'claude' || !hasVerifiedTranscriptBinding(target)) return null;
  const { pid } = target.process;
  try {
    const [raw, stat, start] = await Promise.all([
      readFile(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions', pid + '.json'), 'utf8'),
      readFile('/proc/' + pid + '/stat', 'utf8'),
      processStartMs(pid),
    ]);
    return matchClaudeStatus(target, JSON.parse(raw), parseProcStatStartTicks(stat), start);
  } catch {
    return null;
  }
}
