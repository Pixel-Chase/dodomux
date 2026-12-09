import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  CompletionNotificationDevice,
  CompletionNotificationMutationSuccess,
  CompletionNotificationStatus,
  CompletionNotificationStatusItem,
  CompletionNotificationTarget,
} from '../../shared/completion-notifications';
import type { DodoSession } from '../types/dodo';
import { apiFetch } from '../utils/dodoApi';
import { nextWatchStatusRetryDelay, watchStatusIncomplete } from '../utils/watchStatusRetry';

export type SessionWatchEntry = {
  eligible: boolean;
  watched: boolean;
  alias: string | null;
  revision: number | null;
  busy: boolean;
};

export function externalGenerationLookupKey(session: DodoSession): string {
  return JSON.stringify([
    session.provider,
    session.tmux.socketPath,
    session.tmux.sessionId,
    session.tmux.windowId,
    session.tmux.paneId,
    session.generation.pid,
    session.generation.startedAtMs,
  ]);
}

export function buildUniqueWatchDescriptors(sessions: readonly DodoSession[]) {
  const orderedKeys: string[] = [];
  const descriptors: Array<{
    kind: 'external_generation';
    session: {
      kind: DodoSession['provider'];
      tmux: {
        socketPath: string;
        sessionId: string;
        windowId: string;
        paneId: string;
      };
      agentPid: number;
      startedAtMs: number;
    };
  }> = [];
  const seen = new Set<string>();

  for (const session of sessions) {
    const key = externalGenerationLookupKey(session);
    if (seen.has(key)) continue;
    seen.add(key);
    orderedKeys.push(key);
    descriptors.push({
      kind: 'external_generation',
      session: {
        kind: session.provider,
        tmux: {
          socketPath: session.tmux.socketPath,
          sessionId: session.tmux.sessionId,
          windowId: session.tmux.windowId,
          paneId: session.tmux.paneId,
        },
        agentPid: session.generation.pid,
        startedAtMs: session.generation.startedAtMs,
      },
    });
  }

  return { orderedKeys, descriptors };
}

export function mapWatchTargetsToSessions(
  sessions: readonly DodoSession[],
  orderedKeys: readonly string[],
  targets: readonly CompletionNotificationStatusItem[],
): Record<string, SessionWatchEntry> {
  const byKey = new Map<string, CompletionNotificationStatusItem>();
  orderedKeys.forEach((key, idx) => {
    const item = targets[idx];
    if (item) byKey.set(key, item);
  });

  const nextMap: Record<string, SessionWatchEntry> = {};
  for (const session of sessions) {
    const item = byKey.get(externalGenerationLookupKey(session));
    if (item && item.reason === 'eligible' && item.target) {
      nextMap[session.id] = {
        eligible: true,
        watched: item.target.watched,
        alias: item.target.alias,
        revision: item.target.revision,
        busy: false,
      };
    } else {
      nextMap[session.id] = {
        eligible: false,
        watched: false,
        alias: item?.alias ?? null,
        revision: null,
        busy: false,
      };
    }
  }
  return nextMap;
}

function makeMutationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `watch-${crypto.randomUUID()}`;
  }
  return `watch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function currentDeviceEndpoint(): Promise<string | undefined> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return undefined;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    return subscription?.endpoint;
  } catch {
    return undefined;
  }
}

export function useSessionNotificationWatch(options: {
  enabled: boolean;
  sessions: readonly DodoSession[];
}) {
  const { enabled, sessions } = options;
  const [bySessionId, setBySessionId] = useState<Record<string, SessionWatchEntry>>({});
  const [globalPaused, setGlobalPaused] = useState(false);
  const [device, setDevice] = useState<CompletionNotificationDevice | null>(null);
  const bySessionIdRef = useRef(bySessionId);
  bySessionIdRef.current = bySessionId;
  const requestSeqRef = useRef(0);
  const retryRef = useRef<{ attempt: number; timer: number | null }>({ attempt: 0, timer: null });
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  const descriptorSignature = useMemo(
    () => sessions.map((s) => `${s.id}:${externalGenerationLookupKey(s)}`).join('|'),
    [sessions],
  );
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const retry = retryRef.current;
    if (retry.timer !== null) {
      window.clearTimeout(retry.timer);
      retry.timer = null;
    }
    const seq = ++requestSeqRef.current;
    const currentSessions = sessionsRef.current;
    const { orderedKeys, descriptors } = buildUniqueWatchDescriptors(currentSessions);
    let next: Record<string, SessionWatchEntry> | null = null;

    try {
      const deviceEndpoint = await currentDeviceEndpoint();
      const res = await apiFetch<CompletionNotificationStatus>('/api/settings/completion-notifications/status', {
        method: 'POST',
        body: JSON.stringify({
          descriptors,
          ...(deviceEndpoint ? { deviceEndpoint } : {}),
        }),
      });
      if (seq !== requestSeqRef.current) return;
      setGlobalPaused(Boolean(res.globalPaused));
      setDevice(res.device ?? null);
      next = mapWatchTargetsToSessions(currentSessions, orderedKeys, res.targets);
      setBySessionId(next);
    } catch {
      // Keep last known watch map on transient errors.
    }
    // A newer request owns the retries.
    if (seq !== requestSeqRef.current) return;
    if (!watchStatusIncomplete(currentSessions, next)) {
      retry.attempt = 0;
      return;
    }
    // Without this a too-early answer stands until the session list changes:
    // a pane started a moment ago would show no bell for its whole life.
    const delay = nextWatchStatusRetryDelay(retry.attempt);
    if (delay === null) return;
    retry.attempt += 1;
    retry.timer = window.setTimeout(() => {
      retry.timer = null;
      void refreshRef.current();
    }, delay);
  }, [enabled]);
  refreshRef.current = refresh;

  useEffect(() => {
    const retry = retryRef.current;
    retry.attempt = 0;
    if (!enabled) {
      requestSeqRef.current += 1;
      if (retry.timer !== null) window.clearTimeout(retry.timer);
      retry.timer = null;
      setBySessionId({});
      setDevice(null);
      return;
    }
    void refresh();
  }, [enabled, descriptorSignature, refresh]);

  useEffect(() => () => {
    const retry = retryRef.current;
    if (retry.timer !== null) window.clearTimeout(retry.timer);
    retry.timer = null;
  }, []);

  const toggleWatch = useCallback(async (sessionId: string): Promise<boolean> => {
    const entry = bySessionIdRef.current[sessionId];
    if (!entry || !entry.eligible || !entry.alias || entry.revision === null || entry.busy) {
      return false;
    }

    const desired = !entry.watched;
    setBySessionId((prev) => ({
      ...prev,
      [sessionId]: { ...entry, busy: true },
    }));

    const attemptMutation = async (alias: string, expectedRevision: number) => {
      const deviceEndpoint = await currentDeviceEndpoint();
      return apiFetch<CompletionNotificationMutationSuccess>('/api/settings/completion-notifications', {
        method: 'PUT',
        body: JSON.stringify({
          alias,
          expectedRevision,
          mutationId: makeMutationId(),
          watched: desired,
          ...(deviceEndpoint ? { deviceEndpoint } : {}),
        }),
      });
    };

    try {
      let result: CompletionNotificationMutationSuccess;
      try {
        result = await attemptMutation(entry.alias, entry.revision);
      } catch (err) {
        const conflict = err as Error & {
          status?: number;
          payload?: { error?: string; target?: CompletionNotificationTarget | null };
        };
        if (
          conflict?.status === 409
          && conflict.payload?.error === 'revision_conflict'
          && conflict.payload.target
        ) {
          result = await attemptMutation(conflict.payload.target.alias, conflict.payload.target.revision);
        } else {
          throw err;
        }
      }

      setGlobalPaused(Boolean(result.globalPaused));
      setDevice(result.device ?? null);
      setBySessionId((prev) => ({
        ...prev,
        [sessionId]: {
          eligible: true,
          watched: result.target.watched,
          alias: result.target.alias,
          revision: result.target.revision,
          busy: false,
        },
      }));
      return true;
    } catch {
      setBySessionId((prev) => {
        const current = prev[sessionId];
        return current ? { ...prev, [sessionId]: { ...current, busy: false } } : prev;
      });
      void refresh();
      return false;
    }
  }, [refresh]);

  return {
    watchBySessionId: bySessionId,
    globalPaused,
    device,
    refreshWatchStatus: refresh,
    toggleWatch,
  };
}
