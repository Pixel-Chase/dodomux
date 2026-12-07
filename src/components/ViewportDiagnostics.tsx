import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useViewportSnapshot } from '../hooks/useAppViewport';

const STORAGE_KEY = 'dodomux.viewportDiagnostics';
const listeners = new Set<() => void>();

function readEnabled(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

let enabled = typeof window === 'undefined' ? false : readEnabled();

export function setViewportDiagnostics(on: boolean): void {
  enabled = on;
  try {
    if (on) window.localStorage.setItem(STORAGE_KEY, '1');
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private mode: the choice lasts until the page reloads.
  }
  listeners.forEach((listener) => listener());
}

export function useViewportDiagnosticsEnabled(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => enabled,
    () => false,
  );
}

const PROBES = [
  { key: 'dvh', style: { height: '100dvh' } },
  { key: 'svh', style: { height: '100svh' } },
  { key: 'lvh', style: { height: '100lvh' } },
  { key: 'safe', style: { height: 0, paddingBottom: 'env(safe-area-inset-bottom, 0px)' } },
] as const;

type ProbeKey = (typeof PROBES)[number]['key'];

const clock = (at: number) => new Date(at).toTimeString().slice(0, 8);
const yesNo = (value: boolean) => (value ? 'yes' : 'no');

/**
 * Live window, visual viewport and keyboard figures at the top of the screen, turned on
 * from Settings. A screenshot of it shows what iOS reported when the layout went wrong.
 */
export const ViewportDiagnostics: React.FC = () => {
  const on = useViewportDiagnosticsEnabled();
  const view = useViewportSnapshot();
  const probeRefs = useRef<Partial<Record<ProbeKey, HTMLDivElement | null>>>({});
  const [units, setUnits] = useState<Partial<Record<ProbeKey, number>>>({});

  useLayoutEffect(() => {
    if (!on) return;
    const next: Partial<Record<ProbeKey, number>> = {};
    for (const { key } of PROBES) next[key] = probeRefs.current[key]?.offsetHeight;
    setUnits((prev) => (PROBES.every(({ key }) => prev[key] === next[key]) ? prev : next));
  }, [on, view]);

  if (!on || !view) return null;
  const { reading, stable } = view;
  const round = (value: number) => Math.round(value);
  const lines = [
    `inner ${reading.width}×${reading.height}  vv ${round(reading.visualHeight)} +${round(view.offsetTop)} ×${reading.scale.toFixed(2)}  scrollY ${round(view.scrollY)}`,
    `stable ${stable.height}  keyboard ${yesNo(view.keyboard)}  editing ${yesNo(reading.editing)}  standalone ${yesNo(view.standalone)}`,
    `100dvh ${units.dvh ?? '?'}  100svh ${units.svh ?? '?'}  100lvh ${units.lvh ?? '?'}  safe-bottom ${units.safe ?? '?'}`,
    `relayouts ${view.repairs}${view.lastRepair ? `  last ${clock(view.lastRepair.at)} ${view.lastRepair.before}→${view.lastRepair.after}` : ''}`,
  ];

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-x-2 z-100 rounded-lg bg-black/85 px-2.5 py-1.5 font-mono text-[10px] leading-snug text-mint"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 4px)' }}
    >
      {lines.map((line) => (
        <div key={line.slice(0, 6)} className="whitespace-pre">{line}</div>
      ))}
      {PROBES.map(({ key, style }) => (
        <div
          key={key}
          ref={(element) => {
            probeRefs.current[key] = element;
          }}
          className="invisible fixed top-0 left-0 w-0"
          style={style}
        />
      ))}
    </div>
  );
};
