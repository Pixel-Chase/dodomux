import type { TranscriptTurn } from '../types/dodo';

export type TranscriptDisplayEntry =
  | { type: 'turn'; turn: TranscriptTurn }
  | { type: 'tool-group'; id: string; turns: TranscriptTurn[] };

function isCollapsibleCompletedTool(turn: TranscriptTurn): boolean {
  return (
    turn.kind === 'tool'
    && Boolean(turn.toolResult)
    && !turn.toolResult?.isError
    && !turn.imageCount
    && !turn.askQuestions
    && (!turn.toolImages || turn.toolImages.length === 0)
  );
}

/**
 * Collapses consecutive runs of 2+ succeeded, image-free tool turns into a single
 * expandable summary group while keeping running, failed, or image-bearing tool
 * cards, and questions the user answered, directly visible.
 */
export function groupTranscriptTurns(turns: readonly TranscriptTurn[]): TranscriptDisplayEntry[] {
  const entries: TranscriptDisplayEntry[] = [];
  let buffer: TranscriptTurn[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    if (buffer.length === 1) {
      entries.push({ type: 'turn', turn: buffer[0] });
    } else {
      entries.push({
        type: 'tool-group',
        id: `tool-group:${buffer[0].id}:${buffer.length}`,
        turns: buffer,
      });
    }
    buffer = [];
  };

  for (const turn of turns) {
    if (isCollapsibleCompletedTool(turn)) {
      buffer.push(turn);
    } else {
      flush();
      entries.push({ type: 'turn', turn });
    }
  }
  flush();
  return entries;
}
