import { version } from '../../package.json';
import { FRAME_LIMITS, type DiagnosticEvent } from '../../shared/diagnostics';
import { currentViewport, subscribeViewport } from '../hooks/useAppViewport';

import { diagnosticQueue } from './diagnosticQueue';
import { observeConversationRequests } from './dodoApi';
import { viewportSignals } from './viewportSignals';

type Kind = DiagnosticEvent['kind'];
type Page = DiagnosticEvent['page'];
type Metrics = Omit<DiagnosticEvent, 'seq' | 'page' | 'at' | 'kind'>;

function measure(): Metrics {
  const v = currentViewport();
  if (!v) return {};
  const shell = document.querySelector('.app-viewport');
  const rect = shell?.getBoundingClientRect();
  const bar = shell?.querySelector('footer, nav')?.getBoundingClientRect();
  const input = document.querySelector<HTMLTextAreaElement>('#dodo-prompt-input');
  const box = input?.getBoundingClientRect();
  const round = Math.round;
  return {
    width: v.reading.width, screen: screen.height, inner: v.reading.height,
    visual: round(v.reading.visualHeight), offset: round(v.offsetTop), scroll: round(v.scrollY),
    zoom: round(v.reading.scale * 100), stable: v.stable.height,
    reference: v.reference, touchPhase: v.touchPhase, measured: v.measured,
    editing: Number(v.reading.editing), composer: Number(input === document.activeElement && !!input),
    disabled: Number(input?.disabled === true), keyboard: Number(v.keyboard), fallback: v.fallback ?? 0,
    resets: v.resets, blocked: v.blocked,
    ...(rect && { frameTop: round(rect.top), frame: round(rect.bottom) }),
    ...(bar && { bar: round(bar.bottom), gap: round(v.offsetTop + v.reading.visualHeight - bar.bottom) }),
    ...(box && { inputTop: round(box.top), input: round(box.bottom) }),
  };
}

