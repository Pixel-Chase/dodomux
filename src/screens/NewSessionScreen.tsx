import React, { useEffect, useMemo, useState } from 'react';

import type { CodexRuntimeMode } from '../../shared/external-cli-spawn';
import { AppHeader, BackButton } from '../components/AppHeader';
import { ConnectionPill } from '../components/ConnectionPill';
import { MaterialIcon } from '../components/MaterialIcon';
import { ProviderIcon } from '../components/ProviderIcon';
import type { SocketConnectionState } from '../hooks/useDodoSocket';
import { useI18n } from '../i18n/useI18n';
import type { ProviderKind } from '../types/dodo';
import { apiFetch } from '../utils/dodoApi';
import {
  currentBrowseDirLabel,
  dirSuggestionPrefix,
  displayHomePath,
  mapSpawnErrorKey,
  parentBrowsePath,
  spawnSessionName,
} from '../utils/spawnForm';

export type SpawnedSessionResult = {
  sessionId: string | null;
  tmuxName: string;
  cwd: string;
  cli: ProviderKind;
  hasPrompt: boolean;
  codexRuntime?: CodexRuntimeMode;
};

type NewSessionScreenProps = {
  connectionState: SocketConnectionState;
  recentDirs?: string[];
  onBack: () => void;
  /** Resolves once the new session has been navigated to (or queued for list refresh). */
  onStarted: (result: SpawnedSessionResult) => void | Promise<void>;
};

const AGENTS: ReadonlyArray<{ id: ProviderKind; sub: 'new.claudeSub' | 'new.codexSub' }> = [
  { id: 'claude', sub: 'new.claudeSub' },
  { id: 'codex', sub: 'new.codexSub' },
];

const SUGGESTION_DELAY_MS = 180;

type SpawnApiResponse = {
  data?: {
    ok?: boolean;
    tmuxName?: string;
    cwd?: string;
    cli?: ProviderKind;
    hasPrompt?: boolean;
    sessionId?: string;
  };
};

type DirSuggestionsResponse = {
  data?: {
    home?: string;
    suggestions?: string[];
    fullAccessEnabled?: boolean;
  };
};

