import React, { useEffect, useState } from 'react';

import { useI18n } from '../i18n/useI18n';
import type { DodoSession } from '../types/dodo';

import { MaterialIcon } from './MaterialIcon';
import { ProviderIcon } from './ProviderIcon';

export type AliasSaveResult = {
  ok: boolean;
  alias: string | null;
  tmuxSessionRenamed: boolean;
  syncSkippedReason: 'multi_pane' | 'invalid_tmux_name' | 'duplicate_session_name' | 'rename_failed' | null;
};

type SessionAliasDialogProps = {
  session: DodoSession;
  busy: boolean;
  error: string | null;
  onSave: (alias: string | null, syncTmuxSessionName: boolean) => Promise<AliasSaveResult | null>;
  onCancel: () => void;
};

export const SessionAliasDialog: React.FC<SessionAliasDialogProps> = ({
  session,
  busy,
  error,
  onSave,
  onCancel,
}) => {
  const { t } = useI18n();
  const [value, setValue] = useState(session.alias ?? '');
  const [syncTmux, setSyncTmux] = useState(false);
  const singlePaneWindow = (session.windowSize?.windowPanes ?? 1) <= 1;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = value.trim();
    const result = await onSave(trimmed || null, singlePaneWindow && Boolean(trimmed) && syncTmux);
    if (result?.ok) onCancel();
  };

  const clearAlias = async () => {
    if (busy) return;
    const result = await onSave(null, false);
    if (result?.ok) onCancel();
  };

  return (
    <div
      className="fixed inset-0 z-60 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => !busy && onCancel()}
    >
      <div
        data-bottom-surface="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dodo-alias-dialog-title"
        onClick={(event) => event.stopPropagation()}
        className="pb-safe w-full max-w-md rounded-t-3xl border-t border-line/40 bg-surface px-5 pt-3 sm:rounded-3xl sm:border"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-soft sm:hidden" aria-hidden="true" />
        <div className="flex items-center justify-between gap-2 pb-3">
          <h2 id="dodo-alias-dialog-title" className="font-display text-lg font-bold text-ink">
            {t('alias.title')}
          </h2>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            aria-label={t('common.cancel')}
            className="-mr-1.5 flex size-8 items-center justify-center rounded-full text-muted hover:bg-soft hover:text-ink disabled:opacity-50"
          >
            <MaterialIcon name="close" size={18} />
          </button>
        </div>

        <div className="flex items-center gap-3 rounded-2xl bg-canvas px-3.5 py-3">
          <ProviderIcon provider={session.provider} variant="badge" size={18} className="size-9" />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-ink">{session.title}</p>
            <p className="mt-0.5 truncate font-mono text-xs text-muted">
              {session.tmux.sessionName} · {session.tmux.paneId}
            </p>
          </div>
        </div>

        <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-4 pb-5">
          <div className="space-y-1.5">
            <label htmlFor="dodo-alias-input" className="block text-xs font-medium text-muted">
              {t('alias.label')}
            </label>
            <input
              id="dodo-alias-input"
              type="text"
              autoFocus
              maxLength={60}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={t('alias.placeholder')}
              disabled={busy}
              className="h-12 w-full rounded-2xl border-0 bg-canvas px-4 text-sm text-ink placeholder:text-muted/60 focus:ring-1 focus:ring-mint focus:outline-hidden disabled:opacity-60"
            />
            <p className="px-1 text-[11px] text-muted">{t('alias.hint')}</p>
          </div>

          {singlePaneWindow && (
            <label className="flex cursor-pointer items-start gap-3 rounded-2xl bg-canvas/80 px-3.5 py-3 select-none">
              <input
                type="checkbox"
                checked={syncTmux}
                onChange={(event) => setSyncTmux(event.target.checked)}
                disabled={busy || !value.trim()}
                className="mt-0.5 size-4 accent-mint-strong"
              />
              <span className="min-w-0">
                <span className="block text-xs font-semibold text-ink">{t('alias.syncTmuxTitle')}</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-muted">{t('alias.syncTmuxBody')}</span>
              </span>
            </label>
          )}

          {error && (
            <p role="alert" className="rounded-xl border-l-4 border-danger bg-canvas px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}

          <div className="flex items-center gap-2.5 pt-1">
            {session.alias && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void clearAlias()}
                className="h-11 shrink-0 rounded-2xl bg-soft px-3.5 text-xs font-semibold text-body transition-colors hover:bg-soft/80 hover:text-ink disabled:opacity-50"
              >
                {t('alias.clear')}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={onCancel}
              className="h-11 flex-1 rounded-2xl bg-soft text-sm font-semibold text-ink transition-colors hover:bg-soft/80 disabled:opacity-50"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="h-11 flex-1 rounded-2xl bg-mint-strong text-sm font-semibold text-mint-on transition-all hover:bg-mint active:scale-98 disabled:opacity-50"
            >
              {busy ? t('common.loading') : t('alias.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
