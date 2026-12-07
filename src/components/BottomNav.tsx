import React from 'react';

import { useI18n } from '../i18n/useI18n';

import { MaterialIcon } from './MaterialIcon';

export type NavTarget = 'list' | 'codex' | 'status' | 'settings';

/** The top-level destinations. Hidden on the pages that need the whole screen. */
export const BottomNav: React.FC<{ active: NavTarget; onNavigate: (target: NavTarget) => void }> = ({ active, onNavigate }) => {
  const { t } = useI18n();
  const items: ReadonlyArray<{ target: NavTarget; label: string; icon: string }> = [
    { target: 'list', label: t('nav.terminals'), icon: 'terminal' },
    { target: 'codex', label: t('agent.codex'), icon: 'chat' },
    { target: 'status', label: t('nav.status'), icon: 'monitoring' },
    { target: 'settings', label: t('nav.settings'), icon: 'settings' },
  ];
  return (
    <nav
      aria-label={t('nav.label')}
      className="pb-safe fixed inset-x-0 bottom-0 z-50 border-t border-line/30 bg-canvas/90 backdrop-blur-md"
    >
      <div className="mx-auto grid h-16 max-w-md grid-cols-4 items-center px-2 md:max-w-2xl">
        {items.map(({ target, label, icon }) => {
          const isActive = target === active;
          return (
            <button
              key={target}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onNavigate(target)}
              className={`flex min-h-11 flex-col items-center justify-center gap-1 rounded-xl px-1 py-1.5 transition-colors ${
                isActive ? 'font-semibold text-mint' : 'font-medium text-muted hover:text-ink'
              }`}
            >
              <MaterialIcon name={icon} size={22} filled={isActive} />
              <span className="text-[11px]">{label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};