export const NewSessionScreen: React.FC<NewSessionScreenProps> = ({
  connectionState,
  recentDirs = [],
  onBack,
  onStarted,
}) => {
  const { t } = useI18n();
  const [agent, setAgent] = useState<ProviderKind>('claude');
  const [codexRuntime, setCodexRuntime] = useState<CodexRuntimeMode>('standalone');
  const [cwd, setCwd] = useState('');
  const [initialTask, setInitialTask] = useState('');
  const [fullAccess, setFullAccess] = useState(false);
  const [fullAccessEnabled, setFullAccessEnabled] = useState(true);
  const [homeDir, setHomeDir] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Load initial home directory + capability flags once on mount so absolute
  // recent paths format cleanly even before the user types.
  useEffect(() => {
    let active = true;
    apiFetch<DirSuggestionsResponse>('/api/providers/fs/dir-suggestions?prefix=')
      .then((res) => {
        if (!active) return;
        if (typeof res.data?.home === 'string') setHomeDir(res.data.home);
        if (typeof res.data?.fullAccessEnabled === 'boolean') {
          setFullAccessEnabled(res.data.fullAccessEnabled);
          if (!res.data.fullAccessEnabled) setFullAccess(false);
        }
        setSuggestions(res.data?.suggestions ?? []);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Folder completion under the home directory; supports `~/…`, relative, and
  // absolute paths inside `$HOME`.
  useEffect(() => {
    const prefix = dirSuggestionPrefix(cwd, homeDir);
    if (prefix === null) {
      setSuggestions([]);
      return undefined;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      apiFetch<DirSuggestionsResponse>(
        `/api/providers/fs/dir-suggestions?prefix=${encodeURIComponent(prefix)}`,
      )
        .then((res) => {
          if (!active) return;
          if (typeof res.data?.home === 'string') setHomeDir(res.data.home);
          if (typeof res.data?.fullAccessEnabled === 'boolean') {
            setFullAccessEnabled(res.data.fullAccessEnabled);
          }
          setSuggestions(res.data?.suggestions ?? []);
        })
        .catch(() => {
          if (active) setSuggestions([]);
        });
    }, SUGGESTION_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [cwd, homeDir]);

  const normalizedCwdDisplay = useMemo(
    () => (cwd.trim() ? displayHomePath(cwd, homeDir) : ''),
    [cwd, homeDir],
  );

  const recentChips = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ key: string; label: string; value: string }> = [];
    for (const dir of recentDirs) {
      const formatted = displayHomePath(dir, homeDir);
      if (seen.has(formatted)) continue;
      seen.add(formatted);
      items.push({ key: dir, label: formatted, value: formatted });
      if (items.length >= 6) break;
    }
    return items;
  }, [recentDirs, homeDir]);

  const parentPath = useMemo(() => parentBrowsePath(cwd, homeDir), [cwd, homeDir]);
  const browseLabel = useMemo(() => currentBrowseDirLabel(cwd, homeDir), [cwd, homeDir]);

  const ready = cwd.trim().length > 0;

  const start = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!cwd.trim() || starting) return;
    setStarting(true);
    setError(null);
    const trimmedPrompt = initialTask.trim();
    const tmuxName = spawnSessionName(agent, cwd, Math.random().toString(36).slice(2));
    try {
      const response = await apiFetch<SpawnApiResponse>('/api/providers/sessions/external/spawn', {
        method: 'POST',
        body: JSON.stringify({
          cli: agent,
          ...(agent === 'codex' ? { codexRuntime } : {}),
          cwd: cwd.trim(),
          name: tmuxName,
          ...(fullAccessEnabled && fullAccess ? { fullAccess: true } : {}),
          ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        }),
      });
      await onStarted({
        sessionId: response.data?.sessionId ?? null,
        tmuxName: response.data?.tmuxName ?? tmuxName,
        cwd: response.data?.cwd ?? cwd.trim(),
        cli: agent,
        ...(agent === 'codex' ? { codexRuntime } : {}),
        hasPrompt: Boolean(trimmedPrompt),
      });
    } catch (err) {
      const coded = err as Error & { code?: string };
      const mappedKey = mapSpawnErrorKey(coded?.code);
      setError(mappedKey ? t(mappedKey) : (err instanceof Error ? err.message : t('new.failed')));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <AppHeader
        left={
          <div className="flex min-w-0 items-center gap-3">
            <BackButton onClick={onBack} />
            <h1 className="truncate font-display text-[19px] font-bold tracking-tight text-ink">
              {t('new.title')}
            </h1>
          </div>
        }
        right={<ConnectionPill state={connectionState} variant="muted" />}
      />

      <form
        onSubmit={(event) => void start(event)}
        className="mx-auto flex w-full max-w-md flex-1 flex-col gap-6 px-5 pt-4 pb-10 md:max-w-2xl"
      >
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold tracking-wide text-muted uppercase">{t('new.agent')}</span>
            <span className="text-xs font-medium text-mint">{t('new.required')}</span>
          </div>
          <div role="radiogroup" aria-label={t('new.agent')} className="grid grid-cols-2 gap-3">
            {AGENTS.map(({ id, sub }) => {
              const selected = agent === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setAgent(id)}
                  className={`flex flex-col items-start gap-3 rounded-2xl p-4 text-left transition-all active:scale-98 ${
                    selected
                      ? 'border-2 border-mint bg-mint/10 shadow-xs'
                      : 'border border-line/55 bg-surface hover:bg-soft/70'
                  }`}
                >
                  <div className="flex w-full items-center justify-between">
                    <ProviderIcon
                      provider={id}
                      variant="badge"
                      size={20}
                      className="size-9"
                    />
                    <MaterialIcon
                      name="check_circle"
                      size={20}
                      filled={selected}
                      className={selected ? 'text-mint' : 'text-muted opacity-0'}
                    />
                  </div>
                  <div>
                    <p className="font-display text-base font-semibold text-ink">{t(`agent.${id}`)}</p>
                    <p className="mt-0.5 text-xs text-muted">{t(sub)}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {agent === 'codex' && (
          <label className="block space-y-2 text-sm text-body">
            <span className="font-semibold">{t('new.runtime')}</span>
            <select value={codexRuntime} onChange={(event) => setCodexRuntime(event.target.value === 'shared' ? 'shared' : 'standalone')}
              className="block h-12 w-full rounded-2xl bg-surface px-4 text-ink">
              <option value="standalone">{t('new.runtime.standalone')}</option>
              <option value="shared">{t('new.runtime.shared')}</option>
            </select>
            <span className="block text-xs text-muted">{t(codexRuntime === 'shared' ? 'new.runtime.sharedHelp' : 'new.runtime.standaloneHelp')}</span>
          </label>
        )}

        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <label htmlFor="dodo-spawn-cwd" className="block text-xs font-semibold tracking-wide text-muted uppercase">
              {t('new.cwd')}
            </label>
            <span className="text-xs font-medium text-mint">{t('new.required')}</span>
          </div>
          <div className="relative flex items-center">
            <MaterialIcon
              name="folder_open"
              size={20}
              className="pointer-events-none absolute left-4 text-mint"
            />
            <input
              id="dodo-spawn-cwd"
              value={cwd}
              onChange={(event) => {
                setCwd(event.target.value);
                if (error) setError(null);
              }}
              placeholder={t('new.cwdPlaceholder')}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              className="h-12 w-full rounded-2xl border-0 bg-surface pr-4 pl-12 font-mono text-caption text-ink placeholder:text-muted focus:ring-1 focus:ring-mint/60 focus:outline-hidden"
            />
          </div>
          <p className="px-1 text-xs text-muted">{t('new.cwdHint')}</p>

          {recentChips.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <p className="px-1 text-[11px] font-medium text-muted">{t('new.recentDirs')}</p>
              <div className="flex flex-wrap gap-1.5">
                {recentChips.map((chip) => {
                  const active = normalizedCwdDisplay === chip.value;
                  return (
                    <button
                      key={chip.key}
                      type="button"
                      onClick={() => {
                        setCwd(chip.value);
                        if (error) setError(null);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 font-mono text-xs transition-all active:scale-95 ${
                        active
                          ? 'bg-soft text-mint ring-1 ring-mint/60'
                          : 'bg-surface text-body hover:bg-soft hover:text-ink'
                      }`}
                    >
                      <MaterialIcon name="history" size={14} className={active ? 'text-mint' : 'text-muted'} />
                      <span>{chip.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {(suggestions.length > 0 || parentPath !== null) && (
            <div className="space-y-1.5 pt-1">
              <p className="px-1 text-[11px] font-medium text-muted">
                {t('new.browseDirs', { dir: browseLabel })}
              </p>
              <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                {parentPath !== null && (
                  <button
                    type="button"
                    onClick={() => {
                      setCwd(parentPath);
                      if (error) setError(null);
                    }}
                    className="inline-flex items-center gap-1 rounded-full bg-soft/70 px-2.5 py-1.5 font-mono text-xs text-mint transition-colors hover:bg-soft active:scale-95"
                  >
                    <span>..</span>
                    <span className="font-sans text-[11px] text-muted">{t('new.parentDir')}</span>
                  </button>
                )}
                {suggestions.slice(0, 18).map((folder) => {
                  const fullLabel = displayHomePath(folder, homeDir);
                  const shortName = folder.split('/').pop() ?? folder;
                  return (
                    <button
                      key={folder}
                      type="button"
                      title={fullLabel}
                      onClick={() => {
                        setCwd(`${fullLabel}/`);
                        if (error) setError(null);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1.5 font-mono text-xs text-body transition-colors hover:bg-soft hover:text-ink active:scale-95"
                    >
                      <MaterialIcon name="folder_open" size={14} className="text-muted" />
                      <span>{shortName}/</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        <section className="space-y-2.5">
          <label htmlFor="dodo-spawn-task" className="block text-xs font-semibold tracking-wide text-muted uppercase">
            {t('new.task')}
          </label>
          <textarea
            id="dodo-spawn-task"
            rows={3}
            value={initialTask}
            onChange={(event) => {
              setInitialTask(event.target.value);
              if (error) setError(null);
            }}
            placeholder={t('new.taskPlaceholder')}
            className="w-full resize-none rounded-2xl border-0 bg-surface p-4 text-sm text-ink placeholder:text-muted focus:ring-1 focus:ring-mint/60 focus:outline-hidden"
          />
        </section>

        {fullAccessEnabled && (
          <section>
            <button
              type="button"
              role="switch"
              aria-checked={fullAccess}
              onClick={() => setFullAccess((value) => !value)}
              className={`flex w-full items-start justify-between gap-3 rounded-2xl p-4 text-left transition-all ${
                fullAccess
                  ? 'bg-surface ring-1 ring-pending/70'
                  : 'bg-surface hover:bg-soft/60'
              }`}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-1.5">
                  {fullAccess && <MaterialIcon name="warning" size={15} className="shrink-0 text-pending" />}
                  <span className={`text-sm font-semibold ${fullAccess ? 'text-pending' : 'text-ink'}`}>
                    {t('new.fullAccess.title')}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-muted">
                  {agent === 'claude' ? t('new.fullAccess.claudeBody') : t('new.fullAccess.codexBody')}
                </p>
              </div>
              <span
                aria-hidden="true"
                className={`mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                  fullAccess ? 'bg-pending' : 'bg-canvas'
                }`}
              >
                <span
                  className={`size-5 rounded-full transition-transform ${
                    fullAccess ? 'translate-x-5 bg-canvas' : 'translate-x-0 bg-muted'
                  }`}
                />
              </span>
            </button>
          </section>
        )}

        {starting && (
          <div role="status" className="flex items-center gap-3 rounded-2xl border-l-4 border-mint bg-surface p-4 text-sm text-mint">
            <MaterialIcon name="progress_activity" className="shrink-0 animate-spin" />
            <p>{t('new.starting', { agent: t(`agent.${agent}`) })}</p>
          </div>
        )}
        {error && (
          <div role="alert" className="flex items-start gap-3 rounded-2xl border-l-4 border-danger bg-surface p-4 text-sm text-danger">
            <MaterialIcon name="warning" className="mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold">{t('new.failed')}</p>
              <p className="mt-0.5 wrap-break-word">{error}</p>
            </div>
          </div>
        )}

        <section className="mt-auto space-y-4 pt-1">
          <button
            type="submit"
            disabled={!ready || starting}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-mint-strong text-[15px] font-semibold text-mint-on transition-all hover:bg-mint active:scale-98 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <MaterialIcon name="rocket_launch" size={20} />
            <span>{t('new.start')}</span>
          </button>

          <p className="flex items-center justify-center gap-1.5 text-center text-xs text-muted">
            <MaterialIcon name="info" size={15} className="shrink-0 text-cyan-signal" />
            <span>
              {t('new.infoPrefix')} <span className="font-mono text-ink">tmux</span> {t('new.infoSuffix')}
            </span>
          </p>
        </section>
      </form>
    </div>
  );
};
