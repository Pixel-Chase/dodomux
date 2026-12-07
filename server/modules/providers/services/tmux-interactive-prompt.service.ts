import { createHash } from 'node:crypto';

import { AppError } from '@/shared/utils.js';

import type { TmuxRunner } from './tmux-runner.service.js';
import {
  CLAUDE_ASK_HINT_RE,
  CODEX_ASYNC_ASK_HINT_RE,
  parseClaudeAskCustomInputScreen,
  parseCodexAsyncAskCustomInputScreen,
  parseCodexAskCustomInputScreen,
  type TmuxAskQuestion,
} from './tmux-ask-selection.service.js';
import {
  captureTmuxPane,
  pasteToTmuxPane,
  sendTmuxSelectionKeys,
  sendToTmuxPane,
  type TmuxSelectionKey,
} from './tmux-pane-actions.service.js';
import type { VerifiedTmuxActionTarget } from './tmux-fresh-verifier.service.js';

const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const SELECTED_RE = /^[❯›>]\s*/;
const DIVIDER_RE = /^[\s╭╮╰╯├┤┬┴┼─━═╌▔]+$/;
// The last question of a several-question form says "enter to submit all" (Codex 0.174).
const CODEX_ASK_HINT_RE = /tab to add notes.*enter to submit (?:answer|all).*esc to interrupt/i;
const CODEX_CONTINUE_HINT_RE = /press\s+enter\s+to\s+continue/i;
// Claude Code before 2.1.337 asked the long form; 2.1.337 only "Would you like to proceed?".
const CLAUDE_PLAN_LONG_QUESTION_RE =
  /Claude has written up a plan and is ready to execute\. Would you like to proceed\?/i;
const CLAUDE_PLAN_SHORT_QUESTION_RE = /^Would you like to proceed\?$/i;
const CLAUDE_ADVANCE_ROW_RE = /^([❯›>])?\s*(Next|Submit)$/;
const ANSWERED_SUFFIX_RE = /\s+✔$/;
const CODEX_APPROVAL_HEADER_RE =
  /(?:Would you like to (?:run|make|apply|continue|grant)|Allow Codex to|Approve (?:this )?(?:app )?tool call|Do you trust the contents|Enable full access)/i;
const NUMBERED_OPTION_RE = /^\s*([›>❯])?\s*(\d+)\.\s+(.+)$/;
const CACHE_TTL_MS = 2_500;
const CUSTOM_PROMPT_TTL_MS = 30 * 60_000;

export type TmuxInteractivePromptKind = 'question' | 'approval' | 'plan' | 'review';

export type TmuxInteractivePromptOption = {
  label: string;
  description?: string;
};

export type TmuxInteractivePrompt = {
  id: string;
  kind: TmuxInteractivePromptKind;
  title: string;
  question: string;
  body: string | null;
  options: TmuxInteractivePromptOption[];
  multiSelect: boolean;
  checkedChoiceNumbers?: number[];
  customOptionNumber: number | null;
  cancelNumber: 0;
  /** False when choice 0 is refused: the prompt has no safe way to back out. */
  cancellable?: boolean;
};

type PromptProvider = 'codex' | 'claude';
type PromptResponder =
  | 'codex-question'
  | 'codex-async-question'
  | 'codex-async-stack'
  | 'claude-question'
  | 'codex-menu'
  | 'codex-approval'
  | 'claude-approval'
  | 'claude-plan'
  | 'claude-review';

type ParsedPrompt = TmuxInteractivePrompt & {
  provider: PromptProvider;
  responder: PromptResponder;
  menuLabels: string[];
  selectedIndex: number;
  checkedOptionIndices: number[];
  customMenuIndex: number | null;
  rejectWithEscapeIndex: number | null;
  /**
   * Claude Code questions: how many questions the form asks (its tab bar),
   * and the menu position of the unnumbered "Next"/"Submit" row a
   * multi-select question shows below its options.
   */
  questionCount?: number;
  advanceMenuIndex?: number | null;
  advanceLabel?: 'Next' | 'Submit' | null;
};

type CachedPrompt = {
  expiresAt: number;
  activity: 'asking_user';
};

const promptCache = new Map<string, CachedPrompt>();
const observedActivityCache = new Set<string>();
const observedPromptContextCache = new Map<string, ParsedPrompt>();
type CustomPrompt = { expiresAt: number; prompt: ParsedPrompt; providerSessionId: string | null };
const customPromptCache = new Map<string, CustomPrompt>();

function currentCustomPrompt(key: string, target: Pick<VerifiedTmuxActionTarget, 'kind' | 'providerSessionId'>): CustomPrompt | undefined {
  const cached = customPromptCache.get(key);
  if (cached && (cached.expiresAt <= Date.now()
    || (target.kind === 'codex' && cached.providerSessionId !== target.providerSessionId))) {
    customPromptCache.delete(key);
    return undefined;
  }
  return cached;
}

function targetKey(target: Pick<VerifiedTmuxActionTarget, 'tmux' | 'process'>): string {
  return [
    target.tmux.socketPath,
    target.tmux.sessionId,
    target.tmux.windowId,
    target.tmux.paneId,
    target.process.pid,
    target.process.startedAtMs,
  ].join('\0');
}

function cleanLine(rawLine: string): string {
  let line = rawLine.replace(ANSI_RE, '').trim();
  if (line.startsWith('│')) line = line.slice(1).trimStart();
  if (line.endsWith('│')) line = line.slice(0, -1).trimEnd();
  return line.trim();
}

