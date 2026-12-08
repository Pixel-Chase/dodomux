import { createContext } from 'react';

import type { Locale, MessageParams } from './locale';
import type { MessageKey } from './messages/en';

export type ServerLocaleSyncInput = {
  authenticated: boolean;
  locale?: Locale | null;
  configured?: boolean;
};

export type I18nValue = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  syncServerLocale: (state: ServerLocaleSyncInput) => void;
  t: (key: MessageKey, params?: MessageParams) => string;
};

export const I18nContext = createContext<I18nValue | null>(null);
