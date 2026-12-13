import type { DiagnosticEvent } from '../../shared/diagnostics';

type Reading = Partial<DiagnosticEvent> & { at: number };
type Signal = 'overrun' | 'rebound' | 'oscillation' | 'resets';

/** Candidate signals, not proof that iOS is displaying a keyboard. */
export function viewportSignals() {
  let previous: Reading | undefined;
  let changes: number[] = [];
  const last = new Map<Signal, number>();
  return (sample: Reading) => {
    const signals: Signal[] = [];
    const flag = (signal: Signal) => {
      if (sample.at - (last.get(signal) ?? -Infinity) < 2000) return;
      last.set(signal, sample.at);
      signals.push(signal);
    };
    if (sample.composer && sample.zoom === 100) {
      if ((sample.gap ?? 0) < -8 || (sample.inputTop ?? 0) < (sample.offset ?? 0) - 8) flag('overrun');
      if (previous?.composer && previous.width === sample.width) {
        const delta = (sample.frame ?? 0) - (previous.frame ?? 0);
        if (delta > 120 && (previous.keyboard || previous.fallback)) flag('rebound');
        if (Math.abs(delta) > 80) {
          changes = changes.filter(t => sample.at - t < 1500);
          changes.push(sample.at);
          if (changes.length >= 4) flag('oscillation');
        }
        if ((sample.resets ?? 0) - (previous.resets ?? 0) >= 3 && sample.at - previous.at < 1000) flag('resets');
      }
    } else changes = [];
    previous = sample;
    return signals;
  };
}