function isDivider(line: string): boolean {
  const value = cleanLine(line);
  if (!value) return false;
  if (DIVIDER_RE.test(value)) return true;
  // A rule that carries a label, such as the session name Claude Code 2.1.337
  // shows in the input box's bottom border: `──────── my-plan ─`.
  const labeled = value.match(/^([─━═╌]+)\s+\S.*?\s+([─━═╌]+)$/);
  return labeled !== null && labeled[1].length + labeled[2].length >= 8;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function promptId(input: Omit<TmuxInteractivePrompt, 'id' | 'cancelNumber'>, provider: PromptProvider): string {
  return createHash('sha256')
    .update('dodomux:tmux-interactive-prompt:v2\0')
    .update(provider)
    .update('\0')
    .update(input.kind)
    .update('\0')
    .update(normalizeText(input.question))
    .update('\0')
    .update(normalizeText(input.body ?? ''))
    .update('\0')
    .update(input.options.map((option) => normalizeText(option.label)).join('\0'))
    .update(input.multiSelect ? '\0multi' : '\0single')
    .digest('hex')
    .slice(0, 32);
}

function finishPrompt(
  input: Omit<TmuxInteractivePrompt, 'id' | 'cancelNumber'>,
  provider: PromptProvider,
  internal: Omit<ParsedPrompt, keyof TmuxInteractivePrompt | 'provider'>,
): ParsedPrompt {
  return {
    ...input,
    id: promptId(input, provider),
    cancelNumber: 0,
    provider,
    ...internal,
  };
}

function publicPrompt(prompt: ParsedPrompt): TmuxInteractivePrompt {
  return {
    id: prompt.id,
    kind: prompt.kind,
    title: prompt.title,
    question: prompt.question,
    body: prompt.body,
    options: prompt.options,
    multiSelect: prompt.multiSelect,
    checkedChoiceNumbers: prompt.checkedOptionIndices.map((index) => index + 1),
    customOptionNumber: prompt.customOptionNumber,
    cancelNumber: 0,
    cancellable: prompt.responder !== 'codex-async-stack',
  };
}

function findLastIndex(lines: string[], predicate: (line: string) => boolean): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (predicate(lines[index])) return index;
  }
  return -1;
}

/**
 * The line where a Claude Code question's key hint starts. In a narrow window
 * Claude Code wraps the hint between words onto a second line
 * (`… · Esc to` / `cancel`, seen on 2.1.337 at 60 columns).
 */
function claudeAskHintIndex(lines: string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (CLAUDE_ASK_HINT_RE.test(lines[index])) return index;
    const next = lines[index + 1];
    if (next !== undefined && CLAUDE_ASK_HINT_RE.test(`${lines[index].trimEnd()} ${next.trim()}`)) return index;
  }
  return -1;
}

function nearestQuestion(lines: string[], beforeIndex: number): string | null {
  for (let index = beforeIndex - 1; index >= Math.max(0, beforeIndex - 14); index -= 1) {
    const line = cleanLine(lines[index]);
    if (
      !line
      || isDivider(line)
      || /^Planning:/i.test(line)
      || /^[←→].*Submit/i.test(line)
      || /^[☐☑☒✔]\s+\S/.test(line)
      || /^Question \d+\/\d+/i.test(line)
    ) continue;
    return line.replace(/^\(\d+\s+selected\)\s*/i, '').trim();
  }
  return null;
}

/**
 * The number of questions in a Claude Code question form, read from its tab
 * bar (`←  ☐ Lang  ☒ Checks  ☐ Deploy  ✔ Submit  →`; `☐ Checks` alone for a
 * single question). Without a recognizable tab bar the form counts as one
 * question, as Claude Code showed it before the tab bar gained arrows.
 */
function claudeQuestionCount(lines: string[], beforeIndex: number): number {
  for (let index = beforeIndex - 1; index >= Math.max(0, beforeIndex - 16); index -= 1) {
    // The form starts below a divider: never read a tab bar out of the transcript above it.
    if (isDivider(lines[index])) break;
    const tabs = cleanLine(lines[index])
      .replace(/^←\s*/, '')
      .replace(/\s*→$/, '')
      .split(/\s{2,}/)
      .filter(Boolean);
    if (tabs.length === 0 || !tabs.every((tab) => /^[☐☑☒✔]\s+\S/.test(tab))) continue;
    return Math.max(1, tabs.filter((tab) => !/^✔\s+Submit$/i.test(tab)).length);
  }
  return 1;
}

type MenuRow = {
  label: string;
  selected: boolean;
  checked: boolean;
  description?: string;
  lineIndex: number;
};

type NumberedRow = MenuRow & { number: number };

function parseNumberedRows(lines: string[], start: number, end: number): NumberedRow[] {
  const rows: NumberedRow[] = [];
  for (let index = start; index < end; index += 1) {
    const match = lines[index].replace(ANSI_RE, '').trim().match(NUMBERED_OPTION_RE);
    if (!match) continue;
    let label = match[3].trim();
    // Claude Code 2.1.337 marks a checked option `[✔]`; earlier versions `[x]`/`[✓]`.
    const checked = /^\[[xX✓✔]\]/.test(label);
    label = label.replace(/^\[[ xX✓✔]\]\s*/, '').trim();
    rows.push({
      number: Number.parseInt(match[2], 10),
      label,
      selected: Boolean(match[1]),
      checked,
      lineIndex: index,
    });
  }
  for (let index = 0; index < rows.length; index += 1) {
    const nextLineIndex = rows[index + 1]?.lineIndex ?? end;
    for (let lineIndex = rows[index].lineIndex + 1; lineIndex < nextLineIndex; lineIndex += 1) {
      const description = cleanLine(lines[lineIndex]);
      if (!description || isDivider(description)) continue;
      rows[index].description = description;
      break;
    }
  }
  return rows;
}

function sequentialRows(rows: NumberedRow[]): boolean {
  return rows.length > 0 && rows.every((row, index) => row.number === index + 1);
}

/** Parses pre-chat Codex menus such as update, sign-in, and migration prompts. */
function parseCodexContinueMenu(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const hintIndex = findLastIndex(lines, (line) => CODEX_CONTINUE_HINT_RE.test(cleanLine(line)));
  if (hintIndex < 0) return null;
  const rows = parseNumberedRows(lines, Math.max(0, hintIndex - 64), hintIndex);
  if (!sequentialRows(rows) || rows.length < 2 || rows.filter((row) => row.selected).length !== 1) {
    return null;
  }
  const body = lines
    .slice(Math.max(0, rows[0].lineIndex - 16), rows[0].lineIndex)
    .map(cleanLine)
    .filter((line) => line && !isDivider(line))
    .join('\n')
    .slice(0, 12_000);
  return finishPrompt({
    kind: 'question',
    title: 'Codex',
    question: 'Choose how to continue',
    body: body || null,
    options: rows.map((row) => ({
      label: row.label,
      ...(row.description ? { description: row.description } : {}),
    })),
    multiSelect: false,
    customOptionNumber: null,
  }, 'codex', {
    responder: 'codex-menu',
    menuLabels: rows.map((row) => row.label),
    selectedIndex: rows.findIndex((row) => row.selected),
    checkedOptionIndices: [],
    customMenuIndex: null,
    rejectWithEscapeIndex: null,
  });
}

