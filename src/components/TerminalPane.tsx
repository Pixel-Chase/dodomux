import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { usePaneMirror } from '../hooks/usePaneMirror';
import { useWakeLock } from '../hooks/useWakeLock';
import { useI18n } from '../i18n/useI18n';
import type { DodoSession, RawTerminalKey } from '../types/dodo';
import { parseAnsi, type AnsiStyle } from '../utils/ansi';
import { triggerHaptic } from '../utils/haptics';
import {
  ctrlComboForLetter,
  extractSafeTerminalUrls,
  splitTextWithSafeUrls,
} from '../utils/terminalHelpers';
import {
  clampTerminalFontSize,
  defaultTerminalFontSize,
  rawInputToPtyData,
  TERMINAL_FONT_MAX,
  TERMINAL_FONT_MIN,
} from '../utils/terminalSizing';

import type { InteractiveSurfaceStatus, InteractiveTerminalBridge } from './InteractiveTerminalSurface';
import { MaterialIcon } from './MaterialIcon';

const InteractiveTerminalSurface = lazy(() => import('./InteractiveTerminalSurface'));

/**
 * Unified mobile-adaptive terminal view:
 * - Connects an interactive xterm surface over `/shell` by default, sizing
 *   single-pane tmux windows to the phone viewport and detaching immediately on
 *   exit/background so the desktop window restores its size automatically.
 * - Shares one thumb-friendly key bar and full-sentence input bar across both
 *   interactive PTY mode and the verified pane-mirror fallback (`capture-pane`
 *   + `send-keys`), plus a one-tap text-copy view for easy mobile selection.
 */

export type RawTerminalInput = { text?: string; keys?: RawTerminalKey[] };

export type TerminalHeaderMeta = {
  label: string;
  tone: 'live' | 'info' | 'pending' | 'danger';
  cols?: number;
  rows?: number;
  copyMode: boolean;
  canToggleCopy: boolean;
  onToggleCopy: () => void;
};

type TerminalPaneProps = {
  session: DodoSession;
  /** Last captured screen from the session detail, shown in mirror/copy mode. */
  snapshot: string;
  lineageSafe: boolean;
  busy: boolean;
  actionError: string | null;
  onSendInput: (input: RawTerminalInput) => Promise<void>;
  /** The pane's tmux scrollback, read once each time the history view opens. */
  onLoadHistory: () => Promise<string>;
  onChooseAgainProcess: () => void;
  onMetaChange?: (meta: TerminalHeaderMeta | null) => void;
};

const TERMINAL_PREFS_KEY = 'dodomux.terminalPrefs.v1';
const REPEATABLE_KEYS = new Set<RawTerminalKey>(['Up', 'Down', 'Left', 'Right', 'Backspace']);
const REPEAT_INITIAL_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 75;
/** A downward drag this long on the live terminal opens the history view. */
const HISTORY_SWIPE_PX = 36;
/** The history view returns to the live terminal once scrolling settles at its bottom. */
const HISTORY_SETTLE_MS = 250;

/**
 * The live terminal is a tmux client, so its xterm holds no scrollback of its
 * own: tmux keeps the history. Dragging down shows a one-off, read-only copy
 * of it over the live terminal, which stays attached underneath.
 */
type HistoryView =
  | { status: 'loading' }
  | { status: 'ready'; text: string; capturedAt: number }
  | { status: 'error'; message: string };

type StoredTerminalPrefs = {
  fontSize?: number;
  wrap?: boolean;
  appendEnter?: boolean;
};

