import { useLayoutEffect, useSyncExternalStore } from 'react';

import {
  isTextEntry,
  nextKeyboardState,
  nextStableSize,
  viewportFrame,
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

    const update = () => {
      raf = 0;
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
      const frame = viewportFrame(reading, keyboard, offsetTop, restingHeight, (height) =>
        standalone && document.elementFromPoint(Math.floor(reading.width / 2), height - 1) !== null);
      if (frame.height === null) html.style.removeProperty('--app-visible-height');
      else html.style.setProperty('--app-visible-height', `${frame.height}px`);
      if (frame.top) html.style.setProperty('--app-visible-top', `${frame.top}px`);
      else html.style.removeProperty('--app-visible-top');
      if (keyboard) html.style.setProperty('--app-safe-bottom', '0px');
      else html.style.removeProperty('--app-safe-bottom');
      snapshot = { reading, offsetTop, scrollY: window.scrollY, stable, keyboard, standalone };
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
      focusTimers.forEach(id => window.clearTimeout(id));
      cancelAnimationFrame(raf);
      for (const name of ['--app-visible-height', '--app-visible-top', '--app-safe-bottom']) {
        html.style.removeProperty(name);
      }
    };
  }, []);
}
