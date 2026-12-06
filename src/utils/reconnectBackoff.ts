export type TmuxCoordinateToken = {
  socketPath: string;
  sessionId: string;
  windowId: string;
  paneId: string;
};

export type ProcessGenerationToken = {
  pid: number;
  startedAtMs: number;
};

export const INITIAL_BACKOFF_MS = 400;
export const MAX_BACKOFF_MS = 12_000;

/**
 * Computes sub-second initial exponential backoff for mobile network handoffs
 * (4G <-> 5G / Wi-Fi / elevator drops), capped at 12s.
 */
export function computeReconnectDelayMs(
  attempt: number,
  jitterRatio = 0,
): number {
  const normalizedAttempt = Math.max(0, Math.floor(attempt));
  const raw = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(2, normalizedAttempt));
  const clampedJitter = Math.max(-0.2, Math.min(0.2, jitterRatio));
  return Math.max(150, Math.round(raw * (1 + clampedJitter)));
}

/**
 * Pure client-side Generation-Token check mirroring the backend's authoritative
 * `assertFreshExternalTmuxTarget` gate. Returns false whenever the pane identity
 * changed or the foreground AI agent exited to an interactive shell (`zsh`/`bash`).
 */
export function isGenerationLineageSafe(params: {
  expectedTmux: TmuxCoordinateToken;
  actualTmux: TmuxCoordinateToken;
  expectedGeneration: ProcessGenerationToken;
  actualGeneration: ProcessGenerationToken;
  activeForegroundProcess: string;
  lineageVerified: boolean;
}): boolean {
  if (!params.lineageVerified) return false;
  const fg = params.activeForegroundProcess.trim().toLowerCase();
  if (!fg || fg === 'zsh' || fg === 'bash' || fg === 'sh' || fg === 'fish') {
    return false;
  }
  const samePane =
    params.expectedTmux.socketPath === params.actualTmux.socketPath &&
    params.expectedTmux.sessionId === params.actualTmux.sessionId &&
    params.expectedTmux.windowId === params.actualTmux.windowId &&
    params.expectedTmux.paneId === params.actualTmux.paneId;
  if (!samePane) return false;

  return (
    params.expectedGeneration.pid > 1 &&
    params.expectedGeneration.pid === params.actualGeneration.pid &&
    params.expectedGeneration.startedAtMs > 0 &&
    params.expectedGeneration.startedAtMs === params.actualGeneration.startedAtMs
  );
}
