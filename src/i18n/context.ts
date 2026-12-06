import { createContext } from 'react';

import type { Locale, MessageParams } from './locale';
import type { MessageKey } from './messages/en';

export type I18nValue = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: MessageKey, params?: MessageParams) => string;
};

export const I18nContext = createContext<I18nValue | null>(null);
