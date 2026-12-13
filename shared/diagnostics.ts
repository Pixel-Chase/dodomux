/** Wire format shared with the on-device retry queue. No arbitrary strings, DOM data or URLs. */
export const BATCH_SIZE = 32;
export const RETENTION_MS = 7 * 86400_000;
export const FRAME_LIMITS = [17, 25, 34, 50, 100, 200, 500] as const;
const pages = ['list', 'codex', 'session', 'terminal', 'codex-task', 'new', 'status', 'settings'] as const;
const kinds = [
  'expand', 'collapse', 'attachment', 'skills', 'models', 'submit', 'picker', 'pointercancel',
  'route', 'touch', 'focusin', 'focusout', 'compositionstart', 'compositionend',
  'hidden', 'visible', 'pageshow', 'pagehide', 'viewport', 'settled', 'mark',
  'frames', 'stall', 'read', 'write', 'slow', 'overrun', 'rebound', 'oscillation', 'resets',
] as const;
const metrics = [
  'width', 'screen', 'inner', 'visual', 'offset', 'scroll', 'zoom', 'reference',
  'stable', 'touchPhase', 'measured', 'editing', 'composer', 'disabled', 'keyboard', 'fallback', 'resets', 'blocked',
  'frameTop', 'frame', 'bar', 'inputTop', 'input', 'gap', 'ms', 'status',
] as const;
export type DiagnosticEvent = {
  seq: number;
  at: number;
  kind: typeof kinds[number];
  page: typeof pages[number];
  bins?: number[];
} & Partial<Record<typeof metrics[number], number>>;

export type DiagnosticBatch = {
  device: string;
  run: string;
  version: string;
  ios: string;
  standalone: boolean;
  events: DiagnosticEvent[];
};

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const isDiagnosticId = (id: string) => uuid.test(id);
const version = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const eventKeys = new Set<string>(['seq', 'at', 'kind', 'page', 'bins', ...metrics]);
const batchKeys = new Set(['device', 'run', 'version', 'ios', 'standalone', 'events']);

function validEvent(e: DiagnosticEvent): boolean {
  if (!e || typeof e !== 'object' || !Object.keys(e).every(k => eventKeys.has(k))) return false;
  if (!positive(e.seq) || !positive(e.at) || !kinds.includes(e.kind) || !pages.includes(e.page)) return false;
  if (e.kind === 'frames') {
    if (!Array.isArray(e.bins) || e.bins.length !== FRAME_LIMITS.length + 1
      || !e.bins.every(n => Number.isInteger(n) && n >= 0 && n <= 100_000)) return false;
  } else if (e.bins !== undefined) return false;
  return metrics.every(k => e[k] === undefined || (Number.isInteger(e[k]) && Math.abs(e[k]!) <= 10_000_000));
}

export function validBatch(data: unknown): data is DiagnosticBatch {
  if (!data || typeof data !== 'object' || !Object.keys(data).every(k => batchKeys.has(k))) return false;
  const b = data as DiagnosticBatch;
  return typeof b.device === 'string' && isDiagnosticId(b.device)
    && typeof b.run === 'string' && isDiagnosticId(b.run)
    && typeof b.version === 'string' && version.test(b.version)
    && typeof b.ios === 'string' && /^(?:other|\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)$/.test(b.ios)
    && typeof b.standalone === 'boolean'
    && Array.isArray(b.events) && b.events.length > 0 && b.events.length <= BATCH_SIZE
    && b.events.every(validEvent);
}
