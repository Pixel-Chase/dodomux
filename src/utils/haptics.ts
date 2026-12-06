/** Subtle, opt-in tactile feedback on devices exposing the Vibration API. */
export function triggerHaptic(durationMs = 12): void {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') {
    return;
  }
  try {
    navigator.vibrate(durationMs);
  } catch {
    // Ignore restricted/unsupported vibration contexts.
  }
}
