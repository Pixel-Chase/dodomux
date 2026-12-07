import React, { useMemo, useRef, useState } from 'react';

import type { CodexTask } from '../../shared/codex-tasks';
import { AppHeader, BrandMark } from '../components/AppHeader';
import type { NavTarget } from '../components/BottomNav';
import { ConnectionPill } from '../components/ConnectionPill';
import { MaterialIcon } from '../components/MaterialIcon';
import { ProviderIcon } from '../components/ProviderIcon';
import { PwaInstallBanner } from '../components/PwaBanners';
import { StatusAlertBanner } from '../components/StatusAlertBanner';
import { StatusBadge } from '../components/StatusBadge';
import { SwipeableSessionCard } from '../components/SwipeableSessionCard';
import { TabScreen } from '../components/TabScreen';
import { useCodexCatalog } from '../hooks/useCodexCatalog';
import { useCodexResource } from '../hooks/useCodexResource';
import type { SocketConnectionState } from '../hooks/useDodoSocket';
import type { SessionWatchEntry } from '../hooks/useSessionNotificationWatch';
import { useI18n } from '../i18n/useI18n';
import type { DodoSession } from '../types/dodo';
import { paneView, type SessionView } from '../utils/appRoute';
import { discoveryNoticeMessageKey, terminalListBody, type DiscoveryNotice } from '../utils/discoveryHealth';
import { formatRelativeTime } from '../utils/relativeTime';
import { getSessionList, groupCodexTasks, mergeCodexTasks, type ListSection, type SessionListFilter as Filter } from '../utils/sessionList';

const FILTERS: readonly Filter[] = ['all', 'WAIT', 'RUN', 'READY'];

function parseInitialFilter(search: string): Filter {
  const raw = new URLSearchParams(search).get('filter');
  if (raw === 'WAIT' || raw === 'RUN' || raw === 'READY' || raw === 'all') {
    return raw;
  }
  return 'all';
}

type SessionListScreenProps = {
  section: ListSection;
  sessionsLoaded: boolean;
  sessions: DodoSession[];
  tmuxRuntime: 'host' | 'unavailable';
  /** tmux could not be read: the list shown is the last known one, not a verdict. */
  discoveryNotice: DiscoveryNotice;
  connectionState: SocketConnectionState;
  /** A one-off notice such as "session started"; null when there is none. */
  flash: string | null;
  onDismissFlash: () => void;
  isInstallable?: boolean;
  isIosSafari?: boolean;
  isInstalled?: boolean;
  onInstallPwa?: () => void;
  watchBySessionId?: Record<string, SessionWatchEntry>;
  globalNotificationsPaused?: boolean;
  onToggleSessionWatch?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  onOpenTask: (id: string) => void;
  onOpenSession: (id: string, view: SessionView) => void;
  onEditAlias?: (session: DodoSession) => void;
  onRequestCloseSession?: (session: DodoSession) => void;
  onNewSession: () => void;
  onNavigate: (target: NavTarget) => void;
};

const BranchSvg: React.FC = () => (
  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
    <circle cx="6" cy="6" r="2.5" stroke="currentColor" strokeWidth="2.1" />
    <circle cx="18" cy="8" r="2.5" stroke="currentColor" strokeWidth="2.1" />
    <circle cx="6" cy="18" r="2.5" stroke="currentColor" strokeWidth="2.1" />
    <path d="M6 8.5v7M18 10.5c0 4-3 5-12 5" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
  </svg>
);

const MoreDotsSvg: React.FC = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="2" />
    <circle cx="12" cy="12" r="2" />
    <circle cx="19" cy="12" r="2" />
  </svg>
);

const MiniBellSvg: React.FC<{ muted: boolean }> = ({ muted }) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M15 17H5.5a1 1 0 0 1-.8-1.6l1.3-1.73V10a6 6 0 1 1 12 0v3.67l1.3 1.73a1 1 0 0 1-.8 1.6H15Zm0 0v1a3 3 0 1 1-6 0v-1"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    {muted && (
      <path d="M4 4l16 16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    )}
  </svg>
);

