import type { TranscriptAskQuestion } from '../types/dodo';

/** Whether the recorded answer names this option. Several choices are joined by ", ". */
export function isAnsweredOption(question: TranscriptAskQuestion, label: string): boolean {
  const { answer, multiSelect } = question;
  if (!answer) return false;
  return multiSelect ? `, ${answer}, `.includes(`, ${label}, `) : answer === label;
}

/** The answer text to print, or null when the marked option already says all of it. */
export function answerText(question: TranscriptAskQuestion): string | null {
  const { answer, options } = question;
  return answer && !options.some((option) => option.label === answer) ? answer : null;
}
