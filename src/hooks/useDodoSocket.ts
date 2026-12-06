import { useEffect, useRef, useState } from 'react';

import { computeReconnectDelayMs } from '../utils/reconnectBackoff';

export type SocketConnectionState = 'connected' | 'reconnecting' | 'offline';

export function useDodoSocket(options: {
  enabled: boolean;
  onSessionSyncRequested: () => void;
}) {
  const { enabled, onSessionSyncRequested } = options;
  const [connectionState, setConnectionState] = useState<SocketConnectionState>('reconnecting');
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const syncCallbackRef = useRef(onSessionSyncRequested);
  syncCallbackRef.current = onSessionSyncRequested;
  const reconnectNowRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!enabled) {
      setConnectionState('offline');
      return;
    }

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const clearTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = (immediate = false) => {
      if (disposed) return;
      clearTimer();
      const delay = immediate ? 0 : computeReconnectDelayMs(attempt);
      if (!immediate) {
        attempt += 1;
      } else {
        attempt = 0;
      }
      setConnectionState(navigator.onLine === false ? 'offline' : 'reconnecting');
      reconnectTimer = window.setTimeout(() => {
        connect();
      }, delay);
    };

    const connect = () => {
      if (disposed) return;
      clearTimer();
      try {
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          return;
        }
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

        ws.onopen = () => {
          if (disposed) return;
          const wasReconnect = attempt > 0;
          attempt = 0;
          setConnectionState('connected');
          if (wasReconnect) {
            // Pull missed transcript delta immediately after waking from lock screen
            syncCallbackRef.current();
          }
        };

        ws.onmessage = (event) => {
          try {
            const payload = JSON.parse(String(event.data));
            if (payload?.kind === 'server_hello' && typeof payload.serverVersion === 'string') {
              setServerVersion(payload.serverVersion);
            } else if (payload?.kind === 'dodo_event') {
              syncCallbackRef.current();
            }
          } catch {
            // Ignore non-JSON frames
          }
        };

        ws.onclose = () => {
          if (disposed) return;
          scheduleReconnect(false);
        };

        ws.onerror = () => {
          try {
            ws?.close();
          } catch {
            // Ignore close errors
          }
        };
      } catch {
        scheduleReconnect(false);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          scheduleReconnect(true);
        } else {
          syncCallbackRef.current();
        }
      }
    };

    const handleOnline = () => {
      scheduleReconnect(true);
    };

    const handleOffline = () => {
      setConnectionState('offline');
    };

    reconnectNowRef.current = () => {
      if (disposed) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        scheduleReconnect(true);
      } else {
        syncCallbackRef.current();
      }
    };

    connect();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      disposed = true;
      reconnectNowRef.current = () => undefined;
      clearTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      try {
        ws?.close();
      } catch {
        // Ignore teardown error
      }
    };
  }, [enabled]);

  return {
    connectionState,
    serverVersion,
    reconnectNow: () => reconnectNowRef.current(),
  };
}
