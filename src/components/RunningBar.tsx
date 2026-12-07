import { useState } from 'react';

import { useI18n } from '../i18n/useI18n';

export type StopOption = {
  id: string;
  label: string;
  mono?: boolean;
  onSelect: () => void;
};

/**
 * The running indicator and its two-step stop, shared by pane sessions and
 * Codex tasks. Mount it only while the agent runs and key it by the stop
 * target, so a confirmation never carries over to another target. The first
 * option is the primary one. Without options there is no stop control.
 */
export function RunningBar({ busy, stopOptions }: { busy?: boolean; stopOptions?: StopOption[] }) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const options = stopOptions ?? [];
  // Losing the stop target discards a pending confirmation.
  if (confirming && options.length === 0) setConfirming(false);

  return (
    <div className="space-y-1.5 px-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-xs font-medium text-success">
          <span className="size-1.5 animate-pulse rounded-full bg-success" aria-hidden="true" />
          {t('convo.running')}
        </p>
        {options.length > 0 && !confirming && (
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirming(true)}
            className="rounded-full border border-danger/40 bg-danger/10 px-2.5 py-0.5 text-[11px] font-semibold text-danger transition-colors hover:bg-danger/20 disabled:opacity-50"
          >
            {t('convo.stopRun')}
          </button>
        )}
      </div>
      {options.length > 0 && confirming && (
        <div
          role="group"
          aria-label={t('convo.stopConfirm')}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface px-3 py-2 text-xs ring-1 ring-danger/35"
        >
          <span className="text-body">{t('convo.stopConfirm')}</span>
          <div className="flex items-center gap-1.5">
            {options.map((option, index) => (
              <button
                key={option.id}
                type="button"
                disabled={busy}
                onClick={() => {
                  setConfirming(false);
                  option.onSelect();
                }}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50 ${
                  index === 0
                    ? 'bg-danger-strong text-white hover:bg-danger-strong/85'
                    : 'bg-soft text-danger hover:bg-danger/20'
                } ${option.mono ? 'font-mono' : ''}`}
              >
                {option.label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="rounded-lg px-2 py-1 text-[11px] text-muted hover:text-ink"
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