function parseCodexQuestion(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const hintIndex = findLastIndex(lines, (line) => CODEX_ASK_HINT_RE.test(line));
  if (hintIndex < 0) return null;
  const rows = parseNumberedRows(lines, Math.max(0, hintIndex - 48), hintIndex);
  if (!sequentialRows(rows) || rows.filter((row) => row.selected).length !== 1) return null;
  const customIndex = rows.findIndex((row) => /^None of the above\b/i.test(row.label));
  if (customIndex !== rows.length - 1 || customIndex < 1) return null;
  const question = nearestQuestion(lines, rows[0].lineIndex);
  if (!question) return null;
  const options = rows.slice(0, customIndex).map((row) => {
    const [label, ...descriptionParts] = row.label.split(/\s{2,}/);
    return {
      label,
      ...(descriptionParts.length > 0 ? { description: descriptionParts.join(' ') } : {}),
    };
  });
  return finishPrompt({
    kind: 'question',
    title: 'Question',
    question,
    body: null,
    options,
    multiSelect: false,
    customOptionNumber: options.length + 1,
  }, 'codex', {
    responder: 'codex-question',
    menuLabels: rows.map((row) => row.label),
    selectedIndex: rows.findIndex((row) => row.selected),
    checkedOptionIndices: [],
    customMenuIndex: customIndex,
    rejectWithEscapeIndex: null,
  });
}

function parseCodexAsyncQuestion(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const hintIndex = findLastIndex(lines, (line) => CODEX_ASYNC_ASK_HINT_RE.test(line));
  if (hintIndex < 0) return null;
  const rows = parseNumberedRows(lines, Math.max(0, hintIndex - 48), hintIndex);
  if (rows.length === 0 || !sequentialRows(rows) || rows.filter((row) => row.selected).length !== 1) {
    return null;
  }
  const customIndex = rows.findIndex((row) => /^Other\b/i.test(row.label));
  if (rows.length > 0 && (customIndex !== rows.length - 1 || customIndex < 1)) return null;
  const question = nearestQuestion(lines, rows[0]?.lineIndex ?? hintIndex);
  if (!question) return null;
  const options = rows.slice(0, customIndex < 0 ? 0 : customIndex).map((row) => {
    // Codex 0.174 writes an option as `Label — Description.` on one row.
    const [label, ...descriptionParts] = row.label.split(' — ');
    const description = descriptionParts.join(' — ') || row.description;
    return { label, ...(description ? { description } : {}) };
  });
  return finishPrompt({
    kind: 'question',
    title: 'Question',
    question,
    body: null,
    options,
    multiSelect: false,
    // "Other" is an in-place text field (verified on Codex 0.174); the custom
    // answer is typed only while that row is focused and still empty.
    customOptionNumber: options.length + 1,
  }, 'codex', {
    responder: 'codex-async-question',
    menuLabels: rows.map((row) => row.label),
    selectedIndex: rows.findIndex((row) => row.selected),
    checkedOptionIndices: [],
    customMenuIndex: customIndex,
    rejectWithEscapeIndex: null,
  });
}

/**
 * Codex queues an asynchronous question while it keeps working and shows only
 * a summary above the composer (`? 1 question · 5s` / `shift+← to answer`).
 * Its one choice opens the question panel, which is then a prompt of its own.
 * It cannot be cancelled: Esc would interrupt the running turn.
 */
function parseCodexAsyncStack(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const hintIndex = findLastIndex(lines, (line) => /^shift\s*\+?\s*←\s+to answer$/i.test(cleanLine(line)));
  if (hintIndex < 0) return null;
  let count: number | null = null;
  for (let index = hintIndex - 1; index >= Math.max(0, hintIndex - 2); index -= 1) {
    const match = cleanLine(lines[index]).match(/^\?\s+(\d+)\s+questions?\b/i);
    if (match) {
      count = Number.parseInt(match[1], 10);
      break;
    }
  }
  if (count === null || count < 1) return null;
  // The summary sits right above the composer's top border, near the bottom.
  const below = lines.slice(hintIndex + 1).filter((line) => cleanLine(line) !== '');
  if (below.length === 0 || !isDivider(below[0]) || below.length > 12) return null;
  return finishPrompt({
    kind: 'question',
    title: 'Queued question',
    question: `Codex has ${count} queued question${count === 1 ? '' : 's'}`,
    body: null,
    options: [{ label: 'Open to answer' }],
    multiSelect: false,
    customOptionNumber: null,
  }, 'codex', {
    responder: 'codex-async-stack',
    menuLabels: ['Open to answer'],
    selectedIndex: 0,
    checkedOptionIndices: [],
    customMenuIndex: null,
    rejectWithEscapeIndex: null,
  });
}

