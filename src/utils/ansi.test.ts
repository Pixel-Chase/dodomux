import test from 'node:test';
import assert from 'node:assert/strict';

import { applySgr, color256, parseAnsi } from './ansi';

test('SGR colours and attributes become styled segments, reset clears them', () => {
  const [line] = parseAnsi('\u001b[1;31mERROR\u001b[0m done');
  assert.deepEqual(line, [
    { text: 'ERROR', style: { bold: true, fg: '#e06c75' } },
    { text: ' done', style: {} },
  ]);
});

test('256-colour and truecolour sequences are supported', () => {
  assert.equal(applySgr({}, '38;5;196').fg, color256(196));
  assert.equal(applySgr({}, '48;2;10;20;300').bg, 'rgb(10,20,255)');
  assert.equal(color256(244), 'rgb(128,128,128)');
  assert.equal(color256(16), 'rgb(0,0,0)');
});

test('styles carry across lines like a terminal, other escapes and controls are dropped', () => {
  const lines = parseAnsi('\u001b[32mok\nstill green\u001b[39m\u001b]8;;https://x\u0007link\u001b]8;;\u0007\u001b[2K\u0007');
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[1], [
    { text: 'still green', style: { fg: '#98c379' } },
    { text: 'link', style: {} },
  ]);
});

test('plain text passes through untouched', () => {
  assert.deepEqual(parseAnsi('❯ 1. Yes\n  2. No'), [
    [{ text: '❯ 1. Yes', style: {} }],
    [{ text: '  2. No', style: {} }],
  ]);
});
