import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clampTerminalFontSize,
  computeTerminalGrid,
  defaultTerminalFontSize,
  fitPreserveWindowFontSize,
  MIN_SAFE_AGENT_COLS,
  rawInputToPtyData,
} from './terminalSizing';

test('portrait mobile widths pick a readable font size that still fits >= 66 columns', () => {
  for (const width of [360, 375, 390, 412, 430]) {
    const size = defaultTerminalFontSize(width);
    assert.ok(size >= 9 && size <= 12, `width=${width} -> size=${size}`);
    const estimatedCols = Math.floor(width / (size * 0.6));
    assert.ok(estimatedCols >= MIN_SAFE_AGENT_COLS, `width=${width} -> cols=${estimatedCols}`);
  }
});

test('landscape mobile and desktop widths step up to comfortable reading sizes', () => {
  assert.equal(defaultTerminalFontSize(680), 12);
  assert.equal(defaultTerminalFontSize(844), 12);
  assert.equal(defaultTerminalFontSize(1024), 13);
});

test('preserve-window font sizing never shrinks to unreadable 6px text', () => {
  assert.equal(fitPreserveWindowFontSize(375, 160), 9);
  assert.equal(fitPreserveWindowFontSize(960, 120), 13);
});

test('terminal grid computation clamps degenerate dimensions to safe PTY bounds', () => {
  assert.deepEqual(
    computeTerminalGrid({ widthPx: 378, heightPx: 420, cellWidthPx: 6, cellHeightPx: 14 }),
    { cols: 63, rows: 30 },
  );
  assert.deepEqual(
    computeTerminalGrid({ widthPx: 0, heightPx: 0, cellWidthPx: 0, cellHeightPx: 0 }),
    { cols: 80, rows: 24 },
  );
  assert.deepEqual(
    computeTerminalGrid({ widthPx: 40, heightPx: 10, cellWidthPx: 8, cellHeightPx: 14 }),
    { cols: 20, rows: 4 },
  );
});

test('clampTerminalFontSize snaps to 0.5px increments within bounds', () => {
  assert.equal(clampTerminalFontSize(5), 8);
  assert.equal(clampTerminalFontSize(10.74), 10.5);
  assert.equal(clampTerminalFontSize(25), 18);
});

test('rawInputToPtyData encodes text and special keys in order', () => {
  assert.equal(rawInputToPtyData({ text: 'npm test', keys: ['Enter'] }), 'npm test\r');
  assert.equal(rawInputToPtyData({ keys: ['Escape', 'ShiftTab', 'CtrlC', 'Up'] }), '\u001b\u001b[Z\u0003\u001b[A');
});
