import { useEffect, useRef, useState } from 'react';

import type { ProcessGeneration, TmuxCoordinate } from '../types/dodo';
import { computeReconnectDelayMs } from '../utils/reconnectBackoff';

export type PaneMirrorState = 'connecting' | 'live' | 'invalidated' | 'offline';

/**
 * Live, read-only mirror of one verified tmux pane over the authenticated /ws
 * gateway (`pane.subscribe`). The server re-captures the pane about once a
 * second and only pushes when it changed; identity or process changes end the
 * subscription (`invalidated`) so a stale pane is never shown as live.
 */
export function usePaneMirror(options: {
  enabled: boolean;
  tmux: TmuxCoordinate | null;
  generation: ProcessGeneration | null;
}): { output: string | null; state: PaneMirrorState; reason: string | null } {
  const { enabled, tmux, generation } = options;
  const [output, setOutput] = useState<string | null>(null);
  const [state, setState] = useState<PaneMirrorState>('connecting');
  const [reason, setReason] = useState<string | null>(null);
  const key = tmux && generation
    ? `${tmux.socketPath}\u0000${tmux.sessionId}\u0000${tmux.windowId}\u0000${tmux.paneId}\u0000${generation.pid}\u0000${generation.startedAtMs}`
    : null;
  const latest = useRef({ tmux, generation });
  latest.current = { tmux, generation };

  useEffect(() => {
    setOutput(null);
    setReason(null);
    if (!enabled || !key) {
      setState('offline');
      return;
    }
    let disposed = false;
    let ws: WebSocket | null = null;
    let timer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      setState('connecting');
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
      ws.onopen = () => {
        attempt = 0;
        const { tmux: pane, generation: process } = latest.current;
        if (!pane || !process) return;
        ws?.send(JSON.stringify({
          type: 'pane.subscribe',
          protocolVersion: 1,
          lane: 'external',
          tmux: { socketPath: pane.socketPath, sessionId: pane.sessionId, windowId: pane.windowId, paneId: pane.paneId },
          process: { pid: process.pid, startedAtMs: process.startedAtMs },
        }));
      };
      ws.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as { kind?: string; output?: string; reason?: string; error?: string };
          if (frame.kind === 'pane.attached' || frame.kind === 'pane.output') {
            if (typeof frame.output === 'string') setOutput(frame.output);
            setState('live');
          } else if (frame.kind === 'pane.invalidated') {
            setReason(frame.reason ?? 'invalidated');
            setState('invalidated');
          } else if (frame.kind === 'protocol_error') {
            setReason(frame.error ?? 'protocol_error');
          }
        } catch {
          // Ignore non-JSON frames.
        }
      };
      ws.onclose = () => {
        if (disposed) return;
        setState((current) => (current === 'invalidated' ? current : 'offline'));
        timer = window.setTimeout(connect, computeReconnectDelayMs(attempt));
        attempt += 1;
      };
    };

    connect();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      ws?.close();
    };
  }, [enabled, key]);

  return { output, state, reason };
}
