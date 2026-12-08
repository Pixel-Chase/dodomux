import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNotificationPayload,
  createNotificationEvent,
  createStatusAlertMonitor,
  formatDurationShort,
  type StatusPush,
} from '@/modules/notifications/index.js';

import type { ProviderQuota, QuotaWindow, ServerStatusResponse } from '../../../../shared/server-status.js';

const HOUR = 3_600_000;
const START = Date.parse('2026-12-06T18:12:00Z');

const window = (overrides: Partial<QuotaWindow> = {}): QuotaWindow => ({
  id: 'primary',
  windowMinutes: 10080,
  usedPercent: 40,
  resetsAt: START + 128 * HOUR,
  expired: false,
  exhausted: false,
  ...overrides,
});

function harness() {
  let now = START;
  let codex: ProviderQuota = { provider: 'codex', state: 'ok', capturedAt: START, windows: [window()] };
  let diskPercent = 50;
  let memoryPercent = 40;
  const pushes: StatusPush[] = [];
  const read = async (): Promise<Pick<ServerStatusResponse, 'system' | 'quotas'>> => ({
    system: {
      cpu: { usagePercent: null, cores: 8, loadAverage: [0, 0, 0] },
      memory: { totalBytes: 100, availableBytes: 100 - memoryPercent, usedBytes: memoryPercent, usedPercent: memoryPercent },
      disks: [{ id: 'system', totalBytes: 100, usedBytes: diskPercent, freeBytes: 100 - diskPercent, usedPercent: diskPercent }],
      network: null,
      uptimeSeconds: 1,
      environment: 'linux',
    },
    quotas: {
      claude: { provider: 'claude', state: 'disabled', capture: 'off', capturedAt: null, windows: [] },
      codex: {
        ...codex,
        windows: codex.windows.map((entry) => ({ ...entry, expired: entry.resetsAt != null && entry.resetsAt <= now })),
      },
    },
  });
  const monitor = createStatusAlertMonitor({ read, push: (push) => pushes.push(push), now: () => now });
  return {
    monitor,
    pushes,
    advance: (ms: number) => {
      now += ms;
    },
    setCodex: (windows: QuotaWindow[]) => {
      codex = { ...codex, windows };
    },
    setDisk: (percent: number) => {
      diskPercent = percent;
    },
    setMemory: (percent: number) => {
      memoryPercent = percent;
    },
  };
}

test('formatDurationShort keeps the two largest units', () => {
  assert.equal(formatDurationShort(128 * HOUR), '5d 8h');
  assert.equal(formatDurationShort(HOUR + 48 * 60_000), '1h 48m');
  assert.equal(formatDurationShort(2 * HOUR), '2h');
  assert.equal(formatDurationShort(12 * 60_000), '12m');
  assert.equal(formatDurationShort(10_000), '1m');
});

test('a used-up limit notifies once, and again when its reset time has passed', async () => {
  const h = harness();
  await h.monitor.tick();
  assert.deepEqual(h.pushes, []);

  h.setCodex([window({ usedPercent: 100, exhausted: true })]);
  await h.monitor.tick();
  await h.monitor.tick();
  assert.deepEqual(h.pushes, [{
    provider: 'codex',
    key: 'quota:codex:primary',
    alert: {
      kind: 'quota_reached',
      provider: 'codex',
      window: { id: 'primary', windowMinutes: 10080 },
      resetsInMs: 128 * HOUR,
    },
    message: 'Codex weekly usage limit reached · resets in 5d 8h',
    occurrence: `reached:${START + 128 * HOUR}`,
  }]);

  h.advance(128 * HOUR);
  await h.monitor.tick();
  await h.monitor.tick();
  assert.equal(h.pushes.length, 2);
  assert.deepEqual(h.pushes[1], {
    provider: 'codex',
    key: 'quota:codex:primary',
    alert: {
      kind: 'quota_reset',
      provider: 'codex',
      window: { id: 'primary', windowMinutes: 10080 },
    },
    message: 'Codex weekly usage limit has reset — agents can continue',
    occurrence: `reset:${START + 128 * HOUR}`,
  });
});

test('what is already wrong at start-up is not pushed, but its reset still is', async () => {
  const h = harness();
  h.setCodex([window({ id: 'primary', windowMinutes: 300, usedPercent: 100, exhausted: true, resetsAt: START + HOUR })]);
  h.setDisk(95);
  await h.monitor.tick();
  assert.deepEqual(h.pushes, []);

  h.advance(HOUR);
  await h.monitor.tick();
  assert.deepEqual(h.pushes.map((push) => push.message), ['Codex 5-hour usage limit has reset — agents can continue']);
});

test('a limit that stops being read is forgotten without a reset notification', async () => {
  const h = harness();
  await h.monitor.tick();
  h.setCodex([window({ usedPercent: 100, exhausted: true })]);
  await h.monitor.tick();
  h.setCodex([]);
  await h.monitor.tick();
  h.advance(200 * HOUR);
  await h.monitor.tick();
  assert.equal(h.pushes.length, 1);
});

test('a full disk notifies once and again only after it dropped below the warning level', async () => {
  const h = harness();
  await h.monitor.tick();

  h.setDisk(93);
  await h.monitor.tick();
  h.setDisk(88);
  await h.monitor.tick();
  h.setDisk(91);
  await h.monitor.tick();
  assert.deepEqual(h.pushes.map((push) => [push.key, push.message]), [
    ['disk:system', 'System disk is 93% full — agents may fail to write files'],
  ]);

  h.setDisk(70);
  await h.monitor.tick();
  h.setDisk(92);
  h.setMemory(95);
  await h.monitor.tick();
  assert.deepEqual(h.pushes.slice(1).map((push) => [push.provider, push.key, push.message]), [
    ['system', 'disk:system', 'System disk is 92% full — agents may fail to write files'],
    ['system', 'memory', 'Memory is 95% used — agents may be stopped'],
  ]);
  assert.notEqual(h.pushes[0].occurrence, h.pushes[1].occurrence);
});

test('warnings below the critical level never notify', async () => {
  const h = harness();
  await h.monitor.tick();
  h.setCodex([window({ usedPercent: 86 })]);
  h.setDisk(85);
  await h.monitor.tick();
  assert.deepEqual(h.pushes, []);
});

test('a status alert push names its subject itself, opens the Status page and localizes per device', () => {
  const event = createNotificationEvent({
    provider: 'codex',
    kind: 'status_alert',
    code: 'status.alert',
    meta: {
      statusAlert: {
        kind: 'quota_reached',
        provider: 'codex',
        window: { id: 'primary', windowMinutes: 10080 },
        resetsInMs: 128 * HOUR,
      },
      message: 'Codex weekly usage limit reached · resets in 5d 8h',
      sessionName: 'DodoMux',
      tag: 'dodomux-status:quota:codex:primary',
    },
    href: '/#/status',
  });
  const enPayload = buildNotificationPayload(event, 'en');
  assert.equal(enPayload.title, 'DodoMux');
  assert.equal(enPayload.body, 'Codex weekly usage limit reached · resets in 5d 8h');
  assert.deepEqual(enPayload.navigation, { href: '/#/status', title: 'DodoMux' });
  assert.equal(enPayload.data.tag, 'dodomux-status:quota:codex:primary');

  const zhPayload = buildNotificationPayload(event, 'zh');
  assert.equal(zhPayload.title, 'DodoMux');
  assert.equal(zhPayload.body, 'Codex 每周额度已用尽 · 5 天 8 小时 后重置');
});
