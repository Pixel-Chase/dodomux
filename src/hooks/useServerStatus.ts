import { useCallback, useEffect, useRef, useState } from 'react';

import type { ProviderQuota, ServerStatusResponse } from '../../shared/server-status';
import { apiFetch } from '../utils/dodoApi';

export type ServerStatusState = {
  status: ServerStatusResponse | null;
  /** The last request failed; `status` still holds the previous reading, if any. */
  error: string | null;
  loading: boolean;
  /** When `status` was received, epoch milliseconds. */
  receivedAt: number | null;
  refresh: () => Promise<void>;
  /** Puts a Claude quota returned by the capture toggle in place without waiting for the next poll. */
  replaceClaudeQuota: (quota: ProviderQuota) => void;
};

/**
 * Polls `GET /api/dodo/status` while the page is visible (a hidden tab or a
 * locked phone does not poll), and once more as soon as it becomes visible.
 */
export function useServerStatus(intervalMs: number): ServerStatusState {
  const [status, setStatus] = useState<ServerStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [receivedAt, setReceivedAt] = useState<number | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const next = await apiFetch<ServerStatusResponse>('/api/dodo/status');
      if (!mounted.current) return;
      setStatus(next);
      setReceivedAt(Date.now());
      setError(null);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), intervalMs);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => (document.visibilityState === 'visible' ? start() : stop());
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted.current = false;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, refresh]);

  const replaceClaudeQuota = useCallback((quota: ProviderQuota) => {
    setStatus((current) => (current ? { ...current, quotas: { ...current.quotas, claude: quota } } : current));
  }, []);

  return { status, error, loading, receivedAt, refresh, replaceClaudeQuota };
}
