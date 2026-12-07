import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isKeyboardOpen,
  isTextEntry,
  isViewportShrunk,
  nextStableSize,
  type ViewportReading,
} from './appViewport';

const reading = (overrides: Partial<ViewportReading> = {}): ViewportReading => ({
  width: 430,
  height: 932,
  visualHeight: 932,
  scale: 1,
  editing: false,
  ...overrides,
});

test('the stable height is the tallest window seen without a focused text field', () => {
  let stable = nextStableSize(null, reading());
  assert.deepEqual(stable, { width: 430, height: 932 });

  // The keyboard shrinks innerHeight together with the visual viewport.
  stable = nextStableSize(stable, reading({ height: 520, visualHeight: 520, editing: true }));
  assert.deepEqual(stable, { width: 430, height: 932 });

  // After the keyboard the standalone window stays 66px short: it is not the new reference.
  stable = nextStableSize(stable, reading({ height: 866, visualHeight: 866 }));
  assert.deepEqual(stable, { width: 430, height: 932 });
});

test('a taller window raises the stable height, unless a text field has focus', () => {
  const start = nextStableSize(null, reading({ height: 866 }));
  assert.equal(nextStableSize(start, reading({ height: 932 })).height, 932);
  assert.equal(nextStableSize(start, reading({ height: 932, editing: true })).height, 866);
});

test('a new width (rotation) starts the stable height over', () => {
  const portrait = nextStableSize(null, reading());
  assert.deepEqual(nextStableSize(portrait, reading({ width: 932, height: 430 })), { width: 932, height: 430 });
});

test('the keyboard is up when a text field has focus and the visual viewport is short', () => {
  const stable = { width: 430, height: 932 };
  // innerHeight follows the keyboard, so only the stable height tells.
  assert.equal(isKeyboardOpen(stable, reading({ height: 520, visualHeight: 520, editing: true })), true);
  assert.equal(isKeyboardOpen(stable, reading({ visualHeight: 520, editing: true })), true);
  // A hardware keyboard leaves only the input accessory bar.
  assert.equal(isKeyboardOpen(stable, reading({ visualHeight: 866, editing: true })), true);
  assert.equal(isKeyboardOpen(stable, reading({ visualHeight: 920, editing: true })), false);
  assert.equal(isKeyboardOpen(stable, reading({ visualHeight: 520 })), false);
});

test('a pinch zoom is not a keyboard', () => {
  const stable = { width: 430, height: 932 };
  assert.equal(isKeyboardOpen(stable, reading({ visualHeight: 466, scale: 2, editing: true })), false);
});

test('a window that stays short after the keyboard is shrunk', () => {
  const stable = { width: 430, height: 932 };
  assert.equal(isViewportShrunk(stable, reading({ height: 866 })), true);
  assert.equal(isViewportShrunk(stable, reading({ height: 930 })), false);
  assert.equal(isViewportShrunk(stable, reading({ height: 866, editing: true })), false);
  assert.equal(isViewportShrunk(stable, reading({ width: 932, height: 430 })), false);
});

test('only fields that bring up the keyboard count as text entry', () => {
  assert.equal(isTextEntry({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTextEntry({ tagName: 'TEXTAREA', readOnly: true }), false);
  assert.equal(isTextEntry({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isTextEntry({ tagName: 'INPUT', type: 'text', disabled: true }), false);
  assert.equal(isTextEntry({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isTextEntry({ tagName: 'INPUT', type: 'file' }), false);
  assert.equal(isTextEntry({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTextEntry({ tagName: 'BUTTON' }), false);
  assert.equal(isTextEntry(null), false);
});
