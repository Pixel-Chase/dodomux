import { useCallback, useEffect, useRef, useState } from 'react';

import { apiFetch } from '../utils/dodoApi';

// Each mounted screen owns its selection and aborts its reads when the user leaves.
export function useCodexResource<T>(url: string | null, interval: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<number | null>(null);
  const mounted = useRef(false);
  const current = useRef<AbortController | null>(null);
  const refresh = useCallback(async (reportFailure = false) => {
    if (!mounted.current || !url) return;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    try {
      const next = await apiFetch<T>(url, { signal: controller.signal });
      if (!controller.signal.aborted) {
        setData(next);
        setError(null);
        return next;
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError((err as { status?: number }).status ?? 503);
        if (reportFailure) throw err;
      }
    } finally {
      if (current.current === controller) current.current = null;
    }
  }, [url]);
  useEffect(() => {
    if (!url) return;
    mounted.current = true;
    void refresh();
    const poll = () => {
      if (!document.hidden && !current.current) void refresh();
    };
    const timer = window.setInterval(poll, interval);
    document.addEventListener('visibilitychange', poll);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
      current.current?.abort();
    };
  }, [url, refresh, interval]);
  return { data, error, refresh };
}
