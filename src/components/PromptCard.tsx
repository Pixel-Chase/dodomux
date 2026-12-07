import type { ReactNode } from 'react';

import { useI18n } from '../i18n/useI18n';

import { MaterialIcon } from './MaterialIcon';

export const promptButtonTone = {
  primary: 'bg-mint-strong text-mint-on hover:bg-mint',
  danger: 'bg-soft text-danger hover:bg-danger/20',
  neutral: 'bg-soft text-ink hover:bg-soft/80',
};

export function PromptCard({ title, icon, children }: { title: string; icon: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section aria-label={title} className="space-y-4 rounded-2xl border-l-4 border-pending bg-surface p-5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <MaterialIcon name={icon} size={19} className="shrink-0 text-pending" />
          <h2 className="font-display text-base font-semibold text-pending">{title}</h2>
        </div>
        <span className="shrink-0 text-[11px] font-semibold text-pending">{t('prompt.needsAnswer')}</span>
      </div>

      {children}
    </section>
  );
}
