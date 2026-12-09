import { useLayoutEffect, useSyncExternalStore } from 'react';

import {
  canScrollToward,
  isTextEntry,
  nextKeyboardState,
  nextStableSize,
  viewportFrameHeight,
  type KeyboardState,
  type StableSize,
  type ViewportReading,
} from '../utils/appViewport';

/** What the viewport tracker last saw, for the diagnostics overlay. */
export type ViewportSnapshot = {
  reading: ViewportReading;
  offsetTop: number;
  scrollY: number;
  stable: StableSize;
  keyboard: boolean;
  standalone: boolean;
  /** Times the document was scrolled back to the top under the app frame. */
  resets: number;
  /** Drags kept from panning the app while a text field had focus. */
  blocked: number;
};

let snapshot: ViewportSnapshot | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useViewportSnapshot(): ViewportSnapshot | null {
  return useSyncExternalStore(subscribe, () => snapshot, () => null);
}

/** The fixed app frame is on screen: the document itself never needs to scroll. */
function appFrameMounted(): boolean {
  return document.querySelector('.app-viewport') !== null;
}

/**
 * Whether a drag over `target` scrolls something other than the page: a box on
 * the way up that can still move in the drag's direction, or a text field
 * (whose caret and selection drags stay native).
 */
function dragScrollsInside(target: EventTarget | null, dx: number, dy: number): boolean {
  const vertical = Math.abs(dy) >= Math.abs(dx);
  for (
    let element = target instanceof Element ? target : null;
    element && element !== document.body && element !== document.documentElement;
    element = element.parentElement
  ) {
    if (isTextEntry(element as HTMLInputElement)) return true;
    const style = window.getComputedStyle(element);
    const canScroll = vertical
      ? canScrollToward({
        overflow: style.overflowY,
        position: element.scrollTop,
        size: element.scrollHeight,
        client: element.clientHeight,
      }, dy)
      : canScrollToward({
        overflow: style.overflowX,
        position: element.scrollLeft,
        size: element.scrollWidth,
        client: element.clientWidth,
      }, dx);
    if (canScroll) return true;
  }
  return false;
}

function isStandalone(): boolean {
  return window.matchMedia?.('(display-mode: standalone)').matches === true
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** Sample once per frame, after WebKit has applied its focus, scroll and resize events. */
export function useAppViewport(): void {
  useLayoutEffect(() => {
    const html = document.documentElement;
    const vv = window.visualViewport;
    let stable: StableSize | null = null;
    let keyboardState: KeyboardState | null = null;
    let raf = 0;
    let focusTimers: number[] = [];
    let resets = 0;
    let blocked = 0;

    const update = () => {
      raf = 0;
      // The routes in the fixed frame scroll inside it, never the document. iOS
      // still scrolls the document to show a focused field above the keyboard,
      // and a drag can pan it while the keyboard is up. Undo that: the frame
      // starts at the top of the visible area again and only its height follows
      // the keyboard, so nothing chases the pan.
      const scrollY = window.scrollY;
      if (appFrameMounted() && (scrollY !== 0 || window.scrollX !== 0)) {
        window.scrollTo(0, 0);
        resets += 1;
      }
      const reading: ViewportReading = {
        width: window.innerWidth,
        height: window.innerHeight,
        visualHeight: vv?.height ?? window.innerHeight,
        scale: vv?.scale ?? 1,
        editing: isTextEntry(document.activeElement as HTMLInputElement | null),
      };
      stable = nextStableSize(stable, reading);
      keyboardState = nextKeyboardState(keyboardState, reading);
      const keyboard = keyboardState.open;
      const standalone = isStandalone();
      const offsetTop = vv?.offsetTop ?? 0;
      // A stale full height can point outside the native WebView. Only use
      // previously observed space if WebKit can still hit-test its bottom row.
      // On a cold launch there may be no full-height sample yet. The screen
      // is only a candidate in full-width iOS standalone mode, never proof.
      const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
      const restingHeight = iosStandalone && screen.width === reading.width
        ? Math.max(stable.height, screen.height)
        : stable.height;
      const frameHeight = viewportFrameHeight(reading, keyboard, restingHeight, (height) =>
        standalone && document.elementFromPoint(Math.floor(reading.width / 2), height - 1) !== null);
      if (frameHeight === null) html.style.removeProperty('--app-visible-height');
      else html.style.setProperty('--app-visible-height', `${frameHeight}px`);
      if (keyboard) html.style.setProperty('--app-safe-bottom', '0px');
      else html.style.removeProperty('--app-safe-bottom');
      snapshot = { reading, offsetTop, scrollY, stable, keyboard, standalone, resets, blocked };
      listeners.forEach((listener) => listener());
    };

    const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };
    // iOS can finish moving the visual viewport after the focus event and its
    // first animation frame. Also cover a tap reopening an already focused input.
    const sampleFocusTransition = (event: Event) => {
      const textField = event.target instanceof HTMLElement && isTextEntry(event.target as HTMLInputElement);
      if (event.type === 'pointerup' && !textField) return;
      schedule();
      if (!textField && !keyboardState?.open) return;
      focusTimers.forEach(id => window.clearTimeout(id));
      focusTimers = [120, 350, 700].map(delay => window.setTimeout(schedule, delay));
    };
    const fieldEvents = ['focusin', 'focusout', 'pointerup'];
    for (const event of fieldEvents) document.addEventListener(event, sampleFocusTransition, true);

    // While the keyboard is up the visible area is shorter than the layout
    // viewport, and a drag that nothing inside the frame can take (the
    // conversation already at its end, the header, the composer's buttons)
    // pans the whole app. Cancel such drags. Once WebKit has started a scroll,
    // its moves are no longer cancelable and are left alone.
    let lastTouch: { x: number; y: number } | null = null;
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      lastTouch = touch ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      const previous = lastTouch;
      lastTouch = touch ? { x: touch.clientX, y: touch.clientY } : null;
      if (!touch || !previous || !event.cancelable) return;
      if (!isTextEntry(document.activeElement as HTMLInputElement | null) || !appFrameMounted()) return;
      const dx = touch.clientX - previous.x;
      const dy = touch.clientY - previous.y;
      if (dx === 0 && dy === 0) return;
      if (dragScrollsInside(event.target, dx, dy)) return;
      event.preventDefault();
      blocked += 1;
    };
    document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
    update();
    // Both a restored PWA and a newly attached status bar can change the
    // available space without a focus transition.
    const events: [EventTarget, string][] = [
      [window, 'resize'], [window, 'scroll'], [window, 'pageshow'],
      [document, 'visibilitychange'],
    ];
    if (vv) events.push([vv, 'resize'], [vv, 'scroll']);
    for (const [target, event] of events) target.addEventListener(event, schedule, { passive: true });
    return () => {
      for (const [target, event] of events) target.removeEventListener(event, schedule);
      for (const event of fieldEvents) document.removeEventListener(event, sampleFocusTransition, true);
      document.removeEventListener('touchstart', onTouchStart, true);
      document.removeEventListener('touchmove', onTouchMove, true);
      focusTimers.forEach(id => window.clearTimeout(id));
      cancelAnimationFrame(raf);
      for (const name of ['--app-visible-height', '--app-safe-bottom']) {
        html.style.removeProperty(name);
      }
    };
  }, []);
}
