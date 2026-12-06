import React from 'react';

import { useI18n } from '../i18n/useI18n';

import { MaterialIcon } from './MaterialIcon';

/** The brand mark used by the top-level screens. */
export const BrandMark: React.FC<{ suffix?: string; subtitle?: React.ReactNode }> = ({ suffix, subtitle }) => (
  <div className="flex min-w-0 items-center gap-3">
    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-surface text-mint">
      <MaterialIcon name="terminal" size={20} />
    </span>
    <div className="min-w-0">
      <span className="block truncate font-display text-[19px] leading-none font-bold tracking-tight text-ink">
        DodoMux
        {suffix && (
          <>
            <span className="mx-1.5 font-normal text-muted" aria-hidden="true">/</span>
            <span>{suffix}</span>
          </>
        )}
      </span>
      {subtitle && <div className="mt-1">{subtitle}</div>}
    </div>
  </div>
);

/** Sticky translucent top bar matching the Stitch borderless header. */
export const AppHeader: React.FC<{
  left: React.ReactNode;
  right?: React.ReactNode;
  /** Unlocks `max-w-md` so wide views (like the terminal in landscape) use the full safe viewport. */
  wide?: boolean;
  /** Tighter vertical bar height to preserve vertical lines when the mobile keyboard opens. */
  compact?: boolean;
}> = ({ left, right, wide = false, compact = false }) => (
  <header className={`pt-safe sticky top-0 z-40 w-full bg-canvas/90 backdrop-blur-md ${compact ? 'border-b border-line/35' : ''}`}>
    <div
      className={`mx-auto flex items-center justify-between gap-3 ${
        wide ? 'px-safe w-full' : 'max-w-md px-5 md:max-w-2xl'
      } ${compact ? 'h-13' : 'h-16'}`}
    >
      <div className="min-w-0 flex-1">{left}</div>
      {right && <div className="flex shrink-0 items-center gap-2">{right}</div>}
    </div>
  </header>
);

export const BackButton: React.FC<{ onClick: () => void; label?: string }> = ({ onClick, label }) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label ?? t('nav.back')}
      className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-surface text-body transition-all hover:text-mint active:scale-95"
    >
      <MaterialIcon name="arrow_back" size={20} />
    </button>
  );
};
