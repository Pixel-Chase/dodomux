import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useI18n } from '../i18n/useI18n';
import type { PendingPrompt } from '../types/dodo';
import { triggerHaptic } from '../utils/haptics';
import type { PromptOptionDetail } from '../utils/promptOptionDetails';
import { parseReviewSummary } from '../utils/reviewSummary';

import { MaterialIcon } from './MaterialIcon';

/**
 * Approval / plan / question card rendered inline with left amber accent bar.
 * Tapping an option sends that exact menu choice to the verified tmux pane;
 * the server refuses the answer if the menu on screen changed meanwhile.
 */

type PromptPanelProps = {
  prompt: PendingPrompt;
  busy: boolean;
  /** True after the "type your own" option was chosen and the agent awaits text. */
  customInputActive: boolean;
  onAnswer: (choices: number[]) => Promise<void>;
  onSubmitCustom: (message: string) => Promise<void>;
  /**
   * Per option, from the verified transcript's matching AskUserQuestion call:
   * descriptions the screen hides and the previews it shows only one at a time.
   */
  optionDetails?: PromptOptionDetail[] | null;
};

const KIND_META = {
  approval: { label: 'prompt.approval', icon: 'warning' },
  plan: { label: 'prompt.plan', icon: 'assignment' },
  question: { label: 'prompt.question', icon: 'help' },
  review: { label: 'prompt.review', icon: 'check_circle' },
} as const;

