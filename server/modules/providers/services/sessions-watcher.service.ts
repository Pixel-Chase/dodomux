import os from 'node:os';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import chokidar, { type ChokidarOptions, type FSWatcher } from 'chokidar';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { generateDisplayName } from '@/modules/projects/index.js';
import { sessionSynchronizerService } from '@/modules/providers/services/session-synchronizer.service.js';
import {
  PERIODIC_SESSION_INDEX_PROVIDERS,
  reconcilePeriodicSessionIndex,
  reconcileSessionIndexFiles,
  sessionIndexScanScope,
} from '@/modules/providers/services/session-indexing-reconciliation.js';
import {
  createSessionIndexingScheduler,
  INDEXING_MAX_ACTIVE,
  INDEXING_MAX_PENDING_PER_PROVIDER,
  type SessionIndexingDiagnostics,
  type SessionIndexReconciliationMode,
} from '@/modules/providers/services/session-indexing-scheduler.js';
import { WS_OPEN_STATE, connectedClients } from '@/modules/websocket/index.js';
import type { LLMProvider } from '@/shared/types.js';

import { readProductEnv } from '../../../../shared/product-env.js';

import { markTranscriptChanged } from './transcript-change.service.js';

type WatcherEventType = 'add' | 'change';

const PROVIDER_WATCH_PATHS: Array<{ provider: LLMProvider; rootPath: string }> = [
  {
    provider: 'claude',
    rootPath: path.join(os.homedir(), '.claude', 'projects'),
  },
  {
    provider: 'codex',
    rootPath: path.join(os.homedir(), '.codex', 'sessions'),
  },
];

const WATCHER_IGNORED_PATTERNS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/*.tmp',
  '**/*.swp',
  '**/.DS_Store',
];

export function sessionWatchOptions(_provider: LLMProvider, _rootPath: string): Pick<ChokidarOptions, 'ignored' | 'depth'> {
  return { ignored: WATCHER_IGNORED_PATTERNS, depth: 6 };
}

const PROJECTS_UPDATE_DEBOUNCE_MS = 500;
const PROJECTS_UPDATE_MAX_WAIT_MS = 2_000;
const WATCHER_FALLBACK_RECONCILE_MS = 60_000;

const watchers: FSWatcher[] = [];
let sessionWatchersClosing = false;

type PendingWatcherUpdate = {
  providers: Set<LLMProvider>;
  changeTypes: Set<WatcherEventType>;
  /**
   * Provider-native session ids reported by the synchronizers are grouped by
   * provider so ids shared by different providers remain distinct.
   */
  updatedSessionIdsByProvider: Map<LLMProvider, Set<string>>;
};

let pendingWatcherUpdate: PendingWatcherUpdate | null = null;
let pendingWatcherUpdateStartedAt: number | null = null;
let pendingWatcherFlushTimer: ReturnType<typeof setTimeout> | null = null;
let watcherRefreshInFlight = false;
let watcherRescheduleAfterRefresh = false;
let watcherFallbackTimer: ReturnType<typeof setInterval> | null = null;
const INDEXING_PROVIDERS = PROVIDER_WATCH_PATHS.map(({ provider }) => provider);
let indexingScheduler: ReturnType<typeof createSessionIndexingScheduler> | null = null;

/** Bounded cached metadata only: no scan, paths, session identities, or I/O. */
export function getSessionIndexingDiagnostics(): SessionIndexingDiagnostics {
  return indexingScheduler?.diagnostics() ?? {
    pending: 0, active: 0, reconciling: 0, reconciliationPending: 0,
    maxPending: INDEXING_PROVIDERS.length * INDEXING_MAX_PENDING_PER_PROVIDER,
    maxActive: INDEXING_MAX_ACTIVE, overflowed: 0, failures: 0, closed: true,
  };
}

/**
 * Filters watcher events to provider-specific session artifact file types.
 */
function isWatcherTargetFile(_provider: LLMProvider, filePath: string): boolean {
  return filePath.endsWith('.jsonl');
}

function providerSessionIdForIndexed(
  provider: LLMProvider,
  indexedSessionId: string,
): string {
  const session = sessionsDb.getSessionById(indexedSessionId);
  return session?.provider === provider && session.provider_session_id
    ? session.provider_session_id
    : indexedSessionId;
}

function clearPendingWatcherFlushTimer(): void {
  if (pendingWatcherFlushTimer) {
    clearTimeout(pendingWatcherFlushTimer);
    pendingWatcherFlushTimer = null;
  }
}

function schedulePendingWatcherFlush(): void {
  if (!pendingWatcherUpdate) {
    return;
  }

  const now = Date.now();
  if (pendingWatcherUpdateStartedAt === null) {
    pendingWatcherUpdateStartedAt = now;
  }

  const elapsed = now - pendingWatcherUpdateStartedAt;
  const remainingMaxWait = Math.max(0, PROJECTS_UPDATE_MAX_WAIT_MS - elapsed);
  const delay = Math.min(PROJECTS_UPDATE_DEBOUNCE_MS, remainingMaxWait);

  clearPendingWatcherFlushTimer();
  pendingWatcherFlushTimer = setTimeout(() => {
    void flushPendingWatcherUpdate();
  }, delay);
}

