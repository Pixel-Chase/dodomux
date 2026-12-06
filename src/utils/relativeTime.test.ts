import assert from 'node:assert/strict';
import test from 'node:test';

import { formatRelativeTime } from './relativeTime';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

test('under a minute reads as now', () => {
  assert.equal(formatRelativeTime(ago(10), 'en', NOW), 'now');
  assert.equal(formatRelativeTime(ago(10), 'zh', NOW), '现在');
});

test('a clock slightly ahead of ours still reads as now', () => {
  assert.equal(formatRelativeTime(ago(-30), 'en', NOW), 'now');
});

test('minutes, hours and days use the largest whole unit', () => {
  assert.equal(formatRelativeTime(ago(120), 'en', NOW), '2 minutes ago');
  assert.equal(formatRelativeTime(ago(120), 'zh', NOW), '2分钟前');
  assert.equal(formatRelativeTime(ago(3 * 3600 + 5), 'en', NOW), '3 hours ago');
  assert.equal(formatRelativeTime(ago(86_400), 'en', NOW), 'yesterday');
});

test('an unparseable timestamp gives an empty label', () => {
  assert.equal(formatRelativeTime('not a date', 'en', NOW), '');
});
