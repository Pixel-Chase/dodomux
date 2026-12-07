import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

import type { DodoSession } from '../types/dodo';
import { attachMobileTerminalInput, prefersMobileTerminalInput } from '../utils/mobileTerminalInput';
import { computeReconnectDelayMs } from '../utils/reconnectBackoff';
import { computeTerminalGrid, fitPreserveWindowFontSize } from '../utils/terminalSizing';

/**
 * Embedded interactive xterm surface backed by the `/shell` gateway.
 *
 * - Single-pane sessions dynamically resize to match the mobile viewport while
 *   this surface is mounted and visible; unmounting or hiding the page sends
 *   `detach` immediately so the desktop window restores its original size.
 * - Split-window sessions preserve the window's dimensions (`preserve-window`)
 *   and allow smooth panning/zooming without squeezing sibling panes.
 */

const SHELL_PROTOCOL_VERSION = 2;
const MONO_FONT_FAMILY = '"JetBrains Mono", ui-monospace, SFMono-Regular, monospace';

const NEO_MINT_THEME = {
  background: '#070d17',
  foreground: '#e6fffb',
  cursor: '#57f1db',
  cursorAccent: '#070d17',
  selectionBackground: 'rgba(45, 212, 191, 0.28)',
  black: '#0b1220',
  red: '#fb7185',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#54d8e8',
  white: '#b9d7e3',
  brightBlack: '#52738a',
  brightRed: '#fda4af',
  brightGreen: '#6ee7b7',
  brightYellow: '#fde68a',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#57f1db',
  brightWhite: '#e6fffb',
} as const;

export type InteractiveSizingMode = 'fit-client' | 'preserve-window';

export type InteractiveSurfaceStatus = {
  phase: 'connecting' | 'attached' | 'fallback' | 'target-changed';
  sizing: InteractiveSizingMode;
  cols: number;
  rows: number;
  reason?: string;
};

export type InteractiveTerminalBridge = {
  sendData: (data: string) => boolean;
  focus: () => void;
};

let measureContext: CanvasRenderingContext2D | null | undefined;

function estimateCellSize(fontSize: number): { width: number; height: number } {
  if (measureContext === undefined) {
    measureContext = typeof document !== 'undefined'
      ? document.createElement('canvas').getContext('2d')
      : null;
  }
  if (measureContext) {
    measureContext.font = `${fontSize}px ${MONO_FONT_FAMILY}`;
    const width = measureContext.measureText('WWWWWWWWWW').width / 10;
    if (width > 1) {
      return { width, height: Math.ceil(fontSize * 1.22) };
    }
  }
  return { width: fontSize * 0.6, height: Math.ceil(fontSize * 1.22) };
}

function readRenderedCellSize(term: Terminal, fontSize: number): { width: number; height: number } {
  const screenEl = term.element?.querySelector<HTMLElement>('.xterm-screen');
  if (screenEl && term.cols > 0 && term.rows > 0) {
    const rect = screenEl.getBoundingClientRect();
    if (rect.width > 10 && rect.height > 10) {
      return { width: rect.width / term.cols, height: rect.height / term.rows };
    }
  }
  return estimateCellSize(fontSize);
}