function parseClaudeQuestion(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const hintIndex = claudeAskHintIndex(lines);
  if (hintIndex < 0) return null;
  const rows = parseNumberedRows(lines, Math.max(0, hintIndex - 64), hintIndex);
  if (!sequentialRows(rows)) return null;
  const chatIndex = rows.findIndex((row) => row.label === 'Chat about this');
  const customIndex = rows.findIndex((row) => /^Type something\.?$/i.test(row.label));
  if (chatIndex !== rows.length - 1 || customIndex !== chatIndex - 1 || customIndex < 1) return null;
  const question = nearestQuestion(lines, rows[0].lineIndex);
  if (!question) return null;
  const optionRows = rows.slice(0, customIndex);
  const multiSelect = optionRows.some((row) =>
    /^\s*(?:[›>❯]\s*)?\d+\.\s+\[[ xX✓✔]\]/.test(lines[row.lineIndex]));

  // A multi-select question has an unnumbered "Next" row (more questions
  // follow) or "Submit" row between "Type something" and "Chat about this";
  // the arrow keys reach it right after "Type something".
  let advanceSelected: boolean | null = null;
  let advanceLabel: 'Next' | 'Submit' | null = null;
  if (multiSelect) {
    for (let index = rows[customIndex].lineIndex + 1; index < rows[chatIndex].lineIndex; index += 1) {
      const match = cleanLine(lines[index]).match(CLAUDE_ADVANCE_ROW_RE);
      if (match) {
        advanceSelected = Boolean(match[1]);
        advanceLabel = match[2] as 'Next' | 'Submit';
        break;
      }
    }
  }
  const numberedSelected = rows.findIndex((row) => row.selected);
  if (rows.filter((row) => row.selected).length + (advanceSelected ? 1 : 0) !== 1) return null;
  const advanceMenuIndex = advanceSelected === null ? null : customIndex + 1;
  const selectedIndex = advanceSelected
    ? customIndex + 1
    : advanceMenuIndex !== null && numberedSelected > customIndex
      ? numberedSelected + 1
      : numberedSelected;

  // A single-select question of a several-question form marks the answer
  // already given with a trailing ✔ when the user returns to its tab.
  const answered = (row: NumberedRow) => !multiSelect && ANSWERED_SUFFIX_RE.test(row.label);
  // Public options exclude the trailing "Type something." / "Chat about this"
  // rows (mirroring the codex parser): validateChoices caps selections at
  // customOptionNumber, so exposing those rows as numbered options would
  // surface phantom choices that are always rejected.
  const options = optionRows.map((row) => ({
    label: answered(row) ? row.label.replace(ANSWERED_SUFFIX_RE, '') : row.label,
    ...(row.description ? { description: row.description } : {}),
  }));
  const menuLabels = rows.map((row) => row.label);
  if (advanceMenuIndex !== null && advanceLabel !== null) menuLabels.splice(advanceMenuIndex, 0, advanceLabel);
  return finishPrompt({
    kind: 'question',
    title: multiSelect ? 'Multiple choice' : 'Question',
    question,
    body: null,
    options,
    multiSelect,
    customOptionNumber: multiSelect ? null : customIndex + 1,
  }, 'claude', {
    responder: 'claude-question',
    menuLabels,
    selectedIndex,
    checkedOptionIndices: optionRows.flatMap((row, index) =>
      (multiSelect ? row.checked : answered(row)) ? [index] : []),
    customMenuIndex: customIndex,
    rejectWithEscapeIndex: null,
    questionCount: claudeQuestionCount(lines, rows[0].lineIndex),
    advanceMenuIndex,
    advanceLabel,
  });
}

const CLAUDE_CHAT_ROW_RE = /^([❯›>])?\s*Chat about this$/;
/** Where a preview box line starts: two or more spaces, then one of its left borders. */
const PREVIEW_BORDER_RE = /\s{2,}[┌│└]/;

/**
 * A Claude Code question whose options carry previews (verified on 2.1.337):
 * the options stand in a left column beside the focused option's preview box,
 * a long label wraps onto the next line of that column, descriptions are not
 * shown, there is no "Type something." row, and "Chat about this" is an
 * unnumbered row below the divider. Claude Code offers previews only for
 * single-select questions. While "Chat about this" is focused the previewed
 * option keeps its `❯`, so a marked Chat row is the cursor.
 */
function parseClaudePreviewQuestion(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/).map((line) => line.trimEnd());
  const hintIndex = claudeAskHintIndex(lines);
  if (hintIndex < 0) return null;
  let chatIndex = -1;
  for (let index = hintIndex - 1; index >= Math.max(0, hintIndex - 3); index -= 1) {
    if (CLAUDE_CHAT_ROW_RE.test(cleanLine(lines[index]))) {
      chatIndex = index;
      break;
    }
  }
  if (chatIndex < 1 || !isDivider(lines[chatIndex - 1])) return null;
  const dividerIndex = chatIndex - 1;
  const start = Math.max(0, dividerIndex - 64);

  // Lines of the right column alone (box borders, "Notes: …") begin with
  // spaces only, so their indentation is the box's column in any script.
  let boxColumn: number | null = null;
  for (let index = start; index < dividerIndex; index += 1) {
    const match = lines[index].match(/^(\s+)[┌│└]/);
    if (match) {
      boxColumn = match[1].length;
      break;
    }
  }
  const leftColumn = (line: string): string => {
    const border = line.search(PREVIEW_BORDER_RE);
    if (border >= 0) return line.slice(0, border).trimEnd();
    const indent = line.length - line.trimStart().length;
    return boxColumn !== null && indent >= boxColumn ? '' : line;
  };

  const rows: NumberedRow[] = [];
  for (let index = start; index < dividerIndex; index += 1) {
    const left = leftColumn(lines[index]);
    const match = left.trim().match(NUMBERED_OPTION_RE);
    if (match) {
      rows.push({
        number: Number.parseInt(match[2], 10),
        label: match[3].trim(),
        selected: Boolean(match[1]),
        checked: false,
        lineIndex: index,
      });
    } else if (rows.length > 0 && left.trim()) {
      // A wrapped label: "Read-only view" / "(Recommended)".
      rows[rows.length - 1].label += ` ${left.trim()}`;
    }
  }
  if (rows.length < 2 || !sequentialRows(rows)) return null;
  if (rows.some((row) => /^\[[ xX✓✔]\]/.test(row.label) || /^Type something\.?$/i.test(row.label))) return null;
  const question = nearestQuestion(lines, rows[0].lineIndex);
  if (!question) return null;

  const chatSelected = Boolean(cleanLine(lines[chatIndex]).match(CLAUDE_CHAT_ROW_RE)?.[1]);
  const marked = rows.flatMap((row, index) => (row.selected ? [index] : []));
  if (!chatSelected && marked.length !== 1) return null;
  const selectedIndex = chatSelected ? rows.length : marked[0];
  return finishPrompt({
    kind: 'question',
    title: 'Question',
    question,
    body: null,
    options: rows.map((row) => ({ label: row.label })),
    multiSelect: false,
    customOptionNumber: null,
  }, 'claude', {
    responder: 'claude-question',
    menuLabels: [...rows.map((row) => row.label), 'Chat about this'],
    selectedIndex,
    checkedOptionIndices: [],
    customMenuIndex: null,
    rejectWithEscapeIndex: null,
    questionCount: claudeQuestionCount(lines, rows[0].lineIndex),
    advanceMenuIndex: null,
    advanceLabel: null,
  });
}

