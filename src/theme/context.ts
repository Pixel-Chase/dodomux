import { createContext } from 'react';

import type { Theme, ThemePreference } from './theme';

export type ThemeValue = {
  preference: ThemePreference;
  theme: Theme;
  setPreference: (preference: ThemePreference) => void;
};

export const ThemeContext = createContext<ThemeValue | null>(null);
