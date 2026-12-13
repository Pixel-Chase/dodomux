import { BATCH_SIZE, RETENTION_MS, validBatch, type DiagnosticBatch, type DiagnosticEvent } from '../../shared/diagnostics';

const STORAGE = 'dodomux.pendingDiagnostics.v1';
const MAX_BATCHES = 10;

export function forgetPending() {
  try { sessionStorage.removeItem(STORAGE); } catch { /* Storage unavailable. */ }
}

function restore(device: string) {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(STORAGE) ?? '[]');
    if (Array.isArray(saved)) {
      return saved.slice(-MAX_BATCHES).filter(validBatch)
        .filter(b => b.device === device && b.events[0].at > Date.now() - RETENTION_MS);
    }
  } catch { /* Keep capturing in memory. */ }
  return [];
}

/** At most one upload per page. Keep the same sequence numbers until acknowledged. */
export function diagnosticQueue(meta: Omit<DiagnosticBatch, 'events'>, report: (success: boolean) => void) {
  let pending = restore(meta.device);
  let active: AbortController | undefined;
  let stopped = false;
  let retryAt = 0;
  let delay = 5000;
  let seq = 0;
  const persist = () => {
    try {
      if (pending.length) sessionStorage.setItem(STORAGE, JSON.stringify(pending));
      else forgetPending();
    } catch { /* Private mode or storage quota. */ }
  };

  async function flush(urgent = false) {
    if (stopped || !pending.length) return;
    if (urgent || Date.now() < retryAt) persist();
    if (active || (!urgent && Date.now() < retryAt)) return;
    const first = pending[0];
    const body = JSON.stringify(first);
    const size = first.events.length;
    const controller = new AbortController();
    active = controller;
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    let ok = false;
    try {
      const result = await fetch('/api/dodo/diagnostics', {
        method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
        // WebKit also masks Origin on same-origin POSTs with no-referrer.
        // Send only the origin, never the conversation path or query string.
        referrerPolicy: 'origin', keepalive: true, signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body,
      });
      if (stopped) return;
      ok = result.status === 204;
      if (ok || result.status === 400 || result.status === 413) {
        // Events added during the request were not part of this upload.
        if (pending[0] === first) {
          first.events.splice(0, size);
          if (!first.events.length) pending.shift();
        }
      }
    } catch { /* Retry network failures on reconnect or the next interval. */ }
    finally {
      window.clearTimeout(timeout);
      active = undefined;
      if (!stopped) {
        retryAt = ok ? 0 : Date.now() + delay;
        delay = ok ? 5000 : Math.min(60_000, delay * 2);
        persist();
        report(ok);
        if (ok && pending.length) void flush();
      }
    }
  }

  // Retry a previous page's batches immediately, before new events fill the queue.
  if (pending.length) void flush();

  return {
    add(event: Omit<DiagnosticEvent, 'seq'>) {
      if (stopped) return;
      let last = pending.at(-1);
      if (!last || last.run !== meta.run || last.events.length >= BATCH_SIZE) {
        last = { ...meta, events: [] };
        pending.push(last);
        if (pending.length > MAX_BATCHES) pending.shift();
      }
      last.events.push({ ...event, seq: ++seq });
      if (last.events.length === BATCH_SIZE) void flush();
    },
    flush,
    stop(discard = true) {
      stopped = true;
      active?.abort();
      if (discard) forgetPending();
      pending = [];
    },
  };
}
