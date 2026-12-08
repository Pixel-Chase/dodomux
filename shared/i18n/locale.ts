/**
 * Locale resolution and message formatting shared by the PWA client and the
 * server (push notifications). Pure functions with no React or DOM access, so
 * both environments and plain `node:test` suites can import them directly.
 */

export const LOCALES = ['en', 'zh'] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en';
export const LOCALE_STORAGE_KEY = 'dodomux_locale';

/** Name of each language in that language, for the switcher. */
export const LOCALE_NATIVE_NAMES: Record<Locale, string> = { en: 'English', zh: '中文' };

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/**
 * Resolves a stored locale preference. Defaults to English whenever no valid
 * explicit choice has been saved, instead of switching automatically based on
 * browser language headers.
 */
export function resolveLocale(stored: string | null | undefined): Locale {
  return isLocale(stored) ? stored : DEFAULT_LOCALE;
}

export type MessageParams = Record<string, string | number>;

/**
 * Fills `{name}` placeholders. A message of the form `one|other` picks the
 * variant by the plural category of `params.count`; unknown placeholders stay
 * visible so a missing parameter is noticed instead of silently dropped.
 */
export function formatMessage(template: string, locale: Locale, params?: MessageParams): string {
  let text = template;
  if (text.includes('|') && typeof params?.count === 'number') {
    const variants = text.split('|');
    const index = new Intl.PluralRules(locale).select(params.count) === 'one' ? 0 : 1;
    text = variants[Math.min(index, variants.length - 1)]!;
  }
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}
