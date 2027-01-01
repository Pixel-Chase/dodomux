/**
 * Short plain text for a notification. It can appear on a locked screen, so
 * anything that looks like a credential is masked before the text is cut.
 */

const MASK = '•••';

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  // user:password@host
  [/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi, `$1${MASK}@`],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${MASK}`],
  [/((?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|密码|密钥|口令|令牌)["'`]?\s*(?:[:=：]|是|为|\bis\b)\s*)(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s,;，。；]+)/gi, `$1${MASK}`],
  [/\b(?:sk|pk|rk)[-_][\w-]{12,}/g, MASK],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|npm_|hf_)[\w-]{8,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z\d]{12,}\b/g, MASK],
  [/\bAIza[\w-]{20,}/g, MASK],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, MASK],
  // Any other long run mixing letters and digits. Shorter commit ids stay readable.
  [/(?<![\w+/=-])(?=[\w+=-]*\d)(?=[\w+=-]*[a-z])[\w+=-]{32,}/gi, MASK],
];

export function maskSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);
}

function plainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/gm, ' ')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text: string, limit: number): string {
  const characters = [...text];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('').trimEnd()}…` : text;
}

/** One line of an agent's reply, or null when nothing readable is left. */
export function previewText(text: unknown, limit = 160): string | null {
  if (typeof text !== 'string') return null;
  // Only the start is shown; do not run the patterns over a whole report.
  return clip(plainText(maskSecrets(text.slice(0, 8_000))), limit) || null;
}

const OPTION_MARKS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];

/** The first question and its options; further questions are only counted. */
export function previewQuestion(
  questions: readonly { question: string; options: readonly { label: string }[] }[],
): string | null {
  const first = questions[0];
  const question = previewText(first?.question, 90);
  if (!first || !question) return null;
  const options = first.options.slice(0, OPTION_MARKS.length)
    .map((option, index) => `${OPTION_MARKS[index]} ${previewText(option.label, 24) ?? ''}`);
  return [question, ...options, ...(questions.length > 1 ? [`(+${questions.length - 1})`] : [])].join(' ');
}
