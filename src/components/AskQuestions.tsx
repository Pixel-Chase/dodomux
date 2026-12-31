import { useI18n } from '../i18n/useI18n';
import type { TranscriptAskQuestion, TranscriptTurn } from '../types/dodo';
import { answerText, isAnsweredOption } from '../utils/askAnswer';

import { MaterialIcon } from './MaterialIcon';
import { PromptCard, promptButtonTone } from './PromptCard';

/** Claude's questions with their options, for reading only: answers are given in the terminal. */
function QuestionList({ questions }: { questions: readonly TranscriptAskQuestion[] }) {
  const { t } = useI18n();
  return (
    <div className="space-y-5">
      {questions.map((question, index) => {
        const answer = answerText(question);
        return (
          <div key={index} className="space-y-2">
            {(question.header || question.multiSelect) && (
              <p className="flex items-center gap-2 text-[11px] font-semibold text-muted">
                {question.header && <span>{question.header}</span>}
                {question.multiSelect && <span>{t('ask.multi')}</span>}
              </p>
            )}
            <p className="text-sm font-semibold wrap-break-word whitespace-pre-wrap text-ink">{question.question}</p>
            <ul className="space-y-1.5">
              {question.options.map((option, optionIndex) => {
                const chosen = isAnsweredOption(question, option.label);
                return (
                  <li
                    key={optionIndex}
                    className={`flex items-start gap-2.5 rounded-xl bg-soft/60 px-3.5 py-2.5 ${chosen ? 'ring-1 ring-mint/60' : ''}`}
                  >
                    <span className="shrink-0 text-xs leading-5 text-muted tabular-nums">{optionIndex + 1}</span>
                    <div className="min-w-0 flex-1">
                      <p className={`text-sm wrap-break-word ${chosen ? 'font-semibold text-mint' : 'text-ink'}`}>{option.label}</p>
                      {option.description && (
                        <p className="mt-0.5 text-xs wrap-break-word whitespace-pre-wrap text-muted">{option.description}</p>
                      )}
                      {option.preview && (
                        <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-canvas p-2.5 text-xs text-body">{option.preview}</pre>
                      )}
                    </div>
                    {chosen && <MaterialIcon name="check_circle" size={18} className="shrink-0 text-mint" label={t('ask.chosen')} />}
                  </li>
                );
              })}
            </ul>
            {answer && (
              <p className="text-sm wrap-break-word whitespace-pre-wrap text-body">
                <span className="font-semibold text-mint">{t('ask.answer')}</span> {answer}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A question the transcript records: its options and what was answered. */
export function AskTurn({ questions, result }: {
  questions: readonly TranscriptAskQuestion[];
  result: TranscriptTurn['toolResult'];
}) {
  const { t } = useI18n();
  const answered = questions.some((question) => question.answer);
  return (
    <section aria-label={t('prompt.question')} className="space-y-3 rounded-2xl bg-surface/70 p-4">
      <h3 className="flex items-center gap-2 text-caption font-medium text-muted">
        <MaterialIcon name="help" size={18} className="shrink-0" />
        {t('prompt.question')}
        {result?.isError && <span className="ml-auto text-xs">{t('ask.unanswered')}</span>}
      </h3>
      <QuestionList questions={questions} />
      {/* Older transcripts carry the answers only as text. */}
      {result && !result.isError && !answered && result.content && (
        <p className="text-sm wrap-break-word whitespace-pre-wrap text-body">{result.content}</p>
      )}
    </section>
  );
}

/** The question Claude is waiting on now. */
export function PendingQuestionCard({ questions, onOpenTerminal }: {
  questions: readonly TranscriptAskQuestion[];
  onOpenTerminal: () => void;
}) {
  const { t } = useI18n();
  return (
    <PromptCard title={t('prompt.question')} icon="help">
      <QuestionList questions={questions} />
      <button
        type="button"
        onClick={onOpenTerminal}
        className={`min-h-11 w-full rounded-xl px-4 text-sm font-semibold ${promptButtonTone.primary}`}
      >
        {t('ask.openTerminal')}
      </button>
    </PromptCard>
  );
}