export function recordDiagnostics(device: string, report: (success: boolean) => void) {
  const ios = /(?:iPhone|iPad|iPod).*?OS (\d+_\d+(?:_\d+)?)/.exec(navigator.userAgent)?.[1];
  const queue = diagnosticQueue({
    device, run: crypto.randomUUID(), version, ios: ios?.replaceAll('_', '.') ?? 'other',
    standalone: currentViewport()?.standalone ?? false,
  }, report);
  let page: Page = 'list';
  let signals = viewportSignals();
  let lastSample = 0;
  let scheduled = 0;
  let settled = 0;
  let previousFrame = 0;
  let raf = 0;
  let bins = Array<number>(FRAME_LIMITS.length + 1).fill(0);
  let worst = 0;
  let lastStall = -Infinity;
  const write = (kind: Kind, metrics: Metrics = {}) => {
    queue.add({ at: Date.now(), page, kind, ...metrics });
  };

  let observed: Element | null = null;
  const sample = (kind: Kind) => {
    const bar = document.querySelector('.app-viewport footer');
    if (bar !== observed) {
      resize.disconnect();
      if (bar) resize.observe(bar);
      observed = bar;
    }
    lastSample = performance.now();
    const metrics = measure();
    write(kind, metrics);
    for (const signal of signals({ ...metrics, at: Date.now() })) write(signal, metrics);
  };
  // Avoid extra layout reads on each viewport tick, key press or touchmove.
  const schedule = () => {
    if (document.hidden || scheduled) return;
    scheduled = window.setTimeout(() => {
      scheduled = 0;
      sample('viewport');
    }, Math.max(0, 120 - (performance.now() - lastSample)));
  };
  const afterTransition = () => {
    window.clearTimeout(settled);
    settled = window.setTimeout(() => sample('settled'), 800);
  };
  const resize = new ResizeObserver(schedule);
  const unsubscribe = subscribeViewport(schedule);

  const frames = () => {
    if (!worst) return;
    write('frames', { ms: worst, bins });
    bins = Array<number>(FRAME_LIMITS.length + 1).fill(0);
    worst = 0;
  };
  const tick = (now: number) => {
    if (document.hidden) return;
    if (previousFrame) {
      const ms = Math.min(10_000_000, Math.round(now - previousFrame));
      let bin = 0;
      while (bin < FRAME_LIMITS.length && ms > FRAME_LIMITS[bin]) bin++;
      bins[bin]++;
      worst = Math.max(worst, ms);
      if (ms >= 100 && now - lastStall >= 1000) {
        write('stall', { ms });
        lastStall = now;
      }
    }
    previousFrame = now;
    raf = requestAnimationFrame(tick);
  };
  const trackFrames = () => {
    cancelAnimationFrame(raf);
    previousFrame = 0;
    if (!document.hidden && (page === 'codex-task' || page === 'session')) raf = requestAnimationFrame(tick);
  };

  const events = new AbortController();
  const listen = (target: EventTarget, type: string, listener: (ev: Event) => void) =>
    target.addEventListener(type, listener, { signal: events.signal, passive: true, capture: true });
  for (const kind of ['pointerup', 'focusin', 'focusout', 'compositionstart', 'compositionend'] as const) {
    listen(document, kind, e => {
      if (!(e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement)
        || !e.target.closest('footer') || e.target.type === 'password') return;
      write(kind === 'pointerup' ? 'touch' : kind, { composer: Number(e.target.id === 'dodo-prompt-input') });
      schedule();
      afterTransition();
    });
  }
  listen(document, 'click', e => {
    if (!(e.target instanceof Element)) return;
    const button = e.target.closest('footer button');
    if (!button) return;
    const kind = button.getAttribute('data-diagnostic');
    switch (kind) {
      case 'expand': case 'collapse': case 'attachment': case 'skills': case 'models': case 'submit':
        write(kind);
        break;
      default:
        if (!button.closest('section')) return;
        write('picker');
    }
    schedule();
    afterTransition();
  });
  listen(document, 'pointercancel', e => {
    if ((page === 'session' || page === 'codex-task') && e instanceof PointerEvent && e.pointerType === 'touch' && currentViewport()?.reading.editing) {
      write('pointercancel');
      schedule();
      afterTransition();
    }
  });
  const background = (kind: 'hidden' | 'pagehide') => {
    cancelAnimationFrame(raf);
    window.clearTimeout(scheduled);
    scheduled = 0;
    window.clearTimeout(settled);
    frames();
    sample(kind);
    void queue.flush(true);
  };
  const foreground = (kind: 'visible' | 'pageshow') => {
    write(kind);
    trackFrames();
    schedule();
    afterTransition();
    void queue.flush(true);
  };
  listen(document, 'visibilitychange', () => document.hidden ? background('hidden') : foreground('visible'));
  listen(window, 'pageshow', () => foreground('pageshow'));
  listen(window, 'pagehide', () => background('pagehide'));
  listen(window, 'online', () => { void queue.flush(true); });
  const stopRequests = observeConversationRequests((isWrite, ms, status) => {
    write(status === -1 ? 'slow' : isWrite ? 'write' : 'read', { ms: Math.min(ms, 10_000_000), status });
    if (isWrite || status === -1) schedule();
  });
  const timer = window.setInterval(() => {
    frames();
    void queue.flush();
  }, 10_000);

  return {
    route(next: Page) {
      frames();
      page = next;
      signals = viewportSignals();
      trackFrames();
      write('route');
      schedule();
      afterTransition();
    },
    mark() {
      sample('mark');
      frames();
      void queue.flush(true);
    },
    stop(discard = true) {
      events.abort();
      stopRequests();
      resize.disconnect();
      unsubscribe();
      cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.clearTimeout(scheduled);
      window.clearTimeout(settled);
      queue.stop(discard);
    },
  };
}