function isRejectLabel(label: string): boolean {
  return /^(no|deny|reject|cancel|don't|do not|disallow|abort)\b/i.test(label.trim());
}

function optionTone(label: string, index: number): string {
  if (isRejectLabel(label)) {
    return 'bg-soft text-danger hover:bg-danger/20';
  }
  return index === 0
    ? 'bg-mint-strong text-mint-on hover:bg-mint'
    : 'bg-soft text-ink hover:bg-soft/80';
}

export const PromptPanel: React.FC<PromptPanelProps> = ({
  prompt,
  busy,
  customInputActive,
  onAnswer,
  onSubmitCustom,
  optionDetails = null,
}) => {
  const { t } = useI18n();
  const [showBody, setShowBody] = useState(false);
  const [checked, setChecked] = useState<number[]>(prompt.checkedChoiceNumbers);
  const [customText, setCustomText] = useState('');
  const customTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const meta = KIND_META[prompt.kind];

  useLayoutEffect(() => {
    const el = customTextareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(Math.max(44, el.scrollHeight), 160)}px`;
  }, [customText, customInputActive]);
  // A review's body is the answers about to be submitted: show them, not a "details" toggle.
  const review = prompt.kind === 'review' ? parseReviewSummary(prompt.body) : null;

  useEffect(() => {
    setChecked(prompt.checkedChoiceNumbers);
    setShowBody(false);
    setCustomText('');
  }, [prompt.id, prompt.checkedChoiceNumbers]);

  const submitChoices = (choices: number[]) => {
    triggerHaptic(12);
    void onAnswer(choices);
  };

  const toggle = (choice: number) =>
    setChecked((prev) => (prev.includes(choice) ? prev.filter((value) => value !== choice) : [...prev, choice]));

  const descriptionOf = (index: number) => prompt.options[index]?.description ?? optionDetails?.[index]?.description;

  // A question with two plain options (a preview question hides its
  // descriptions) is still a question, never a yes/no approval.
  const isBinaryApproval =
    prompt.kind !== 'question' &&
    !prompt.multiSelect &&
    prompt.customOptionNumber === null &&
    prompt.options.length === 2 &&
    prompt.options.every((opt) => !opt.description);

  return (
    <section
      aria-label={t(meta.label)}
      className="space-y-4 rounded-2xl border-l-4 border-pending bg-surface p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <MaterialIcon name={meta.icon} size={19} className="shrink-0 text-pending" />
          <h2 className="font-display text-base font-semibold text-pending">{t(meta.label)}</h2>
        </div>
        <span className="shrink-0 text-[11px] font-semibold text-pending">{t('prompt.needsAnswer')}</span>
      </div>

      {prompt.kind !== 'review' && (
        <p className="text-[15px] leading-relaxed wrap-break-word text-ink">{prompt.question || prompt.title}</p>
      )}

      {review ? (
        <div className="space-y-2.5">
          {review.warning && (
            <p className="flex items-center gap-1.5 text-xs font-semibold text-pending">
              <MaterialIcon name="warning" size={15} className="shrink-0" />
              {review.warning}
            </p>
          )}
          <dl className="space-y-2 rounded-xl bg-canvas p-3.5">
            {review.items.map((item, index) => (
              <div key={index} className="min-w-0">
                <dt className="text-xs wrap-break-word text-muted">{item.question}</dt>
                <dd className="text-sm font-semibold wrap-break-word text-ink">{item.answer}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : prompt.kind === 'review' && prompt.body ? (
        <pre className="max-h-48 overflow-auto rounded-xl bg-canvas p-3 font-mono text-xs wrap-break-word whitespace-pre-wrap text-body">
          {prompt.body}
        </pre>
      ) : prompt.body && (
        <div>
          <button
            type="button"
            aria-expanded={showBody}
            onClick={() => setShowBody((value) => !value)}
            className="flex min-h-8 items-center gap-1 text-xs font-semibold text-muted hover:text-ink"
          >
            {showBody ? <MaterialIcon name="expand_more" size={16} /> : <MaterialIcon name="chevron_right" size={16} />}
            {t('prompt.details')}
          </button>
          {showBody && (
            <pre className="mt-1.5 max-h-48 overflow-auto rounded-xl bg-canvas p-3 font-mono text-xs wrap-break-word whitespace-pre-wrap text-body">
              {prompt.body}
            </pre>
          )}
        </div>
      )}

      {customInputActive ? (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (customText.trim()) void onSubmitCustom(customText.trim());
          }}
        >
          <label htmlFor="dodo-custom-answer" className="sr-only">{t('prompt.answerLabel')}</label>
          <textarea
            ref={customTextareaRef}
            id="dodo-custom-answer"
            rows={1}
            autoFocus
            value={customText}
            onChange={(event) => setCustomText(event.target.value)}
            placeholder={t('prompt.answerPlaceholder')}
            disabled={busy}
            className="min-h-11 min-w-0 flex-1 resize-none rounded-xl border-0 bg-canvas px-3.5 py-3 text-sm leading-5 text-ink placeholder:text-muted focus:ring-1 focus:ring-mint focus:outline-hidden"
          />
          <button
            type="submit"
            disabled={busy || !customText.trim()}
            className="h-11 shrink-0 rounded-xl bg-mint-strong px-4 text-sm font-semibold text-mint-on hover:bg-mint disabled:opacity-50"
          >
            {t('common.send')}
          </button>
        </form>
      ) : prompt.multiSelect ? (
        <div className="space-y-2">
          {prompt.options.map((option, index) => {
            const choice = index + 1;
            return (
              <label key={choice} className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl bg-soft px-3.5 py-2.5">
                <input
                  type="checkbox"
                  checked={checked.includes(choice)}
                  onChange={() => toggle(choice)}
                  disabled={busy}
                  className="mt-0.5 size-4 accent-mint-strong"
                />
                <span className="text-sm text-ink">
                  {option.label}
                  {descriptionOf(index) && <span className="block text-xs text-muted">{descriptionOf(index)}</span>}
                </span>
              </label>
            );
          })}
          <button
            type="button"
            disabled={busy || checked.length === 0}
            onClick={() => submitChoices([...checked].sort((a, b) => a - b))}
            className="h-11 w-full rounded-xl bg-mint-strong text-sm font-semibold text-mint-on transition-all hover:bg-mint active:scale-98 disabled:opacity-50"
          >
            {t('prompt.submit')}{checked.length > 0 ? ` (${checked.length})` : ''}
          </button>
        </div>
      ) : isBinaryApproval ? (
        <div className="flex items-center gap-3 pt-1">
          {prompt.options.map((option, index) => {
            const choice = index + 1;
            const reject = isRejectLabel(option.label) || index === 1;
            return (
              <button
                key={choice}
                type="button"
                disabled={busy}
                onClick={() => submitChoices([choice])}
                className={`flex h-11 flex-1 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold transition-all active:scale-95 disabled:opacity-55 ${
                  reject
                    ? 'bg-soft text-danger hover:bg-danger/20'
                    : 'bg-mint-strong text-mint-on hover:bg-mint'
                }`}
              >
                <MaterialIcon name={reject ? 'close' : 'check'} size={18} />
                <span className="truncate">{option.label}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="grid gap-2">
          {prompt.options.map((option, index) => {
            const choice = index + 1;
            const isCustom = choice === prompt.customOptionNumber;
            const description = descriptionOf(index);
            const preview = isCustom ? undefined : optionDetails?.[index]?.preview;
            const button = (
              <button
                type="button"
                disabled={busy}
                onClick={() => submitChoices([choice])}
                className={`min-h-11 w-full px-4 py-2.5 text-left text-sm font-semibold transition-all active:scale-99 disabled:opacity-60 ${
                  preview ? '' : 'rounded-xl'
                } ${
                  isCustom
                    ? 'bg-canvas font-normal text-body hover:bg-soft'
                    : optionTone(option.label, index)
                }`}
              >
                <span className="mr-2 font-mono text-xs opacity-70">{choice}.</span>
                {option.label}
                {description && <span className="block text-xs font-normal opacity-80">{description}</span>}
              </button>
            );
            if (!preview) return <React.Fragment key={choice}>{button}</React.Fragment>;
            // The preview sits outside the button: scrolling it never picks the option.
            return (
              <div key={choice} className="overflow-hidden rounded-xl bg-soft">
                {button}
                <div className="px-3 pt-2 pb-3">
                  <p className="mb-1.5 text-[11px] font-semibold text-muted">{t('prompt.preview')}</p>
                  <pre className="max-h-56 overflow-auto rounded-lg bg-canvas p-3 font-mono text-[11px] leading-snug whitespace-pre text-body">
                    {preview}
                  </pre>
                </div>
              </div>
            );
          })}
          {prompt.customOptionNumber !== null && prompt.customOptionNumber > prompt.options.length && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onAnswer([prompt.customOptionNumber as number])}
              className="min-h-11 w-full rounded-xl bg-canvas px-4 py-2 text-left text-sm text-body hover:bg-soft disabled:opacity-60"
            >
              {t('prompt.typeOwn')}
            </button>
          )}
        </div>
      )}

      {!isBinaryApproval && prompt.cancellable !== false && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onAnswer([0])}
          className="w-full py-1 text-center text-xs font-medium text-muted hover:text-ink disabled:opacity-60"
        >
          {t('prompt.cancel')}
        </button>
      )}
    </section>
  );
};
