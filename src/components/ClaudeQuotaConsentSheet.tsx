import React, { useEffect } from 'react';

import { useI18n } from '../i18n/useI18n';

import { MaterialIcon } from './MaterialIcon';

/**
 * What turning on the Claude usage capture changes, shown before it is
 * changed. Used by the Status page and by Settings.
 */
export const ClaudeQuotaConsentSheet: React.FC<{
  hooks?: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ hooks, busy, error, onConfirm, onCancel }) => {
  const { t } = useI18n();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  const points = hooks ? [
    t('settings.hooks.config'),
    t('settings.hooks.data'),
    t('settings.hooks.control'),
    t('settings.hooks.remove'),
  ] : [
    t('status.consent.point1'),
    t('status.consent.point2'),
    t('status.consent.point3'),
    t('status.consent.point4'),
    t('status.consent.point5'),
  ];

  return (
    <div
      className="fixed inset-0 z-60 flex items-end justify-center bg-black/65 backdrop-blur-sm"
      onClick={() => !busy && onCancel()}
    >
      <div
        data-bottom-surface="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="claude-quota-consent-title"
        onClick={(event) => event.stopPropagation()}
        className="pb-safe w-full max-w-md rounded-t-3xl border-t border-line/40 bg-surface px-5 pt-3"
      >
        <div className="mx-auto mb-5 h-1 w-10 rounded-full bg-soft" aria-hidden="true" />
        <h2 id="claude-quota-consent-title" className="flex items-center gap-2.5 font-display text-lg font-bold text-ink">
          <MaterialIcon name="verified_user" size={22} className="text-mint" />
          {t(hooks ? 'settings.hooks.title' : 'status.consent.title')}
        </h2>
        <ul className="mt-4 space-y-3">
          {points.map((point) => (
            <li key={point} className="flex items-start gap-3 text-sm leading-relaxed text-body">
              <span className="mt-2 size-1.5 shrink-0 rounded-full bg-mint" aria-hidden="true" />
              <span>{point}</span>
            </li>
          ))}
        </ul>
        {error && (
          <p role="alert" className="mt-4 rounded-xl border-l-4 border-danger bg-canvas px-3 py-2 text-xs text-danger">
            {error}
          </p>
        )}
        <div className="mt-6 mb-4 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="h-12 rounded-2xl border border-line/50 bg-soft text-sm font-semibold text-ink transition-colors hover:bg-soft/80 disabled:opacity-60"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="h-12 rounded-2xl bg-mint-strong text-sm font-semibold text-mint-on transition-colors hover:bg-mint disabled:opacity-60"
          >
            {busy ? t('common.loading') : t('status.consent.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
};
