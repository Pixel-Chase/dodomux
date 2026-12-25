import React, { useState } from 'react';

import type { ClaudeAnswer, ClaudePrompt } from '../../shared/claude-prompt';
import { useI18n } from '../i18n/useI18n';
import { triggerHaptic } from '../utils/haptics';

import { PromptCard, promptButtonTone } from './PromptCard';

type Props = {
  prompt: ClaudePrompt;
  busy: boolean;
  onAnswer: (answer: ClaudeAnswer) => Promise<void>;
};

const KIND_META = {
  approval: { label: 'prompt.approval', icon: 'warning' },
  plan: { label: 'prompt.plan', icon: 'assignment' },
  question: { label: 'prompt.question', icon: 'help' },
} as const;

export const PromptPanel: React.FC<Props> = ({ prompt, busy, onAnswer }) => {
  const { t } = useI18n();
  // The parent keys the entire form by the lifetime of one hook invocation.
  const [answers, setAnswers] = useState<(number[] | string)[]>(() =>
    prompt.kind === 'question' ? prompt.questions.map(() => []) : []);
  const [feedback, setFeedback] = useState('');
  const meta = KIND_META[prompt.kind];
  const setAnswer = (index: number, answer: number[] | string) => {
    setAnswers(previous => previous.map((value, i) => i === index ? answer : value));
  };
  const complete = answers.every(answer => typeof answer === 'string' ? answer.trim() : answer.length);
  const submit = (answer: ClaudeAnswer) => {
    triggerHaptic(12);
    void onAnswer(answer);
  };

  return (
    <PromptCard title={t(meta.label)} icon={meta.icon}>
      {prompt.kind === 'question' ? prompt.questions.map((q, i) => {
        const selected = answers[i];
        return (
          <fieldset key={i} disabled={busy} className="min-w-0 space-y-2">
            <legend className="mb-2 text-[15px] font-semibold wrap-break-word text-ink">{q.question}</legend>
            {q.options.map((option, j) => (
              <div key={j} className="rounded-xl bg-soft">
                <label className="flex min-h-11 cursor-pointer items-start gap-3 px-3.5 py-2.5">
                  <input
                    type={q.multiSelect ? 'checkbox' : 'radio'}
                    name={'question-' + i}
                    checked={Array.isArray(selected) && selected.includes(j)}
                    onChange={() => {
                      if (!q.multiSelect || typeof selected === 'string') setAnswer(i, [j]);
                      else setAnswer(i, selected.includes(j) ? selected.filter(n => n !== j) : [...selected, j].sort((a, b) => a - b));
                    }}
                    className="mt-0.5 size-4 shrink-0 accent-mint-strong"
                  />
                  <span className="min-w-0 text-sm wrap-break-word text-ink">
                    {option.label}
                    {option.description && <span className="block text-xs text-muted">{option.description}</span>}
                  </span>
                </label>
                {option.preview && (
                  <pre className="mx-3 max-h-56 overflow-auto rounded-lg bg-canvas p-3 font-mono text-xs whitespace-pre text-body">
                    {option.preview}
                  </pre>
                )}
              </div>
            ))}
            {typeof selected === 'string' ? (
              <textarea
                aria-label={t('prompt.answerLabel')}
                autoFocus
                maxLength={4000}
                value={selected}
                placeholder={t('prompt.answerPlaceholder')}
                onChange={event => setAnswer(i, event.target.value)}
                className="min-h-16 w-full rounded-xl bg-canvas p-3 text-sm text-ink"
              />
            ) : (
              <button type="button" className="min-h-10 text-sm text-body" onClick={() => setAnswer(i, '')}>
                {t('prompt.typeOwn')}
              </button>
            )}
          </fieldset>
        );
      }) : (
        <>
          {prompt.kind === 'approval' && <p className="text-sm font-semibold text-ink">{prompt.title}</p>}
          <pre className="max-h-[45dvh] overflow-auto rounded-xl bg-canvas p-3 font-mono text-xs wrap-break-word whitespace-pre-wrap text-body">
            {prompt.toolDetail}
          </pre>
          {prompt.kind === 'plan' && (
            <textarea
              aria-label={t('prompt.feedback')}
              placeholder={t('prompt.feedback')}
              disabled={busy}
              maxLength={4000}
              value={feedback}
              onChange={event => setFeedback(event.target.value)}
              className="min-h-16 w-full rounded-xl bg-canvas p-3 text-sm text-ink"
            />
          )}
        </>
      )}
      <div className="flex gap-3">
        <button
          type="button"
          disabled={busy || !complete || Boolean(feedback.trim())}
          onClick={() => submit(prompt.kind === 'question' ? { behavior: 'allow', answers } : { behavior: 'allow' })}
          className={`min-h-11 flex-1 rounded-xl text-sm font-semibold disabled:opacity-50 ${promptButtonTone.primary}`}
        >
          {t(prompt.kind === 'question' ? 'prompt.submit' : prompt.kind === 'plan' ? 'prompt.approvePlan' : 'prompt.allowOnce')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => submit(feedback.trim() ? { behavior: 'deny', message: feedback.trim() } : { behavior: 'deny' })}
          className={`min-h-11 flex-1 rounded-xl text-sm font-semibold disabled:opacity-50 ${promptButtonTone.danger}`}
        >
          {t(feedback.trim() ? 'prompt.revise' : 'task.decline')}
        </button>
      </div>
    </PromptCard>
  );
};
