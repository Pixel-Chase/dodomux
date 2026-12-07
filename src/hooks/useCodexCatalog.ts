import { useCallback, useEffect, useRef, useState } from 'react';

import type { CodexCatalogPage } from '../../shared/codex-tasks';
import { apiFetch } from '../utils/dodoApi';

export function useCodexCatalog(enabled: boolean) {
  const [page, setPage] = useState<CodexCatalogPage | null>(null);
  const [failure, setFailure] = useState<{ cursor: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (cursor: string | null) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailure(null);
    try {
      const url = '/api/dodo/codex-tasks/catalog' + (cursor ? '?' + new URLSearchParams({ cursor }) : '');
      const next = await apiFetch<CodexCatalogPage>(url, { signal: controller.signal });
      if (!controller.signal.aborted) {
        setPage(previous => cursor && previous
          ? { ...next, tasks: [...previous.tasks, ...next.tasks], projects: previous.projects }
          : next);
      }
    } catch {
      if (!controller.signal.aborted) setFailure({ cursor });
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (enabled) void load(null);
    return () => request.current?.abort();
  }, [enabled, load]);
  return { page, failure, loading, load };
}
