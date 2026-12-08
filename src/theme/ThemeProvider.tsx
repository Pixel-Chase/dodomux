import React, { useCallback, useEffect, useMemo, useState } from 'react';

import { ThemeContext, type ThemeValue } from './context';
import {
  DARK_SCHEME_QUERY,
  THEME_CHROME_COLORS,
  THEME_STORAGE_KEY,
  resolveTheme,
  resolveThemePreference,
  type Theme,
  type ThemePreference,
} from './theme';

function readStoredPreference(): ThemePreference {
  try {
    return resolveThemePreference(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return resolveThemePreference(null);
  }
}

function writeStoredPreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage can be blocked; the choice then lasts for this page load only.
  }
}

function darkSchemeQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  return window.matchMedia(DARK_SCHEME_QUERY);
}

function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_CHROME_COLORS[theme]);
}

/**
 * Holds the appearance preference (system / light / dark), resolves `system`
 * against the OS color scheme, and keeps <html data-theme> and the browser
 * chrome color in step with it.
 */
export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [preference, setPreferenceState] = useState<ThemePreference>(readStoredPreference);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean | null>(() => darkSchemeQuery()?.matches ?? null);

  useEffect(() => {
    const query = darkSchemeQuery();
    if (!query) return undefined;
    const onChange = () => setSystemPrefersDark(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const theme = resolveTheme(preference, systemPrefersDark);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    writeStoredPreference(next);
  }, []);

  const value = useMemo<ThemeValue>(() => ({ preference, theme, setPreference }), [preference, theme, setPreference]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};
