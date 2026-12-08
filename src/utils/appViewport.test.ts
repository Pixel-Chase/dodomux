import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isKeyboardOpen,
  isTextEntry,
  nextKeyboardState,
  nextStableSize,
  viewportFrame,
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

const full = { width: 402, height: 874 };
const short = reading({ width: 402, height: 812, visualHeight: 812 });

test('an installed window uses only confirmed reachable space after dismissal', () => {
  assert.deepEqual(viewportFrame(short, false, 0, full.height, () => true), { height: 874, top: 0 });
  assert.deepEqual(viewportFrame(short, false, 0, full.height, () => false), { height: null, top: 0 });
});

test('a cold launch only accepts a taller screen when its bottom pixel is reachable', () => {
  const first = nextStableSize(null, short);
  assert.equal(first.height, 812);
  const candidate = Math.max(first.height, 874);
  assert.deepEqual(viewportFrame(short, false, 0, candidate, height => height <= 812), { height: null, top: 0 });
  assert.deepEqual(viewportFrame(short, false, 0, candidate, height => height <= 874), { height: 874, top: 0 });
});

test('an overlaid keyboard can close before blur or after focusout on the short iOS window', () => {
  const start = nextKeyboardState(null, { ...short, height: 874, visualHeight: 874 });
  const open = nextKeyboardState(start, { ...short, editing: true, visualHeight: 477 });
  assert.equal(open.open, true);
  assert.equal(nextKeyboardState(open, { ...short, editing: true }).open, false);
  const closing = nextKeyboardState(open, { ...short, visualHeight: 477 });
  assert.equal(closing.open, true);
  assert.equal(nextKeyboardState(closing, short).open, false);
});

test('a keyboard resizing both viewports retains its pre-focus reference', () => {
  const start = nextKeyboardState(null, short);
  assert.equal(nextKeyboardState(start, { ...short, height: 477, visualHeight: 477, editing: true }).open, true);
});

test('a focused field stays within the visible window even without a pre-keyboard baseline', () => {
  const initial = { ...short, height: 477, visualHeight: 477, editing: true };
  assert.equal(nextKeyboardState(null, initial).open, false);
  assert.deepEqual(viewportFrame(initial, false, 0, 874, () => true), { height: 477, top: 0 });
  const accessory = { ...short, visualHeight: 798, editing: true };
  assert.deepEqual(viewportFrame(accessory, false, 6, 874, () => true), { height: 798, top: 6 });
  assert.deepEqual(viewportFrame({ ...initial, scale: 2 }, false, 0, 874, () => true), { height: null, top: 0 });
});

test('a keyboard frame follows the visible top as well as its height', () => {
  const open = { ...short, editing: true, visualHeight: 477 };
  assert.deepEqual(viewportFrame(open, true, 0, full.height, () => assert.fail('unexpected hit test')), { height: 477, top: 0 });
  assert.deepEqual(viewportFrame(open, true, 235, full.height, () => assert.fail('unexpected hit test')), { height: 477, top: 235 });
  assert.deepEqual(viewportFrame({ ...short, scale: 2 }, false, 235, full.height, () => assert.fail('unexpected hit test')), { height: null, top: 0 });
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
