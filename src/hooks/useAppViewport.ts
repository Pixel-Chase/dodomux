import { useEffect, useSyncExternalStore } from 'react';

import {
  isKeyboardOpen,
  isTextEntry,
  isViewportShrunk,
  nextStableSize,
  type StableSize,
  type ViewportReading,
} from '../utils/appViewport';

/** How long the viewport must stay still after a text field loses focus before it is checked. */
const SETTLE_MS = 350;
/** The check runs this long after the field lost focus at the latest. */
const SETTLE_MAX_MS = 1500;

export type ViewportRepair = { at: number; before: number; after: number };

/** What the viewport tracker last saw, for the diagnostics overlay. */
export type ViewportSnapshot = {
  reading: ViewportReading;
  offsetTop: number;
  scrollY: number;
  stable: StableSize;
  keyboard: boolean;
  standalone: boolean;
  repairs: number;
  lastRepair: ViewportRepair | null;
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

/**
 * Lays the app out once more from scratch. An installed iOS web app whose window stayed
 * short after the keyboard closed measures it again (a scroll gesture does the same).
 * The app is hidden and shown within one task, before any rendering, so nothing sees it
 * without a size (a terminal's ResizeObserver included); scroll positions are put back.
 */
export function relayoutApp(appRoot: HTMLElement): void {
  const scrolled: Array<[Element, number, number]> = [];
  const walker = document.createTreeWalker(appRoot, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node as Element;
    if (element.scrollTop !== 0 || element.scrollLeft !== 0) {
      scrolled.push([element, element.scrollTop, element.scrollLeft]);
    }
  }
  const display = appRoot.style.display;
  appRoot.style.display = 'none';
  void appRoot.offsetHeight;
  appRoot.style.display = display;
  void appRoot.offsetHeight;
  for (const [element, top, left] of scrolled) {
    element.scrollTop = top;
    element.scrollLeft = left;
  }
}

/**
 * Keeps the layout in step with the software keyboard on iOS. While the keyboard is up,
 * `--app-visible-height` is the visible height above it (used by the screens with a
 * composer or a terminal) and `--app-safe-bottom` drops the home-indicator padding the
 * keyboard covers. After it closes, a window that did not grow back is laid out again,
 * and a document offset the keyboard left behind is reset.
 */
export function useAppViewport(): void {
  useEffect(() => {
    const html = document.documentElement;
    const vv = window.visualViewport;
    let stable: StableSize | null = null;
    let appliedHeight: number | null = null;
    let wasEditing = false;
    let settlePending = false;
    let settleDeadline = 0;
    let settleTimer: number | undefined;
    let repairs = 0;
    let lastRepair: ViewportRepair | null = null;

    const read = (): ViewportReading => ({
      width: window.innerWidth,
      height: window.innerHeight,
      visualHeight: vv?.height ?? window.innerHeight,
      scale: vv?.scale ?? 1,
      editing: isTextEntry(document.activeElement as HTMLInputElement | null),
    });

    const apply = (height: number | null) => {
      if (height === appliedHeight) return;
      appliedHeight = height;
      if (height === null) {
        html.style.removeProperty('--app-visible-height');
        html.style.removeProperty('--app-safe-bottom');
      } else {
        html.style.setProperty('--app-visible-height', `${height}px`);
        html.style.setProperty('--app-safe-bottom', '0px');
      }
    };

    const settle = () => {
      settleTimer = undefined;
      settlePending = false;
      const reading = read();
      if (stable && isStandalone() && isViewportShrunk(stable, reading)) {
        const appRoot = document.getElementById('root');
        if (appRoot) {
          relayoutApp(appRoot);
          repairs += 1;
          requestAnimationFrame(() => requestAnimationFrame(() => {
            lastRepair = { at: Date.now(), before: reading.height, after: window.innerHeight };
            update();
          }));
        }
      }
      // The screens never scroll the document: an offset the keyboard left only hides the header.
      const doc = document.scrollingElement;
      if (window.scrollY !== 0 && doc && doc.scrollHeight <= window.innerHeight + 1) {
        window.scrollTo(0, 0);
      }
      update();
    };

    const update = () => {
      const reading = read();
      stable = nextStableSize(stable, reading);
      const keyboard = isKeyboardOpen(stable, reading);
      apply(keyboard ? Math.round(reading.visualHeight) : null);

      if (reading.editing) {
        settlePending = false;
      } else if (wasEditing) {
        settlePending = true;
        settleDeadline = Date.now() + SETTLE_MAX_MS;
      }
      wasEditing = reading.editing;
      window.clearTimeout(settleTimer);
      settleTimer = settlePending
        ? window.setTimeout(settle, Math.max(0, Math.min(SETTLE_MS, settleDeadline - Date.now())))
        : undefined;

      snapshot = {
        reading,
        offsetTop: vv?.offsetTop ?? 0,
        scrollY: window.scrollY,
        stable,
        keyboard,
        standalone: isStandalone(),
        repairs,
        lastRepair,
      };
      listeners.forEach((listener) => listener());
    };

    // During focusout the next element (if any) has not received focus yet.
    const updateAfterFocus = () => window.setTimeout(update, 0);

    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, { passive: true });
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', updateAfterFocus);
    return () => {
      window.clearTimeout(settleTimer);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update);
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', updateAfterFocus);
      html.style.removeProperty('--app-visible-height');
      html.style.removeProperty('--app-safe-bottom');
    };
  }, []);
}