function queuePendingWatcherUpdate(
  eventType: WatcherEventType,
  provider: LLMProvider,
  updatedSessionId: string | null
): void {
  if (!pendingWatcherUpdate) {
    pendingWatcherUpdate = {
      providers: new Set<LLMProvider>(),
      changeTypes: new Set<WatcherEventType>(),
      updatedSessionIdsByProvider: new Map<LLMProvider, Set<string>>(),
    };
  }

  pendingWatcherUpdate.providers.add(provider);
  pendingWatcherUpdate.changeTypes.add(eventType);
  if (updatedSessionId) {
    const updatedSessionIds = pendingWatcherUpdate.updatedSessionIdsByProvider.get(provider);
    if (updatedSessionIds) {
      updatedSessionIds.add(updatedSessionId);
    } else {
      pendingWatcherUpdate.updatedSessionIdsByProvider.set(provider, new Set([updatedSessionId]));
    }
  }

  schedulePendingWatcherFlush();
}

/**
 * Builds one `session_upserted` delta event for a provider-native session id.
 *
 * The event carries everything a sidebar needs to upsert the session in place
 * (session summary plus owning-project metadata), so clients never need a full
 * project-list refetch when a transcript file changes on disk. Returns `null`
 * when the id cannot be resolved to an indexed session row.
 */
async function buildSessionUpsertedEvent(
  provider: LLMProvider,
  updatedProviderSessionId: string
): Promise<string | null> {
  const row = sessionsDb.getSessionByProviderSessionId(provider, updatedProviderSessionId)
    ?? sessionsDb.getSessionById(updatedProviderSessionId);
  if (!row) {
    return null;
  }

  const projectPath = row.project_path;
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  const displayName = project?.custom_project_name?.trim()
    ? project.custom_project_name
    : await generateDisplayName(path.basename(projectPath ?? '') || (projectPath ?? ''), projectPath);

  return JSON.stringify({
    kind: 'session_upserted',
    sessionId: row.session_id,
    provider: row.provider,
    session: {
      id: row.session_id,
      summary: row.custom_name || '',
      messageCount: 0,
      lastActivity: row.updated_at ?? row.created_at ?? new Date().toISOString(),
    },
    project: project
      ? {
        projectId: project.project_id,
        path: project.project_path,
        fullPath: project.project_path,
        displayName,
        isStarred: Boolean(project.isStarred),
      }
      : null,
    timestamp: new Date().toISOString(),
  });
}

