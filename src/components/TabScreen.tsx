import React from 'react';

import { BottomNav, type NavTarget } from './BottomNav';

/**
 * Frame of the screens that carry the bottom nav. The page scrolls inside its own
 * container and the nav sits below it in normal flow, so neither the nav nor a sticky
 * header is positioned against the scrolling document: after the software keyboard
 * closes, iOS Safari can leave those offset from the screen (the nav floats mid-page
 * and the header slides out of view).
 */
export const TabScreen: React.FC<{
  active: NavTarget;
  onNavigate: (target: NavTarget) => void;
  /** Background and text colors of the whole screen. */
  className?: string;
  scrollRef?: React.Ref<HTMLDivElement>;
  children: React.ReactNode;
}> = ({ active, onNavigate, className = 'bg-canvas', scrollRef, children }) => (
  <div className={`app-viewport flex flex-col ${className}`}>
    <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-none">
      {children}
    </div>
    <BottomNav active={active} onNavigate={onNavigate} />
  </div>
);
