import { useCallback, useEffect, useRef, useState } from 'react';

const ACTIVATE_MESSAGE = 'dodomux:activate';

/**
 * Watches the DodoMux service worker lifecycle:
 * - Detects a waiting worker on load or after an `updatefound` transition.
 * - Triggers a non-blocking `registration.update()` whenever the PWA returns to
 *   the foreground so installed standalone sessions pick up server upgrades.
 * - Sends `dodomux:activate` when the user accepts the refresh prompt and
 *   reloads exactly once when the new controller takes over.
 */
export function useServiceWorkerUpdate() {
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const reloadingRef = useRef(false);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return undefined;
    }

    let disposed = false;
    let activeRegistration: ServiceWorkerRegistration | null = null;
    let trackedInstalling: ServiceWorker | null = null;

    const handleInstallingStateChange = () => {
      if (disposed || !trackedInstalling) return;
      if (trackedInstalling.state === 'installed' && navigator.serviceWorker.controller) {
        setWaitingWorker(activeRegistration?.waiting ?? trackedInstalling);
      }
    };

    const handleUpdateFound = () => {
      if (disposed || !activeRegistration) return;
      if (trackedInstalling) {
        trackedInstalling.removeEventListener('statechange', handleInstallingStateChange);
      }
      trackedInstalling = activeRegistration.installing;
      if (trackedInstalling) {
        trackedInstalling.addEventListener('statechange', handleInstallingStateChange);
      }
    };

    const attachRegistration = (registration: ServiceWorkerRegistration | undefined) => {
      if (disposed || !registration) return;
      if (activeRegistration === registration) {
        if (registration.waiting) setWaitingWorker(registration.waiting);
        return;
      }
      if (activeRegistration) {
        activeRegistration.removeEventListener('updatefound', handleUpdateFound);
      }
      activeRegistration = registration;
      if (registration.waiting) {
        setWaitingWorker(registration.waiting);
      }
      registration.addEventListener('updatefound', handleUpdateFound);
    };

    const checkRegistration = () => {
      void navigator.serviceWorker
        .getRegistration()
        .then((registration) => {
          attachRegistration(registration);
          return registration?.update().catch(() => undefined);
        })
        .catch(() => undefined);
    };

    const onControllerChange = () => {
      if (disposed || reloadingRef.current) return;
      reloadingRef.current = true;
      window.location.reload();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        checkRegistration();
      }
    };

    void navigator.serviceWorker
      .getRegistration()
      .then((registration) => {
        if (registration) {
          attachRegistration(registration);
        } else {
          void navigator.serviceWorker.ready
            .then((readyReg) => attachRegistration(readyReg))
            .catch(() => undefined);
        }
      })
      .catch(() => undefined);

    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      disposed = true;
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (activeRegistration) {
        activeRegistration.removeEventListener('updatefound', handleUpdateFound);
      }
      if (trackedInstalling) {
        trackedInstalling.removeEventListener('statechange', handleInstallingStateChange);
      }
    };
  }, []);

  const applyUpdate = useCallback(() => {
    if (!waitingWorker || applyingUpdate) return;
    setApplyingUpdate(true);
    try {
      waitingWorker.postMessage(ACTIVATE_MESSAGE);
    } catch {
      setApplyingUpdate(false);
    }
  }, [waitingWorker, applyingUpdate]);

  return {
    updateReady: Boolean(waitingWorker),
    applyingUpdate,
    applyUpdate,
  };
}
