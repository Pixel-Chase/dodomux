import { askQuestionsOf } from '@/modules/dodo/index.js';
import type { ClaudeRuntimeStatus } from '@/modules/providers/index.js';
import { claudeHooks, type ClaudeHookDecision, type ClaudeHookInput } from '@/modules/status/index.js';
import { AppError } from '@/shared/utils.js';

import type { ClaudePrompt, ClaudeQuestion } from '../../shared/claude-prompt.js';

// Never let clipping, filtering or a duplicate question change what an answer means.
function questionsOf(input: ClaudeHookInput): ClaudeQuestion[] | null {
  const questions = askQuestionsOf(input.tool, input);
  const raw = input.questions;
  if (!questions || !Array.isArray(raw) || raw.length !== questions.length ||
      new Set(questions.map(q => q.question)).size !== questions.length) return null;
  for (const [i, q] of questions.entries()) {
    const source = raw[i];
    if (!q.question.trim() || source.question !== q.question ||
        (source.multiSelect !== undefined && typeof source.multiSelect !== 'boolean') ||
        source.options.length !== q.options.length || new Set(q.options.map(o => o.label)).size !== q.options.length ||
        q.options.some((o, j) => !o.label.trim() || o.label !== source.options[j].label ||
          o.previewTruncated || (source.options[j].description && source.options[j].description !== o.description))) return null;
  }
  return questions;
}

export function claudePrompt(live: ClaudeRuntimeStatus): ClaudePrompt | null {
  if (live.status !== 'waiting') return null;
  const request = claudeHooks.store.request(live.identity);
  if (!request) {
    const channel = live.waitingFor === 'permission prompt' && claudeHooks.store.channel(live.identity);
    return channel ? { id: channel.id, kind: 'approval', title: 'Bash', toolDetail: channel.command } : null;
  }
  const { id, input } = request;
  if (input.tool === 'AskUserQuestion' && live.waitingFor === 'input needed') {
    const questions = questionsOf(input);
    return questions ? { id, kind: 'question', questions } : null;
  }
  if (live.waitingFor !== 'permission prompt') return null;
  if (input.tool === 'ExitPlanMode' && input.plan?.trim()) {
    return { id, kind: 'plan', title: input.tool, toolDetail: input.plan };
  }
  const detail = input.tool === 'Bash' ? input.command : input.file && input.change;
  return detail?.trim() ? { id, kind: 'approval', title: input.tool, toolDetail: detail } : null;
}

export function readOnlyPrompt(input: ClaudeHookInput) {
  const questions = askQuestionsOf(input.tool, input);
  if (questions) return questions.map(q => [q.question, ...q.options.map(o =>
    [o.label, o.description, o.preview].filter(Boolean).join(' — '))].join('\n')).join('\n\n');
  return input.plan || input.command || input.file;
}

export function hookDecision(prompt: ClaudePrompt, body: Record<string, unknown>): ClaudeHookDecision | null {
  const { behavior, answers, message } = body;
  if (behavior === 'deny' && answers === undefined) {
    if (message === undefined) return { behavior };
    if (prompt.kind !== 'plan' || typeof message !== 'string' || !message.trim() || message.length > 4000) return null;
    return { behavior, message: message.trim() };
  }
  if (behavior !== 'allow' || message !== undefined) return null;
  if (prompt.kind !== 'question') return answers === undefined ? { behavior } : null;
  if (!Array.isArray(answers) || answers.length !== prompt.questions.length) return null;
  const entries: [string, string][] = [];
  for (const [i, question] of prompt.questions.entries()) {
    const answer = answers[i];
    if (typeof answer === 'string') {
      if (!answer.trim() || answer.length > 4000) return null;
      entries.push([question.question, answer.trim()]);
      continue;
    }
    if (!Array.isArray(answer) || !answer.length || (!question.multiSelect && answer.length !== 1) ||
        new Set(answer).size !== answer.length ||
        !answer.every(n => Number.isSafeInteger(n) && n >= 0 && n < question.options.length)) return null;
    entries.push([question.question, answer.map(n => question.options[n].label).join(', ')]);
  }
  return { behavior, answers: Object.fromEntries(entries) };
}

export function answerClaudePrompt(live: ClaudeRuntimeStatus | null, id: string, body: Record<string, unknown>) {
  const prompt = live && claudePrompt(live);
  if (live && prompt && prompt.id === id) {
    const decision = hookDecision(prompt, body);
    if (!decision) throw new AppError('Invalid Claude response.', { statusCode: 400, code: 'INVALID_PROMPT_INPUT' });
    const sent = id.startsWith('channel.')
      ? claudeHooks.store.decide(live.identity, id, decision.behavior)
      : claudeHooks.store.respond(live.identity, id, decision);
    if (sent) return;
  }
  throw new AppError('The Claude request changed. Refresh the conversation.', {
    code: 'TMUX_INTERACTIVE_PROMPT_STALE', statusCode: 409,
  });
}
