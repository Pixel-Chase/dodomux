import type { Locale } from '../i18n/locale';

const UNITS: ReadonlyArray<{ unit: Intl.RelativeTimeFormatUnit; seconds: number }> = [
  { unit: 'day', seconds: 86_400 },
  { unit: 'hour', seconds: 3_600 },
  { unit: 'minute', seconds: 60 },
];

/**
 * "2 minutes ago" / "2 分钟前" for a past timestamp. Anything under a minute
 * (or a clock slightly ahead of ours) reads as "now"; an unparseable value
 * gives an empty string so the caller can hide the label.
 */
export function formatRelativeTime(iso: string, locale: Locale, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const elapsed = Math.round((now - then) / 1000);
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  for (const { unit, seconds } of UNITS) {
    if (elapsed >= seconds) return formatter.format(-Math.floor(elapsed / seconds), unit);
  }
  return formatter.format(0, 'second');
}
