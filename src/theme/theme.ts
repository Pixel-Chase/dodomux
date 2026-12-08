/**
 * Appearance preference. The choice is per device (localStorage), not synced to
 * the server: a phone and a desktop browser may want different appearances.
 *
 * index.html applies the same rules in an inline script before first paint;
 * theme.test.ts keeps the two in step.
 */

export type Theme = 'dark' | 'light';
export type ThemePreference = 'system' | Theme;

export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark'];
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'system';
export const THEME_STORAGE_KEY = 'dodomux.theme';

/** Browser chrome color (meta theme-color) for each theme: the canvas color. */
export const THEME_CHROME_COLORS: Readonly<Record<Theme, string>> = {
  dark: '#0b1220',
  light: '#f6fafb',
};

export const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

export function isThemePreference(value: unknown): value is ThemePreference {
  return typeof value === 'string' && (THEME_PREFERENCES as readonly string[]).includes(value);
}

export function resolveThemePreference(value: unknown): ThemePreference {
  return isThemePreference(value) ? value : DEFAULT_THEME_PREFERENCE;
}

/** `system` follows the OS; without a reading (no matchMedia) it stays dark. */
export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean | null): Theme {
  if (preference !== 'system') return preference;
  return systemPrefersDark === false ? 'light' : 'dark';
}
