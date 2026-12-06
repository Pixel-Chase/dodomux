import type { RawTerminalKey } from '../types/dodo';

/**
 * Target minimum column width on narrow portrait phones so Claude Code (Ink)
 * and Codex (Ratatui) status bars and prompt boxes do not overflow-wrap.
 */
export const MIN_SAFE_AGENT_COLS = 66;
export const TERMINAL_FONT_MIN = 8;
export const TERMINAL_FONT_MAX = 18;
const DEFAULT_CELL_WIDTH_RATIO = 0.6;

export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return 11;
  const rounded = Math.round(size * 2) / 2;
  return Math.max(TERMINAL_FONT_MIN, Math.min(TERMINAL_FONT_MAX, rounded));
}

/**
 * Picks a readable default font size for the current viewport width while
 * keeping at least `minCols` columns visible on portrait phones.
 */
export function defaultTerminalFontSize(
  containerWidthPx: number,
  options: { minCols?: number; cellWidthRatio?: number } = {},
): number {
  const width = Number.isFinite(containerWidthPx) && containerWidthPx > 0 ? containerWidthPx : 375;
  if (width >= 860) return 13;
  if (width >= 560) return 12;

  const minCols = options.minCols ?? MIN_SAFE_AGENT_COLS;
  const ratio = options.cellWidthRatio ?? DEFAULT_CELL_WIDTH_RATIO;
  const rawSize = width / (minCols * ratio);
  const stepped = Math.floor(rawSize * 2) / 2;
  return Math.max(9, Math.min(12, stepped));
}

/**
 * Picks an initial readable font size when the server keeps a split window's
 * original column count (`preserve-window`), avoiding unreadable <9px text.
 */
export function fitPreserveWindowFontSize(
  containerWidthPx: number,
  targetCols: number,
  cellWidthRatio = DEFAULT_CELL_WIDTH_RATIO,
): number {
  const width = Number.isFinite(containerWidthPx) && containerWidthPx > 0 ? containerWidthPx : 375;
  const cols = Number.isFinite(targetCols) && targetCols > 0 ? targetCols : 120;
  const fitted = Math.floor((width / (cols * cellWidthRatio)) * 2) / 2;
  return Math.max(9, Math.min(13, fitted));
}

/**
 * Converts measured container and character cell pixel dimensions into integer
 * terminal columns and rows bounded to safe PTY ranges.
 */
export function computeTerminalGrid(params: {
  widthPx: number;
  heightPx: number;
  cellWidthPx: number;
  cellHeightPx: number;
}): { cols: number; rows: number } {
  const { widthPx, heightPx, cellWidthPx, cellHeightPx } = params;
  const safeCellW = Number.isFinite(cellWidthPx) && cellWidthPx > 1 ? cellWidthPx : 7;
  const safeCellH = Number.isFinite(cellHeightPx) && cellHeightPx > 1 ? cellHeightPx : 15;
  const rawCols = Number.isFinite(widthPx) && widthPx > 0 ? Math.floor(widthPx / safeCellW) : 80;
  const rawRows = Number.isFinite(heightPx) && heightPx > 0 ? Math.floor(heightPx / safeCellH) : 24;
  return {
    cols: Math.max(20, Math.min(400, rawCols)),
    rows: Math.max(4, Math.min(200, rawRows)),
  };
}

const PTY_KEY_SEQUENCES: Readonly<Record<RawTerminalKey, string>> = {
  Enter: '\r',
  Escape: '\u001b',
  Tab: '\t',
  ShiftTab: '\u001b[Z',
  Up: '\u001b[A',
  Down: '\u001b[B',
  Left: '\u001b[D',
  Right: '\u001b[C',
  Space: ' ',
  Backspace: '\u007f',
  CtrlA: '\u0001',
  CtrlB: '\u0002',
  CtrlC: '\u0003',
  CtrlD: '\u0004',
  CtrlE: '\u0005',
  CtrlF: '\u0006',
  CtrlG: '\u0007',
  CtrlH: '\u0008',
  CtrlI: '\u0009',
  CtrlJ: '\u000a',
  CtrlK: '\u000b',
  CtrlL: '\u000c',
  CtrlM: '\u000d',
  CtrlN: '\u000e',
  CtrlO: '\u000f',
  CtrlP: '\u0010',
  CtrlQ: '\u0011',
  CtrlR: '\u0012',
  CtrlS: '\u0013',
  CtrlT: '\u0014',
  CtrlU: '\u0015',
  CtrlV: '\u0016',
  CtrlW: '\u0017',
  CtrlX: '\u0018',
  CtrlY: '\u0019',
  CtrlZ: '\u001a',
  Home: '\u001b[H',
  End: '\u001b[F',
  PageUp: '\u001b[5~',
  PageDown: '\u001b[6~',
};

/**
 * Encodes literal input text and quick-bar keys into exact PTY bytes for `/shell`.
 */
export function rawInputToPtyData(input: { text?: string; keys?: RawTerminalKey[] }): string {
  const chunks: string[] = [];
  if (input.text) chunks.push(input.text);
  if (input.keys) {
    for (const key of input.keys) {
      const seq = PTY_KEY_SEQUENCES[key];
      if (seq) chunks.push(seq);
    }
  }
  return chunks.join('');
}
