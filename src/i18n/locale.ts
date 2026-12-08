/**
 * Client re-export of the shared locale helpers so the PWA and server stay on
 * one canonical set of locales and message-formatting rules.
 */

export {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_NATIVE_NAMES,
  LOCALE_STORAGE_KEY,
  formatMessage,
  isLocale,
  resolveLocale,
  type Locale,
  type MessageParams,
} from '../../shared/i18n/locale';
