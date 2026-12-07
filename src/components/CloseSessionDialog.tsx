import React, { useEffect, useState } from 'react';

import { useI18n } from '../i18n/useI18n';
import type { DodoSession } from '../types/dodo';
import { triggerHaptic } from '../utils/haptics';

import { MaterialIcon } from './MaterialIcon';
import { ProviderIcon } from './ProviderIcon';
import { StatusBadge } from './StatusBadge';

export type CloseSessionMode = 'stop-agent' | 'kill-pane' | 'kill-session';

type CloseSessionDialogProps = {
  session: DodoSession;
  busy: boolean;
  error: string | null;
  /** Set when the server refused `kill-session` because other panes live in the same tmux session. */
  otherPanesCount: number | null;
  onConfirm: (mode: CloseSessionMode, allowOtherPanes: boolean) => Promise<boolean>;
  onCancel: () => void;
};

export const CloseSessionDialog: React.FC<CloseSessionDialogProps> = ({
  session,
  busy,
  error,
  otherPanesCount,
  onConfirm,
  onCancel,
}) => {
  const { t } = useI18n();
  const inferredMultiPane = (session.windowSize?.windowPanes ?? 1) > 1;
  const knownOtherPanes = otherPanesCount ?? (inferredMultiPane ? (session.windowSize!.windowPanes! - 1) : 0);
  const isMultiPane = knownOtherPanes > 0;

  const [mode, setMode] = useState<CloseSessionMode>(() => (isMultiPane ? 'kill-pane' : 'kill-session'));
  const [confirmWholeSession, setConfirmWholeSession] = useState(false);

  // If the server discovered other panes in another window, switch default safely to `kill-pane`.
  useEffect(() => {
    if (otherPanesCount !== null && otherPanesCount > 0) {
      setMode('kill-pane');
      setConfirmWholeSession(false);
    }
  }, [otherPanesCount]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  const activeWorkWarning = session.status === 'RUN' || session.status === 'WAIT';

  const handlePrimaryConfirm = async () => {
    if (busy) return;
    triggerHaptic(14);
    const ok = await onConfirm(mode, false);
    if (ok) onCancel();
  };

  const handleKillWholeSession = async () => {
    if (busy || !confirmWholeSession) return;
    triggerHaptic(18);
    const ok = await onConfirm('kill-session', true);
    if (ok) onCancel();
  };

  return (
    <div
      className="fixed inset-0 z-60 flex items-end justify-center bg-black/75 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => !busy && onCancel()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dodo-close-dialog-title"
        onClick={(event) => event.stopPropagation()}
        className="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border-t border-line/40 bg-surface sm:rounded-3xl sm:border"
      >
        <div className="flex flex-col items-center border-b border-line/35 px-5 pt-2.5 pb-3">
          <div className="mb-3 h-1 w-10 rounded-full bg-soft sm:hidden" aria-hidden="true" />
          <div className="flex w-full items-center justify-between gap-2">
            <h2 id="dodo-close-dialog-title" className="font-display text-lg font-bold text-ink">
              {t('close.title')}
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
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4">
          <div className="flex items-center justify-between gap-3 rounded-2xl bg-canvas px-3.5 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <ProviderIcon provider={session.provider} variant="badge" size={18} className="size-10" />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-ink">{session.title}</p>
                <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
                  <span>{t(`agent.${session.provider}`)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-ink">
                    {session.tmux.paneId}
                  </span>
                </p>
              </div>
            </div>
            <StatusBadge status={session.status} size="xs11" />
          </div>

          {activeWorkWarning && (
            <div role="note" className="flex items-start gap-2.5 rounded-2xl border border-pending/35 bg-pending/10 p-3">
              <MaterialIcon name="warning" size={18} className="mt-0.5 shrink-0 text-pending" />
              <p className="text-xs leading-relaxed font-medium text-pending">
                {session.status === 'WAIT' ? t('close.warnWait') : t('close.warnRun')}
              </p>
            </div>
          )}

          <div className="space-y-2.5">
            <p className="px-0.5 text-xs font-medium text-muted">
              {isMultiPane ? t('close.modeHeadingMulti') : t('close.modeHeadingSingle')}
            </p>

            {isMultiPane ? (
              <label
                className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition-colors ${
                  mode === 'kill-pane'
                    ? 'border-mint bg-soft/65'
                    : 'border-line/40 bg-canvas/60 hover:bg-soft/35'
                }`}
              >
                <input
                  type="radio"
                  name="dodoCloseMode"
                  checked={mode === 'kill-pane'}
                  onChange={() => setMode('kill-pane')}
                  disabled={busy}
                  className="mt-0.5 accent-mint-strong"
                />
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-ink">
                    {t('close.mode.killPaneTitle', { pane: session.tmux.paneId })}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted">{t('close.mode.killPaneBody')}</p>
                </div>
              </label>
            ) : (
              <label
                className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition-colors ${
                  mode === 'kill-session'
                    ? 'border-mint bg-soft/65'
                    : 'border-line/40 bg-canvas/60 hover:bg-soft/35'
                }`}
              >
                <input
                  type="radio"
                  name="dodoCloseMode"
                  checked={mode === 'kill-session'}
                  onChange={() => setMode('kill-session')}
                  disabled={busy}
                  className="mt-0.5 accent-mint-strong"
                />
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-ink">{t('close.mode.killSessionTitle')}</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted">{t('close.mode.killSessionBody')}</p>
                </div>
              </label>
            )}

            <label
              className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition-colors ${
                mode === 'stop-agent'
                  ? 'border-mint bg-soft/65'
                  : 'border-line/40 bg-canvas/60 hover:bg-soft/35'
              }`}
            >
              <input
                type="radio"
                name="dodoCloseMode"
                checked={mode === 'stop-agent'}
                onChange={() => setMode('stop-agent')}
                disabled={busy}
                className="mt-0.5 accent-mint-strong"
              />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-ink">{t(session.provider === 'codex' ? 'close.mode.codexTitle' : 'close.mode.stopAgentTitle')}</p>
                <p className="mt-1 text-xs leading-relaxed text-muted">
                  {t(session.provider === 'codex' ? 'close.mode.codexBody' : 'close.mode.stopAgentBody', { agent: t(`agent.${session.provider}`) })}
                </p>
              </div>
            </label>
          </div>

          {isMultiPane && (
            <div className="space-y-3 rounded-2xl border border-danger/35 bg-danger/10 p-3.5">
              <div className="flex items-start gap-2">
                <MaterialIcon name="warning" size={18} className="mt-0.5 shrink-0 text-danger" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-danger">{t('close.highRiskTitle')}</p>
                  <p className="mt-0.5 text-xs text-body">
                    {t('close.highRiskBody', { count: knownOtherPanes })}
                  </p>
                </div>
              </div>
              <label className="flex cursor-pointer items-start gap-2.5 select-none">
                <input
                  type="checkbox"
                  checked={confirmWholeSession}
                  onChange={(event) => setConfirmWholeSession(event.target.checked)}
                  disabled={busy}
                  className="mt-0.5 size-4 accent-danger"
                />
                <span className="text-xs leading-snug text-ink">
                  {t('close.highRiskCheck', { count: knownOtherPanes })}
                </span>
              </label>
              <button
                type="button"
                disabled={busy || !confirmWholeSession}
                onClick={() => void handleKillWholeSession()}
                className="h-9 w-full rounded-xl bg-danger-strong text-xs font-semibold text-white transition-all hover:bg-danger-strong/85 active:scale-98 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy ? t('common.loading') : t('close.highRiskButton')}
              </button>
            </div>
          )}

          {error && (
            <p role="alert" className="rounded-xl border-l-4 border-danger bg-canvas px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
        </div>

        <div data-bottom-surface="close-actions" className="pb-safe flex items-center gap-3 border-t border-line/35 bg-canvas px-5 py-3.5">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="h-11 flex-1 rounded-2xl bg-soft text-sm font-semibold text-ink transition-colors hover:bg-soft/80 disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handlePrimaryConfirm()}
            className="h-11 flex-[1.3] rounded-2xl bg-danger-strong text-sm font-semibold text-white transition-all hover:bg-danger-strong/85 active:scale-98 disabled:opacity-50"
          >
            {busy ? t('common.loading') : t('close.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
};
