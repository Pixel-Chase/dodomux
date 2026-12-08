import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDuration } from './duration.js';
import { DEFAULT_LOCALE, LOCALES, resolveLocale } from './locale.js';
import {
  PUSH_MESSAGES_EN,
  PUSH_MESSAGES_ZH,
  renderCompletionBody,
  renderNotificationBody,
  renderStatusAlertMessage,
} from './push-messages.js';

const HOUR = 3_600_000;

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

test('push message dictionaries keep identical keys and placeholder sets across locales', () => {
  const enKeys = Object.keys(PUSH_MESSAGES_EN).sort();
  const zhKeys = Object.keys(PUSH_MESSAGES_ZH).sort();
  assert.deepEqual(zhKeys, enKeys);

  for (const key of enKeys as Array<keyof typeof PUSH_MESSAGES_EN>) {
    assert.deepEqual(
      extractPlaceholders(PUSH_MESSAGES_ZH[key]),
      extractPlaceholders(PUSH_MESSAGES_EN[key]),
      `placeholders must match for ${key}`,
    );
  }
});

test('default locale is English and resolveLocale ignores unsupported values', () => {
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.deepEqual(LOCALES, ['en', 'zh']);
  assert.equal(resolveLocale('zh'), 'zh');
  assert.equal(resolveLocale('en'), 'en');
  assert.equal(resolveLocale('fr'), 'en');
  assert.equal(resolveLocale(null), 'en');
  assert.equal(resolveLocale(undefined), 'en');
});

test('renderStatusAlertMessage renders quota, disk and memory alerts in en and zh', () => {
  const weeklyQuota = {
    kind: 'quota_reached' as const,
    provider: 'codex' as const,
    window: { id: 'primary', windowMinutes: 7 * 24 * 60 },
    resetsInMs: 128 * HOUR,
  };
  assert.equal(
    renderStatusAlertMessage(weeklyQuota, 'en'),
    'Codex weekly usage limit reached · resets in 5d 8h',
  );
  assert.equal(
    renderStatusAlertMessage(weeklyQuota, 'zh'),
    'Codex 每周额度已用尽 · 5 天 8 小时 后重置',
  );

  const resetAlert = {
    kind: 'quota_reset' as const,
    provider: 'claude' as const,
    window: { id: 'primary', windowMinutes: 300 },
  };
  assert.equal(
    renderStatusAlertMessage(resetAlert, 'en'),
    'Claude 5-hour usage limit has reset — agents can continue',
  );
  assert.equal(
    renderStatusAlertMessage(resetAlert, 'zh'),
    'Claude 5 小时额度已重置 — 代理可继续工作',
  );

  assert.equal(
    renderStatusAlertMessage({ kind: 'disk_critical', diskId: 'home', usedPercent: 92.6 }, 'en'),
    'Home disk is 93% full — agents may fail to write files',
  );
  assert.equal(
    renderStatusAlertMessage({ kind: 'disk_critical', diskId: 'home', usedPercent: 92.6 }, 'zh'),
    '主目录磁盘已使用 93% — 代理可能无法写入文件',
  );

  assert.equal(
    renderStatusAlertMessage({ kind: 'memory_critical', usedPercent: 95 }, 'en'),
    'Memory is 95% used — agents may be stopped',
  );
  assert.equal(
    renderStatusAlertMessage({ kind: 'memory_critical', usedPercent: 95 }, 'zh'),
    '内存已使用 95% — 代理可能被系统终止',
  );
  assert.equal(formatDuration(128 * HOUR, 'en'), '5d 8h');
});

test('renderCompletionBody and renderNotificationBody localize payloads and redact raw run errors', () => {
  assert.equal(renderCompletionBody({ code: 'reply_ready', provider: 'claude' }, 'en'), 'Claude: Reply ready');
  assert.equal(renderCompletionBody({ code: 'reply_ready', provider: 'claude' }, 'zh'), 'Claude：回复已就绪');

  assert.equal(
    renderNotificationBody({ provider: 'claude', kind: 'action_required', code: 'input.required' }, 'zh'),
    'Claude：需要输入 — tmux 会话正在等待你的回复',
  );
  assert.equal(
    renderNotificationBody({ provider: 'codex', kind: 'stop', code: 'task.turn_end' }, 'zh'),
    'Codex：回复已就绪 — 任务已完成本轮输出',
  );
  assert.equal(
    renderNotificationBody({ provider: 'system', kind: 'info', code: 'push.test' }, 'zh'),
    '测试通知 — 当前设备的网页推送工作正常。',
  );
  assert.equal(
    renderNotificationBody(
      { provider: 'claude', kind: 'error', code: 'run.failed', meta: { message: '/secret/path' } },
      'en',
    ),
    'Claude: Run Failed: The run encountered an error',
  );
});
