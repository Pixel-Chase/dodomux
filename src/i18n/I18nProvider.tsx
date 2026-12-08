import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { apiFetch } from '../utils/dodoApi';

import { I18nContext, type I18nValue, type ServerLocaleSyncInput } from './context';
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  formatMessage,
  isLocale,
  resolveLocale,
  type Locale,
  type MessageParams,
} from './locale';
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

function writeStoredLocale(locale: Locale): void {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Storage can be blocked; the choice then lasts for this page load only.
  }
}

function clearStoredLocale(): void {
  try {
    localStorage.removeItem(LOCALE_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function persistLocaleToServer(locale: Locale): Promise<void> {
  return apiFetch('/api/settings/locale', {
    method: 'PUT',
    body: JSON.stringify({ locale }),
  }).then(() => undefined).catch(() => undefined);
}

/**
 * Holds the global interface language: defaults to English until the user
 * explicitly switches it, caches the choice in localStorage to avoid flash on
 * reload, and syncs it with the server so every device and push notification
 * shares the same language.
 */
export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<Locale>(() => resolveLocale(readStoredLocale()));
  const localeRef = useRef<Locale>(locale);
  localeRef.current = locale;
  const authenticatedRef = useRef(false);
  const dirtyBeforeAuthRef = useRef(false);

  const setLocale = useCallback((next: Locale) => {
    localeRef.current = next;
    setLocaleState(next);
    writeStoredLocale(next);
    if (authenticatedRef.current) {
      dirtyBeforeAuthRef.current = false;
      void persistLocaleToServer(next);
    } else {
      dirtyBeforeAuthRef.current = true;
    }
  }, []);

  const syncServerLocale = useCallback(({ authenticated, locale: serverLocale, configured }: ServerLocaleSyncInput) => {
    authenticatedRef.current = authenticated;
    if (!authenticated) return;

    if (dirtyBeforeAuthRef.current) {
      dirtyBeforeAuthRef.current = false;
      void persistLocaleToServer(localeRef.current);
      return;
    }

    if (configured && isLocale(serverLocale)) {
      localeRef.current = serverLocale;
      setLocaleState(serverLocale);
      writeStoredLocale(serverLocale);
      return;
    }

    if (configured === false) {
      localeRef.current = DEFAULT_LOCALE;
      setLocaleState(DEFAULT_LOCALE);
      clearStoredLocale();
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
      syncServerLocale,
      t: (key: MessageKey, params?: MessageParams) => formatMessage(dictionary[key], locale, params),
    };
  }, [locale, setLocale, syncServerLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};
