import React, { useMemo, useRef, useState } from 'react';

import type { CodexTask } from '../../shared/codex-tasks';
import { useCodexResource } from '../hooks/useCodexResource';
import { AppHeader, BrandMark } from '../components/AppHeader';
import { BottomNav, type NavTarget } from '../components/BottomNav';
import { ConnectionPill } from '../components/ConnectionPill';
import { MaterialIcon } from '../components/MaterialIcon';
import { ProviderIcon } from '../components/ProviderIcon';
import { PwaInstallBanner } from '../components/PwaBanners';
import { StatusAlertBanner } from '../components/StatusAlertBanner';
import { StatusBadge } from '../components/StatusBadge';
import { SwipeableSessionCard } from '../components/SwipeableSessionCard';
import type { SocketConnectionState } from '../hooks/useDodoSocket';
import type { SessionWatchEntry } from '../hooks/useSessionNotificationWatch';
import { useI18n } from '../i18n/useI18n';
import type { DodoSession, ProviderKind, SessionStatus } from '../types/dodo';
import { formatRelativeTime } from '../utils/relativeTime';

type Filter = 'all' | Exclude<SessionStatus, 'ERROR'>;
const FILTERS: readonly Filter[] = ['all', 'WAIT', 'RUN', 'READY'];
const PROVIDERS: readonly ProviderKind[] = ['claude', 'codex'];

function parseInitialFilter(search: string): Filter {
  const raw = new URLSearchParams(search).get('filter');
  if (raw === 'WAIT' || raw === 'RUN' || raw === 'READY' || raw === 'all') {
    return raw;
  }
  return 'all';
}

type SessionListScreenProps = {
  sessions: DodoSession[];
  tmuxRuntime: 'host' | 'unavailable';
  /** tmux could not be read: the list shown is the last known one, not a verdict. */
  discoveryUnknown: boolean;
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
  onRefresh?: () => Promise<void> | void;
  onOpenTask: (id: string) => void;
  onOpenSession: (id: string) => void;
  onEditAlias?: (session: DodoSession) => void;
  onRequestCloseSession?: (session: DodoSession) => void;
  onNewSession: () => void;
  onNavigate: (target: NavTarget) => void;
};

function matchesQuery(session: DodoSession, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  return [
    session.title,
    session.alias,
    session.tmux.sessionName,
    session.projectPath,
    session.summary,
    session.branch,
  ].some((field) => field?.toLowerCase().includes(needle));
}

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
            {session.provider === 'codex' && session.transcript === 'unverified' && (
              <p className="mt-1 text-xs text-muted">{t('session.terminalOnly')}</p>
            )}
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

