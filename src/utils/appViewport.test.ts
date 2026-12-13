import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canScrollToward,
  composerKeyboardFallback,
  isKeyboardOpen,
  isTextEntry,
  layoutViewportReading,
  nextKeyboardState,
  nextStableSize,
  viewportFrameHeight,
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

test('an iOS resume reporting zero before focus cannot collapse this or the next composer tap', () => {
  const resumed = { ...short, visualHeight: 0 };
  const before = nextKeyboardState(null, layoutViewportReading(resumed));
  const focused = layoutViewportReading({ ...resumed, editing: true });
  const state = nextKeyboardState(before, focused);
  assert.equal(state.open, false);
  assert.equal(viewportFrameHeight(focused, state.open, full.height, () => false), 812);
  assert.equal(resumed.visualHeight, 0); // Diagnostics keep the raw WebKit sample.
  const tap = { width: 402, settled: true };
  assert.equal(composerKeyboardFallback(tap, focused, full, null), 472);
  const recovered = { ...short, editing: true };
  assert.equal(composerKeyboardFallback(tap, recovered, full, { width: 402, height: 0 }), 472);
  assert.equal(composerKeyboardFallback(tap, recovered, full, { width: 402, height: 438 }), 438);
});

test('ignore invalid viewport heights, use CSS when both heights vanish and accept the next real resize', () => {
  for (const visualHeight of [0, -1, 0.1, NaN, Infinity]) {
    const focused = layoutViewportReading({ ...short, visualHeight, editing: true });
    assert.equal(focused.visualHeight, 812);
    const unavailable = layoutViewportReading({ ...focused, height: 0, visualHeight });
    assert.equal(viewportFrameHeight(unavailable, true, full.height, () => false), null);
  }
  const actual = layoutViewportReading({ ...short, visualHeight: 477, editing: true });
  assert.equal(nextKeyboardState(null, actual).open, true);
  assert.equal(viewportFrameHeight(actual, true, full.height, () => false), 477);
});

test('a settled composer tap recovers the stuck standalone window, even on a cold launch', () => {
  const focused = { ...short, editing: true };
  const tap = { width: 402, settled: true };
  assert.equal(composerKeyboardFallback(null, focused, full, null), null);
  assert.equal(composerKeyboardFallback({ ...tap, settled: false }, focused, full, null), null);
  const recovered = composerKeyboardFallback(tap, focused, full, null);
  // The top of the keyboard toolbar in the 402 × 874 capture is at 487.
  assert.ok(recovered !== null && recovered >= 440 && recovered < 487);
  assert.equal(composerKeyboardFallback(tap, focused, full, { width: 402, height: 438 }), 438);
  assert.equal(composerKeyboardFallback(tap, focused, full, { width: 390, height: 410 }), recovered);
});

test('real keyboard, accessory, blur, zoom, full window and rotation bypass the composer fallback', () => {
  const tap = { width: 402, settled: true };
  const focused = { ...short, editing: true };
  for (const sample of [
    { ...focused, visualHeight: 477 }, { ...focused, height: 477, visualHeight: 477 },
    { ...focused, visualHeight: 798 }, short, { ...focused, scale: 1.5 },
    { ...focused, height: 874, visualHeight: 874 }, { ...focused, width: 390 },
  ]) assert.equal(composerKeyboardFallback(tap, sample, full, null), null);
  assert.equal(composerKeyboardFallback(tap, focused, { width: 1024, height: 1366 }, null), null);
  const tablet = { ...focused, width: 768, height: 962, visualHeight: 962 };
  assert.equal(composerKeyboardFallback({ width: 768, settled: true }, tablet, { width: 768, height: 1024 }, null), null);
});

test('an installed window uses only confirmed reachable space after dismissal', () => {
  assert.equal(viewportFrameHeight(short, false, full.height, () => true), 874);
  assert.equal(viewportFrameHeight(short, false, full.height, () => false), null);
});

test('a cold launch only accepts a taller screen when its bottom pixel is reachable', () => {
  const first = nextStableSize(null, short);
  assert.equal(first.height, 812);
  const candidate = Math.max(first.height, 874);
  assert.equal(viewportFrameHeight(short, false, candidate, height => height <= 812), null);
  assert.equal(viewportFrameHeight(short, false, candidate, height => height <= 874), 874);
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
  assert.equal(viewportFrameHeight(initial, false, 874, () => true), 477);
  const accessory = { ...short, visualHeight: 798, editing: true };
  assert.equal(viewportFrameHeight(accessory, false, 874, () => true), 798);
  assert.equal(viewportFrameHeight({ ...initial, scale: 2 }, false, 874, () => true), null);
});

test('a keyboard frame takes the visible height and needs no hit test', () => {
  const open = { ...short, editing: true, visualHeight: 477 };
  assert.equal(viewportFrameHeight(open, true, full.height, () => assert.fail('unexpected hit test')), 477);
  // The keyboard closing before blur still bounds the frame by what is visible.
  assert.equal(viewportFrameHeight({ ...short, visualHeight: 477 }, true, full.height, () => assert.fail('unexpected hit test')), 477);
  assert.equal(viewportFrameHeight({ ...short, scale: 2 }, false, full.height, () => assert.fail('unexpected hit test')), null);
});

test('a drag scrolls a box only while it can still move that way', () => {
  const list = { overflow: 'auto', position: 0, size: 2000, client: 400 };
  // Finger moving up (negative) reads further down the list; at the top it cannot go back.
  assert.equal(canScrollToward(list, -12), true);
  assert.equal(canScrollToward(list, 12), false);
  const end = { ...list, position: 1600 };
  assert.equal(canScrollToward(end, -12), false);
  assert.equal(canScrollToward(end, 12), true);
  // Fractional scroll positions at the end (iOS reports them on zoomed displays).
  assert.equal(canScrollToward({ ...list, position: 1599.7 }, -12), false);
  assert.equal(canScrollToward({ ...list, overflow: 'scroll', position: 800 }, 12), true);
});

test('a box that does not scroll never takes a drag', () => {
  assert.equal(canScrollToward({ overflow: 'visible', position: 0, size: 2000, client: 400 }, -12), false);
  assert.equal(canScrollToward({ overflow: 'hidden', position: 100, size: 2000, client: 400 }, 12), false);
  assert.equal(canScrollToward({ overflow: 'auto', position: 0, size: 400, client: 400 }, -12), false);
  assert.equal(canScrollToward({ overflow: 'auto', position: 0, size: 2000, client: 400 }, 0), false);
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
