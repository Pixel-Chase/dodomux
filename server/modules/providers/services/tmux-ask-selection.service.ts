/**
 * Screen checks for the "type your own answer" step of Claude Code and Codex
 * questions: after the phone picks the free-text option, the custom answer is
 * only typed once the agent's own input field is visibly active.
 */
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// The last question of a several-question form says "enter to submit all" (Codex 0.174).
const CODEX_CUSTOM_HINT_RE = /tab or esc to clear notes.*enter to submit (?:answer|all)/i;
/**
 * The footer of Codex's open asynchronous question panel: `enter submit
 * ctrl + ] skip` before Codex 0.174, `enter submit   ^] skip` since.
 */
export const CODEX_ASYNC_ASK_HINT_RE = /(?:enter|return).*submit.*(?:ctrl\s*\+\s*\]|skip)/i;
const CODEX_ASYNC_OTHER_LABEL = 'Other';
/**
 * The footer of a Claude Code question. The navigation keys it names vary:
 * "↑/↓ to navigate" for one question, "Tab/Arrow keys to navigate" for a
 * form of several questions (Claude Code 2.1.337).
 */
export const CLAUDE_ASK_HINT_RE = /enter to select\b.*\bto navigate\b.*\besc to cancel/i;
// Shown while "Type something." is focused; the editor named is the user's own.
const CLAUDE_CUSTOM_HINT_RE = /ctrl\+g to edit in \S/i;
const CODEX_OTHER_LABEL = 'None of the above';
const CLAUDE_OTHER_LABEL = 'Type something.';
const CLAUDE_CHAT_LABEL = 'Chat about this';

export type TmuxAskQuestion = {
  question: string;
  options: Array<{ label: string }>;
};
export type TmuxAskAction = 'option' | 'other' | 'cancel';

type AskSelection = {
  action: TmuxAskAction;
  delta: number;
  label: string;
};
function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function validateSelectionInput(question: TmuxAskQuestion, optionIndex: number): string[] | null {
  const labels = question.options.map((option) => option.label.trim());
  if (
    !Number.isInteger(optionIndex)
    || optionIndex < -1
    || optionIndex > labels.length
    || labels.length === 0
    || labels.some((label) => !label)
  ) {
    return null;
  }
  return labels;
}

function questionIsVisible(lines: string[], start: number, question: string): boolean {
  const context = normalizeText(lines.slice(Math.max(0, start - 12), start).join(' '));
  return context.includes(normalizeText(question));
}

type CodexOptionLine = { number: number; text: string; selected: boolean };

function parseCodexOptionLine(line: string): CodexOptionLine | null {
  const match = line.trim().match(/^([›>❯])?\s*(\d+)\.\s+(.+)$/);
  if (!match) return null;
  return {
    number: Number.parseInt(match[2], 10),
    text: normalizeText(match[3]),
    selected: Boolean(match[1]),
  };
}

function optionMatches(text: string, label: string): boolean {
  const normalizedLabel = normalizeText(label);
  return text === normalizedLabel || text.startsWith(`${normalizedLabel} `);
}

type ClaudeOptionLine = CodexOptionLine & { lineIndex: number };

function parseClaudeOptionLine(line: string, lineIndex: number): ClaudeOptionLine | null {
  const parsed = parseCodexOptionLine(line);
  return parsed ? { ...parsed, lineIndex } : null;
}

export function parseClaudeAskSelectionScreen(
  screen: string,
  question: TmuxAskQuestion,
  optionIndex: number,
): AskSelection | null {
  const labels = validateSelectionInput(question, optionIndex);
  if (!labels) return null;
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  let hintIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (CLAUDE_ASK_HINT_RE.test(lines[index])) {
      hintIndex = index;
      break;
    }
  }
  if (hintIndex < 0) return null;

  const rows: ClaudeOptionLine[] = [];
  for (let index = Math.max(0, hintIndex - 64); index < hintIndex; index += 1) {
    const row = parseClaudeOptionLine(lines[index], index);
    if (row) rows.push(row);
  }
  const rowCount = labels.length + 2;
  for (let start = 0; start <= rows.length - rowCount; start += 1) {
    const candidates = rows.slice(start, start + rowCount);
    if (
      !candidates.every((row, offset) => row.number === offset + 1)
      || !labels.every((label, offset) => optionMatches(candidates[offset].text, label))
      || candidates[labels.length].text !== CLAUDE_OTHER_LABEL
      || candidates[labels.length + 1].text !== CLAUDE_CHAT_LABEL
      || !questionIsVisible(lines, candidates[0].lineIndex, question.question)
    ) {
      continue;
    }
    const selectedIndex = candidates.findIndex((row) => row.selected);
    if (selectedIndex < 0) return null;
    if (optionIndex === -1) return { action: 'cancel', delta: 0, label: 'Cancel' };
    if (optionIndex === labels.length) {
      return {
        action: 'other',
        delta: labels.length - selectedIndex,
        label: 'Direct input',
      };
    }
    return {
      action: 'option',
      delta: optionIndex - selectedIndex,
      label: labels[optionIndex],
    };
  }
  return null;
}

export function parseCodexAskCustomInputScreen(
  screen: string,
  question: TmuxAskQuestion,
): boolean {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const normalizedScreen = normalizeText(lines.join(' '));
  return lines.some((line) => CODEX_CUSTOM_HINT_RE.test(line))
    && lines.some((line) => /^[›>❯]\s*Add notes\s*$/i.test(line.trim()))
    && normalizedScreen.includes(normalizeText(question.question))
    && normalizedScreen.includes(CODEX_OTHER_LABEL);
}

/**
 * Codex 0.174's asynchronous question panel edits "Other" in place: once that
 * row is focused, typed text replaces its label. The field counts as ready
 * only while the focused last row still reads exactly "Other", so a pasted
 * answer is never appended to text someone already typed in the terminal.
 */
export function parseCodexAsyncAskCustomInputScreen(
  screen: string,
  question: TmuxAskQuestion,
): boolean {
  const labels = question.options.map((option) => option.label.trim());
  if (labels.length === 0 || labels.some((label) => !label)) return false;
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  let hintIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (CODEX_ASYNC_ASK_HINT_RE.test(lines[index])) {
      hintIndex = index;
      break;
    }
  }
  if (hintIndex < 0) return false;
  const rows: ClaudeOptionLine[] = [];
  for (let index = Math.max(0, hintIndex - 48); index < hintIndex; index += 1) {
    const row = parseClaudeOptionLine(lines[index], index);
    if (row) rows.push(row);
  }
  const candidates = rows.slice(-(labels.length + 1));
  return candidates.length === labels.length + 1
    && candidates.every((row, offset) => row.number === offset + 1)
    && labels.every((label, offset) => optionMatches(candidates[offset].text, label))
    && candidates[labels.length].text === CODEX_ASYNC_OTHER_LABEL
    && candidates[labels.length].selected
    && candidates.filter((row) => row.selected).length === 1
    && questionIsVisible(lines, candidates[0].lineIndex, question.question);
}

export function parseClaudeAskCustomInputScreen(
  screen: string,
  question: TmuxAskQuestion,
): boolean {
  const selection = parseClaudeAskSelectionScreen(
    screen,
    question,
    question.options.length,
  );
  return selection?.action === 'other'
    && selection.delta === 0
    && CLAUDE_CUSTOM_HINT_RE.test(screen);
}
