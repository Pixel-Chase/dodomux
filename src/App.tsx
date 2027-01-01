import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ClaudeModelCatalog } from '../shared/claude-models';

import { CloseSessionDialog, type CloseSessionMode } from './components/CloseSessionDialog';
import { DiagnosticReporting, setReporting } from './components/DiagnosticReporting';
import { PasskeyGate } from './components/PasskeyGate';
import { SwUpdateBanner } from './components/PwaBanners';
import { SessionAliasDialog, type AliasSaveResult } from './components/SessionAliasDialog';
import type { RawTerminalInput } from './components/TerminalPane';
import { useAppViewport } from './hooks/useAppViewport';
import { useDodoSocket } from './hooks/useDodoSocket';
import { usePWAInstall } from './hooks/usePWAInstall';
import { useServiceWorkerUpdate } from './hooks/useServiceWorkerUpdate';
import { useSessionNotificationWatch } from './hooks/useSessionNotificationWatch';
import { useI18n } from './i18n/useI18n';
import { CodexTaskScreen } from './screens/CodexTaskScreen';
import { NewSessionScreen, type SpawnedSessionResult } from './screens/NewSessionScreen';
import { SessionListScreen } from './screens/SessionListScreen';
import { SessionScreen } from './screens/SessionScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { StatusScreen } from './screens/StatusScreen';
import type {
  AuthStatusResponse,
  DodoSession,
  DodoSkillItem,
  PendingQuestion,
  SendTurnInput,
  SessionDetailResponse,
  TranscriptTurn,
} from './types/dodo';
import { pairCodeFromSearch, parseRoute, routeUrl, urlWithoutPairCode, type AppRoute, type SessionView } from './utils/appRoute';
import { clearAllComposerDrafts } from './utils/composerDraftStore';
import { discoveryNoticeFor, INITIAL_DISCOVERY_HEALTH, nextDiscoveryHealth } from './utils/discoveryHealth';
import { resolveApiError } from './utils/apiError';
import { apiFetch } from './utils/dodoApi';
import { disablePush, enablePush, getPushEndpoint, readPushDevice, syncExistingPush, type PushState } from './utils/pushSubscription';
import { sessionIdFromPath } from './utils/sessionLink';
import { keepSelectedTarget, selectionState, snapshotTarget, type SelectedTarget } from './utils/sessionSelection';

const PAGE_SIZE = 100;
const FALLBACK_REFRESH_MS = 8_000;

/** Older pages first, newest page last; a message present in both keeps its newest version. */
function mergeTranscript(older: TranscriptTurn[], tail: TranscriptTurn[]): TranscriptTurn[] {
  const tailIds = new Set(tail.map((turn) => turn.id));
  return [...older.filter((turn) => !tailIds.has(turn.id)), ...tail];
}

function currentRoute(): AppRoute {
  const { pathname, hash, search } = window.location;
  return parseRoute(pathname, hash, search);
}

function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/** The service worker registration, or undefined when none is registered (never waits for one). */
async function pushRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  return pushSupported() ? navigator.serviceWorker.getRegistration() : undefined;
}