async function flushPendingWatcherUpdate(): Promise<void> {
  clearPendingWatcherFlushTimer();

  if (!pendingWatcherUpdate) {
    return;
  }

  if (watcherRefreshInFlight) {
    watcherRescheduleAfterRefresh = true;
    return;
  }

  const queuedUpdate = pendingWatcherUpdate;
  pendingWatcherUpdate = null;
  pendingWatcherUpdateStartedAt = null;
  watcherRefreshInFlight = true;

  try {
    // Per-session deltas instead of full project snapshots: an upsert of one
    // session can never clobber unrelated client state, so the frontend needs
    // no "suppress updates while a run is active" protection logic.
    const events: string[] = [];
    for (const [provider, updatedSessionIds] of queuedUpdate.updatedSessionIdsByProvider) {
      for (const updatedSessionId of updatedSessionIds) {
        const event = await buildSessionUpsertedEvent(provider, updatedSessionId);
        if (event) {
          events.push(event);
        }
      }
    }

    if (events.length > 0) {
      connectedClients.forEach(client => {
        if (client.readyState === WS_OPEN_STATE) {
          for (const event of events) {
            client.send(event);
          }
        }
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Session watcher refresh failed while broadcasting session_upserted', { error: message });
  } finally {
    watcherRefreshInFlight = false;

    if (pendingWatcherUpdate || watcherRescheduleAfterRefresh) {
      watcherRescheduleAfterRefresh = false;
      schedulePendingWatcherFlush();
    }
  }
}

/**
 * Handles file watcher updates and triggers provider file-level synchronization.
 */
async function onUpdate(
  eventType: WatcherEventType,
  filePath: string,
  provider: LLMProvider,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted || sessionWatchersClosing) {
    return;
  }
  if (!isWatcherTargetFile(provider, filePath)) {
    return;
  }
  try {
    const result = await sessionSynchronizerService.synchronizeProviderFile(
      provider,
      filePath,
      signal
    );
    if (signal?.aborted) {
      return;
    }
    if (!result.indexed) {
      return;
    }
    markTranscriptChanged(
      provider,
      result.sessionId
        ? providerSessionIdForIndexed(provider, result.sessionId)
        : null,
    );

    queuePendingWatcherUpdate(eventType, provider, result.sessionId);
  } catch (error) {
    if (signal?.aborted) {
      return;
    }
    markTranscriptChanged(provider);
    // The scheduler records bounded failure metadata and retries reconciliation.
    // Provider errors can include private transcript paths; never log them here.
    throw error;
  }
}

function queueFileUpdate(
  eventType: WatcherEventType,
  filePath: string,
  provider: LLMProvider,
  signal?: AbortSignal,
): void {
  if (sessionWatchersClosing || !isWatcherTargetFile(provider, filePath) || signal?.aborted) return;
  indexingScheduler?.enqueue({ eventType, filePath, provider, signal });
}

async function* reconcileProviderIndex(
  provider: LLMProvider,
  signal: AbortSignal,
  mode: SessionIndexReconciliationMode,
): AsyncGenerator<void> {
  if (mode === 'incremental') {
    yield* reconcilePeriodicSessionIndex({
      provider, signal,
      reconcile: (target, abortSignal) => sessionSynchronizerService.reconcileProvider(target, abortSignal),
      onIndexed: (target, sessionId) => {
        markTranscriptChanged(target, providerSessionIdForIndexed(target, sessionId));
        queuePendingWatcherUpdate('change', target, sessionId);
      },
    });
    return;
  }
  const roots = PROVIDER_WATCH_PATHS.filter((entry) => entry.provider === provider).map((entry) => entry.rootPath);
  // A streaming file walk recovers dropped watcher events without a timestamp cursor.
  yield* reconcileSessionIndexFiles({
    ...sessionIndexScanScope(provider, roots),
    signal,
    isTarget: (filePath) => isWatcherTargetFile(provider, filePath),
    index: (filePath) => onUpdate('change', filePath, provider, signal),
  });
}

function startWatcherFallbackPass(): void {
  if (sessionWatchersClosing) return;
  for (const provider of PERIODIC_SESSION_INDEX_PROVIDERS) {
    indexingScheduler?.requestReconciliation(provider, 'incremental');
  }
}

/**
 * Starts provider filesystem watchers and performs initial DB synchronization.
 */
export async function initializeSessionsWatcher(): Promise<void> {
  console.log('Setting up session watchers');
  if (indexingScheduler) return;
  sessionWatchersClosing = false;
  const scheduler = createSessionIndexingScheduler({
    providers: INDEXING_PROVIDERS,
    paused: true,
    run: (update, signal) => onUpdate(update.eventType, update.filePath, update.provider, signal),
    reconcile: reconcileProviderIndex,
  });
  indexingScheduler = scheduler;

  const initialSync = await sessionSynchronizerService.synchronizeSessions();
  if (sessionWatchersClosing || indexingScheduler !== scheduler) return;
  scheduler.start();
  console.log('Initial session synchronization complete', {
    processedByProvider: initialSync.processedByProvider,
    failures: initialSync.failures,
  });

  for (const { provider, rootPath } of PROVIDER_WATCH_PATHS) {
    try {
      await fsPromises.mkdir(rootPath, { recursive: true });
      if (sessionWatchersClosing || indexingScheduler !== scheduler) return;

      const watcher = chokidar.watch(rootPath, {
        ...sessionWatchOptions(provider, rootPath),
        persistent: true,
        ignoreInitial: true,
        followSymlinks: false,
        usePolling: readProductEnv('SESSION_WATCH_POLLING') === '1',
        interval: 6_000,
        binaryInterval: 6_000,
      });

      watcher
        .on('add', (filePath: string) => {
          queueFileUpdate('add', filePath, provider);
        })
        .on('change', (filePath: string) => {
          queueFileUpdate('change', filePath, provider);
        })
        .on('error', (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const remedy = message.includes('ENOSPC')
            ? ' (inotify watch exhaustion — raise fs.inotify.max_user_watches; transcript updates fall back to the 60s reconcile pass)'
            : '';
          console.error(`Session watcher error for provider "${provider}"${remedy}`, { error: message });
        });

      watchers.push(watcher);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to initialize session watcher for provider "${provider}"`, {
        rootPath,
        error: message,
      });
    }
  }

  if (!watcherFallbackTimer) {
    watcherFallbackTimer = setInterval(startWatcherFallbackPass, WATCHER_FALLBACK_RECONCILE_MS);
    watcherFallbackTimer.unref?.();
  }
}

/**
 * Stops all active provider session watchers.
 */
export async function closeSessionsWatcher(): Promise<void> {
  sessionWatchersClosing = true;
  clearPendingWatcherFlushTimer();
  const scheduler = indexingScheduler;
  const indexingCloseTask = scheduler?.close();
  if (watcherFallbackTimer) {
    clearInterval(watcherFallbackTimer);
    watcherFallbackTimer = null;
  }
  await Promise.all([
    ...watchers.map(async (watcher) => {
      try {
        await watcher.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Failed to close session watcher', { error: message });
      }
    }),
    indexingCloseTask,
  ]);
  watchers.length = 0;
  pendingWatcherUpdate = null;
  pendingWatcherUpdateStartedAt = null;
  watcherRefreshInFlight = false;
  watcherRescheduleAfterRefresh = false;
  if (indexingScheduler === scheduler) indexingScheduler = null;
}