export const SessionListScreen: React.FC<SessionListScreenProps> = ({
  sessions,
  tmuxRuntime,
  discoveryUnknown,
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
  const { t, locale } = useI18n();
  const taskList = useCodexResource<{ tasks: CodexTask[] }>('/api/dodo/codex-tasks', 6000);
  const tasks = taskList.data?.tasks;
  const [filter, setFilter] = useState<Filter>(() =>
    typeof window !== 'undefined' ? parseInitialFilter(window.location.search) : 'all',
  );
  const [providerFilter, setProviderFilter] = useState<ProviderKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [swipedSessionId, setSwipedSessionId] = useState<string | null>(null);
  const [pullPx, setPullPx] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const pullGestureRef = useRef<{ startX: number; startY: number; active: boolean } | null>(null);

  const PULL_TRIGGER_PX = 64;

  const onMainTouchStart = (event: React.TouchEvent) => {
    if (!onRefresh || refreshing || event.touches.length !== 1) return;
    if (window.scrollY > 2) return;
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
      if (window.scrollY > 2) {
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
    const shouldRefresh = pullPx >= PULL_TRIGGER_PX && Boolean(onRefresh);
    setPullPx(0);
    if (shouldRefresh && onRefresh) {
      setRefreshing(true);
      try {
        await Promise.all([onRefresh(), taskList.refresh()]);
      } finally {
        setRefreshing(false);
      }
    }
  };

  const counts = useMemo(() => {
    const byStatus: Record<Filter, number> = { all: 0, WAIT: 0, RUN: 0, READY: 0 };
    for (const session of [...sessions, ...(tasks ?? []).map(task => ({ provider: 'codex', status: task.status }))]) {
      if (providerFilter !== 'all' && session.provider !== providerFilter) continue;
      byStatus.all += 1;
      if (session.status !== 'ERROR') byStatus[session.status] += 1;
    }
    return byStatus;
  }, [sessions, providerFilter, tasks]);

  const visible = useMemo(
    () =>
      sessions
        .filter((session) => (providerFilter === 'all' ? true : session.provider === providerFilter))
        .filter((session) => (filter === 'all' ? true : session.status === filter))
        .filter((session) => matchesQuery(session, query.trim())),
    [sessions, providerFilter, filter, query],
  );

  const visibleTasks = providerFilter === 'claude' ? [] : (tasks ?? []).filter(task =>
    (filter === 'all' || task.status === filter) && [task.title, task.cwd].some(s => s.toLowerCase().includes(query.trim().toLowerCase())));
  const emptyText =
    sessions.length > 0 || tasks?.length
      ? t('list.emptyFiltered')
      : tmuxRuntime === 'unavailable'
        ? t('list.emptyNoTmux')
        : t('list.emptyNone');

  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <AppHeader
        left={<BrandMark subtitle={<ConnectionPill state={connectionState} variant="sub" onRefresh={onRefresh} />} />}
        right={
          <button
            type="button"
            onClick={onNewSession}
            className="inline-flex items-center gap-1.5 rounded-full bg-mint-strong px-3.5 py-2 text-caption font-semibold text-mint-on transition-all duration-150 hover:bg-mint active:scale-95"
          >
            <MaterialIcon name="add" size={18} />
            <span>{t('list.newShort')}</span>
          </button>
        }
      />

      <main
        onTouchStart={onMainTouchStart}
        onTouchMove={onMainTouchMove}
        onTouchEnd={() => void onMainTouchEnd()}
        onTouchCancel={() => {
          pullGestureRef.current = null;
          setPullPx(0);
        }}
        className="mx-auto w-full max-w-md flex-1 space-y-5 px-5 pt-2 pb-28 md:max-w-2xl"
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
        {discoveryUnknown && (
          <div role="status" className="rounded-2xl border-l-4 border-pending bg-surface px-4 py-3 text-sm text-pending">
            {t('list.unknown')}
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
            <label htmlFor="dodo-session-search" className="sr-only">{t('list.search')}</label>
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
              placeholder={t('list.search')}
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
                  {t(`list.filter.${value}`, { count: counts[value] })}
                </button>
              );
            })}
            <span className="mx-0.5 h-4 w-px shrink-0 bg-line/60" aria-hidden="true" />
            {PROVIDERS.map((provider) => {
              const selected = providerFilter === provider;
              return (
                <button
                  key={provider}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setProviderFilter((current) => (current === provider ? 'all' : provider))}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs whitespace-nowrap transition-all duration-150 active:scale-95 ${
                    selected
                      ? 'bg-soft font-semibold text-ink ring-1 ring-mint/45'
                      : 'bg-surface/80 font-medium text-body hover:bg-soft/70 hover:text-ink'
                  }`}
                >
                  <ProviderIcon provider={provider} size={13} />
                  <span>{provider === 'claude' ? 'Claude' : 'Codex'}</span>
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

        {taskList.error && providerFilter !== 'claude' && <p role="status" className="px-1 text-sm text-muted">{t('task.offline')}</p>}
        {visibleTasks.length > 0 && <section className="space-y-3">
          <h2 className="font-display text-sm font-semibold text-body">{t('task.group')}</h2>
          <ul className="space-y-3">{visibleTasks.map(task => <li key={task.id}>
            <button type="button" disabled={!!taskList.error} onClick={() => onOpenTask(task.id)}
              className={`w-full rounded-2xl bg-surface p-4 text-left disabled:opacity-50 ${task.status === 'WAIT' ? 'border-l-4 border-pending' : ''}`}>
              <div className="flex items-center gap-3"><ProviderIcon provider="codex" size={18} />
                <span className="min-w-0 flex-1 truncate font-semibold text-ink">{task.title || t('task.title')}</span>
                <StatusBadge status={task.status} /></div>
              <p className="mt-2 truncate text-xs text-muted">{task.cwd}</p>
              <p className="mt-2 flex justify-between text-xs text-muted"><span>{formatRelativeTime(new Date(task.updatedAt * 1000).toISOString(), locale)}</span>
                <span className="font-mono">{task.id.slice(-8)}</span></p>
            </button>
          </li>)}</ul>
        </section>}
        {visible.length === 0 && visibleTasks.length === 0 ? (
          <div className="py-16 text-center">
            <MaterialIcon name="terminal" size={36} className="mb-2 text-muted" />
            <p className="text-sm text-muted">{emptyText}</p>
          </div>
        ) : visible.length > 0 && (
          <div className="space-y-3">
            <h2 className="font-display text-sm font-semibold text-body">{t('task.terminals')}</h2>
            {(onEditAlias || onRequestCloseSession) && (
              <p className="px-1 text-[11px] text-muted">{t('list.swipeHint')}</p>
            )}
            <ul className="space-y-4">
              {visible.map((session) => {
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
                      onOpenSession(session.id);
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
              })}
            </ul>
          </div>
        )}
      </main>

      <BottomNav active="list" onNavigate={onNavigate} />
    </div>
  );
};
