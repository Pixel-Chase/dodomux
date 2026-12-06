import type { Locale } from '../i18n/locale';

/**
 * Formatting for the Status page. Pure, so `node:test` covers it; the time
 * zone is a parameter only so tests do not depend on the machine's.
 */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/** Binary units with the familiar labels, like `df -h`: 1.4 MB, 15.5 GB, 155 GB, 1007 GB. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits).replace(/\.0$/, '')} ${BYTE_UNITS[unit]}`;
}

export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** Whole percent used, never rounded up to a full limit that is not yet full. */
export function usedPercentLabel(usedPercent: number): number {
  if (usedPercent >= 100) return Math.round(usedPercent);
  return Math.floor(usedPercent);
}

/** The remainder that matches `usedPercentLabel`, so the two always add up to 100. */
export function remainingPercentLabel(usedPercent: number): number {
  return Math.max(0, 100 - usedPercentLabel(usedPercent));
}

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

function dayKey(time: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(time);
}

/** "今天 20:00", "明天 09:00", "12月10日 09:00" / "today 20:00", "tomorrow 09:00", "Dec 10, 09:00". */
export function formatResetAt(resetsAt: number, locale: Locale, now: number, timeZone?: string): string {
  const clock = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(resetsAt);
  const day = dayKey(resetsAt, timeZone);
  if (day === dayKey(now, timeZone)) return locale === 'zh' ? `今天 ${clock}` : `today ${clock}`;
  if (day === dayKey(now + 86_400_000, timeZone)) return locale === 'zh' ? `明天 ${clock}` : `tomorrow ${clock}`;
  if (locale === 'zh') {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, month: 'numeric', day: 'numeric' }).formatToParts(resetsAt);
    const part = (type: 'month' | 'day') => parts.find((entry) => entry.type === type)?.value ?? '';
    return `${part('month')}月${part('day')}日 ${clock}`;
  }
  const date = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(resetsAt);
  return `${date}, ${clock}`;
}

/** "3 天 6 小时" / "3d 6h"; under a minute reads as one minute. */
export function formatUptime(seconds: number, locale: Locale): string {
  return formatDuration(seconds * 1000, locale);
}

/** A window's length as a message key and count: 5-hour, 7-day, or a spend period. */
export function windowLabelKey(window: { id: string; windowMinutes: number | null; period?: 'daily' | 'weekly' | 'monthly' }):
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