const SessionCard: React.FC<{
  session: DodoSession;
  muted?: boolean;
  canToggleWatch?: boolean;
  watched?: boolean;
  watchBusy?: boolean;
  globalPaused?: boolean;
  onToggleWatch?: () => void;
  swipeOpen: boolean;
  onToggleSwipe: () => void;
  onOpen: () => void;
}> = ({
  session,
  muted = false,
  canToggleWatch = false,
  watched = true,
  watchBusy = false,
  globalPaused = false,
  onToggleWatch,
  swipeOpen,
  onToggleSwipe,
  onOpen,
}) => {
  const { t, locale } = useI18n();
  const waiting = session.status === 'WAIT';
  const idle = session.status === 'READY';
  const errored = session.status === 'ERROR';
  const time = formatRelativeTime(session.updatedAt, locale);

  const cardSurface = waiting
    ? 'border-l-4 border-pending bg-surface hover:bg-soft/80'
    : errored
      ? 'border-l-4 border-danger bg-surface hover:bg-soft/80'
      : idle
        ? 'bg-surface/55 hover:bg-surface/80'
        : 'bg-surface hover:bg-soft/80';

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => {
        if (swipeOpen) onToggleSwipe();
        else onOpen();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (swipeOpen) onToggleSwipe();
          else onOpen();
        }
      }}
      className={`group relative block w-full cursor-pointer rounded-2xl p-5 text-left transition-all duration-150 active:scale-99 ${cardSurface}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <ProviderIcon
            provider={session.provider}
            variant="badge"
            size={18}
            label={t(`agent.${session.provider}`)}
            className="mt-0.5 size-9"
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className={`truncate font-display text-[17px] font-semibold ${idle ? 'text-body' : 'text-ink'}`}>
                {session.title}
              </h2>
              <span className="shrink-0 text-[11px] font-medium text-muted">{t(`agent.${session.provider}`)}</span>
              {muted && (
                <span className="shrink-0 rounded-full bg-canvas px-1.5 py-0.5 text-[10px] font-medium text-muted">
                  {t('session.mutedBadge')}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-2">
              <p className="min-w-0 truncate font-mono text-xs text-muted">{session.projectPath}</p>
              {session.branch && (
                <span className="inline-flex max-w-32 shrink-0 items-center gap-1 truncate rounded-md bg-canvas/90 px-1.5 py-0.5 font-mono text-[10px] font-medium text-cyan-signal">
                  <BranchSvg />
                  <span className="truncate">{session.branch}</span>
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <StatusBadge status={session.status} className="pt-0.5" />
          {canToggleWatch && onToggleWatch && (
            <button
              type="button"
              disabled={watchBusy}
              aria-pressed={watched && !globalPaused}
              aria-label={
                globalPaused
                  ? t('session.bell.globalPaused')
                  : watched
                    ? t('session.bell.on')
                    : t('session.bell.off')
              }
              title={
                globalPaused
                  ? t('session.bell.globalPaused')
                  : watched
                    ? t('session.bell.on')
                    : t('session.bell.off')
              }
              onClick={(event) => {
                event.stopPropagation();
                onToggleWatch();
              }}
              className={`flex size-7 items-center justify-center rounded-lg transition-colors active:scale-95 disabled:opacity-50 ${
                globalPaused || !watched
                  ? 'bg-canvas/70 text-muted/75 hover:bg-soft hover:text-ink'
                  : 'bg-mint/15 text-mint hover:bg-mint/25'
              }`}
            >
              <MiniBellSvg muted={globalPaused || !watched} />
            </button>
          )}
          <button
            type="button"
            aria-label={t('session.action.more')}
            aria-expanded={swipeOpen}
            onClick={(event) => {
              event.stopPropagation();
              onToggleSwipe();
            }}
            className="-mr-1.5 flex size-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-soft hover:text-ink"
          >
            <MoreDotsSvg />
          </button>
        </div>
      </div>

      {waiting ? (
        <>
          {session.summary && (
            <p className="mt-4 flex items-start gap-2 text-sm leading-relaxed font-medium text-ink">
              <MaterialIcon name="warning" size={18} className="mt-0.5 shrink-0 text-pending" />
              <span className="line-clamp-2 wrap-break-word">{session.summary}</span>
            </p>
          )}
          <div className="mt-4 flex items-center justify-between border-t border-line/30 pt-3 text-xs">
            <span className="text-muted">{time}</span>
            <span className="inline-flex items-center gap-0.5 font-semibold text-pending transition-transform group-hover:translate-x-0.5">
              {t('list.review')}
              <MaterialIcon name="chevron_right" size={16} />
            </span>
          </div>
        </>
      ) : (
        <>
          {session.summary && (
            <p className={`mt-3.5 truncate ${idle ? 'text-caption text-muted' : 'text-sm text-body'}`}>
              {session.summary}
            </p>
          )}
          <div className="mt-4 flex items-center justify-between text-xs text-muted">
            <span>{time}</span>
            <MaterialIcon
              name="chevron_right"
              size={18}
              className={
                idle
                  ? 'text-muted'
                  : 'text-muted transition-all group-hover:translate-x-0.5 group-hover:text-mint'
              }
            />
          </div>
        </>
      )}
    </div>
  );
};

const CodexTaskCard: React.FC<{ task: CodexTask; onOpen: () => void }> = ({ task, onOpen }) => {
  const { t, locale } = useI18n();
  const time = formatRelativeTime(new Date(task.updatedAt * 1000).toISOString(), locale);

  const cardBorder =
    task.status === 'WAIT'
      ? 'border-amber-500/40 hover:bg-[#1e293b]/90'
      : task.status === 'RUN'
        ? 'border-[#334155] hover:border-mint-strong/40'
        : task.status === 'ERROR'
          ? 'border-rose-500/40 hover:bg-[#1e293b]/90'
          : 'border-[#334155] hover:border-[#64748b]';

  const iconBox =
    task.status === 'WAIT'
      ? 'bg-amber-500/15 text-amber-400'
      : task.status === 'RUN'
        ? 'bg-mint-on text-mint-strong'
        : task.status === 'ERROR'
          ? 'bg-rose-500/15 text-rose-400'
          : 'bg-[#334155]/60 text-[#94a3b8]';

  const statusPill =
    task.status === 'WAIT'
      ? 'border border-amber-500/30 bg-amber-500/20 font-semibold text-amber-300'
      : task.status === 'RUN'
        ? 'border border-mint-strong/30 bg-mint-on font-semibold text-mint-strong'
        : task.status === 'ERROR'
          ? 'border border-rose-500/30 bg-rose-500/20 font-semibold text-rose-300'
          : 'bg-[#334155]/70 font-medium text-[#94a3b8]';

  return (
    <button
      type="button"
      onClick={onOpen}
      className={`group relative block w-full cursor-pointer rounded-xl border bg-[#1e293b] p-4 text-left shadow-sm transition-all duration-150 active:scale-98 ${cardBorder}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg ${iconBox}`}>
            <MaterialIcon name="code_blocks" size={20} />
          </div>
          <div className="min-w-0">
            <h2 className="line-clamp-2 text-[15px] leading-snug font-semibold text-[#f8fafc] transition-colors group-hover:text-mint-strong">
              {task.title || t('task.title')}
            </h2>
            <p className="mt-1 truncate font-mono text-xs text-[#94a3b8]">{task.cwd}</p>
          </div>
        </div>
        <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] ${statusPill}`}>
          {task.status === 'RUN' && <span className="size-1.5 animate-pulse rounded-full bg-mint-strong" aria-hidden="true" />}
          <span>{task.unloaded ? t('task.saved') : t(`status.${task.status}`)}</span>
        </span>
      </div>
      <div className="mt-3.5 flex items-center justify-between border-t border-[#334155]/60 pt-3 text-xs text-[#94a3b8]">
        <div className="flex items-center gap-1.5">
          <MaterialIcon name="schedule" size={14} className="text-[#64748b]" />
          <span>{time}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded bg-[#0f172a] px-2 py-0.5 font-mono text-[11px] text-[#64748b]">
            {task.id.slice(-8)}
          </span>
          <MaterialIcon
            name="chevron_right"
            size={16}
            className="text-[#64748b] transition-colors group-hover:text-mint-strong"
          />
        </div>
      </div>
    </button>
  );
};

export const SessionListScreen: React.FC<SessionListScreenProps> = ({
  section,
  sessionsLoaded,
  sessions,
  tmuxRuntime,
  discoveryNotice,
  connectionState,
  flash,
  onDismissFlash,
  isInstallable = false,
  isIosSafari = false,
  isInstalled = false,
  onInstallPwa = () => undefined,
  watchBySessionId = {},
  globalNotificationsPaused = false,
  onToggleSessionWatch,
  onRefresh,
  onOpenTask,
  onOpenSession,
  onEditAlias,
  onRequestCloseSession,
  onNewSession,
  onNavigate,
}) => {
  const { t } = useI18n();
  const isCodex = section === 'codex';
  const taskList = useCodexResource<{ tasks: CodexTask[] }>(isCodex ? '/api/dodo/codex-tasks' : null, 6000);
  const catalog = useCodexCatalog(isCodex);
  const tasks = useMemo(() => taskList.error === null && taskList.data
    ? mergeCodexTasks(taskList.data.tasks, catalog.page) : undefined, [taskList.data, taskList.error, catalog.page]);
  const refresh = isCodex ? () => Promise.all([taskList.refresh(), catalog.load(null)]) : onRefresh;
  const loading = isCodex ? (!taskList.data || (!catalog.page && catalog.loading)) && taskList.error === null : !sessionsLoaded;
  const offline = isCodex && taskList.error !== null;
  const [filter, setFilter] = useState<Filter>(() =>
    typeof window !== 'undefined' ? parseInitialFilter(window.location.search) : 'all',
  );
  const [query, setQuery] = useState('');
  const [swipedSessionId, setSwipedSessionId] = useState<string | null>(null);
  const [pullPx, setPullPx] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const pullGestureRef = useRef<{ startX: number; startY: number; active: boolean } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrolledDown = () => (scrollRef.current?.scrollTop ?? 0) > 2;

  const PULL_TRIGGER_PX = 64;

  const onMainTouchStart = (event: React.TouchEvent) => {
    if (refreshing || event.touches.length !== 1) return;
    if (scrolledDown()) return;
    const touch = event.touches[0];
    pullGestureRef.current = { startX: touch.clientX, startY: touch.clientY, active: false };
  };

  const onMainTouchMove = (event: React.TouchEvent) => {
    const g = pullGestureRef.current;
    if (!g || event.touches.length !== 1) return;
    const dx = event.touches[0].clientX - g.startX;
    const dy = event.touches[0].clientY - g.startY;
    if (!g.active) {
      if (dy < 10 || Math.abs(dx) > dy * 0.7) {
        if (Math.abs(dx) > 10 || dy < -6) pullGestureRef.current = null;
        return;
      }
      if (scrolledDown()) {
        pullGestureRef.current = null;
        return;
      }
      g.active = true;
    }
    setPullPx(Math.min(88, Math.max(0, Math.round(dy * 0.55))));
  };

  const onMainTouchEnd = async () => {
    const g = pullGestureRef.current;
    pullGestureRef.current = null;
    if (!g?.active) {
      setPullPx(0);
      return;
    }
    const shouldRefresh = pullPx >= PULL_TRIGGER_PX;
    setPullPx(0);
    if (shouldRefresh) {
      setRefreshing(true);
      try {
        await refresh();
      } finally {
        setRefreshing(false);
      }
    }
  };

  const { counts, visiblePanes, visibleTasks } = useMemo(
    () => getSessionList(section, sessions, tasks, filter, query, catalog.page?.projects),
    [section, sessions, tasks, filter, query, catalog.page?.projects],
  );
  const groups = useMemo(() => groupCodexTasks(visibleTasks, catalog.page?.projects ?? {}), [visibleTasks, catalog.page?.projects]);
  const emptyText = isCodex
    ? t(tasks?.length ? 'task.emptyFiltered' : 'task.empty')
    : t(sessions.length ? 'list.emptyFiltered' : tmuxRuntime === 'unavailable' ? 'list.emptyNoTmux' : 'list.emptyNone');
  const searchLabel = t(isCodex ? 'task.search' : 'list.search');
  const listBody = terminalListBody({
    loaded: sessionsLoaded,
    notice: discoveryNotice,
    knownCount: sessions.length,
    visibleCount: visiblePanes.length,
  });
  const unknownText = discoveryNotice === 'none' ? '' : t(discoveryNoticeMessageKey(discoveryNotice));
  const taskConnection = offline ? 'offline' : loading ? 'reconnecting' : 'connected';

  const renderPane = (session: DodoSession) => {
    const isOpen = swipedSessionId === session.id;
    const watch = watchBySessionId[session.id];
    const canToggleWatch = Boolean(watch?.eligible && onToggleSessionWatch);
    const isMuted = Boolean(watch?.eligible && !watch.watched && !globalNotificationsPaused);
    const card = (
      <SessionCard
        session={session}
        muted={isMuted}
        canToggleWatch={canToggleWatch}
        watched={watch?.watched ?? true}
        watchBusy={watch?.busy ?? false}
        globalPaused={globalNotificationsPaused}
        onToggleWatch={canToggleWatch ? () => onToggleSessionWatch!(session.id) : undefined}
        swipeOpen={isOpen}
        onToggleSwipe={() => setSwipedSessionId((curr) => (curr === session.id ? null : session.id))}
        onOpen={() => {
          setSwipedSessionId(null);
          onOpenSession(session.id, paneView(session).view);
        }}
      />
    );
    return (
      <li key={session.id}>
        {onEditAlias && onRequestCloseSession ? (
          <SwipeableSessionCard
            isOpen={isOpen}
            onOpenChange={(open) => setSwipedSessionId(open ? session.id : (curr) => (curr === session.id ? null : curr))}
            onEditAlias={() => onEditAlias(session)}
            onRequestClose={() => onRequestCloseSession(session)}
            watched={watch?.watched ?? true}
            watchBusy={watch?.busy ?? false}
            onToggleWatch={canToggleWatch ? () => onToggleSessionWatch!(session.id) : undefined}
          >
            {card}
          </SwipeableSessionCard>
        ) : (
          card
        )}
      </li>
    );
  };

  const handleManualRefreshClick = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  };

  if (isCodex) {
    const connBadge =
      taskConnection === 'connected'
        ? { pill: 'bg-mint-on text-mint-strong', dot: 'bg-mint-strong animate-pulse', label: t('conn.connected') }
        : taskConnection === 'reconnecting'
          ? { pill: 'bg-amber-500/20 text-amber-300', dot: 'bg-amber-400 animate-pulse', label: t('conn.reconnecting') }
          : { pill: 'bg-rose-500/20 text-rose-300', dot: 'bg-rose-400', label: t('conn.offline') };

    return (
      <TabScreen active={section} onNavigate={onNavigate} scrollRef={scrollRef} className="bg-[#0f172a] text-[#f8fafc]">
        <header className="pt-safe sticky top-0 z-40 w-full bg-[#1e293b]/95 shadow-sm backdrop-blur-md">
          <div className="mx-auto flex w-full max-w-md items-center justify-between px-4 py-3 md:max-w-2xl">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-mint-on text-mint-strong">
                <MaterialIcon name="terminal" size={20} />
              </div>
              <div className="flex min-w-0 flex-col">
                <div className="flex items-center gap-2">
                  <h1 className="font-display text-xl leading-none font-bold tracking-tight text-mint-strong">
                    {t('agent.codex')}
                  </h1>
                  <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${connBadge.pill}`}>
                    <span className={`size-1.5 rounded-full ${connBadge.dot}`} aria-hidden="true" />
                    <span>{connBadge.label}</span>
                  </span>
                </div>
                <span className="mt-0.5 truncate text-[11px] text-[#94a3b8]">{t('task.subtitle')}</span>
              </div>
            </div>
            <button
              type="button"
              aria-label={t('status.refresh')}
              title={t('conn.refreshTitle')}
              onClick={() => void handleManualRefreshClick()}
              className="flex size-9 shrink-0 items-center justify-center rounded-xl text-[#94a3b8] transition-all duration-150 ease-out hover:bg-[#334155] hover:text-mint-strong active:scale-95"
            >
              <MaterialIcon name="refresh" size={22} className={refreshing || loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </header>

        <main
          onTouchStart={onMainTouchStart}
          onTouchMove={onMainTouchMove}
          onTouchEnd={() => void onMainTouchEnd()}
          onTouchCancel={() => {
            pullGestureRef.current = null;
            setPullPx(0);
          }}
          className="mx-auto w-full max-w-md flex-1 space-y-4 px-4 pt-4 pb-8 md:max-w-2xl"
        >
          {(pullPx > 12 || refreshing) && (
            <div
              role="status"
              className="flex items-center justify-center gap-2 rounded-full bg-[#1e293b]/90 py-1.5 text-xs font-medium text-mint-strong"
            >
              <MaterialIcon name="refresh" size={15} className={refreshing ? 'animate-spin' : ''} />
              <span>
                {refreshing
                  ? t('list.refreshing')
                  : pullPx >= PULL_TRIGGER_PX
                    ? t('list.releaseToRefresh')
                    : t('list.pullToRefresh')}
              </span>
            </div>
          )}

          {flash && (
            <div role="status" className="flex items-start justify-between gap-3 rounded-xl border-l-4 border-mint-strong bg-[#1e293b] px-4 py-3 text-sm text-mint-strong">
              <p>{flash}</p>
              <button
                type="button"
                onClick={onDismissFlash}
                aria-label={t('list.dismiss')}
                className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-full text-mint-strong hover:bg-[#334155]"
              >
                <MaterialIcon name="close" size={16} />
              </button>
            </div>
          )}

          <section className="space-y-3">
            <div className="relative">
              <label htmlFor="dodo-session-search" className="sr-only">{searchLabel}</label>
              <MaterialIcon
                name="search"
                size={20}
                className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-[#64748b]"
              />
              <input
                id="dodo-session-search"
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={searchLabel}
                autoComplete="off"
                className="w-full rounded-xl border border-[#334155] bg-[#1e293b] py-2.5 pr-4 pl-10 text-sm text-[#f8fafc] placeholder-[#64748b] transition-all duration-150 outline-none focus:border-mint-strong focus:ring-1 focus:ring-mint-strong/40"
              />
            </div>

            <div role="group" aria-label={t('list.filters')} className="no-scrollbar flex items-center gap-2 overflow-x-auto pb-1">
              {FILTERS.map((value) => {
                const selected = value === filter;
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setFilter(value)}
                    className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium whitespace-nowrap transition-all duration-150 active:scale-95 ${
                      selected
                        ? 'bg-mint-strong text-black'
                        : 'border border-[#334155] bg-[#1e293b] text-[#94a3b8] hover:text-[#f8fafc]'
                    }`}
                  >
                    {t(`list.filter.${value}`, { count: counts[value] })}
                  </button>
                );
              })}
            </div>
          </section>

          <StatusAlertBanner onOpen={() => onNavigate('status')} />

          <PwaInstallBanner
            isInstallable={isInstallable}
            isIosSafari={isIosSafari}
            isInstalled={isInstalled}
            onInstall={onInstallPwa}
          />

          {visibleTasks.length > 0 ? (
            groups.map(group => (
              <section key={group.key} className="space-y-2">
                <h2 className="px-1 text-sm font-semibold break-all text-body">
                  {group.title || t('task.noProject')}
                </h2>
                <ul className="space-y-3">
                  {group.tasks.map(task => (
                    <li key={task.id}><CodexTaskCard task={task} onOpen={() => onOpenTask(task.id)} /></li>
                  ))}
                </ul>
              </section>
            ))
          ) : (
            <div className="space-y-2 py-12 text-center" role="status">
              <MaterialIcon name="inbox" size={36} className="text-[#64748b]" />
              <p className="text-sm text-[#94a3b8]">{offline ? t('task.offline') : loading ? t('common.loading') : emptyText}</p>
              {!loading && !tasks?.length && (
                <button
                  type="button"
                  onClick={() => onNavigate('list')}
                  className="min-h-11 px-3 text-sm font-semibold text-mint-strong transition-colors hover:text-mint"
                >
                  {t('task.openTerminals')}
                </button>
              )}
            </div>
          )}
          {(catalog.failure || catalog.page?.nextCursor) && (
            <div className="text-center">
              {catalog.failure && <p role="alert" className="text-sm text-pending">{t('task.catalogError')}</p>}
              <button type="button" className="min-h-11 px-4 text-sm font-semibold text-mint-strong"
                disabled={catalog.loading} onClick={() => void catalog.load(catalog.failure ? catalog.failure.cursor : catalog.page?.nextCursor ?? null)}>
                {t(catalog.failure ? 'boot.retry' : 'task.more')}
              </button>
            </div>
          )}
        </main>
      </TabScreen>
    );
  }

  return (
    <TabScreen active={section} onNavigate={onNavigate} scrollRef={scrollRef}>
      <AppHeader
        left={
          <BrandMark
            suffix={t('nav.terminals')}
            subtitle={<ConnectionPill state={connectionState} variant="sub" onRefresh={refresh} />}
          />
        }
        right={(
          <button
            type="button"
            onClick={onNewSession}
            className="inline-flex items-center gap-1.5 rounded-full bg-mint-strong px-3.5 py-2 text-caption font-semibold text-mint-on transition-all duration-150 hover:bg-mint active:scale-95"
          >
            <MaterialIcon name="add" size={18} />
            <span>{t('list.newShort')}</span>
          </button>
        )}
      />

      <main
        onTouchStart={onMainTouchStart}
        onTouchMove={onMainTouchMove}
        onTouchEnd={() => void onMainTouchEnd()}
        onTouchCancel={() => {
          pullGestureRef.current = null;
          setPullPx(0);
        }}
        className="mx-auto w-full max-w-md flex-1 space-y-5 px-5 pt-2 pb-8 md:max-w-2xl"
      >
        {(pullPx > 12 || refreshing) && (
          <div
            role="status"
            className="flex items-center justify-center gap-2 rounded-full bg-surface/90 py-1.5 text-xs font-medium text-mint"
          >
            <MaterialIcon name="refresh" size={15} className={refreshing ? 'animate-spin' : ''} />
            <span>
              {refreshing
                ? t('list.refreshing')
                : pullPx >= PULL_TRIGGER_PX
                  ? t('list.releaseToRefresh')
                  : t('list.pullToRefresh')}
            </span>
          </div>
        )}
        {discoveryNotice !== 'none' && listBody !== 'unknown' && (
          <div role="status" className="rounded-2xl border-l-4 border-pending bg-surface px-4 py-3 text-sm text-pending">
            {unknownText}
          </div>
        )}
        {flash && (
          <div role="status" className="flex items-start justify-between gap-3 rounded-2xl border-l-4 border-mint bg-surface px-4 py-3 text-sm text-mint">
            <p>{flash}</p>
            <button
              type="button"
              onClick={onDismissFlash}
              aria-label={t('list.dismiss')}
              className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-full text-mint hover:bg-soft"
            >
              <MaterialIcon name="close" size={16} />
            </button>
          </div>
        )}

        <section className="space-y-3.5">
          <div className="relative">
            <label htmlFor="dodo-session-search" className="sr-only">{searchLabel}</label>
            <MaterialIcon
              name="search"
              size={19}
              className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-muted"
            />
            <input
              id="dodo-session-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchLabel}
              autoComplete="off"
              className="h-11 w-full rounded-2xl border-0 bg-surface pr-4 pl-11 text-sm text-ink placeholder:text-muted focus:ring-1 focus:ring-mint/60 focus:outline-hidden"
            />
          </div>

          <div role="group" aria-label={t('list.filters')} className="no-scrollbar flex items-center gap-2 overflow-x-auto">
            {FILTERS.map((value) => {
              const selected = value === filter;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setFilter(value)}
                  className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs whitespace-nowrap transition-all duration-150 active:scale-95 ${
                    selected
                      ? 'bg-soft font-semibold text-mint'
                      : 'bg-transparent font-medium text-body hover:text-ink'
                  }`}
                >
                  {t(`list.filter.${value}`, { count: listBody === 'unknown' ? '–' : counts[value] })}
                </button>
              );
            })}
          </div>
        </section>

        <StatusAlertBanner onOpen={() => onNavigate('status')} />

        <PwaInstallBanner
          isInstallable={isInstallable}
          isIosSafari={isIosSafari}
          isInstalled={isInstalled}
          onInstall={onInstallPwa}
        />

        {visiblePanes.length > 0 && (
          <section className="space-y-3">
            {(onEditAlias || onRequestCloseSession) && <p className="px-1 text-[11px] text-muted">{t('list.swipeHint')}</p>}
            <ul className="space-y-4">{visiblePanes.map(renderPane)}</ul>
          </section>
        )}
        {listBody === 'unknown' && (
          <div className="space-y-4 py-16 text-center" role="status">
            <MaterialIcon name="warning" size={36} className="text-pending" />
            <p className="mx-auto max-w-xs text-sm text-pending">{unknownText}</p>
            <button
              type="button"
              onClick={() => void handleManualRefreshClick()}
              disabled={refreshing}
              className="inline-flex h-10 items-center gap-1.5 rounded-full bg-surface px-4 text-sm font-semibold text-ink transition-all hover:bg-soft active:scale-95 disabled:opacity-60"
            >
              <MaterialIcon name="refresh" size={16} className={refreshing ? 'animate-spin' : ''} />
              <span>{t('list.retryNow')}</span>
            </button>
          </div>
        )}
        {(listBody === 'loading' || listBody === 'empty') && (
          <div className="space-y-2 py-16 text-center" role="status">
            <MaterialIcon name="terminal" size={36} className="text-muted" />
            <p className="text-sm text-muted">{listBody === 'loading' ? t('common.loading') : emptyText}</p>
          </div>
        )}
      </main>
    </TabScreen>
  );
};