export const App: React.FC = () => {
  const { t, syncServerLocale } = useI18n();
  useAppViewport();
  // Callbacks read the latest translator without being recreated on a language change.
  const tRef = useRef(t);
  tRef.current = t;

  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const [sessions, setSessions] = useState<DodoSession[]>([]);
  const [tmuxRuntime, setTmuxRuntime] = useState<'host' | 'unavailable'>('host');
  // The server could not read tmux: the listed sessions are unconfirmed, not gone.
  const [discoveryHealth, setDiscoveryHealth] = useState(INITIAL_DISCOVERY_HEALTH);
  const discoveryNotice = discoveryNoticeFor(discoveryHealth);
  const [route, setRoute] = useState<AppRoute>(currentRoute);
  const activeSessionId = route.name === 'session' ? route.id : null;
  const terminalRequested = route.name === 'session' && route.view === 'terminal';
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);

  const navigate = useCallback((next: AppRoute, mode: 'push' | 'replace' = 'push') => {
    const url = routeUrl(next);
    if (mode === 'replace') window.history.replaceState(window.history.state, '', url);
    else window.history.pushState({ from: currentRoute().name }, '', url);
    setRoute(next);
  }, []);

  const returnToList = (name: 'list' | 'codex') => {
    if (window.history.state?.from === name) window.history.back();
    else navigate({ name }, 'replace');
  };

  // The browser's back/forward buttons move between screens.
  useEffect(() => {
    const onPop = () => setRoute(currentRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // What is on screen right now. A response that was requested for another
  // session must never be written into the current one.
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const [selectedTarget, setSelectedTarget] = useState<SelectedTarget | null>(null);

  const [tailMessages, setTailMessages] = useState<TranscriptTurn[]>([]);
  const [tailHasMore, setTailHasMore] = useState(false);
  const [olderMessages, setOlderMessages] = useState<TranscriptTurn[]>([]);
  const [olderHasMore, setOlderHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const messages = useMemo(() => mergeTranscript(olderMessages, tailMessages), [olderMessages, tailMessages]);
  const hasMoreHistory = olderMessages.length > 0 ? olderHasMore : tailHasMore;
  const [cliOutput, setCliOutput] = useState<string>('');
  /** Codex tasks waiting for the user, for the app icon's number only. */
  const [waitingTasks, setWaitingTasks] = useState(0);
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sessionSkills, setSessionSkills] = useState<DodoSkillItem[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [claudeModelCatalog, setClaudeModelCatalog] = useState<ClaudeModelCatalog | null>(null);
  const [claudeModelsLoading, setClaudeModelsLoading] = useState(false);

  const [pushState, setPushState] = useState<PushState | null>(null);
  const pushEnabled = pushState !== null;
  const pushDeviceState = pushState?.device;
  const pushBusyRef = useRef(false);
  const pushSyncRef = useRef<AbortController | null>(null);
  const [foregroundPushNotice, setForegroundPushNotice] = useState<string | null>(null);

  const [aliasDialog, setAliasDialog] = useState<{
    session: DodoSession;
    target: SelectedTarget;
  } | null>(null);
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasError, setAliasError] = useState<string | null>(null);

  const [closeDialog, setCloseDialog] = useState<{
    session: DodoSession;
    target: SelectedTarget;
    otherPanesCount: number | null;
  } | null>(null);
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);

  const loadInFlightRef = useRef(false);
  const loadQueuedRef = useRef(false);
  const { isInstallable, isIosSafari, isInstalled, promptInstall } = usePWAInstall();
  const { updateReady, applyingUpdate, applyUpdate } = useServiceWorkerUpdate();
  const {
    watchBySessionId,
    globalPaused,
    refreshWatchStatus,
    toggleWatch,
  } = useSessionNotificationWatch({
    enabled: Boolean(authStatus?.isAuthenticated),
    sessions,
  });

  // A pairing link keeps the passkey screen open even for a signed-in browser,
  // so it can add a passkey; once a passkey is added or used, the link is spent.
  const [pairLinkCode, setPairLinkCode] = useState(() => pairCodeFromSearch(window.location.search));

  const refreshAuthStatus = useCallback(async () => {
    try {
      const status = await apiFetch<AuthStatusResponse>('/api/auth/status');
      setAuthStatus(status);
      syncServerLocale({
        authenticated: status.isAuthenticated,
        locale: status.locale,
        configured: status.localeConfigured,
      });
      setBootError(null);
    } catch (err) {
      setBootError(resolveApiError(err, tRef.current, 'boot.unreachable'));
    }
  }, [syncServerLocale]);

  const handleAuthenticated = useCallback(async () => {
    const { pathname, search, hash } = window.location;
    const cleaned = urlWithoutPairCode(pathname, search, hash);
    if (cleaned !== null) window.history.replaceState({}, '', cleaned);
    setPairLinkCode(null);
    await refreshAuthStatus();
  }, [refreshAuthStatus]);

  useEffect(() => {
    void refreshAuthStatus();
  }, [refreshAuthStatus]);

  const loadSessionsAndDetail = useCallback(async () => {
    if (!authStatus?.isAuthenticated) return;
    // One refresh at a time; bursts of push events collapse into one follow-up.
    if (loadInFlightRef.current) {
      loadQueuedRef.current = true;
      return;
    }
    loadInFlightRef.current = true;
    try {
      const listRes = await apiFetch<{
        tmuxRuntime: 'host' | 'unavailable';
        discovery?: 'ok' | 'unavailable';
        sessions: DodoSession[];
        waitingTasks?: number;
      }>('/api/dodo/sessions');
      setWaitingTasks(listRes.waitingTasks ?? 0);
      setTmuxRuntime(listRes.tmuxRuntime);
      setSessionsLoaded(true);
      const unknown = listRes.discovery === 'unavailable';
      setDiscoveryHealth((health) => nextDiscoveryHealth(health, unknown, Date.now()));
      // Keep what was last known instead of showing every session as gone.
      if (unknown) return;
      setSessions(listRes.sessions);

      // A requested session that ended (or a stale link) is never swapped for
      // another pane: keys typed into the terminal must reach the session the
      // user chose or nothing. Without a chosen session only the list refreshes.
      if (activeSessionIdRef.current !== activeSessionId) return;
      if (!activeSessionId) return;
      if (!listRes.sessions.some((s) => s.id === activeSessionId)) return;
      const resolvedId = activeSessionId;

      const terminal = terminalRequested || listRes.sessions.some(s => s.id === resolvedId && s.provider === 'codex');
      const detailRes = await apiFetch<SessionDetailResponse>(
        `/api/dodo/sessions/${encodeURIComponent(resolvedId)}/detail?limit=${PAGE_SIZE}${terminal ? '&terminal=1' : ''}`,
      );
      // The user moved to another session while this was loading.
      if (activeSessionIdRef.current !== resolvedId) return;
      setSessions((rows) => rows.map((row) => row.id === resolvedId ? detailRes.session : row));
      setCliOutput(detailRes.cliOutput ?? '');
      setTailMessages(detailRes.messages);
      setPendingQuestion(detailRes.pendingQuestion ?? null);
      setTailHasMore(detailRes.hasMore);
    } catch (err) {
      if ((err as { status?: number })?.status === 401) {
        void refreshAuthStatus();
      }
    } finally {
      loadInFlightRef.current = false;
      if (loadQueuedRef.current) {
        loadQueuedRef.current = false;
        window.setTimeout(() => void loadSessionsAndDetailRef.current(), 0);
      }
    }
  }, [activeSessionId, authStatus?.isAuthenticated, refreshAuthStatus, terminalRequested]);

  const loadSessionsAndDetailRef = useRef(loadSessionsAndDetail);
  loadSessionsAndDetailRef.current = loadSessionsAndDetail;

  const loadOlderMessages = useCallback(async () => {
    if (!activeSessionId || loadingOlder) return;
    const oldest = (olderMessages[0] ?? tailMessages[0])?.id;
    if (!oldest) return;
    const requestedId = activeSessionId;
    setLoadingOlder(true);
    try {
      const page = await apiFetch<SessionDetailResponse>(
        `/api/dodo/sessions/${encodeURIComponent(requestedId)}/detail?limit=${PAGE_SIZE}&before=${encodeURIComponent(oldest)}`,
      );
      // An older page of the session the user has left belongs nowhere.
      if (activeSessionIdRef.current !== requestedId) return;
      if (page.cursorLost) {
        // The transcript was rewritten (e.g. compacted): start again from the tail.
        setOlderMessages([]);
        setOlderHasMore(false);
        await loadSessionsAndDetail();
        return;
      }
      setOlderMessages((prev) => [...page.messages, ...prev]);
      setOlderHasMore(page.hasMore);
    } catch (err) {
      if (activeSessionIdRef.current !== requestedId) return;
      setActionError(resolveApiError(err, tRef.current, 'convo.err.older'));
    } finally {
      if (activeSessionIdRef.current === requestedId) setLoadingOlder(false);
    }
  }, [activeSessionId, loadingOlder, olderMessages, tailMessages, loadSessionsAndDetail]);

  // Never show one pane's conversation under another pane's header.
  useEffect(() => {
    setTailMessages([]);
    setTailHasMore(false);
    setOlderMessages([]);
    setOlderHasMore(false);
    setLoadingOlder(false);
    setCliOutput('');
    setPendingQuestion(null);
    setSessionSkills([]);
    setSkillsLoading(false);
  }, [activeSessionId]);

  // Discover available skills and built-in commands for the open session.
  useEffect(() => {
    if (!authStatus?.isAuthenticated || !activeSessionId) return;
    let cancelled = false;
    setSkillsLoading(true);
    void apiFetch<{ skills?: DodoSkillItem[] }>(
      `/api/dodo/sessions/${encodeURIComponent(activeSessionId)}/skills`,
    )
      .then((res) => {
        if (!cancelled) {
          setSessionSkills(Array.isArray(res.skills) ? res.skills : []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSessionSkills([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSkillsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [authStatus?.isAuthenticated, activeSessionId]);

  // Claude Code's model list, read and cached by the server. It belongs to the
  // machine, not to a pane, so it is kept across sessions; asking again on
  // each open picks up a list the server has refreshed since.
  useEffect(() => {
    if (!authStatus?.isAuthenticated || !activeSessionId) return;
    let cancelled = false;
    setClaudeModelsLoading(true);
    void apiFetch<ClaudeModelCatalog>('/api/dodo/claude/models')
      .then((catalog) => {
        if (!cancelled && Array.isArray(catalog?.models)) setClaudeModelCatalog(catalog);
      })
      // Keep the list in hand; with none, the picker offers the fallback aliases.
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setClaudeModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authStatus?.isAuthenticated, activeSessionId]);

  useEffect(() => {
    if (authStatus?.isAuthenticated) {
      void loadSessionsAndDetail();
    }
  }, [authStatus?.isAuthenticated, activeSessionId, loadSessionsAndDetail]);

  // Safety net for missed pushes (e.g. a watcher falling back to polling):
  // refresh periodically, but only while the app is actually on screen.
  useEffect(() => {
    if (!authStatus?.isAuthenticated) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadSessionsAndDetailRef.current();
    }, FALLBACK_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loadSessionsAndDetailRef.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [authStatus?.isAuthenticated]);

  const { connectionState, serverVersion, reconnectNow } = useDodoSocket({
    enabled: Boolean(authStatus?.isAuthenticated),
    onSessionSyncRequested: () => {
      void loadSessionsAndDetailRef.current();
    },
  });

  const handleManualRefresh = useCallback(async () => {
    reconnectNow();
    await loadSessionsAndDetailRef.current();
  }, [reconnectNow]);

  const recentDirs = useMemo(() => {
    const seen = new Set<string>();
    for (const session of sessions) {
      if (session.projectPath && !seen.has(session.projectPath)) {
        seen.add(session.projectPath);
      }
    }
    return [...seen];
  }, [sessions]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const otherWaitingSessions = useMemo(
    () => sessions.filter((s) => s.status === 'WAIT' && s.id !== activeSessionId),
    [sessions, activeSessionId],
  );

  // The pane and agent process are snapshotted when the user opens a session.
  // Later list refreshes are compared against that snapshot, never adopted:
  // an agent restarted in the same pane keeps the session id, and input must
  // not follow it until the user chooses the new process.
  useEffect(() => {
    setSelectedTarget((current) => keepSelectedTarget(current, activeSession));
  }, [activeSession]);
  const selection = selectionState(selectedTarget, activeSession);
  const lineageSafe = selection === 'current';
  // Actions are addressed to the chosen target; the server refuses them once it is stale.
  const actionTarget = lineageSafe ? selectedTarget : null;

  const handleSelectSession = (id: string, view?: SessionView) => {
    setActionError(null);
    setFlash(null);
    setTailMessages([]);
    setTailHasMore(false);
    setOlderMessages([]);
    setOlderHasMore(false);
    setCliOutput('');
    setPendingQuestion(null);
    // Choosing a session (again) is what binds input to the process now in its pane.
    const chosen = sessions.find((session) => session.id === id);
    setSelectedTarget(chosen ? snapshotTarget(chosen) : null);
    navigate({ name: 'session', id, view }, route.name === 'session' ? 'replace' : 'push');
    // Choosing the open session again changes no id, so nothing else reloads it.
    if (id === activeSessionId) void loadSessionsAndDetail();
  };
  const handleSelectSessionRef = useRef(handleSelectSession);
  handleSelectSessionRef.current = handleSelectSession;

  const handleSessionSpawned = useCallback(async (result: SpawnedSessionResult) => {
    // A Codex task that was given a prompt is followed in the Codex tab.
    const codexTask = result.cli === 'codex' && result.hasPrompt;
    if (result.sessionId && !codexTask) {
      for (let attempt = 0; attempt < 7; attempt += 1) {
        if (attempt > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, 300));
        }
        try {
          const listRes = await apiFetch<{
            tmuxRuntime: 'host' | 'unavailable';
            discovery?: 'ok' | 'unavailable';
            sessions: DodoSession[];
          }>('/api/dodo/sessions');
          setTmuxRuntime(listRes.tmuxRuntime);
          setSessionsLoaded(true);
          if (listRes.discovery !== 'unavailable') {
            setDiscoveryHealth((health) => nextDiscoveryHealth(health, false, Date.now()));
            setSessions(listRes.sessions);
            const spawnedSession = listRes.sessions.find((session) => session.id === result.sessionId);
            if (spawnedSession) {
              setActionError(null);
              setFlash(null);
              const view = result.hasPrompt && result.cli === 'claude' ? 'conversation' : 'terminal';
              setSelectedTarget(snapshotTarget(spawnedSession));
              navigate({ name: 'session', id: spawnedSession.id, view }, 'replace');
              return;
            }
          }
        } catch {
          // Fall through to retry or list fallback.
        }
      }
    }
    setFlash(tRef.current('list.started'));
    window.setTimeout(() => setFlash(null), 10_000);
    navigate({ name: codexTask ? 'codex' : 'list' }, 'replace');
    void loadSessionsAndDetailRef.current();
  }, [navigate]);

  // Keep the installed PWA icon badge synced with waiting sessions.
  useEffect(() => {
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (typeof nav.setAppBadge !== 'function' && typeof nav.clearAppBadge !== 'function') return;
    if (!authStatus?.isAuthenticated) {
      void nav.clearAppBadge?.().catch(() => undefined);
      return;
    }
    const waitingCount = sessions.filter((s) => s.status === 'WAIT').length + waitingTasks;
    if (waitingCount > 0) {
      void nav.setAppBadge?.(waitingCount).catch(() => undefined);
    } else {
      void nav.clearAppBadge?.().catch(() => undefined);
    }
  }, [authStatus?.isAuthenticated, sessions, waitingTasks]);

  // A notification tapped while the app is already open: the service worker
  // focuses this window and names the pane to show.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        urlPath?: unknown;
      } | null;
      if (data?.type === 'push:foreground') {
        void loadSessionsAndDetailRef.current();
        return;
      }
      if (data?.type !== 'notification:navigate' || typeof data.urlPath !== 'string') return;
      const id = sessionIdFromPath(data.urlPath);
      if (id) {
        const target = new URL(data.urlPath, window.location.origin);
        const link = parseRoute(target.pathname, target.hash, target.search);
        handleSelectSessionRef.current(id, link.name === 'session' ? link.view : undefined);
        return;
      }
      // Status alerts open `/#/status`: move there even if the browser keeps the page.
      const target = new URL(data.urlPath, window.location.origin);
      navigate(parseRoute(target.pathname, target.hash, target.search), 'replace');
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [navigate]);

  const handleSendTurn = async (input: SendTurnInput): Promise<boolean> => {
    if (!actionTarget) return false;
    setBusyAction(true);
    setActionError(null);
    try {
      await apiFetch(`/api/dodo/sessions/${encodeURIComponent(actionTarget.id)}/send`, {
        method: 'POST',
        body: JSON.stringify({
          message: input.message,
          ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
          tmux: actionTarget.tmux,
          generation: actionTarget.generation,
        }),
      });
      await loadSessionsAndDetail();
      return true;
    } catch (err) {
      if (activeSessionIdRef.current === actionTarget.id) {
        setActionError(resolveApiError(err, tRef.current, 'convo.err.send'));
      }
      await loadSessionsAndDetail();
      return false;
    } finally {
      setBusyAction(false);
    }
  };

  const handleSwitchClaudeModel = async (modelId: string, label: string): Promise<void> => {
    if (!actionTarget) return;
    setBusyAction(true);
    setActionError(null);
    try {
      await apiFetch(
        `/api/dodo/sessions/${encodeURIComponent(actionTarget.id)}/model`,
        {
          method: 'POST',
          body: JSON.stringify({
            model: modelId,
            tmux: actionTarget.tmux,
            generation: actionTarget.generation,
          }),
        },
      );
      if (activeSessionIdRef.current === actionTarget.id) {
        setForegroundPushNotice(tRef.current('convo.model.switched', { model: label }));
        window.setTimeout(() => setForegroundPushNotice(null), 3_000);
      }
      await loadSessionsAndDetail();
    } catch (err) {
      if (activeSessionIdRef.current === actionTarget.id) {
        setActionError(resolveApiError(err, tRef.current, 'convo.model.errSwitch'));
      }
      await loadSessionsAndDetail();
    } finally {
      setBusyAction(false);
    }
  };

  const handleRawInput = async (input: RawTerminalInput) => {
    if (!actionTarget) return;
    setBusyAction(true);
    setActionError(null);
    try {
      await apiFetch(`/api/dodo/sessions/${encodeURIComponent(actionTarget.id)}/input`, {
        method: 'POST',
        body: JSON.stringify({ ...input, tmux: actionTarget.tmux, generation: actionTarget.generation }),
      });
    } catch (err) {
      if (activeSessionIdRef.current === actionTarget.id) {
        setActionError(resolveApiError(err, tRef.current, 'terminal.err.input'));
      }
      await loadSessionsAndDetail();
    } finally {
      setBusyAction(false);
    }
  };

  const openAliasDialog = (session: DodoSession, target?: SelectedTarget | null) => {
    setAliasError(null);
    setAliasDialog({ session, target: target ?? snapshotTarget(session) });
  };

  const handleSaveAlias = async (
    alias: string | null,
    syncTmuxSessionName: boolean,
  ): Promise<AliasSaveResult | null> => {
    if (!aliasDialog) return null;
    setAliasBusy(true);
    setAliasError(null);
    try {
      const res = await apiFetch<AliasSaveResult>(
        `/api/dodo/sessions/${encodeURIComponent(aliasDialog.target.id)}/alias`,
        {
          method: 'PUT',
          body: JSON.stringify({
            alias,
            syncTmuxSessionName,
            tmux: aliasDialog.target.tmux,
            generation: aliasDialog.target.generation,
          }),
        },
      );
      if (alias === null) {
        setFlash(tRef.current('alias.cleared'));
      } else if (syncTmuxSessionName && !res.tmuxSessionRenamed) {
        setFlash(tRef.current('alias.savedSyncSkipped'));
      } else {
        setFlash(tRef.current('alias.saved'));
      }
      window.setTimeout(() => setFlash(null), 5_000);
      await loadSessionsAndDetail();
      return res;
    } catch (err) {
      setAliasError(resolveApiError(err, tRef.current, 'alias.err'));
      await loadSessionsAndDetail();
      return null;
    } finally {
      setAliasBusy(false);
    }
  };

  const openCloseDialog = (session: DodoSession, target?: SelectedTarget | null) => {
    setCloseError(null);
    setCloseDialog({ session, target: target ?? snapshotTarget(session), otherPanesCount: null });
  };

  const handleConfirmClose = async (
    mode: CloseSessionMode,
    allowOtherPanes: boolean,
  ): Promise<boolean> => {
    if (!closeDialog) return false;
    setCloseBusy(true);
    setCloseError(null);
    const closedId = closeDialog.target.id;
    try {
      await apiFetch<{ ok: boolean; mode: CloseSessionMode }>(
        `/api/dodo/sessions/${encodeURIComponent(closedId)}/close`,
        {
          method: 'POST',
          body: JSON.stringify({
            mode,
            allowOtherPanes,
            tmux: closeDialog.target.tmux,
            generation: closeDialog.target.generation,
          }),
        },
      );
      if (activeSessionIdRef.current === closedId) {
        navigate({ name: 'list' }, 'replace');
      }
      setFlash(tRef.current('session.closed'));
      window.setTimeout(() => setFlash(null), 5_000);
      await loadSessionsAndDetail();
      return true;
    } catch (err) {
      const apiErr = err as Error & { code?: string; otherPanes?: number };
      if (apiErr?.code === 'TMUX_SESSION_HAS_OTHER_PANES' && typeof apiErr.otherPanes === 'number') {
        const count = apiErr.otherPanes;
        setCloseDialog((current) => (current ? { ...current, otherPanesCount: count } : null));
        setCloseError(null);
        return false;
      }
      setCloseError(resolveApiError(err, tRef.current, 'close.err'));
      await loadSessionsAndDetail();
      return false;
    } finally {
      setCloseBusy(false);
    }
  };

  const checkPush = useCallback(async () => {
    if (pushBusyRef.current || document.hidden) return;
    pushSyncRef.current?.abort();
    const controller = new AbortController();
    pushSyncRef.current = controller;
    const { signal } = controller;
    try {
      const registration = await pushRegistration();
      const endpoint = registration && await getPushEndpoint(registration, Notification.permission);
      if (signal.aborted) return;
      if (!registration || !endpoint) {
        setPushState(null);
        return;
      }
      setPushState(previous => previous?.endpoint === endpoint ? previous : { endpoint, device: null });
      const device = await readPushDevice(apiFetch, endpoint, signal);
      if (signal.aborted) return;
      setPushState({ endpoint, device });
      if (!device.setupRequired && device.reason === 'endpoint_not_registered') {
        const synced = await syncExistingPush(registration, apiFetch, Notification.permission, signal, endpoint);
        if (signal.aborted) return;
        if (synced) setPushState(synced);
      }
      setPushError(null);
    } catch (err) {
      if (!signal.aborted) setPushError(resolveApiError(err, tRef.current, 'settings.err.change'));
    }
  }, []);

  const inSettings = route.name === 'settings';
  useEffect(() => {
    if (!authStatus?.isAuthenticated) {
      setPushState(null);
      return;
    }
    const resume = () => {
      if (document.hidden || pushBusyRef.current) return;
      void checkPush();
      void refreshWatchStatus();
    };
    void checkPush();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      pushSyncRef.current?.abort();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [authStatus?.isAuthenticated, checkPush, refreshWatchStatus, inSettings]);

  const handleTogglePush = async () => {
    if (pushBusyRef.current) return;
    pushSyncRef.current?.abort();
    if (!pushSupported()) {
      setPushError(tRef.current('settings.perm.unsupported'));
      return;
    }
    pushBusyRef.current = true;
    setPushError(null);
    const turningOn = !pushEnabled;
    try {
      if (turningOn) {
        // Ask before anything else is awaited: iOS only allows it as a direct
        // response to the tap.
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          setPushError(tRef.current('settings.err.denied'));
          return;
        }
      }
      const registration = await pushRegistration();
      if (!registration) {
        setPushError(tRef.current('settings.perm.unsupported'));
        return;
      }
      if (turningOn) {
        setPushState(await enablePush(registration, apiFetch));
      } else {
        await disablePush(registration, apiFetch);
        setPushState(null);
      }
      void refreshWatchStatus();
    } catch (err) {
      setPushError(resolveApiError(err, tRef.current, 'settings.err.change'));
      const registration = await pushRegistration().catch(() => undefined);
      const endpoint = registration && await getPushEndpoint(registration, Notification.permission).catch(() => null);
      setPushState(previous => !endpoint ? null : previous?.endpoint === endpoint ? previous : { endpoint, device: null });
    } finally {
      pushBusyRef.current = false;
    }
  };

  const handleResyncPush = async (): Promise<boolean> => {
    if (pushBusyRef.current) return false;
    pushSyncRef.current?.abort();
    pushBusyRef.current = true;
    setPushError(null);
    try {
      const registration = await pushRegistration();
      if (!registration) {
        setPushError(tRef.current('settings.perm.unsupported'));
        return false;
      }
      setPushState(await enablePush(registration, apiFetch, pushDeviceState?.setupRequired ? 'subscribe' : 'register'));
      void refreshWatchStatus();
      return true;
    } catch (err) {
      setPushError(resolveApiError(err, tRef.current, 'settings.err.change'));
      return false;
    } finally {
      pushBusyRef.current = false;
    }
  };

  const handleLogout = async () => {
    pushSyncRef.current?.abort();
    pushBusyRef.current = true;
    setReporting(false);
    clearAllComposerDrafts();
    // A signed-out device must stop receiving notifications about the sessions.
    try {
      const registration = await pushRegistration();
      if (registration) await disablePush(registration, apiFetch);
      setPushState(null);
    } catch {
      // Logging out still proceeds.
    }
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    } catch {
      // Clear local session regardless
    }
    await refreshAuthStatus();
    pushBusyRef.current = false;
  };

  if (bootError) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas p-6">
        <div className="w-full max-w-md space-y-4 rounded-2xl bg-surface p-6 text-center">
          <h1 className="font-display text-title-lg font-bold text-ink">{t('boot.interrupted')}</h1>
          <p className="text-body-sm wrap-break-word text-muted">{bootError}</p>
          <button
            type="button"
            onClick={() => void refreshAuthStatus()}
            className="h-12 rounded-2xl bg-mint-strong px-5 text-sm font-semibold text-mint-on hover:bg-mint"
          >
            {t('boot.retry')}
          </button>
        </div>
      </div>
    );
  }

  if (!authStatus) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas text-body-sm text-muted">
        {t('boot.connecting')}
      </div>
    );
  }

  if (!authStatus.isAuthenticated || pairLinkCode) {
    return (
      <PasskeyGate
        status={authStatus}
        initialPairCode={pairLinkCode}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  const goTopLevel = (target: 'list' | 'codex' | 'status' | 'settings') => navigate({ name: target }, 'replace');
  const pushPermission = pushSupported() ? Notification.permission : 'unsupported';

  return (
    <>
      <DiagnosticReporting route={route} />
      {updateReady && <SwUpdateBanner applying={applyingUpdate} onUpdate={applyUpdate} />}
      {(route.name === 'list' || route.name === 'codex') && (
        <SessionListScreen
          key={route.name}
          section={route.name}
          sessionsLoaded={sessionsLoaded}
          sessions={sessions}
          tmuxRuntime={tmuxRuntime}
          discoveryNotice={discoveryNotice}
          connectionState={connectionState}
          flash={flash}
          onDismissFlash={() => setFlash(null)}
          isInstallable={isInstallable}
          isIosSafari={isIosSafari}
          isInstalled={isInstalled}
          onInstallPwa={() => void promptInstall()}
          watchBySessionId={watchBySessionId}
          globalNotificationsPaused={globalPaused}
          onToggleSessionWatch={(id) => void toggleWatch(id)}
          onRefresh={handleManualRefresh}
          onOpenTask={id => navigate({ name: 'codex-task', id })}
          onOpenSession={handleSelectSession}
          onEditAlias={(session) => openAliasDialog(session)}
          onRequestCloseSession={(session) => openCloseDialog(session)}
          onNewSession={() => navigate({ name: 'new' })}
          onNavigate={goTopLevel}
        />
      )}

      {route.name === 'codex-task' && (
        <CodexTaskScreen
          key={route.id}
          id={route.id}
          back={() => returnToList('codex')}
          onOpenTask={(nextId) => navigate({ name: 'codex-task', id: nextId })}
        />
      )}

      {route.name === 'session' && (
        <SessionScreen
          session={activeSession}
          sessionsLoaded={sessionsLoaded}
          discoveryNotice={discoveryNotice}
          selection={selection}
          lineageSafe={lineageSafe}
          view={route.view}
          onViewChange={view => navigate({ ...route, view }, 'replace')}
          onBack={() => returnToList('list')}
          onChooseAgainProcess={() => activeSession && handleSelectSession(activeSession.id, route.view)}
          onRequestClose={() => activeSession && actionTarget && openCloseDialog(activeSession, actionTarget)}
          notificationWatch={activeSession ? watchBySessionId[activeSession.id] ?? null : null}
          globalNotificationsPaused={globalPaused}
          onToggleNotificationWatch={() => activeSession && void toggleWatch(activeSession.id)}
          nextWaitingSession={otherWaitingSessions[0] ?? null}
          otherWaitingCount={otherWaitingSessions.length}
          onOpenNextWaiting={() => {
            const next = otherWaitingSessions[0];
            if (next) handleSelectSession(next.id);
          }}
          foregroundNotice={foregroundPushNotice}
          onInterruptRun={(key) => handleRawInput({ keys: [key] })}
          messages={messages}
          pendingQuestion={pendingQuestion}
          hasMore={hasMoreHistory}
          loadingOlder={loadingOlder}
          onLoadOlder={loadOlderMessages}
          busyAction={busyAction}
          actionError={actionError}
          skills={sessionSkills}
          skillsLoading={skillsLoading}
          claudeModelCatalog={claudeModelCatalog}
          claudeModelsLoading={claudeModelsLoading}
          onSendTurn={handleSendTurn}
          onSwitchModel={handleSwitchClaudeModel}
          cliOutput={cliOutput}
          onRawInput={handleRawInput}
        />
      )}

      {route.name === 'new' && (
        <NewSessionScreen
          connectionState={connectionState}
          recentDirs={recentDirs}
          onBack={() => returnToList('list')}
          onStarted={handleSessionSpawned}
        />
      )}

      {route.name === 'status' && <StatusScreen onNavigate={goTopLevel} />}

      {route.name === 'settings' && (
        <SettingsScreen
          connectionState={connectionState}
          serverVersion={serverVersion}
          pushEnabled={pushEnabled}
          pushPermission={pushPermission}
          pushError={pushError}
          pushDevice={pushDeviceState}
          onTogglePush={() => void handleTogglePush()}
          onResyncPush={handleResyncPush}
          onNotificationPrefsChanged={() => void refreshWatchStatus()}
          isInstallable={isInstallable}
          isIosSafari={isIosSafari}
          isInstalled={isInstalled}
          onInstallPwa={() => void promptInstall()}
          onLogout={() => void handleLogout()}
          onSessionRevoked={refreshAuthStatus}
          onNavigate={goTopLevel}
        />
      )}

      {aliasDialog && (
        <SessionAliasDialog
          session={aliasDialog.session}
          busy={aliasBusy}
          error={aliasError}
          onSave={handleSaveAlias}
          onCancel={() => {
            setAliasDialog(null);
            setAliasError(null);
          }}
        />
      )}

      {closeDialog && (
        <CloseSessionDialog
          session={closeDialog.session}
          busy={closeBusy}
          error={closeError}
          otherPanesCount={closeDialog.otherPanesCount}
          onConfirm={handleConfirmClose}
          onCancel={() => {
            setCloseDialog(null);
            setCloseError(null);
          }}
        />
      )}
    </>
  );
};

export default App;