/**
 * The "Submit" tab of a Claude Code question form: a summary of the answers,
 * then "1. Submit answers" and "2. Cancel" (Claude Code 2.1.337 shows no key
 * hint here). Cancel declines every question of the form.
 */
function parseClaudeReview(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const headerIndex = findLastIndex(lines, (line) => /^Review your answers$/i.test(cleanLine(line)));
  if (headerIndex < 0) return null;
  const tabBarIndex = findLastIndex(lines.slice(0, headerIndex), (line) => cleanLine(line) !== '');
  if (tabBarIndex < 0 || !/(?:^|\s)✔\s+Submit(?:\s|$)/.test(cleanLine(lines[tabBarIndex]))) return null;
  const rows = parseNumberedRows(lines, headerIndex + 1, lines.length);
  if (
    rows.length !== 2
    || !sequentialRows(rows)
    || rows[0].label !== 'Submit answers'
    || rows[1].label !== 'Cancel'
    || rows.filter((row) => row.selected).length !== 1
  ) {
    return null;
  }
  const body = lines
    .slice(headerIndex + 1, rows[0].lineIndex)
    .map(cleanLine)
    .filter((line) => line && !isDivider(line))
    .join('\n')
    .slice(0, 12_000);
  return finishPrompt({
    kind: 'review',
    title: 'Review your answers',
    question: 'Review your answers',
    body: body || null,
    options: rows.map((row) => ({ label: row.label })),
    multiSelect: false,
    customOptionNumber: null,
  }, 'claude', {
    responder: 'claude-review',
    menuLabels: rows.map((row) => row.label),
    selectedIndex: rows.findIndex((row) => row.selected),
    checkedOptionIndices: [],
    customMenuIndex: null,
    rejectWithEscapeIndex: null,
  });
}

function parseCodexApproval(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const headerIndex = findLastIndex(lines, (line) =>
    CODEX_APPROVAL_HEADER_RE.test(line) && !NUMBERED_OPTION_RE.test(line));
  if (headerIndex < 0) return null;
  const rows = parseNumberedRows(lines, headerIndex + 1, lines.length);
  if (!sequentialRows(rows) || rows.length < 2 || rows.filter((row) => row.selected).length !== 1) {
    return null;
  }
  const options = rows.map((row) => ({ label: row.label }));
  const body = lines
    .slice(headerIndex + 1, rows[0].lineIndex)
    .map(cleanLine)
    .filter(Boolean)
    .join('\n')
    .slice(0, 12_000);
  return finishPrompt({
    kind: 'approval',
    title: cleanLine(lines[headerIndex]),
    question: cleanLine(lines[headerIndex]),
    body: body || null,
    options,
    multiSelect: false,
    customOptionNumber: null,
  }, 'codex', {
    responder: 'codex-approval',
    menuLabels: rows.map((row) => row.label),
    selectedIndex: rows.findIndex((row) => row.selected),
    checkedOptionIndices: [],
    customMenuIndex: null,
    rejectWithEscapeIndex: rows.findIndex((row) => /^(?:No|Reject|Cancel|Deny)\b/i.test(row.label)),
  });
}

function parseClaudePermissionDialog(lines: string[]): ParsedPrompt | null {
  const questionIndex = findLastIndex(lines, (line) => /^Do you want to .+\?$/i.test(cleanLine(line)));
  if (questionIndex < 0) return null;
  const rows = parseNumberedRows(lines, questionIndex + 1, lines.length);
  if (!sequentialRows(rows) || rows.length < 2 || rows.filter((row) => row.selected).length !== 1) return null;
  if (!/^Yes\b/i.test(rows[0].label)) return null;
  const body = lines
    .slice(Math.max(0, questionIndex - 24), questionIndex)
    .map(cleanLine)
    .filter((line) => line && !isDivider(line))
    .join('\n')
    .slice(0, 12_000);
  return finishPrompt({
    kind: 'approval',
    title: cleanLine(lines[questionIndex]),
    question: cleanLine(lines[questionIndex]),
    body: body || null,
    options: rows.map((row) => ({ label: row.label })),
    multiSelect: false,
    customOptionNumber: null,
  }, 'claude', {
    responder: 'claude-approval',
    menuLabels: rows.map((row) => row.label),
    selectedIndex: rows.findIndex((row) => row.selected),
    checkedOptionIndices: [],
    customMenuIndex: null,
    rejectWithEscapeIndex: null,
  });
}

