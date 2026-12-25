import { askQuestionsOf } from '@/modules/dodo/index.js';
import type { ClaudeHookInput } from '@/modules/status/index.js';

import type { DodoPendingPrompt } from './dodo-takeover.js';

const squash = (value: string) => value.replace(/\s+/g, '');

/** Only enrich a proven menu. Hook text never creates keys or changes choice order. */
export function enrichClaudePrompt(prompt: DodoPendingPrompt, input: ClaudeHookInput): DodoPendingPrompt {
  if (prompt.kind === 'question' && input.tool === 'AskUserQuestion') {
    const questions = askQuestionsOf(input.tool, input);
    const question = squash(prompt.question);
    const matches = questions?.filter(q => question && squash(q.question).endsWith(question) &&
      q.multiSelect === prompt.multiSelect && q.options.length === prompt.options.length &&
      q.options.every((option, index) => squash(option.label) === squash(prompt.options[index].label)));
    if (matches?.length === 1) {
      const match = matches[0];
      return { ...prompt, question: match.question, options: match.options.map((option, i) =>
        ({ ...prompt.options[i], ...option })) };
    }
  }
  if (prompt.kind === 'plan' && input.plan && prompt.body) {
    const fragment = prompt.body.split('\n').map(squash).find(line => line.length >= 16 && squash(input.plan!).includes(line));
    if (fragment) return { ...prompt, body: input.plan };
  }
  if (prompt.kind === 'approval' && prompt.body) {
    const detail = input.command || input.file;
    if (detail && prompt.body.includes(detail)) return { ...prompt, toolDetail: detail };
  }
  return prompt;
}

export function readOnlyPrompt(input: ClaudeHookInput) {
  const questions = askQuestionsOf(input.tool, input);
  if (questions) return questions.map(q => [q.question, ...q.options.map(o =>
    [o.label, o.description, o.preview].filter(Boolean).join(' — '))].join('\n')).join('\n\n');
  return input.plan || input.command || input.file;
}
