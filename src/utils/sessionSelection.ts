import type { DodoSession } from '../types/dodo';

import { isGenerationLineageSafe, type ProcessGenerationToken, type TmuxCoordinateToken } from './reconnectBackoff';

/**
 * The exact pane and agent process the user chose. It is taken once, when the
 * session is opened, and never follows later list refreshes: if the agent in
 * that pane is replaced, input stays blocked until the user chooses again.
 */
export type SelectedTarget = {
  id: string;
  tmux: TmuxCoordinateToken;
  generation: ProcessGenerationToken;
};

export function snapshotTarget(session: DodoSession): SelectedTarget {
  const { socketPath, sessionId, windowId, paneId } = session.tmux;
  return {
    id: session.id,
    tmux: { socketPath, sessionId, windowId, paneId },
    generation: { pid: session.generation.pid, startedAtMs: session.generation.startedAtMs },
  };
}

/** Keeps the snapshot of the open session; takes one when another session is opened. */
export function keepSelectedTarget(selected: SelectedTarget | null, active: DodoSession | null): SelectedTarget | null {
  if (!active || selected?.id === active.id) return selected;
  return snapshotTarget(active);
}

/**
 * `current`: the listed session is still the chosen pane and process.
 * `replaced`: same session id, but the pane moved or runs another agent process.
 * `none`: nothing is chosen for the listed session (yet).
 */
export function selectionState(selected: SelectedTarget | null, active: DodoSession | null): 'none' | 'current' | 'replaced' {
  if (!selected || !active || selected.id !== active.id) return 'none';
  return isGenerationLineageSafe({
    expectedTmux: selected.tmux,
    actualTmux: active.tmux,
    expectedGeneration: selected.generation,
    actualGeneration: active.generation,
    activeForegroundProcess: active.activeForegroundProcess,
    lineageVerified: active.lineageVerified,
  })
    ? 'current'
    : 'replaced';
}
