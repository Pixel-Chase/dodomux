/**
 * Minimal ANSI SGR renderer input for the terminal mirror: turns
 * `tmux capture-pane -e` output into styled text runs, line by line.
 * Only colour/attribute sequences are interpreted; any other escape sequence
 * is dropped, so captured bytes can never act on the page.
 */

export type AnsiStyle = {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strike?: boolean;
};

export type AnsiSegment = { text: string; style: AnsiStyle };

const BASE_COLORS = [
  '#1e1e1e', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#d0d0d0',
  '#5c6370', '#ff7b86', '#b5e890', '#ffd580', '#7cc4ff', '#de9bf5', '#79d5e0', '#ffffff',
];

/** xterm 256-colour palette entry as a CSS colour. */
export function color256(index: number): string {
  if (index < 16) return BASE_COLORS[index]!;
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return `rgb(${level},${level},${level})`;
  }
  const cube = index - 16;
  const steps = [0, 95, 135, 175, 215, 255];
  return `rgb(${steps[Math.floor(cube / 36)]},${steps[Math.floor(cube / 6) % 6]},${steps[cube % 6]})`;
}

function applyExtendedColor(params: number[], index: number, target: 'fg' | 'bg', style: AnsiStyle): number {
  const mode = params[index + 1];
  if (mode === 5 && params[index + 2] !== undefined) {
    const value = params[index + 2]!;
    if (value >= 0 && value <= 255) style[target] = color256(value);
    return index + 2;
  }
  if (mode === 2 && params[index + 4] !== undefined) {
    const [r, g, b] = [params[index + 2]!, params[index + 3]!, params[index + 4]!].map((v) => Math.min(255, Math.max(0, v)));
    style[target] = `rgb(${r},${g},${b})`;
    return index + 4;
  }
  return index + 1;
}

export function applySgr(current: AnsiStyle, rawParams: string): AnsiStyle {
  const params = rawParams === '' ? [0] : rawParams.split(/[;:]/).map((part) => (part === '' ? 0 : Number(part)));
  let style: AnsiStyle = { ...current };
  for (let index = 0; index < params.length; index += 1) {
    const code = params[index]!;
    if (code === 0) style = {};
    else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 3) style.italic = true;
    else if (code === 4) style.underline = true;
    else if (code === 7) style.inverse = true;
    else if (code === 9) style.strike = true;
    else if (code === 22) { style.bold = false; style.dim = false; }
    else if (code === 23) style.italic = false;
    else if (code === 24) style.underline = false;
    else if (code === 27) style.inverse = false;
    else if (code === 29) style.strike = false;
    else if (code >= 30 && code <= 37) style.fg = BASE_COLORS[code - 30];
    else if (code === 38) index = applyExtendedColor(params, index, 'fg', style);
    else if (code === 39) delete style.fg;
    else if (code >= 40 && code <= 47) style.bg = BASE_COLORS[code - 40];
    else if (code === 48) index = applyExtendedColor(params, index, 'bg', style);
    else if (code === 49) delete style.bg;
    else if (code >= 90 && code <= 97) style.fg = BASE_COLORS[code - 90 + 8];
    else if (code >= 100 && code <= 107) style.bg = BASE_COLORS[code - 100 + 8];
  }
  return style;
}

// CSI (incl. SGR), OSC, and two-byte escapes.
const ESCAPE_RE = /\u001B(?:\[([0-?]*)([ -/]*)([@-~])|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

/** Parses captured terminal text into lines of styled segments. */
export function parseAnsi(input: string): AnsiSegment[][] {
  const lines: AnsiSegment[][] = [];
  let style: AnsiStyle = {};
  for (const rawLine of input.replace(/\r/g, '').split('\n')) {
    const segments: AnsiSegment[] = [];
    let lastIndex = 0;
    ESCAPE_RE.lastIndex = 0;
    for (let match = ESCAPE_RE.exec(rawLine); match; match = ESCAPE_RE.exec(rawLine)) {
      if (match.index > lastIndex) segments.push({ text: rawLine.slice(lastIndex, match.index), style });
      if (match[3] === 'm' && !match[2]) style = applySgr(style, match[1] ?? '');
      lastIndex = ESCAPE_RE.lastIndex;
    }
    if (lastIndex < rawLine.length) segments.push({ text: rawLine.slice(lastIndex), style });
    lines.push(
      segments
        .map((segment) => ({ ...segment, text: segment.text.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '') }))
        .filter((segment) => segment.text.length > 0),
    );
  }
  return lines;
}
