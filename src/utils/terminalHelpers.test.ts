import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ctrlComboForLetter,
  extractSafeTerminalUrls,
  splitTextWithSafeUrls,
} from './terminalHelpers';
import { rawInputToPtyData } from './terminalSizing';

test('ctrlComboForLetter maps every ASCII letter to matching PTY bytes and allowlisted raw keys', () => {
  assert.equal(ctrlComboForLetter('1'), null);
  assert.equal(ctrlComboForLetter('ab'), null);
  assert.equal(ctrlComboForLetter(''), null);

  const ctrlA = ctrlComboForLetter('a');
  assert.deepEqual(ctrlA, { ptyData: '\u0001', rawKey: 'CtrlA' });
  assert.equal(rawInputToPtyData({ keys: [ctrlA.rawKey] }), '\u0001');

  const ctrlZ = ctrlComboForLetter('Z');
  assert.deepEqual(ctrlZ, { ptyData: '\u001a', rawKey: 'CtrlZ' });
  assert.equal(rawInputToPtyData({ keys: [ctrlZ.rawKey] }), '\u001a');

  for (let code = 65; code <= 90; code += 1) {
    const ch = String.fromCharCode(code);
    const combo = ctrlComboForLetter(ch);
    assert.ok(combo);
    assert.equal(rawInputToPtyData({ keys: [combo.rawKey] }), combo.ptyData);
  }
});

test('extractSafeTerminalUrls strips ANSI escapes, trims trailing punctuation, deduplicates, and ignores non-HTTP schemes', () => {
  const screen = [
    '\x1b[32mPR opened:\x1b[0m https://github.com/org/repo/pull/42.',
    'Preview: http://localhost:5173/session/abc, and (https://example.com/docs?x=1&y=2);',
    'Duplicate: https://github.com/org/repo/pull/42',
    'Ignored: javascript:alert(1) file:///etc/passwd',
  ].join('\n');

  assert.deepEqual(extractSafeTerminalUrls(screen), [
    'https://example.com/docs?x=1&y=2',
    'http://localhost:5173/session/abc',
    'https://github.com/org/repo/pull/42',
  ]);
});

test('splitTextWithSafeUrls preserves exact character sequence while marking valid links', () => {
  const line = 'Visit https://example.com/pr/9, or http://127.0.0.1:3000!';
  const parts = splitTextWithSafeUrls(line);
  assert.equal(parts.map((p) => p.text).join(''), line);
  assert.deepEqual(
    parts.filter((p) => p.href).map((p) => p.href),
    ['https://example.com/pr/9', 'http://127.0.0.1:3000/'],
  );
});
