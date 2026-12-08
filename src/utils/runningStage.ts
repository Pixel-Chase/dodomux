export type RunningStageTurn = {
  role: 'user' | 'assistant' | 'tool';
  kind: 'text' | 'thinking' | 'tool' | 'error' | 'notice';
  toolName?: string;
  toolResult?: unknown;
};

export type RunningStage =
  | { kind: 'running' }
  | { kind: 'thinking' }
  | { kind: 'tool'; toolName: string }
  | { kind: 'responding' };

const MAX_STAGE_TOOL_NAME = 36;

function compactToolName(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'Tool';
  return trimmed.length > MAX_STAGE_TOOL_NAME ? `${trimmed.slice(0, MAX_STAGE_TOOL_NAME - 1)}…` : trimmed;
}

/**
 * Infers what the currently active turn is doing from the tail of the
 * conversation after the most recent user message. Never inspects turns
 * preceding the latest user prompt, so completed history from an earlier turn
 * cannot mislabel a brand-new run.
 */
export function deriveRunningStage(turns: readonly RunningStageTurn[] | undefined): RunningStage {
  if (!turns || turns.length === 0) return { kind: 'running' };

  let lastUserIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  const activeSlice = turns.slice(lastUserIdx + 1);
  if (activeSlice.length === 0) return { kind: 'running' };

  for (let i = activeSlice.length - 1; i >= 0; i -= 1) {
    const turn = activeSlice[i]!;
    if (turn.kind === 'tool' && !turn.toolResult) {
      return { kind: 'tool', toolName: compactToolName(turn.toolName) };
    }
  }

  const latest = activeSlice[activeSlice.length - 1]!;
  if (latest.kind === 'thinking') {
    return { kind: 'thinking' };
  }
  if (latest.kind === 'text' && latest.role === 'assistant') {
    return { kind: 'responding' };
  }
  if (latest.kind === 'tool') {
    return { kind: 'thinking' };
  }
  return { kind: 'running' };
}
