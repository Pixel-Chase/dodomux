import React, { useCallback, useEffect, useMemo, useState } from 'react';

import { I18nContext, type I18nValue } from './context';
import { LOCALE_STORAGE_KEY, formatMessage, resolveLocale, type Locale, type MessageParams } from './locale';
import { en, type MessageKey } from './messages/en';
import { zh } from './messages/zh';

const DICTIONARIES: Record<Locale, Record<MessageKey, string>> = { en, zh };

function readStoredLocale(): string | null {
  try {
    return localStorage.getItem(LOCALE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Holds the interface language: the saved choice, else the browser language,
 * else English. The choice is kept in localStorage and mirrored to
 * `<html lang>` so screen readers and font selection follow it.
 */
export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<Locale>(() =>
    resolveLocale(readStoredLocale(), navigator.languages?.length ? navigator.languages : [navigator.language]),
  );

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // Storage can be blocked; the choice then lasts for this page load only.
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  const value = useMemo<I18nValue>(() => {
    const dictionary = DICTIONARIES[locale];
    return {
      locale,
      setLocale,
      t: (key: MessageKey, params?: MessageParams) => formatMessage(dictionary[key], locale, params),
    };
  }, [locale, setLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};