function parseClaudeApproval(screen: string): ParsedPrompt | null {
  const lines = screen.replace(ANSI_RE, '').split(/\r?\n/);
  const planIndex = findLastIndex(lines, (line) => {
    const text = cleanLine(line);
    return CLAUDE_PLAN_LONG_QUESTION_RE.test(text) || CLAUDE_PLAN_SHORT_QUESTION_RE.test(text);
  });
  const readyIndex = planIndex < 0
    ? -1
    : findLastIndex(lines.slice(0, planIndex), (line) => /Ready to code\?/i.test(cleanLine(line)));
  // The short question alone is generic: it is a plan only under "Ready to code?".
  if (planIndex >= 0 && (readyIndex >= 0 || CLAUDE_PLAN_LONG_QUESTION_RE.test(cleanLine(lines[planIndex])))) {
    const rows = parseNumberedRows(lines, planIndex + 1, lines.length);
    if (!sequentialRows(rows) || rows.length < 3 || rows.filter((row) => row.selected).length !== 1) {
      return null;
    }
    const customIndex = rows.findIndex((row) => /^Tell Claude what to change$/i.test(row.label));
    const bodyStart = Math.max(0, readyIndex);
    return finishPrompt({
      kind: 'plan',
      title: 'Ready to code?',
      question: cleanLine(lines[planIndex]),
      body: lines.slice(bodyStart, planIndex).map(cleanLine).filter((line) => !isDivider(line)).join('\n')
        .replace(/\n{3,}/g, '\n\n').trim().slice(0, 12_000) || null,
      options: rows.map((row) => ({ label: row.label })),
      multiSelect: false,
      customOptionNumber: customIndex >= 0 ? customIndex + 1 : null,
    }, 'claude', {
      responder: 'claude-plan',
      menuLabels: rows.map((row) => row.label),
      selectedIndex: rows.findIndex((row) => row.selected),
      checkedOptionIndices: [],
      customMenuIndex: customIndex >= 0 ? customIndex : null,
      rejectWithEscapeIndex: null,
    });
  }

  const requiredIndex = findLastIndex(lines, (line) =>
    /This command requires approval/i.test(cleanLine(line)));
  const dangerousRmIndex = findLastIndex(lines, (line) =>
    /^Dangerous rm operation\b/i.test(cleanLine(line)));
  const approvalIndex = Math.max(requiredIndex, dangerousRmIndex);
  const questionIndex = findLastIndex(lines, (line) => /^Do you want to proceed\?$/i.test(cleanLine(line)));
  if (approvalIndex < 0 || questionIndex < approvalIndex) return parseClaudePermissionDialog(lines);
  const rows = parseNumberedRows(lines, questionIndex + 1, lines.length);
  if (!sequentialRows(rows) || rows.length < 2 || rows.filter((row) => row.selected).length !== 1) {
    return null;
  }
  const title = nearestQuestion(lines, approvalIndex) ?? 'Command approval';
  const bodyEnd = dangerousRmIndex > requiredIndex ? questionIndex : approvalIndex;
  return finishPrompt({
    kind: 'approval',
    title,
    question: cleanLine(lines[questionIndex]),
    body: lines.slice(Math.max(0, approvalIndex - 8), bodyEnd).map(cleanLine).filter((line) =>
      line && !isDivider(line)).join('\n').slice(0, 12_000) || null,
    options: rows.map((row) => ({ label: row.label })),
    multiSelect: false,
    customOptionNumber: null,
  }, 'claude', {
    responder: 'claude-approval',
    menuLabels: rows.map((row) => row.label),
    selectedIndex: rows.findIndex((row) => row.selected),
    checkedOptionIndices: [],
    customMenuIndex: null,
    rejectWithEscapeIndex: null,
  });
}

function promptTailIsActive(prompt: ParsedPrompt, screen: string): boolean {
  const tail = screen
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map(cleanLine)
    .filter((line) => line && !isDivider(line))
    .slice(-2);
  const last = tail.at(-1) ?? '';
  if (prompt.responder === 'codex-menu') return CODEX_CONTINUE_HINT_RE.test(last);
  if (prompt.responder === 'codex-question') return CODEX_ASK_HINT_RE.test(last);
  if (prompt.responder === 'codex-async-question') {
    return screen
      .replace(ANSI_RE, '')
      .split(/\r?\n/)
      .slice(-4)
      .some((line) => CODEX_ASYNC_ASK_HINT_RE.test(cleanLine(line)));
  }
  // parseCodexAsyncStack already requires the summary right above the composer.
  if (prompt.responder === 'codex-async-stack') return true;
  if (prompt.responder === 'claude-question') {
    // The hint ends the screen, on one line or wrapped onto two.
    const previous = tail.length === 2 ? tail[0] : '';
    return CLAUDE_ASK_HINT_RE.test(last)
      || (!CLAUDE_ASK_HINT_RE.test(previous) && CLAUDE_ASK_HINT_RE.test(`${previous} ${last}`));
  }
  // The review menu has no key hint: its Cancel row must end the screen.
  if (prompt.responder === 'claude-review') return /^(?:[❯›>]\s*)?2\.\s+Cancel$/.test(last);
  if (prompt.responder === 'codex-approval') {
    return /press enter to confirm|esc to cancel|^\d+\.\s+(?:No|Reject|Cancel|Deny)\b/i.test(last);
  }
  if (prompt.responder === 'claude-approval') {
    return /esc to cancel.*(?:tab|ctrl\+e)|ctrl\+e to explain/i.test(last);
  }
  return /ctrl\+g to edit|shift\+tab to approve with this feedback/i.test(last);
}

export function parseTmuxInteractivePrompt(
  kind: VerifiedTmuxActionTarget['kind'],
  screen: string,
): ParsedPrompt | null {
  const candidates = kind === 'codex'
    ? [
        parseCodexContinueMenu(screen),
        parseCodexQuestion(screen),
        parseCodexAsyncQuestion(screen),
        parseCodexAsyncStack(screen),
        parseCodexApproval(screen),
      ]
    : kind === 'claude'
      ? [
          parseClaudeQuestion(screen),
          parseClaudePreviewQuestion(screen),
          parseClaudeReview(screen),
          parseClaudeApproval(screen),
        ]
      : [];
  return candidates.find((candidate): candidate is ParsedPrompt =>
    candidate !== null && promptTailIsActive(candidate, screen)) ?? null;
}

function cachePrompt(target: VerifiedTmuxActionTarget, prompt: ParsedPrompt | null): void {
  const key = targetKey(target);
  if (!prompt) {
    promptCache.delete(key);
    return;
  }
  promptCache.set(key, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    activity: 'asking_user',
  });
}

export function getCachedTmuxInteractiveActivity(
  target: Pick<VerifiedTmuxActionTarget, 'tmux' | 'process'>,
): 'asking_user' | null {
  const key = targetKey(target);
  if (observedActivityCache.has(key)) return 'asking_user';
  const cached = promptCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    promptCache.delete(key);
    return null;
  }
  return cached.activity;
}

