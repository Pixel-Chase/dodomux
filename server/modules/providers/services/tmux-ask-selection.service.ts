/**
 * Screen checks for the "type your own answer" step of Claude Code
 * questions: after the phone picks the free-text option, the custom answer is
 * only typed once the agent's own input field is visibly active.
 */
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
/**
 * The footer of a Claude Code question. Its keys and their order vary:
 * - 2.1.337: "Enter to select · ↑/↓ to navigate · Esc to cancel", with
 *   "Tab/Arrow keys to navigate" in a form of several questions;
 * - 2.1.340: "↑/↓ to navigate · Enter to select · Esc to cancel", adding
 *   "←/→ to switch" in a form, "Space to toggle" on a multi-select question,
 *   and "Enter to confirm"/"Enter to submit" on its Next/Submit and free-text rows.
 */
export const CLAUDE_ASK_HINT_RE =
  /^(?=.*\bto navigate\b)(?=.*(?:\benter to (?:select|confirm|submit)\b|\bspace to toggle\b))(?=.*\besc to cancel\b)/i;
// Shown while the free-text row is focused; the editor named is the user's own.
const CLAUDE_CUSTOM_HINT_RE = /ctrl\+g to edit in \S/i;
/** The free-text row: "Type something." on 2.1.337, "Type something else" on 2.1.340. */
export const CLAUDE_OTHER_LABEL_RE = /^Type something(?:\.?| else)$/i;
// 2.1.337 ends the menu with "Chat about this"; 2.1.340 has no such row.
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

/** Text without whitespace or the `│` bar of a wrapped question (Claude Code 2.1.340). */
function squash(value: string): string {
  return value.replace(/[\s│]+/g, '');
}

function questionIsVisible(lines: string[], start: number, question: string): boolean {
  const context = squash(lines.slice(Math.max(0, start - 12), start).join(''));
  return context.includes(squash(question));
}

type OptionLine = { number: number; text: string; selected: boolean };

function parseOptionLine(line: string): OptionLine | null {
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

type ClaudeOptionLine = OptionLine & { lineIndex: number };

function parseClaudeOptionLine(line: string, lineIndex: number): ClaudeOptionLine | null {
  const parsed = parseOptionLine(line);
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
  const rowCount = labels.length + 1;
  for (let start = 0; start <= rows.length - rowCount; start += 1) {
    const candidates = rows.slice(start, start + rowCount);
    // The free-text row ends the menu, or "Chat about this" follows it (2.1.337).
    const after = rows.slice(start + rowCount);
    if (
      !candidates.every((row, offset) => row.number === offset + 1)
      || !labels.every((label, offset) => optionMatches(candidates[offset].text, label))
      || !CLAUDE_OTHER_LABEL_RE.test(candidates[labels.length].text)
      || !(after.length === 0 || (after.length === 1 && after[0].text === CLAUDE_CHAT_LABEL
        && after[0].number === rowCount + 1))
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
