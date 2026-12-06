/**
 * Coarse, parser-independent signals read from the bottom of a tmux screen.
 *
 * They never drive input. They only tell the phone "the agent seems to wait
 * on something DodoMux did not recognize; open the terminal", so a Claude or
 * Codex UI change can never leave the user stuck without a way to answer.
 */

const ANSI_RE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;
const TAIL_LINES = 18;

const SELECTED_OPTION_RE = /^\s*[│|]?\s*[❯›>▶➜]\s*\d+[.)]\s+\S/u;
const OPTION_RE = /^\s*[│|]?\s*(?:[❯›>▶➜●◉○]\s*)?\d+[.)]\s+\S/u;
const CHECKBOX_RE = /^\s*[│|]?\s*[❯›>]?\s*(?:\[[ xX✓]\]|[☐☑☒◻◼])\s+\S/u;
const HINT_RE = /(?:esc to (?:cancel|go back)|enter to (?:select|confirm|submit)|press enter|↑\/↓|\(y\/n\)|\[y\/n\]|\(yes\/no\)|\[yes\/no\]|y\/n\??\s*$)/iu;

function tailLines(screen: string): string[] {
  return screen
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/u, ''))
    .filter((line) => line.trim().length > 0)
    .slice(-TAIL_LINES);
}

/**
 * Plain-text last non-empty line of a tmux screen capture, with ANSI escape
 * sequences stripped, for compact session-list previews.
 */
export function summarizeScreenTail(screen: string): string {
  return tailLines(screen).at(-1)?.trim() ?? '';
}

/**
 * True when the bottom of the screen looks like an interactive menu or a
 * yes/no question: a highlighted numbered option among other options,
 * checkbox rows, or a keyboard hint on one of the last lines.
 */
export function looksLikeInteractivePrompt(screen: string): boolean {
  const lines = tailLines(screen);
  if (lines.length === 0) return false;
  const selected = lines.some((line) => SELECTED_OPTION_RE.test(line));
  const options = lines.filter((line) => OPTION_RE.test(line)).length;
  if (selected && options >= 2) return true;
  if (lines.filter((line) => CHECKBOX_RE.test(line)).length >= 2) return true;
  return lines.slice(-3).some((line) => HINT_RE.test(line));
}
