import type { DodoSkillItem, SkillTrigger } from '../types/dodo';

export const COMPOSER_MIN_HEIGHT_PX = 36;
export const COMPOSER_COLLAPSED_MAX_HEIGHT_PX = 156;
export const COMPOSER_EXPAND_THRESHOLD_PX = 104;

export type EnterKeyDecisionInput = {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  finePointer: boolean;
};

/**
 * Decides whether pressing a key in the multi-line composer submits the turn:
 * - Never submit mid-IME composition.
 * - Ctrl+Enter / Cmd+Enter submits on every device.
 * - On desktop/fine-pointer keyboards, plain Enter submits and Shift+Enter inserts a newline.
 * - On touch phones, Enter inserts a newline so users can write multi-line prompts safely.
 */
export function shouldSubmitOnEnter(input: EnterKeyDecisionInput): boolean {
  if (input.key !== 'Enter' || input.isComposing || input.altKey) {
    return false;
  }
  if (input.ctrlKey || input.metaKey) {
    return true;
  }
  if (input.shiftKey) {
    return false;
  }
  return input.finePointer;
}

export function computeTextareaMetrics(
  scrollHeight: number,
  expanded: boolean,
  expandedMaxPx = 360,
): { heightPx: number; canToggleExpand: boolean; overflowY: 'hidden' | 'auto' } {
  const maxPx = expanded ? Math.max(COMPOSER_COLLAPSED_MAX_HEIGHT_PX, expandedMaxPx) : COMPOSER_COLLAPSED_MAX_HEIGHT_PX;
  const natural = Math.max(COMPOSER_MIN_HEIGHT_PX, Math.ceil(scrollHeight));
  const heightPx = Math.min(natural, maxPx);
  return {
    heightPx,
    canToggleExpand: expanded || natural >= COMPOSER_EXPAND_THRESHOLD_PX,
    overflowY: natural > maxPx ? 'auto' : 'hidden',
  };
}

export type ActiveSkillQuery = {
  trigger: SkillTrigger;
  query: string;
  replaceStart: number;
  replaceEnd: number;
};

const SKILL_FRAGMENT_RE = /^[a-zA-Z0-9_.:-]{0,64}$/;

/**
 * Detects an active `/skill` or `$skill` token immediately preceding `cursorIndex`.
 * Only triggers at the start of the text or after whitespace so file paths
 * (`src/App.tsx`) and URLs (`https://example.com/foo`) never open the menu.
 */
export function detectSkillQuery(text: string, cursorIndex: number): ActiveSkillQuery | null {
  const caret = Math.max(0, Math.min(cursorIndex, text.length));
  const before = text.slice(0, caret);

  let tokenStart = before.length;
  while (tokenStart > 0 && !/\s/.test(before[tokenStart - 1]!)) {
    tokenStart -= 1;
  }

  const token = before.slice(tokenStart);
  if (!token) return null;
  const first = token[0];
  if (first !== '/' && first !== '$') return null;

  const query = token.slice(1);
  if (!SKILL_FRAGMENT_RE.test(query)) return null;

  let replaceEnd = caret;
  while (replaceEnd < text.length && !/\s/.test(text[replaceEnd]!)) {
    replaceEnd += 1;
  }

  return {
    trigger: first,
    query,
    replaceStart: tokenStart,
    replaceEnd,
  };
}

/** Removes the in-progress `/query` or `$query` token once the user picks a skill chip. */
export function stripSkillQueryRange(
  text: string,
  range: Pick<ActiveSkillQuery, 'replaceStart' | 'replaceEnd'>,
): string {
  const head = text.slice(0, range.replaceStart);
  const tail = text.slice(range.replaceEnd);
  if (head.endsWith(' ') && tail.startsWith(' ')) {
    return `${head}${tail.slice(1)}`;
  }
  if (!head && tail.startsWith(' ')) {
    return tail.slice(1);
  }
  return `${head}${tail}`;
}

export function skillToken(skill: Pick<DodoSkillItem, 'trigger' | 'name'>): string {
  return `${skill.trigger}${skill.name}`;
}

/** Filters skills by name and description, ranking prefix name matches first. */
export function filterSkills(
  skills: readonly DodoSkillItem[],
  query: string,
  trigger?: SkillTrigger | null,
): DodoSkillItem[] {
  const needle = query.trim().toLowerCase();
  const candidates = skills.filter((item) => {
    // Allow `/` on Codex to still surface `$` skills so mobile users don't have to hunt for `$`,
    // while `$` specifically filters to `$` skills when present.
    if (trigger === '$' && item.trigger !== '$') return false;
    if (!needle) return true;
    return (
      item.name.toLowerCase().includes(needle)
      || item.description.toLowerCase().includes(needle)
    );
  });

  if (!needle) return [...candidates];

  return [...candidates].sort((a, b) => {
    const aStarts = a.name.toLowerCase().startsWith(needle) ? 0 : 1;
    const bStarts = b.name.toLowerCase().startsWith(needle) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return a.name.localeCompare(b.name);
  });
}

/** Combines selected skill chips and free-form draft text without duplicating leading tokens. */
export function composePromptMessage(args: {
  selectedSkills: readonly Pick<DodoSkillItem, 'trigger' | 'name'>[];
  draft: string;
}): string {
  const trimmedDraft = args.draft.trim();
  const tokens: string[] = [];
  const seen = new Set<string>();

  for (const skill of args.selectedSkills) {
    const token = skillToken(skill);
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }

  if (tokens.length === 0) {
    return trimmedDraft;
  }

  let remaining = trimmedDraft;
  for (const token of tokens) {
    if (remaining === token) {
      remaining = '';
    } else if (remaining.startsWith(`${token} `) || remaining.startsWith(`${token}\n`)) {
      remaining = remaining.slice(token.length).trimStart();
    }
  }

  return remaining ? `${tokens.join(' ')} ${remaining}` : tokens.join(' ');
}

const LEADING_SKILL_TOKEN_RE = /^([/$][a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63})(?=$|\s)/;

/**
 * Extracts leading `/command` or `$skill` tokens from a user turn so the bubble
 * can highlight invoked skills distinctly from the rest of the prompt.
 */
export function extractLeadingSkillTokens(
  content: string,
  commandName?: string,
): { badges: string[]; body: string } {
  const badges: string[] = [];
  const seen = new Set<string>();
  let rest = content.trimStart();

  if (commandName) {
    const cleanCmd = commandName.trim();
    if (cleanCmd) {
      seen.add(cleanCmd);
      badges.push(cleanCmd);
      if (rest === cleanCmd) {
        rest = '';
      } else if (rest.startsWith(`${cleanCmd} `) || rest.startsWith(`${cleanCmd}\n`)) {
        rest = rest.slice(cleanCmd.length).trimStart();
      }
    }
  }

  while (badges.length < 4 && rest) {
    const match = LEADING_SKILL_TOKEN_RE.exec(rest);
    if (!match) break;
    const token = match[1]!;
    // Avoid mistaking absolute Unix paths like `/home/user/file.png` for a slash skill:
    // a skill token has no second `/` inside it.
    if (!seen.has(token)) {
      seen.add(token);
      badges.push(token);
    }
    rest = rest.slice(token.length).trimStart();
  }

  return { badges, body: rest };
}
