import React from 'react';

import { useI18n } from '../i18n/useI18n';

import { MaterialIcon } from './MaterialIcon';

export type NavTarget = 'list' | 'codex' | 'status' | 'settings';

/** The top-level destinations, at the foot of a `TabScreen`. Hidden on the pages that need the whole screen. */
export const BottomNav: React.FC<{ active: NavTarget; onNavigate: (target: NavTarget) => void }> = ({ active, onNavigate }) => {
  const { t } = useI18n();
  const items: ReadonlyArray<{ target: NavTarget; label: string; icon: string }> = [
    { target: 'list', label: t('nav.terminals'), icon: 'terminal' },
    { target: 'codex', label: t('agent.codex'), icon: 'code_blocks' },
    { target: 'status', label: t('nav.status'), icon: 'monitoring' },
    { target: 'settings', label: t('nav.settings'), icon: 'settings' },
  ];
  return (
    <nav
      data-bottom-surface="nav"
      aria-label={t('nav.label')}
      className="pb-safe shrink-0 bg-(--bottom-nav-background) shadow-md"
    >
      <div className="mx-auto grid max-w-md grid-cols-4 items-center gap-1 px-2 py-2 md:max-w-2xl">
        {items.map(({ target, label, icon }) => {
          const isActive = target === active;
          return (
            <button
              key={target}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onNavigate(target)}
              className={`flex min-h-11 flex-col items-center justify-center rounded-xl px-3 py-1.5 transition-all duration-150 ease-out active:scale-95 ${
                isActive
                  ? 'bg-mint-tint text-mint-strong'
                  : 'text-panel-muted hover:bg-panel-line hover:text-panel-ink'
              }`}
            >
              <MaterialIcon name={icon} size={22} filled={isActive} />
              <span className="mt-0.5 text-xs font-medium">{label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};
