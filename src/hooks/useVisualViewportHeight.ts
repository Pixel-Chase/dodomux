import { useEffect, useState } from 'react';

/**
 * Tracks `window.visualViewport.height` so iOS Safari (which does not fully
 * honor `interactive-widget=resizes-content`) keeps the sticky header and
 * bottom composer/terminal key bar inside the visible area when the software
 * keyboard opens.
 */
export function useVisualViewportHeight(): number | null {
  const [height, setHeight] = useState<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return undefined;
    const vv = window.visualViewport;

    const update = () => {
      const next = Math.round(vv.height);
      if (next > 0 && next < window.innerHeight - 24) {
        setHeight(next);
      } else {
        setHeight(null);
      }
    };

    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);

  return height;
}
