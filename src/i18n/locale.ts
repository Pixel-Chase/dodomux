/**
 * Locale resolution and message formatting. Pure functions with no React or
 * DOM access, so they are covered by plain `node:test` tests.
 */

export const LOCALES = ['zh', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

export const LOCALE_STORAGE_KEY = 'dodomux_locale';

/** Name of each language in that language, for the switcher. */
export const LOCALE_NATIVE_NAMES: Record<Locale, string> = { zh: '中文', en: 'English' };

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/**
 * The saved choice wins; otherwise the first browser language we support
 * (`zh-CN`, `zh-TW`, `zh` → zh; `en-US` → en); otherwise English.
 */
export function resolveLocale(stored: string | null | undefined, languages: readonly string[]): Locale {
  if (isLocale(stored)) return stored;
  for (const language of languages) {
    const base = language.toLowerCase().split('-')[0];
    if (isLocale(base)) return base;
  }
  return 'en';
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
