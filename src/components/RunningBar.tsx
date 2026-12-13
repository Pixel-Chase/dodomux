import { useMemo, useState } from 'react';

import { useI18n } from '../i18n/useI18n';
import { deriveRunningStage, type RunningStageTurn } from '../utils/runningStage';

export type StopOption = {
  id: string;
  label: string;
  mono?: boolean;
  onSelect: () => void;
};

const WAVE_BAR_DELAYS_MS = [0, 170, 340, 110] as const;

/**
 * The running indicator and its two-step stop, shared by pane sessions and
 * Codex tasks. Mount it only while the agent runs and key it by the stop
 * target, so a confirmation never carries over to another target. The first
 * option is the primary one. Without options there is no stop control.
 * With `backgroundTasks` the turn has ended and the agent waits on that many
 * background tasks, which names the wait instead of the last turn's stage.
 */
export function RunningBar({
  busy,
  messages,
  stopOptions,
  backgroundTasks = 0,
}: {
  busy?: boolean;
  messages?: readonly RunningStageTurn[];
  stopOptions?: StopOption[];
  backgroundTasks?: number;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const options = stopOptions ?? [];
  // Losing the stop target discards a pending confirmation.
  if (confirming && options.length === 0) setConfirming(false);

  const stage = useMemo(() => deriveRunningStage(messages), [messages]);
  const stageText =
    backgroundTasks > 0
      ? t('convo.running.background', { count: backgroundTasks })
      : stage.kind === 'tool'
        ? t('convo.running.tool', { tool: stage.toolName })
        : stage.kind === 'thinking'
          ? t('convo.running.thinking')
          : stage.kind === 'responding'
            ? t('convo.running.responding')
            : t('convo.running');

  return (
    <div className="space-y-1.5 px-1.5">
      <div className="flex items-center justify-between gap-2">
        <p role="status" aria-live="polite" className="flex min-w-0 items-center gap-2 text-xs font-semibold">
          <span className="inline-flex h-3.5 shrink-0 items-center gap-[2.5px]" aria-hidden="true">
            {WAVE_BAR_DELAYS_MS.map((delayMs, idx) => (
              <span
                key={idx}
                style={{ animationDelay: `${delayMs}ms` }}
                className="dodo-eq-bar h-3.5 w-[2.5px] rounded-full"
              />
            ))}
          </span>
          <span className="dodo-running-shimmer truncate">{stageText}</span>
        </p>
        {options.length > 0 && !confirming && (
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirming(true)}
            className="shrink-0 rounded-full border border-danger/40 bg-danger/10 px-2.5 py-0.5 text-[11px] font-semibold text-danger transition-colors hover:bg-danger/20 disabled:opacity-50"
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
