import type { Locale } from './locale.js';

const DURATION_UNITS: Record<Locale, { day: string; hour: string; minute: string; join: string }> = {
  zh: { day: ' 天', hour: ' 小时', minute: ' 分', join: ' ' },
  en: { day: 'd', hour: 'h', minute: 'm', join: ' ' },
};

/** The two largest units of a duration: "5 天 8 小时", "1h 48m", "12 分". At least one minute. */
export function formatDuration(ms: number, locale: Locale): string {
  const units = DURATION_UNITS[locale];
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const parts: string[] = [];
  if (days > 0) {
    parts.push(`${days}${units.day}`);
    if (hours > 0) parts.push(`${hours}${units.hour}`);
  } else if (hours > 0) {
    parts.push(`${hours}${units.hour}`);
    if (rest > 0) parts.push(`${rest}${units.minute}`);
  } else {
    parts.push(`${rest}${units.minute}`);
  }
  return parts.join(units.join);
}

/** A window's length as a message key and count: 5-hour, 7-day, or a spend period. */
export function windowLabelKey(window: {
  id: string;
  windowMinutes: number | null;
  period?: 'daily' | 'weekly' | 'monthly';
}):
  | { key: 'status.window.hours' | 'status.window.days' | 'status.window.minutes'; count: number }
  | { key: 'status.window.spend.daily' | 'status.window.spend.weekly' | 'status.window.spend.monthly' | 'status.window.spend' } {
  if (window.id === 'spend_limit' || window.windowMinutes == null) {
    return window.period ? { key: `status.window.spend.${window.period}` } : { key: 'status.window.spend' };
  }
  const minutes = window.windowMinutes;
  if (minutes % 1440 === 0) return { key: 'status.window.days', count: minutes / 1440 };
  if (minutes % 60 === 0) return { key: 'status.window.hours', count: minutes / 60 };
  return { key: 'status.window.minutes', count: minutes };
}
