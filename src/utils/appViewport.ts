/**
 * Viewport bookkeeping for iOS, where the window height cannot be trusted around
 * the software keyboard: an installed (standalone) web app can report a window that
 * is shorter after the keyboard closes than before it opened, and `innerHeight` may
 * shrink along with the keyboard, so it is no reference for "is the keyboard up".
 */

/** The visual viewport this much under the stable height, with a text field focused, means the keyboard is up. */
export const KEYBOARD_MIN_PX = 24;

export type ViewportReading = {
  /** `window.innerWidth`. */
  width: number;
  /** `window.innerHeight`. */
  height: number;
  /** `visualViewport.height`, or `innerHeight` without a visual viewport. */
  visualHeight: number;
  /** `visualViewport.scale`, or 1. */
  scale: number;
  /** A text field has focus, so the software keyboard may be up. */
  editing: boolean;
};

/** The tallest window seen at this width while no text field had focus. */
export type StableSize = { width: number; height: number };

export function usableHeight(height: number): boolean {
  return Number.isFinite(height) && Math.round(height) > 0;
}

/** WebKit can report zero after a standalone app resumes. Keep the original
 * reading for diagnostics, but treat an unusable viewport like a missing one. */
export function layoutViewportReading(raw: ViewportReading): ViewportReading {
  return usableHeight(raw.visualHeight) ? raw : { ...raw, visualHeight: raw.height };
}

export function nextStableSize(prev: StableSize | null, reading: ViewportReading): StableSize {
  if (!prev || prev.width !== reading.width) {
    return { width: reading.width, height: reading.height };
  }
  if (reading.editing || reading.height <= prev.height) return prev;
  return { width: prev.width, height: reading.height };
}

export function isKeyboardOpen(stable: StableSize, reading: ViewportReading): boolean {
  return reading.editing
    && Math.abs(reading.scale - 1) < 0.01
    && reading.visualHeight < stable.height - KEYBOARD_MIN_PX;
}

export type KeyboardState = { reference: StableSize; open: boolean };

/** A software keyboard can either overlay the layout window or resize it together
 * with the visual viewport. Keep the last unobscured layout as the reference. */
export function nextKeyboardState(previous: KeyboardState | null, reading: ViewportReading): KeyboardState {
  const overlaid = reading.visualHeight < reading.height - 1 && Math.abs(reading.scale - 1) < 0.01;
  const closing = previous?.open === true && !reading.editing && overlaid;
  const reference = !previous || previous.reference.width !== reading.width || overlaid || !reading.editing
    ? { width: reading.width, height: reading.height }
    : previous.reference;
  return { reference, open: closing || isKeyboardOpen(reference, reading) };
}

/** One touch opening the iOS standalone composer. A real resize consumes the
 * touch, so dismissing a keyboard without blurring cannot bring it back. */
export type ComposerTouch = { width: number; settled: boolean };

export function composerKeyboardFallback(
  touch: ComposerTouch | null,
  reading: ViewportReading,
  screen: StableSize,
  measured: StableSize | null,
): number | null {
  if (!touch?.settled || !reading.editing || Math.abs(reading.scale - 1) >= 0.01) return null;
  const { width, height, visualHeight } = reading;
  if (touch.width !== width || screen.width !== width || width > 500 || screen.height <= width) return null;
  // In the stuck state both viewports report the same short resting window
  // (e.g. 812 on an 874px screen). Respect even a small visible accessory bar.
  const gap = screen.height - height;
  if (gap < KEYBOARD_MIN_PX || gap > 100 || Math.abs(visualHeight - height) > 1) return null;
  // Reserve roughly a portrait keyboard plus its toolbar. A previously seen
  // taller keyboard at this width can require still more space.
  const estimate = screen.height - width;
  return measured?.width === width && usableHeight(measured.height) ? Math.min(estimate, measured.height) : estimate;
}

/**
 * Height of the fixed app frame, or null to use CSS `100dvh`. The frame always
 * starts at the top of the layout viewport: it never follows
 * `visualViewport.offsetTop`. On iOS that offset moves with every drag and
 * keyboard animation, and a frame that chases it moves the header and the
 * composer along with the gesture until both leave the screen. Instead the
 * document is kept scrolled to the top (see `useAppViewport`), so the visible
 * area starts at the frame's top and only its height has to follow.
 */
export function viewportFrameHeight(
  reading: ViewportReading,
  keyboard: boolean,
  restingHeight: number,
  canReachBottom: (height: number) => boolean,
): number | null {
  if (Math.abs(reading.scale - 1) >= 0.01) return null;
  // Focus can arrive after both viewports have already shrunk. The visible
  // rectangle still bounds the input even if keyboard detection has no baseline.
  if (reading.editing || keyboard) {
    return usableHeight(reading.visualHeight) ? Math.round(reading.visualHeight) : null;
  }
  if (restingHeight > reading.height && canReachBottom(restingHeight)) return restingHeight;
  return null;
}

/** One axis of a box that may scroll: its overflow style and scroll metrics. */
export type ScrollAxis = {
  /** Computed `overflow-x` or `overflow-y`. */
  overflow: string;
  /** `scrollTop` or `scrollLeft`. */
  position: number;
  /** `scrollHeight` or `scrollWidth`. */
  size: number;
  /** `clientHeight` or `clientWidth`. */
  client: number;
};

/**
 * Whether a drag of `delta` CSS pixels (finger travel; positive is down or
 * right) can still scroll this box. A box at its edge passes the drag on to
 * the page, which on iOS pans the whole app while the keyboard is up.
 */
export function canScrollToward(axis: ScrollAxis, delta: number): boolean {
  if (delta === 0 || !/^(auto|scroll|overlay)$/.test(axis.overflow)) return false;
  if (axis.size - axis.client <= 1) return false;
  return delta > 0 ? axis.position > 0.5 : axis.position + axis.client < axis.size - 0.5;
}

const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number']);

type FocusTarget = {
  tagName: string;
  type?: string;
  readOnly?: boolean;
  disabled?: boolean;
  isContentEditable?: boolean;
};

/** Focus on this element brings up the software keyboard. */
export function isTextEntry(element: FocusTarget | null | undefined): boolean {
  if (!element) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName.toLowerCase();
  if (element.readOnly || element.disabled) return false;
  if (tag === 'textarea') return true;
  return tag === 'input' && TEXT_INPUT_TYPES.has((element.type ?? '').toLowerCase());
}
