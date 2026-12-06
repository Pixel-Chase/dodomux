import React from 'react';

import { LOCALES, LOCALE_NATIVE_NAMES } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';

/** Compact header pill matching Stitch login header (`中文 / EN` or `EN / 中文`). */
export const LanguageSwitch: React.FC = () => {
  const { locale, setLocale, t } = useI18n();
  const next = LOCALES.find((candidate) => candidate !== locale) ?? locale;
  const label = locale === 'zh' ? '中文 / EN' : 'EN / 中文';

  return (
    <button
      type="button"
      onClick={() => setLocale(next)}
      aria-label={`${t('lang.switch')}: ${LOCALE_NATIVE_NAMES[next]}`}
      className="rounded-full bg-surface px-3 py-1.5 text-xs font-medium whitespace-nowrap text-body transition-colors hover:text-ink"
    >
      {label}
    </button>
  );
};