/**
 * Stores the server-side terminal observer's authoritative prompt state.
 * Unlike the short request cache, this remains valid while the captured
 * screen is unchanged and is cleared by the next observed screen transition.
 */
export function setObservedTmuxInteractiveActivity(
  target: Pick<VerifiedTmuxActionTarget, 'tmux' | 'process'>,
  active: boolean,
): boolean {
  const key = targetKey(target);
  const previous = observedActivityCache.has(key);
  if (active) observedActivityCache.add(key);
  else {
    observedActivityCache.delete(key);
    observedPromptContextCache.delete(key);
  }
  return previous !== active;
}

/**
 * Recognizes both a native menu and the provider-specific direct-input screen
 * that may replace it after "Other" is selected outside DodoMux.
 */
export function tmuxScreenHasInteractivePrompt(
  target: Pick<VerifiedTmuxActionTarget, 'tmux' | 'process' | 'kind' | 'providerSessionId'>,
  screen: string,
): boolean {
  const key = targetKey(target);
  const parsed = parseTmuxInteractivePrompt(target.kind, screen);
  if (parsed) {
    observedPromptContextCache.set(key, parsed);
    return true;
  }
  const context = currentCustomPrompt(key, target)?.prompt ?? observedPromptContextCache.get(key);
  return context ? customInputIsActive(context, screen) : false;
}

/**
 * The menu currently on the pane's screen. Pass `capturedScreen` when the
 * caller has just captured this verified target, to avoid a second capture.
 */
export async function getTmuxInteractivePrompt(
  target: VerifiedTmuxActionTarget,
  run?: TmuxRunner,
  capturedScreen?: string,
): Promise<TmuxInteractivePrompt | null> {
  const screen = capturedScreen ?? await captureTmuxPane(target, run);
  const parsed = parseTmuxInteractivePrompt(target.kind, screen);
  if (!parsed) {
    const key = targetKey(target);
    const custom = currentCustomPrompt(key, target);
    if (custom && customInputIsActive(custom.prompt, screen)) {
      custom.expiresAt = Date.now() + CUSTOM_PROMPT_TTL_MS;
      cachePrompt(target, custom.prompt);
      return publicPrompt(custom.prompt);
    }
    customPromptCache.delete(key);
  }
  cachePrompt(target, parsed);
  return parsed ? publicPrompt(parsed) : null;
}

function assertPromptId(parsed: ParsedPrompt | null, requestedId: string): ParsedPrompt {
  if (!parsed || parsed.id !== requestedId) {
    throw new AppError('The interactive prompt changed; reopen the session and try again.', {
      code: 'TMUX_INTERACTIVE_PROMPT_STALE',
      statusCode: 409,
    });
  }
  return parsed;
}

function navigationKeys(delta: number): TmuxSelectionKey[] {
  return delta > 0
    ? Array.from({ length: delta }, () => 'Down' as const)
    : Array.from({ length: Math.abs(delta) }, () => 'Up' as const);
}

function validateChoices(prompt: ParsedPrompt, choices: readonly number[]): number[] {
  if (
    choices.length === 0
    || choices.some((choice) => !Number.isInteger(choice))
  ) {
    throw new AppError('A valid displayed choice number is required.', {
      code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
      statusCode: 400,
    });
  }
  if (choices.length === 1 && choices[0] === 0) return [0];
  if (choices.includes(0)) {
    throw new AppError('Cancel (0) cannot be combined with another choice.', {
      code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
      statusCode: 400,
    });
  }
  const maximum = prompt.customOptionNumber ?? prompt.options.length;
  if (choices.some((choice) => choice < 1 || choice > maximum)) {
    throw new AppError('A choice number is outside the displayed range.', {
      code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
      statusCode: 400,
    });
  }
  const unique = [...new Set(choices)];
  if (prompt.multiSelect && unique.length > prompt.options.length) {
    throw new AppError('Too many choices were selected.', {
      code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
      statusCode: 400,
    });
  }
  if (!prompt.multiSelect && unique.length !== 1) {
    throw new AppError('This prompt accepts one choice.', {
      code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
      statusCode: 400,
    });
  }
  return unique;
}

async function answerMultiSelect(
  target: VerifiedTmuxActionTarget,
  prompt: ParsedPrompt,
  choices: number[],
  run?: TmuxRunner,
): Promise<void> {
  if (choices.length === 0) {
    throw new AppError('Select at least one option.', {
      code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
      statusCode: 400,
    });
  }
  const desired = new Set(choices.map((choice) => choice - 1));
  const checked = new Set(prompt.checkedOptionIndices);
  const toggleIndices = prompt.options.flatMap((_, index) =>
    desired.has(index) !== checked.has(index) ? [index] : []);
  let cursor = prompt.selectedIndex;
  const keys: TmuxSelectionKey[] = [];
  for (const optionIndex of toggleIndices) {
    keys.push(...navigationKeys(optionIndex - cursor));
    keys.push('Enter');
    cursor = optionIndex;
  }
  if (
    prompt.responder === 'claude-question'
    && ((prompt.questionCount ?? 1) > 1 || prompt.advanceLabel === 'Next')
  ) {
    // A form of several questions (verified against Claude Code 2.1.337):
    // Right would open the next question, not the Submit tab, and the Enter
    // after it would answer that question. The "Next" row moves on to the
    // next question or to the review; the phone answers that screen itself.
    // A "Next" row alone also means more questions follow.
    if (prompt.advanceMenuIndex === null || prompt.advanceMenuIndex === undefined) {
      throw new AppError('This question form cannot be advanced from DodoMux; use the terminal.', {
        code: 'TMUX_INTERACTIVE_CHOICE_UNSUPPORTED',
        statusCode: 400,
      });
    }
    keys.push(...navigationKeys(prompt.advanceMenuIndex - cursor), 'Enter');
  } else if (prompt.responder === 'claude-question') {
    // One question (verified against Claude Code 2.1.220 and 2.1.337): Enter
    // toggles the focused option, Right opens the Submit tab, and Enter
    // confirms the reviewed answers.
    keys.push('Right', 'Enter');
  } else {
    throw new AppError('This CLI does not support multiple selections.', {
      code: 'TMUX_INTERACTIVE_CHOICE_UNSUPPORTED',
      statusCode: 400,
    });
  }
  await sendTmuxSelectionKeys(target, keys, run);
}

