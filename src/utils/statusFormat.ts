import { formatDuration, windowLabelKey } from '../../shared/i18n/duration';
import type { Locale } from '../i18n/locale';

export { formatDuration, windowLabelKey };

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

