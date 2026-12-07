import type { PendingPrompt, TranscriptTurn } from '../types/dodo';

export type PromptOptionDetail = {
  description?: string;
  preview?: string;
  previewTruncated?: boolean;
};

/** Text without any whitespace: the screen wraps labels and questions where the transcript does not. */
function squash(value: string): string {
  return value.replace(/\s+/g, '');
}

/**
 * Descriptions and previews for the options of the question on screen, read
 * from the pane's verified transcript. Only the newest AskUserQuestion call
 * counts, and only while it is unanswered; one of its questions must match
 * the screen's option labels in order and end with the screen's question
 * (the screen may show only its last line). Anything less returns null, so
 * the details of another question are never shown beside these options.
 */
export function promptOptionDetails(
  prompt: PendingPrompt,
  messages: readonly TranscriptTurn[],
): PromptOptionDetail[] | null {
  if (prompt.kind !== 'question' || prompt.options.length === 0) return null;
  const question = squash(prompt.question);
  if (!question) return null;
  const labels = prompt.options.map((option) => squash(option.label));

  const call = messages.findLast((turn) => turn.kind === 'tool' && turn.askQuestions);
  if (!call?.askQuestions || call.toolResult) return null;
  const match = call.askQuestions.find((candidate) =>
    candidate.multiSelect === prompt.multiSelect
    && candidate.options.length === labels.length
    && candidate.options.every((option, index) => squash(option.label) === labels[index])
    && squash(candidate.question).endsWith(question));
  if (!match) return null;
  return match.options.map((option) => ({
    ...(option.description ? { description: option.description } : {}),
    ...(option.preview ? { preview: option.preview } : {}),
    ...(option.previewTruncated ? { previewTruncated: true } : {}),
  }));
}
