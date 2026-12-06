import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatBytes,
  formatDuration,
  formatRate,
  formatResetAt,
  formatUptime,
  remainingPercentLabel,
  usedPercentLabel,
  windowLabelKey,
} from './statusFormat';

const GIB = 1024 ** 3;

test('bytes use binary units with one decimal below ten', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(5.3 * GIB), '5.3 GB');
  assert.equal(formatBytes(16267316 * 1024), '15.5 GB');
  assert.equal(formatBytes(70 * GIB), '70 GB');
  assert.equal(formatBytes(1007 * GIB), '1007 GB');
  assert.equal(formatBytes(1.5 * 1024 * GIB), '1.5 TB');
  assert.equal(formatRate(120 * 1024), '120 KB/s');
  assert.equal(formatRate(1.4 * 1024 * 1024), '1.4 MB/s');
});

test('used and remaining percentages add up to 100 and never claim a full limit too early', () => {
  assert.deepEqual([usedPercentLabel(86), remainingPercentLabel(86)], [86, 14]);
  assert.deepEqual([usedPercentLabel(99.6), remainingPercentLabel(99.6)], [99, 1]);
  assert.deepEqual([usedPercentLabel(100), remainingPercentLabel(100)], [100, 0]);
  assert.deepEqual([usedPercentLabel(112.4), remainingPercentLabel(112.4)], [112, 0]);
});

test('durations keep the two largest units in both languages', () => {
  const minute = 60_000;
  assert.equal(formatDuration(108 * minute, 'zh'), '1 小时 48 分');
  assert.equal(formatDuration(108 * minute, 'en'), '1h 48m');
  assert.equal(formatDuration((5 * 24 + 8) * 60 * minute, 'zh'), '5 天 8 小时');
  assert.equal(formatDuration((5 * 24 + 8) * 60 * minute, 'en'), '5d 8h');
  assert.equal(formatDuration(3 * 60 * minute, 'zh'), '3 小时');
  assert.equal(formatDuration(5_000, 'en'), '1m');
  assert.equal(formatUptime((3 * 24 + 6) * 3600, 'zh'), '3 天 6 小时');
});

test('reset times say today or tomorrow, otherwise the date', () => {
  const now = Date.parse('2026-12-06T18:12:00+08:00');
  const tz = 'Asia/Shanghai';
  assert.equal(formatResetAt(Date.parse('2026-12-06T20:00:00+08:00'), 'zh', now, tz), '今天 20:00');
  assert.equal(formatResetAt(Date.parse('2026-12-06T20:00:00+08:00'), 'en', now, tz), 'today 20:00');
  assert.equal(formatResetAt(Date.parse('2026-12-07T09:00:00+08:00'), 'zh', now, tz), '明天 09:00');
  assert.equal(formatResetAt(Date.parse('2026-12-10T09:00:00+08:00'), 'zh', now, tz), '12月10日 09:00');
  assert.equal(formatResetAt(Date.parse('2026-12-12T02:27:00+08:00'), 'en', now, tz), 'Dec 12, 02:27');
});

test('window labels come from the window length or the spend period', () => {
  assert.deepEqual(windowLabelKey({ id: 'five_hour', windowMinutes: 300 }), { key: 'status.window.hours', count: 5 });
  assert.deepEqual(windowLabelKey({ id: 'primary', windowMinutes: 10080 }), { key: 'status.window.days', count: 7 });
  assert.deepEqual(windowLabelKey({ id: 'primary', windowMinutes: 90 }), { key: 'status.window.minutes', count: 90 });
  assert.deepEqual(windowLabelKey({ id: 'spend_limit', windowMinutes: null, period: 'weekly' }), { key: 'status.window.spend.weekly' });
  assert.deepEqual(windowLabelKey({ id: 'spend_limit', windowMinutes: null }), { key: 'status.window.spend' });
});
