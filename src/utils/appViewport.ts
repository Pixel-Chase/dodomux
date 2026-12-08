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

/** Coordinates of a fixed frame, relative to the layout viewport. A null height uses CSS dvh. */
export function viewportFrame(
  reading: ViewportReading,
  keyboard: boolean,
  offsetTop: number,
  restingHeight: number,
  canReachBottom: (height: number) => boolean,
): { height: number | null; top: number } {
  if (Math.abs(reading.scale - 1) < 0.01) {
    // Focus can arrive after both viewports have already shrunk. The visible
    // rectangle still bounds the input even if keyboard detection has no baseline.
    if (reading.editing || keyboard) {
      return { height: Math.round(reading.visualHeight), top: Math.max(0, Math.round(offsetTop)) };
    }
    if (restingHeight > reading.height && canReachBottom(restingHeight)) {
      return { height: restingHeight, top: 0 };
    }
  }
  return { height: null, top: 0 };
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