function readTerminalPrefs(): StoredTerminalPrefs {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(TERMINAL_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredTerminalPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeTerminalPrefs(prefs: StoredTerminalPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TERMINAL_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

const SunSvg: React.FC = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="2" />
    <path
      d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M18.7 5.3l-1.8 1.8M7.1 16.9l-1.8 1.8"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
    />
  </svg>
);

const ExternalLinkSvg: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
    <path
      d="M14 5h5v5M10 14L19 5M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

type KeyBarKey =
  | 'Escape' | 'Tab' | 'ShiftTab' | 'CtrlC'
  | 'Up' | 'Down' | 'Left' | 'Right'
  | 'Enter' | 'Space' | 'Backspace' | 'CtrlD' | 'CtrlR'
  | 'PageUp' | 'PageDown';

const KEY_BAR: ReadonlyArray<{ key: KeyBarKey; label: string }> = [
  { key: 'Escape', label: 'Esc' },
  { key: 'Tab', label: 'Tab' },
  { key: 'ShiftTab', label: '⇧Tab' },
  { key: 'CtrlC', label: 'Ctrl+C' },
  { key: 'Up', label: '↑' },
  { key: 'Down', label: '↓' },
  { key: 'Left', label: '←' },
  { key: 'Right', label: '→' },
  { key: 'Enter', label: 'Enter' },
  { key: 'Space', label: '␣' },
  { key: 'Backspace', label: '⌫' },
  { key: 'CtrlD', label: 'Ctrl+D' },
  { key: 'CtrlR', label: 'Ctrl+R' },
  { key: 'PageUp', label: 'PgUp' },
  { key: 'PageDown', label: 'PgDn' },
];

function cssFor(style: AnsiStyle): React.CSSProperties | undefined {
  if (Object.keys(style).length === 0) return undefined;
  const fg = style.inverse ? style.bg ?? '#070d17' : style.fg;
  const bg = style.inverse ? style.fg ?? '#d0d0d0' : style.bg;
  return {
    color: fg,
    backgroundColor: bg,
    fontWeight: style.bold ? 700 : undefined,
    opacity: style.dim ? 0.65 : undefined,
    fontStyle: style.italic ? 'italic' : undefined,
    textDecoration: [style.underline ? 'underline' : '', style.strike ? 'line-through' : ''].join(' ').trim() || undefined,
  };
}

const MirrorScreen: React.FC<{ text: string; wrap: boolean; fontSize: number }> = ({ text, wrap, fontSize }) => {
  const lines = useMemo(() => parseAnsi(text), [text]);
  return (
    <pre
      className={`leading-1.6 font-mono text-ink select-text ${
        wrap ? 'wrap-anywhere whitespace-pre-wrap' : 'whitespace-pre'
      }`}
      style={{ fontSize }}
    >
      {lines.map((segments, lineIndex) => (
        <div key={lineIndex}>
          {segments.length === 0
            ? '\u00a0'
            : segments.map((segment, index) => {
              const parts = splitTextWithSafeUrls(segment.text);
              return (
                <span key={index} style={cssFor(segment.style)}>
                  {parts.map((part, partIndex) =>
                    part.href ? (
                      <a
                        key={partIndex}
                        href={part.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline decoration-mint/60 underline-offset-2 hover:text-mint"
                      >
                        {part.text}
                      </a>
                    ) : (
                      part.text
                    ),
                  )}
                </span>
              );
            })}
        </div>
      ))}
    </pre>
  );
};

function initialViewportFontSize(): number {
  if (typeof window === 'undefined') return 10;
  return defaultTerminalFontSize(Math.max(320, window.innerWidth - 16));
}

/** True when the interactive surface cannot scroll further up (it only scrolls in split-window mode). */
function terminalScrolledToTop(container: HTMLElement): boolean {
  const viewport = container.querySelector<HTMLElement>('[data-terminal-viewport]');
  return !viewport || viewport.scrollTop <= 0;
}

function formatCaptureTime(ms: number, locale: string): string {
  return new Date(ms).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function touchDistance(touches: React.TouchList): number | null {
  if (touches.length < 2) return null;
  const dx = touches[0].clientX - touches[1].clientX;
  const dy = touches[0].clientY - touches[1].clientY;
  return Math.hypot(dx, dy);
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  session,
  snapshot,
  lineageSafe,
  busy,
  actionError,
  onSendInput,
  onLoadHistory,
  onChooseAgainProcess,
  onMetaChange,
}) => {
  const { t, locale } = useI18n();
  const initialPrefs = useMemo(() => readTerminalPrefs(), []);
  const [text, setText] = useState('');
  const [appendEnter, setAppendEnter] = useState(() => initialPrefs.appendEnter ?? true);
  const [wrap, setWrap] = useState(() => initialPrefs.wrap ?? true);
  const [copyMode, setCopyMode] = useState(false);
  const [fontSize, setFontSize] = useState(() =>
    typeof initialPrefs.fontSize === 'number'
      ? clampTerminalFontSize(initialPrefs.fontSize)
      : initialViewportFontSize(),
  );
  const [userAdjustedFont, setUserAdjustedFont] = useState(() => typeof initialPrefs.fontSize === 'number');
  const [stickyCtrl, setStickyCtrl] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const [interactiveScreenText, setInteractiveScreenText] = useState('');
  const [ptyStatus, setPtyStatus] = useState<InteractiveSurfaceStatus | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [history, setHistory] = useState<HistoryView | null>(null);
  const wakeLock = useWakeLock();

  const bridgeRef = useRef<InteractiveTerminalBridge | null>(null);
  const mirrorScrollRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  const pinchRef = useRef<{ startDistance: number; startFontSize: number } | null>(null);
  const swipeRef = useRef<{ x: number; y: number } | null>(null);
  const historyScrollRef = useRef<HTMLDivElement | null>(null);
  const historyRequestRef = useRef(0);
  const historyLeftBottomRef = useRef(false);
  const historySettleTimerRef = useRef<number | null>(null);
  const onLoadHistoryRef = useRef(onLoadHistory);
  onLoadHistoryRef.current = onLoadHistory;
  const repeatTimersRef = useRef<{ timeout: number | null; interval: number | null }>({
    timeout: null,
    interval: null,
  });

  const stopKeyRepeat = useCallback(() => {
    if (repeatTimersRef.current.timeout !== null) {
      window.clearTimeout(repeatTimersRef.current.timeout);
      repeatTimersRef.current.timeout = null;
    }
    if (repeatTimersRef.current.interval !== null) {
      window.clearInterval(repeatTimersRef.current.interval);
      repeatTimersRef.current.interval = null;
    }
  }, []);

  const clearHistorySettle = useCallback(() => {
    if (historySettleTimerRef.current !== null) {
      window.clearTimeout(historySettleTimerRef.current);
      historySettleTimerRef.current = null;
    }
  }, []);

  const closeHistory = useCallback(() => {
    historyRequestRef.current += 1;
    clearHistorySettle();
    setHistory(null);
  }, [clearHistorySettle]);

  const loadHistory = useCallback(() => {
    const request = historyRequestRef.current + 1;
    historyRequestRef.current = request;
    historyLeftBottomRef.current = false;
    clearHistorySettle();
    setHistory({ status: 'loading' });
    onLoadHistoryRef.current().then(
      (text) => {
        if (historyRequestRef.current === request) setHistory({ status: 'ready', text, capturedAt: Date.now() });
      },
      (error: unknown) => {
        if (historyRequestRef.current !== request) return;
        setHistory({
          status: 'error',
          message: error instanceof Error && error.message ? error.message : t('terminal.err.history'),
        });
      },
    );
  }, [clearHistorySettle, t]);

  useEffect(() => clearHistorySettle, [clearHistorySettle]);

  useEffect(() => {
    writeTerminalPrefs({
      ...(userAdjustedFont ? { fontSize } : {}),
      wrap,
      appendEnter,
    });
  }, [fontSize, userAdjustedFont, wrap, appendEnter]);

  useEffect(() => {
    const onBlur = () => stopKeyRepeat();
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      stopKeyRepeat();
    };
  }, [stopKeyRepeat]);

  useEffect(() => {
    if (!lineageSafe) stopKeyRepeat();
  }, [lineageSafe, stopKeyRepeat]);

  // Reset per-session transient state when switching panes or processes.
  const sessionIdentityKey = `${session.id}:${session.generation.pid}:${session.generation.startedAtMs}`;
  useEffect(() => {
    setCopyMode(false);
    setStickyCtrl(false);
    setLinksOpen(false);
    setInteractiveScreenText('');
    setPtyStatus(null);
    closeHistory();
  }, [sessionIdentityKey, closeHistory]);

  // Re-evaluate automatic font size on orientation / window width changes until
  // the user explicitly adjusts text size with +/- or pinch zoom.
  useEffect(() => {
    if (userAdjustedFont) return undefined;
    const onResize = () => {
      if (ptyStatus?.sizing === 'preserve-window') return;
      setFontSize(defaultTerminalFontSize(Math.max(320, window.innerWidth - 16)));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [userAdjustedFont, ptyStatus?.sizing]);

  const ptyDeclined = ptyStatus?.phase === 'fallback';
  const targetChanged = ptyStatus?.phase === 'target-changed';
  const showInteractive = lineageSafe && !copyMode && !ptyDeclined && !targetChanged;
  const historyOpen = history !== null;

  // History belongs to the live terminal; the mirror and copy views scroll natively.
  useEffect(() => {
    if (!showInteractive) closeHistory();
  }, [showInteractive, closeHistory]);

  // A loaded history opens at its newest line, where the live screen is.
  useLayoutEffect(() => {
    if (history?.status !== 'ready') return;
    const el = historyScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history]);

  const mirror = usePaneMirror({
    enabled: lineageSafe && !showInteractive,
    tmux: session.tmux,
    generation: session.generation,
  });
  const mirrorScreen = mirror.output ?? snapshot;
  const urlSourceText = showInteractive && interactiveScreenText
    ? `${snapshot}\n${interactiveScreenText}`
    : mirrorScreen;
  const detectedUrls = useMemo(() => extractSafeTerminalUrls(urlSourceText), [urlSourceText]);

  useLayoutEffect(() => {
    if (showInteractive) return;
    const el = mirrorScrollRef.current;
    if (el && followRef.current) el.scrollTop = el.scrollHeight;
  }, [mirrorScreen, showInteractive]);

  const fallbackCols = session.windowSize?.paneCols ?? session.windowSize?.cols;
  const fallbackRows = session.windowSize?.paneRows ?? session.windowSize?.rows;

  const canToggleCopy = lineageSafe && !ptyDeclined && !targetChanged;
  const toggleCopyRef = useRef<() => void>(() => undefined);
  toggleCopyRef.current = () => setCopyMode((current) => !current);

  const headerMeta = useMemo<TerminalHeaderMeta>(() => {
    const shared = {
      copyMode,
      canToggleCopy,
      onToggleCopy: () => toggleCopyRef.current(),
    };
    if (!lineageSafe || targetChanged || mirror.state === 'invalidated') {
      return { ...shared, label: t('terminal.changed'), tone: 'danger', cols: fallbackCols, rows: fallbackRows };
    }
    if (copyMode) {
      return { ...shared, label: t('terminal.selectMode'), tone: 'info', cols: fallbackCols, rows: fallbackRows };
    }
    if (showInteractive && historyOpen) {
      return {
        ...shared,
        label: t('terminal.history'),
        tone: 'info',
        cols: ptyStatus?.cols ?? fallbackCols,
        rows: ptyStatus?.rows ?? fallbackRows,
      };
    }
    if (showInteractive) {
      if (ptyStatus?.phase === 'attached') {
        return {
          ...shared,
          label: ptyStatus.sizing === 'preserve-window' ? t('terminal.splitFixed') : t('terminal.live'),
          tone: ptyStatus.sizing === 'preserve-window' ? 'info' : 'live',
          cols: ptyStatus.cols,
          rows: ptyStatus.rows,
        };
      }
      return {
        ...shared,
        label: t('terminal.connecting'),
        tone: 'pending',
        cols: ptyStatus?.cols ?? fallbackCols,
        rows: ptyStatus?.rows ?? fallbackRows,
      };
    }
    if (mirror.state === 'live') {
      return { ...shared, label: t('terminal.mirror'), tone: 'live', cols: fallbackCols, rows: fallbackRows };
    }
    return {
      ...shared,
      label: mirror.state === 'connecting' ? t('terminal.connecting') : t('terminal.snapshot'),
      tone: 'pending',
      cols: fallbackCols,
      rows: fallbackRows,
    };
  }, [
    canToggleCopy,
    copyMode,
    fallbackCols,
    fallbackRows,
    historyOpen,
    lineageSafe,
    mirror.state,
    ptyStatus,
    showInteractive,
    t,
    targetChanged,
  ]);

  useEffect(() => {
    onMetaChange?.(headerMeta);
    return () => onMetaChange?.(null);
  }, [headerMeta, onMetaChange]);

  const adjustFont = (delta: number) => {
    setUserAdjustedFont(true);
    setFontSize((current) => clampTerminalFontSize(current + delta));
  };

  const dispatchInput = useCallback(async (input: RawTerminalInput) => {
    if (!lineageSafe || targetChanged) return;
    closeHistory();
    if (input.keys?.includes('CtrlC')) {
      triggerHaptic(14);
    }
    if (showInteractive && ptyStatus?.phase === 'attached' && bridgeRef.current) {
      const encoded = rawInputToPtyData(input);
      if (encoded && bridgeRef.current.sendData(encoded)) {
        return;
      }
    }
    await onSendInput(input);
  }, [lineageSafe, targetChanged, closeHistory, showInteractive, ptyStatus?.phase, onSendInput]);

  const dispatchCtrlCombo = useCallback(async (letter: string) => {
    const combo = ctrlComboForLetter(letter);
    if (!combo || !lineageSafe || targetChanged) return false;
    closeHistory();
    setStickyCtrl(false);
    triggerHaptic(12);
    if (showInteractive && ptyStatus?.phase === 'attached' && bridgeRef.current) {
      if (bridgeRef.current.sendData(combo.ptyData)) return true;
    }
    await onSendInput({ keys: [combo.rawKey] });
    return true;
  }, [lineageSafe, targetChanged, closeHistory, showInteractive, ptyStatus?.phase, onSendInput]);

  const startKeyRepeat = (key: RawTerminalKey) => {
    if (!REPEATABLE_KEYS.has(key) || busy || !lineageSafe || targetChanged) return;
    stopKeyRepeat();
    repeatTimersRef.current.timeout = window.setTimeout(() => {
      repeatTimersRef.current.interval = window.setInterval(() => {
        void dispatchInput({ keys: [key] });
      }, REPEAT_INTERVAL_MS);
    }, REPEAT_INITIAL_DELAY_MS);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (stickyCtrl && text.length === 1 && /^[a-zA-Z]$/.test(text)) {
      const ch = text;
      setText('');
      await dispatchCtrlCombo(ch);
      return;
    }
    if (!text && !appendEnter) return;
    const payload: RawTerminalInput = {
      ...(text ? { text } : {}),
      ...(appendEnter ? { keys: ['Enter'] } : {}),
    };
    setText('');
    await dispatchInput(payload);
  };

  const handleTouchStart = (event: React.TouchEvent) => {
    const distance = touchDistance(event.touches);
    if (distance !== null && distance > 20) {
      pinchRef.current = { startDistance: distance, startFontSize: fontSize };
    }
    const touch = event.touches[0];
    swipeRef.current = event.touches.length === 1 && touch && showInteractive && !historyOpen
      ? { x: touch.clientX, y: touch.clientY }
      : null;
  };

  const handleTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    const pinch = pinchRef.current;
    if (pinch) {
      const distance = touchDistance(event.touches);
      if (distance === null) return;
      const nextSize = clampTerminalFontSize(pinch.startFontSize * (distance / pinch.startDistance));
      if (nextSize !== fontSize) {
        setUserAdjustedFont(true);
        setFontSize(nextSize);
      }
      return;
    }
    const swipe = swipeRef.current;
    const touch = event.touches[0];
    if (!swipe || !touch || event.touches.length !== 1) return;
    const dx = touch.clientX - swipe.x;
    const dy = touch.clientY - swipe.y;
    if (dy >= HISTORY_SWIPE_PX && dy > Math.abs(dx) * 1.5) {
      swipeRef.current = null;
      if (terminalScrolledToTop(event.currentTarget)) loadHistory();
    } else if (Math.abs(dx) >= HISTORY_SWIPE_PX || dy <= -HISTORY_SWIPE_PX) {
      swipeRef.current = null;
    }
  };

  const clearGestures = () => {
    pinchRef.current = null;
    swipeRef.current = null;
  };

  const handleHistoryScroll = () => {
    const el = historyScrollRef.current;
    if (!el || history?.status !== 'ready') return;
    clearHistorySettle();
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (fromBottom > el.clientHeight) {
      historyLeftBottomRef.current = true;
    } else if (historyLeftBottomRef.current && fromBottom <= 2) {
      historySettleTimerRef.current = window.setTimeout(() => {
        historySettleTimerRef.current = null;
        closeHistory();
      }, HISTORY_SETTLE_MS);
    }
  };

  const utilityChip =
    'flex h-8 shrink-0 items-center justify-center rounded-xl bg-surface px-2.5 font-mono text-xs font-medium text-muted transition-all hover:bg-soft hover:text-ink active:scale-95 disabled:opacity-40';

  return (
    <div className="flex h-full min-h-0 flex-col bg-terminal-deep">
      {targetChanged && (
        <div role="alert" className="px-safe shrink-0 border-b border-danger/35 bg-surface py-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-danger">
            <p className="min-w-0 flex-1">{t('terminal.targetChanged')}</p>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPtyStatus((prev) => (prev ? { ...prev, phase: 'fallback' } : null))}
                className="h-8 rounded-xl bg-soft px-2.5 font-semibold text-body hover:text-ink"
              >
                {t('terminal.useMirror')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPtyStatus(null);
                  setRetryToken((n) => n + 1);
                  onChooseAgainProcess();
                }}
                className="h-8 rounded-xl bg-danger-strong px-3 font-semibold text-white hover:bg-danger-strong/85"
              >
                {t('terminal.chooseAgain')}
              </button>
            </div>
          </div>
        </div>
      )}

      <div
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={clearGestures}
        onTouchCancel={clearGestures}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {showInteractive ? (
          <Suspense
            fallback={
              <div className="flex min-h-0 flex-1 flex-col justify-end overflow-auto px-2 pt-2 pb-1">
                <MirrorScreen text={snapshot || ' '} wrap={false} fontSize={fontSize} />
              </div>
            }
          >
            <InteractiveTerminalSurface
              key={`${sessionIdentityKey}:${retryToken}`}
              session={session}
              fontSize={fontSize}
              userAdjustedFont={userAdjustedFont}
              stickyCtrl={stickyCtrl}
              onStickyCtrlLetter={(letter) => void dispatchCtrlCombo(letter)}
              onScreenTextChange={setInteractiveScreenText}
              onAutoFontSize={(next) => setFontSize(clampTerminalFontSize(next))}
              onStatusChange={setPtyStatus}
              bridgeRef={bridgeRef}
            />
          </Suspense>
        ) : (
          <div
            ref={mirrorScrollRef}
            onScroll={() => {
              const el = mirrorScrollRef.current;
              if (el) followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
            }}
            className="px-safe min-h-0 flex-1 overflow-auto pt-2 pb-2"
          >
            <div className="flex min-h-full flex-col justify-end">
              <MirrorScreen text={mirrorScreen || ' '} wrap={wrap} fontSize={fontSize} />
            </div>
          </div>
        )}

        {history && (
          <div className="absolute inset-0 z-10 flex flex-col bg-terminal-deep">
            <div className="px-safe flex shrink-0 items-center justify-between gap-2 border-b border-line/40 bg-canvas/95 py-1.5">
              <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted">
                <MaterialIcon name="history" size={14} className="shrink-0 text-cyan-signal" />
                <span className="truncate">
                  {history.status === 'ready'
                    ? t('terminal.historyNote', { time: formatCaptureTime(history.capturedAt, locale) })
                    : t('terminal.history')}
                </span>
              </span>
              <button
                type="button"
                onClick={loadHistory}
                disabled={history.status === 'loading'}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-surface px-2.5 text-[11px] font-semibold text-body transition-all hover:bg-soft hover:text-mint active:scale-95 disabled:opacity-40"
              >
                <MaterialIcon name="refresh" size={13} />
                <span>{t('terminal.historyRetry')}</span>
              </button>
            </div>
            <div
              ref={historyScrollRef}
              onScroll={handleHistoryScroll}
              className="px-safe min-h-0 flex-1 overflow-auto overscroll-contain pt-2 pb-14"
            >
              {history.status === 'ready' ? (
                <div className="flex min-h-full flex-col justify-end">
                  <MirrorScreen text={history.text || ' '} wrap={wrap} fontSize={fontSize} />
                </div>
              ) : history.status === 'loading' ? (
                <p className="flex h-full items-center justify-center gap-2 text-xs text-muted">
                  <MaterialIcon name="progress_activity" size={16} className="animate-spin" />
                  <span>{t('terminal.historyLoading')}</span>
                </p>
              ) : (
                <p role="alert" className="flex h-full items-center justify-center px-6 text-center text-xs text-danger">
                  {history.message}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={closeHistory}
              className="absolute right-3 bottom-3 inline-flex h-9 items-center gap-1 rounded-full bg-mint-strong px-3.5 text-xs font-semibold text-mint-on shadow-lg transition-all hover:bg-mint active:scale-95"
            >
              <MaterialIcon name="expand_more" size={16} />
              <span>{t('terminal.backToLive')}</span>
            </button>
          </div>
        )}
      </div>

      <footer className="pb-safe relative shrink-0 border-t border-line/40 bg-canvas/95 backdrop-blur-md">
        {linksOpen && (
          <div
            role="dialog"
            aria-label={t('terminal.linksTitle')}
            className="px-safe border-b border-line/40 bg-surface/95 py-2.5"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-ink">{t('terminal.linksTitle')}</span>
              <button
                type="button"
                onClick={() => setLinksOpen(false)}
                aria-label={t('common.cancel')}
                className="flex size-6 items-center justify-center rounded-full text-muted hover:bg-soft hover:text-ink"
              >
                <MaterialIcon name="close" size={14} />
              </button>
            </div>
            {detectedUrls.length === 0 ? (
              <p className="text-xs text-muted">{t('terminal.linksEmpty')}</p>
            ) : (
              <ul className="max-h-36 space-y-1.5 overflow-y-auto">
                {detectedUrls.map((url) => (
                  <li key={url}>
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => setLinksOpen(false)}
                      className="group flex items-center justify-between gap-2 rounded-xl border border-line/50 bg-canvas px-3 py-2 font-mono text-xs text-mint transition-colors hover:bg-soft"
                    >
                      <span className="min-w-0 truncate">{url}</span>
                      <span className="text-muted transition-colors group-hover:text-mint">
                        <ExternalLinkSvg />
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="px-safe w-full space-y-2 pt-2 pb-2.5">
          {actionError && (
            <p role="alert" className="px-1 text-xs text-danger">{actionError}</p>
          )}
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
            <button
              type="button"
              aria-pressed={stickyCtrl}
              aria-label={t('terminal.stickyCtrl')}
              title={t('terminal.stickyCtrl')}
              disabled={busy || !lineageSafe || targetChanged}
              onClick={() => setStickyCtrl((v) => !v)}
              className={`inline-flex h-8 shrink-0 items-center gap-1 rounded-xl px-2.5 font-mono text-xs font-semibold transition-all active:scale-95 disabled:opacity-40 ${
                stickyCtrl
                  ? 'border border-mint bg-mint-dark/20 text-mint shadow-[0_0_8px_rgba(45,212,191,0.25)]'
                  : 'bg-surface text-ink hover:bg-soft hover:text-mint'
              }`}
            >
              {stickyCtrl && <span className="size-1.5 rounded-full bg-mint" aria-hidden="true" />}
              <span>Ctrl</span>
            </button>
            {KEY_BAR.map((item) => {
              const isDanger = item.key === 'CtrlC';
              const isPrimary = item.key === 'Enter';
              const isArrow = item.key === 'Up' || item.key === 'Down' || item.key === 'Left' || item.key === 'Right';
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-label={t(`key.${item.key}`)}
                  disabled={busy || !lineageSafe || targetChanged}
                  onPointerDown={() => startKeyRepeat(item.key)}
                  onPointerUp={stopKeyRepeat}
                  onPointerLeave={stopKeyRepeat}
                  onPointerCancel={stopKeyRepeat}
                  onClick={() => void dispatchInput({ keys: [item.key] })}
                  className={`h-8 shrink-0 rounded-xl font-mono transition-all select-none active:scale-95 disabled:opacity-40 ${
                    isArrow ? 'text-caption' : 'text-xs'
                  } ${
                    isPrimary
                      ? 'bg-soft px-3.5 font-semibold text-mint'
                      : isDanger
                        ? 'bg-surface px-3 font-medium text-danger hover:bg-soft'
                        : 'bg-surface px-2.5 font-medium text-ink hover:bg-soft hover:text-mint'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
            <span className="mx-0.5 h-4 w-px shrink-0 bg-line/50" aria-hidden="true" />
            {wakeLock.supported && (
              <button
                type="button"
                aria-pressed={wakeLock.desired}
                aria-label={t('terminal.wakeLock')}
                title={t('terminal.wakeLock')}
                onClick={wakeLock.toggle}
                className={`${utilityChip} gap-1 ${wakeLock.desired ? 'bg-soft text-mint ring-1 ring-mint/45' : ''}`}
              >
                <SunSvg />
              </button>
            )}
            <button
              type="button"
              aria-expanded={linksOpen}
              aria-label={t('terminal.linksTitle')}
              title={t('terminal.linksTitle')}
              onClick={() => setLinksOpen((open) => !open)}
              className={`${utilityChip} gap-1 ${linksOpen ? 'bg-soft text-mint' : ''}`}
            >
              <MaterialIcon name="link" size={15} />
              {detectedUrls.length > 0 && (
                <span className="rounded-full bg-mint-strong/20 px-1 font-mono text-[10px] font-semibold text-mint">
                  {detectedUrls.length}
                </span>
              )}
            </button>
            {showInteractive && !historyOpen ? (
              <button
                type="button"
                aria-label={t('terminal.keyboard')}
                onClick={() => bridgeRef.current?.focus()}
                className={utilityChip}
              >
                <MaterialIcon name="keyboard" size={15} />
              </button>
            ) : (
              <button
                type="button"
                aria-pressed={wrap}
                aria-label={t('terminal.wrap')}
                onClick={() => setWrap((value) => !value)}
                className={`${utilityChip} ${wrap ? 'text-mint' : ''}`}
              >
                <MaterialIcon name="wrap_text" size={15} />
              </button>
            )}
            <button
              type="button"
              aria-label={t('terminal.smaller')}
              disabled={fontSize <= TERMINAL_FONT_MIN}
              onClick={() => adjustFont(-1)}
              className={utilityChip}
            >
              A-
            </button>
            <button
              type="button"
              aria-label={t('terminal.larger')}
              disabled={fontSize >= TERMINAL_FONT_MAX}
              onClick={() => adjustFont(1)}
              className={utilityChip}
            >
              A+
            </button>
          </div>
          {stickyCtrl && (
            <p className="flex items-center gap-1.5 px-1 text-[11px] text-mint/90">
              <span className="size-1.5 rounded-full bg-mint" aria-hidden="true" />
              <span>{t('terminal.stickyCtrlHint')}</span>
            </p>
          )}
          <form onSubmit={submit} className="flex items-center gap-2">
            <label htmlFor="dodo-raw-input" className="sr-only">{t('terminal.inputLabel')}</label>
            <input
              id="dodo-raw-input"
              value={text}
              onChange={(event) => {
                const next = event.target.value;
                if (stickyCtrl && next.length === 1 && /^[a-zA-Z]$/.test(next)) {
                  setText('');
                  void dispatchCtrlCombo(next);
                  return;
                }
                setText(next);
              }}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                stickyCtrl
                  ? t('terminal.stickyCtrlPlaceholder')
                  : t('terminal.placeholder', { name: session.title })
              }
              disabled={busy || !lineageSafe || targetChanged}
              className="h-10 min-w-0 flex-1 rounded-2xl border-0 bg-surface px-3.5 text-sm text-ink placeholder:text-muted focus:ring-1 focus:ring-mint/60 focus:outline-hidden"
            />
            <button
              type="button"
              aria-pressed={appendEnter}
              onClick={() => setAppendEnter((value) => !value)}
              title={t('terminal.enterTitle')}
              className={`h-10 shrink-0 rounded-2xl bg-surface px-2.5 font-mono text-xs transition-colors ${
                appendEnter ? 'font-semibold text-mint' : 'text-muted'
              }`}
            >
              +⏎
            </button>
            <button
              type="submit"
              disabled={busy || !lineageSafe || targetChanged || (!text && !appendEnter)}
              aria-label={t('common.send')}
              className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-mint-strong text-mint-on transition-all hover:bg-mint active:scale-95 disabled:opacity-40"
            >
              <MaterialIcon name="send" size={18} />
            </button>
          </form>
        </div>
      </footer>
    </div>
  );
};