export async function answerTmuxInteractivePrompt(
  target: VerifiedTmuxActionTarget,
  requestedId: string,
  requestedChoices: readonly number[],
  run?: TmuxRunner,
): Promise<{ action: 'selected' | 'other' | 'cancel' }> {
  const prompt = assertPromptId(
    parseTmuxInteractivePrompt(target.kind, await captureTmuxPane(target, run)),
    requestedId,
  );
  const choices = validateChoices(prompt, requestedChoices);
  if (prompt.responder === 'codex-async-stack') {
    if (choices[0] === 0) {
      throw new AppError('This prompt cannot be cancelled; open it and skip the question instead.', {
        code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
        statusCode: 400,
      });
    }
    // Shift+Left opens the queued question; the panel is answered as its own prompt.
    await sendTmuxSelectionKeys(target, ['S-Left'], run);
    promptCache.delete(targetKey(target));
    customPromptCache.delete(targetKey(target));
    return { action: 'selected' };
  }
  if (choices.length === 1 && choices[0] === 0) {
    await sendTmuxSelectionKeys(
      target,
      prompt.responder === 'codex-async-question'
        ? ['S-Right']
        // The review's own Cancel row declines the form (verified on 2.1.337).
        : prompt.responder === 'claude-review'
          ? [...navigationKeys(1 - prompt.selectedIndex), 'Enter']
          : ['Escape'],
      run,
    );
    promptCache.delete(targetKey(target));
    customPromptCache.delete(targetKey(target));
    return { action: 'cancel' };
  }
  if (prompt.multiSelect) {
    await answerMultiSelect(target, prompt, choices, run);
    promptCache.delete(targetKey(target));
    customPromptCache.delete(targetKey(target));
    return { action: 'selected' };
  }

  const optionIndex = choices[0] - 1;
  const isCustom = prompt.customOptionNumber === choices[0];
  if (isCustom) {
    if (prompt.customMenuIndex === null) {
      throw new AppError('This prompt has no direct-input option.', {
        code: 'TMUX_INTERACTIVE_CHOICE_INVALID',
        statusCode: 400,
      });
    }
    const keys = prompt.responder === 'codex-question'
      ? [...navigationKeys(prompt.customMenuIndex - prompt.selectedIndex), 'Tab' as const]
      : prompt.responder === 'codex-async-question'
        ? navigationKeys(Math.max(0, prompt.customMenuIndex - prompt.selectedIndex))
      : prompt.responder === 'claude-question' || prompt.responder === 'claude-plan'
        ? navigationKeys(prompt.customMenuIndex - prompt.selectedIndex)
        : [...navigationKeys(prompt.customMenuIndex - prompt.selectedIndex), 'Enter' as const];
    if (keys.length > 0) await sendTmuxSelectionKeys(target, keys, run);
    customPromptCache.set(targetKey(target), {
      expiresAt: Date.now() + CUSTOM_PROMPT_TTL_MS,
      providerSessionId: target.providerSessionId,
      prompt,
    });
    cachePrompt(target, prompt);
    return { action: 'other' };
  }
  if (
    prompt.rejectWithEscapeIndex !== null
    && optionIndex === prompt.rejectWithEscapeIndex
  ) {
    await sendTmuxSelectionKeys(target, ['Escape'], run);
  } else {
    await sendTmuxSelectionKeys(
      target,
      [...navigationKeys(optionIndex - prompt.selectedIndex), 'Enter'],
      run,
    );
  }
  promptCache.delete(targetKey(target));
  customPromptCache.delete(targetKey(target));
  return { action: 'selected' };
}

function questionForCustom(prompt: ParsedPrompt): TmuxAskQuestion {
  const options = prompt.customMenuIndex === null
    ? prompt.options
    : prompt.options.slice(0, prompt.customMenuIndex);
  return {
    question: prompt.question,
    options: options.map((option) => ({ label: option.label })),
  };
}

function customInputIsActive(prompt: ParsedPrompt, screen: string): boolean {
  const question = questionForCustom(prompt);
  if (prompt.responder === 'codex-question') return parseCodexAskCustomInputScreen(screen, question);
  if (prompt.responder === 'codex-async-question') {
    return parseCodexAsyncAskCustomInputScreen(screen, question);
  }
  if (prompt.responder === 'claude-question') return parseClaudeAskCustomInputScreen(screen, question);
  if (prompt.responder === 'claude-plan') {
    return prompt.selectedIndex === prompt.customMenuIndex
      && screen.includes(prompt.question)
      && screen.includes('Tell Claude what to change')
      && /shift\+tab to approve with this feedback/i.test(screen);
  }
  return false;
}

export async function submitTmuxInteractiveCustomResponse(
  target: VerifiedTmuxActionTarget,
  requestedId: string,
  message: string,
  run?: TmuxRunner,
): Promise<void> {
  const value = message.trim();
  if (!value) {
    throw new AppError('message is required.', { code: 'EMPTY_MESSAGE', statusCode: 400 });
  }
  const screen = await captureTmuxPane(target, run);
  const key = targetKey(target);
  const cached = currentCustomPrompt(key, target);
  const current = parseTmuxInteractivePrompt(target.kind, screen);
  const prompt = assertPromptId(
    current ?? cached?.prompt ?? null,
    requestedId,
  );
  if (!customInputIsActive(prompt, screen)) {
    throw new AppError('The direct-input prompt is no longer active.', {
      code: 'TMUX_INTERACTIVE_PROMPT_STALE',
      statusCode: 409,
    });
  }
  if (prompt.responder === 'claude-plan') {
    await pasteToTmuxPane(target, value, run);
    await sendTmuxSelectionKeys(target, ['BTab'], run);
  } else {
    await sendToTmuxPane(target, value, run);
  }
  promptCache.delete(targetKey(target));
  customPromptCache.delete(targetKey(target));
}
