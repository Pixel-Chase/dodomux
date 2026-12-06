import { useCallback, useEffect, useRef, useState } from 'react';

type WakeLockSentinelLike = {
  released: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void): void;
  removeEventListener?(type: 'release', listener: () => void): void;
};

type NavigatorWithWakeLock = Navigator & {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
};

/**
 * Optional Screen Wake Lock hook for keeping the mobile terminal awake while
 * monitoring long-running builds/tests. Automatically releases on unmount or
 * backgrounding and reacquires when returning to the foreground.
 */
export function useWakeLock() {
  const supported =
    typeof navigator !== 'undefined'
    && typeof (navigator as NavigatorWithWakeLock).wakeLock?.request === 'function';
  const [desired, setDesired] = useState(false);
  const [active, setActive] = useState(false);
  const sentinelRef = useRef<WakeLockSentinelLike | null>(null);

  const release = useCallback(async () => {
    const sentinel = sentinelRef.current;
    sentinelRef.current = null;
    setActive(false);
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release();
      } catch {
        // Ignore release failures.
      }
    }
  }, []);

  const acquire = useCallback(async () => {
    if (!supported || document.visibilityState !== 'visible') return;
    if (sentinelRef.current && !sentinelRef.current.released) {
      setActive(true);
      return;
    }
    try {
      const sentinel = await (navigator as NavigatorWithWakeLock).wakeLock!.request('screen');
      sentinelRef.current = sentinel;
      setActive(true);
      const onRelease = () => {
        if (sentinelRef.current === sentinel) {
          sentinelRef.current = null;
          setActive(false);
        }
      };
      sentinel.addEventListener?.('release', onRelease);
    } catch {
      setActive(false);
    }
  }, [supported]);

  useEffect(() => {
    if (!desired) {
      void release();
      return undefined;
    }
    void acquire();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void acquire();
      } else {
        void release();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      void release();
    };
  }, [desired, acquire, release]);

  const toggle = useCallback(() => {
    if (!supported) return;
    setDesired((prev) => !prev);
  }, [supported]);

  return {
    supported,
    desired,
    active,
    toggle,
  };
}
