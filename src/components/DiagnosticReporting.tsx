import { useEffect, useState, useSyncExternalStore } from 'react';

import { isDiagnosticId } from '../../shared/diagnostics';
import { useI18n } from '../i18n/useI18n';
import type { AppRoute } from '../utils/appRoute';
import { forgetPending } from '../utils/diagnosticQueue';
import { recordDiagnostics } from '../utils/recordDiagnostics';

const KEY = 'dodomux.diagnostics.v1';
function readDevice() {
  try {
    const id = localStorage.getItem(KEY);
    return id && isDiagnosticId(id) ? id : null;
  } catch { return null; }
}

let device = readDevice();
let status: 'waiting' | 'retry' | 'sent' | 'unavailable' = 'waiting';
let recorder: ReturnType<typeof recordDiagnostics> | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setReporting(on: boolean) {
  try {
    if (on) localStorage.setItem(KEY, crypto.randomUUID());
    else localStorage.removeItem(KEY);
    device = readDevice();
    status = 'waiting';
  } catch {
    status = 'unavailable';
    device = null;
  }
  if (!device) {
    recorder?.stop();
    recorder = undefined;
    forgetPending();
  }
  notify();
}

const useDevice = () => useSyncExternalStore(subscribe, () => device, () => null);

export function useReportingSetting() {
  const enabled = !!useDevice();
  const state = useSyncExternalStore(subscribe, () => status, () => 'waiting' as const);
  return { enabled, state };
}

/** Mounted only in the authenticated app, never on the pairing or login screen. */
export function DiagnosticReporting({ route }: { route: AppRoute }) {
  const id = useDevice();
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== KEY && event.key !== null) return;
      device = readDevice();
      if (!device) forgetPending();
      notify();
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  useEffect(() => {
    if (!id) return;
    try {
      recorder = recordDiagnostics(id, success => {
        status = success ? 'sent' : 'retry';
        notify();
      });
    } catch {
      status = 'unavailable';
      notify();
    }
    return () => {
      recorder?.stop(false);
      recorder = undefined;
    };
  }, [id]);
  useEffect(() => {
    recorder?.route(route.name === 'session' && route.view === 'terminal' ? 'terminal' : route.name);
  }, [id, route]);
  return null;
}

export function DiagnosticMark() {
  const id = useDevice();
  const { t } = useI18n();
  const [marked, setMarked] = useState(false);
  useEffect(() => {
    if (!marked) return;
    const timer = window.setTimeout(() => setMarked(false), 2000);
    return () => window.clearTimeout(timer);
  }, [marked]);
  if (!id) return null;
  return (
    <button
      type="button"
      className="ml-auto h-9 shrink-0 rounded-xl bg-soft px-2 text-xs font-medium text-mint"
      onMouseDown={e => e.preventDefault()}
      onClick={() => {
        if (!recorder) return;
        recorder.mark();
        setMarked(true);
      }}
    >
      {t(marked ? 'diagnostics.marked' : 'diagnostics.mark')}
    </button>
  );
}