export const InteractiveTerminalSurface: React.FC<{
  session: DodoSession;
  fontSize: number;
  userAdjustedFont: boolean;
  stickyCtrl?: boolean;
  onStickyCtrlLetter?: (letter: string) => void;
  onScreenTextChange?: (text: string) => void;
  onAutoFontSize: (size: number) => void;
  onStatusChange: (status: InteractiveSurfaceStatus) => void;
  bridgeRef: React.MutableRefObject<InteractiveTerminalBridge | null>;
}> = ({
  session,
  fontSize,
  userAdjustedFont,
  stickyCtrl = false,
  onStickyCtrlLetter,
  onScreenTextChange,
  onAutoFontSize,
  onStatusChange,
  bridgeRef,
}) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sizingRef = useRef<InteractiveSizingMode>(
    (session.windowSize?.windowPanes ?? 1) > 1 ? 'preserve-window' : 'fit-client',
  );
  const lastSentGridRef = useRef<{ cols: number; rows: number } | null>(null);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const userAdjustedRef = useRef(userAdjustedFont);
  userAdjustedRef.current = userAdjustedFont;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const onAutoFontSizeRef = useRef(onAutoFontSize);
  onAutoFontSizeRef.current = onAutoFontSize;
  const stickyCtrlRef = useRef(stickyCtrl);
  stickyCtrlRef.current = stickyCtrl;
  const onStickyCtrlLetterRef = useRef(onStickyCtrlLetter);
  onStickyCtrlLetterRef.current = onStickyCtrlLetter;
  const onScreenTextChangeRef = useRef(onScreenTextChange);
  onScreenTextChangeRef.current = onScreenTextChange;

  const [sizing, setSizing] = useState<InteractiveSizingMode>(sizingRef.current);
  const [visible, setVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );

  // Detach while the screen is locked or backgrounded so the desktop immediately
  // gets its full window size back; re-attach automatically when brought forward.
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const syncDimensionsRef = useRef<() => void>(() => undefined);

  const sessionKey = `${session.tmux.socketPath}\u0000${session.tmux.sessionId}\u0000${session.tmux.windowId}\u0000${session.tmux.paneId}\u0000${session.generation.pid}\u0000${session.generation.startedAtMs}`;

  useEffect(() => {
    const viewport = viewportRef.current;
    const host = hostRef.current;
    if (!viewport || !host || !visible) return undefined;

    let disposed = false;
    let reconnectTimer: number | null = null;
    let layoutRaf: number | null = null;
    let screenScanTimer: number | null = null;
    let attempt = 0;
    let lastSeq: number | null = null;
    let phase: InteractiveSurfaceStatus['phase'] = 'connecting';

    const initialSplit = (sessionRef.current.windowSize?.windowPanes ?? 1) > 1;
    sizingRef.current = initialSplit ? 'preserve-window' : 'fit-client';
    setSizing(sizingRef.current);

    const measureViewport = () => {
      const style = window.getComputedStyle(viewport);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      return {
        width: Math.max(0, viewport.clientWidth - padX),
        height: Math.max(0, viewport.clientHeight - padY),
      };
    };

    const computeDesiredGrid = (term: Terminal | null): { cols: number; rows: number } => {
      const currentSession = sessionRef.current;
      if (sizingRef.current === 'preserve-window') {
        return {
          cols: currentSession.windowSize?.cols ?? 120,
          rows: currentSession.windowSize?.rows ?? 40,
        };
      }
      const { width, height } = measureViewport();
      const cell = term
        ? readRenderedCellSize(term, fontSizeRef.current)
        : estimateCellSize(fontSizeRef.current);
      return computeTerminalGrid({
        widthPx: width,
        heightPx: height,
        cellWidthPx: cell.width,
        cellHeightPx: cell.height,
      });
    };

    const initialGrid = computeDesiredGrid(null);
    const term = new Terminal({
      cols: initialGrid.cols,
      rows: initialGrid.rows,
      fontSize: fontSizeRef.current,
      lineHeight: 1.18,
      fontFamily: MONO_FONT_FAMILY,
      cursorBlink: true,
      scrollback: 2500,
      allowProposedApi: false,
      theme: NEO_MINT_THEME,
    });
    term.open(host);
    termRef.current = term;
    lastSentGridRef.current = null;

    const emitStatus = (
      nextPhase: InteractiveSurfaceStatus['phase'],
      reason?: string,
    ) => {
      phase = nextPhase;
      onStatusChangeRef.current({
        phase: nextPhase,
        sizing: sizingRef.current,
        cols: term.cols,
        rows: term.rows,
        ...(reason ? { reason } : {}),
      });
    };

    const syncDimensions = () => {
      if (disposed || !termRef.current) return;
      const activeTerm = termRef.current;
      const desired = computeDesiredGrid(activeTerm);
      if (desired.cols !== activeTerm.cols || desired.rows !== activeTerm.rows) {
        activeTerm.resize(desired.cols, desired.rows);
      }
      const ws = wsRef.current;
      if (
        sizingRef.current === 'fit-client'
        && ws?.readyState === WebSocket.OPEN
        && phase === 'attached'
        && (lastSentGridRef.current?.cols !== desired.cols || lastSentGridRef.current?.rows !== desired.rows)
      ) {
        lastSentGridRef.current = desired;
        ws.send(JSON.stringify({ type: 'resize', cols: desired.cols, rows: desired.rows }));
      }
      if (phase === 'attached' || phase === 'connecting') {
        emitStatus(phase);
      }
    };
    syncDimensionsRef.current = syncDimensions;

    const scheduleSync = () => {
      if (layoutRaf !== null) window.cancelAnimationFrame(layoutRaf);
      layoutRaf = window.requestAnimationFrame(() => {
        layoutRaf = null;
        syncDimensions();
      });
    };

    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => scheduleSync())
      : null;
    resizeObserver?.observe(viewport);
    void document.fonts?.ready.then(() => scheduleSync()).catch(() => undefined);

    emitStatus('connecting');

    const sendFrame = (payload: Record<string, unknown>): boolean => {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
        return true;
      }
      return false;
    };

    bridgeRef.current = {
      sendData: (data: string) => sendFrame({ type: 'input', data }),
      focus: () => termRef.current?.focus(),
    };

    const readBufferTailText = (): string => {
      const activeTerm = termRef.current;
      if (!activeTerm) return '';
      const buf = activeTerm.buffer.active;
      const start = Math.max(0, buf.length - 160);
      const chunks: string[] = [];
      for (let i = start; i < buf.length; i += 1) {
        const line = buf.getLine(i);
        if (!line) continue;
        const nextLine = buf.getLine(i + 1);
        const trimRight = !nextLine?.isWrapped;
        const text = line.translateToString(trimRight);
        if (line.isWrapped && chunks.length > 0) {
          chunks[chunks.length - 1] += text;
        } else {
          chunks.push(text);
        }
      }
      return chunks.join('\n');
    };

    const scheduleScreenScan = () => {
      if (!onScreenTextChangeRef.current || screenScanTimer !== null) return;
      screenScanTimer = window.setTimeout(() => {
        screenScanTimer = null;
        if (disposed) return;
        onScreenTextChangeRef.current?.(readBufferTailText());
      }, 220);
    };

    const dataSubscription = term.onData((data) => {
      if (stickyCtrlRef.current && data.length === 1 && /^[a-zA-Z]$/.test(data)) {
        onStickyCtrlLetterRef.current?.(data);
        return;
      }
      sendFrame({ type: 'input', data });
    });

    // xterm drops much of what a phone keyboard types (IME text, `/`, …);
    // there the typing goes through `term.input`, and so through `onData` above.
    const detachMobileInput = term.textarea && prefersMobileTerminalInput()
      ? attachMobileTerminalInput(host, term.textarea, (data) => term.input(data), () => term.modes.applicationCursorKeysMode)
      : null;

    const connect = () => {
      if (disposed) return;
      let replayStarted = false;
      let terminalStopped = false;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/shell`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) {
          ws.close();
          return;
        }
        attempt = 0;
        const grid = computeDesiredGrid(term);
        if (grid.cols !== term.cols || grid.rows !== term.rows) {
          term.resize(grid.cols, grid.rows);
        }
        lastSentGridRef.current = grid;
        const current = sessionRef.current;
        ws.send(JSON.stringify({
          type: 'init',
          shellProtocolVersion: SHELL_PROTOCOL_VERSION,
          mode: 'typed-attach',
          targetClass: 'local-agent',
          tmux: {
            socketPath: current.tmux.socketPath,
            sessionId: current.tmux.sessionId,
            windowId: current.tmux.windowId,
            paneId: current.tmux.paneId,
          },
          process: {
            pid: current.generation.pid,
            startedAtMs: current.generation.startedAtMs,
          },
          ...(current.projectPath.startsWith('/') ? { projectPath: current.projectPath } : {}),
          sessionId: `pane-${current.tmux.paneId.replace(/\D/g, '')}`,
          cols: grid.cols,
          rows: grid.rows,
          ...(lastSeq !== null ? { lastSeq } : {}),
        }));
      };

      ws.onmessage = (event) => {
        if (disposed) return;
        try {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            data?: string;
            mode?: string;
            sizing?: InteractiveSizingMode;
            seq?: number;
            message?: string;
            code?: string;
          };

          if (frame.type === 'replay_start') {
            replayStarted = true;
            if (frame.mode === 'redraw') term.reset();
            if (frame.sizing === 'fit-client' || frame.sizing === 'preserve-window') {
              const changed = sizingRef.current !== frame.sizing;
              sizingRef.current = frame.sizing;
              setSizing(frame.sizing);
              if (frame.sizing === 'preserve-window' && !userAdjustedRef.current) {
                const { width } = measureViewport();
                const targetCols = sessionRef.current.windowSize?.cols ?? 120;
                onAutoFontSizeRef.current(fitPreserveWindowFontSize(width, targetCols));
              }
              if (changed) lastSentGridRef.current = null;
            }
            emitStatus('attached');
            scheduleSync();
            return;
          }

          if (frame.type === 'output' && typeof frame.data === 'string') {
            // An unsequenced error before `replay_start` means admission checks
            // declined interactive attach (for example an inactive split pane);
            // fall back cleanly to the verified pane mirror.
            if (!replayStarted && typeof frame.seq !== 'number' && frame.data.includes('Error:')) {
              terminalStopped = true;
              const cleaned = frame.data.replace(/\x1b\[[0-9;]*m/g, '').replace(/^\s*Error:\s*/, '').trim();
              emitStatus('fallback', cleaned);
              ws.close();
              return;
            }
            if (typeof frame.seq === 'number') lastSeq = frame.seq;
            term.write(frame.data, () => scheduleScreenScan());
            if (phase !== 'attached') emitStatus('attached');
            return;
          }

          if (frame.type === 'error') {
            terminalStopped = true;
            if (frame.code === 'SHELL_TARGET_CHANGED') {
              emitStatus('target-changed', frame.message);
            } else {
              emitStatus('fallback', frame.message);
            }
            ws.close();
          }
        } catch {
          // Ignore malformed non-JSON frames.
        }
      };

      ws.onclose = () => {
        if (disposed || terminalStopped) return;
        emitStatus('connecting');
        reconnectTimer = window.setTimeout(connect, computeReconnectDelayMs(attempt));
        attempt += 1;
      };
    };

    connect();

    return () => {
      disposed = true;
      bridgeRef.current = null;
      syncDimensionsRef.current = () => undefined;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (layoutRaf !== null) window.cancelAnimationFrame(layoutRaf);
      if (screenScanTimer !== null) window.clearTimeout(screenScanTimer);
      resizeObserver?.disconnect();
      detachMobileInput?.();
      dataSubscription.dispose();

      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'detach' }));
          } catch {
            // Closing immediately after; ignore send errors.
          }
        }
        ws.close();
      }

      term.dispose();
      termRef.current = null;
    };
  }, [sessionKey, visible, bridgeRef]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    const raf = window.requestAnimationFrame(() => syncDimensionsRef.current());
    return () => window.cancelAnimationFrame(raf);
  }, [fontSize]);

  return (
    <div
      ref={viewportRef}
      className={`flex min-h-0 flex-1 flex-col bg-terminal-deep px-1 pt-1 pb-0 ${
        sizing === 'preserve-window' ? 'overflow-auto' : 'justify-end overflow-hidden'
      }`}
    >
      <div
        ref={hostRef}
        className={sizing === 'preserve-window' ? 'inline-block' : 'w-full'}
      />
    </div>
  );
};

export default InteractiveTerminalSurface;
