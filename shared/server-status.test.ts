import assert from 'node:assert/strict';
import test from 'node:test';

import {
  collectStatusAlerts,
  quotaWindowLevel,
  resourceLevel,
  type ProviderQuota,
  type QuotaWindow,
  type ServerStatusResponse,
} from './server-status.js';

const window = (overrides: Partial<QuotaWindow> = {}): QuotaWindow => ({
  id: 'five_hour',
  windowMinutes: 300,
  usedPercent: 10,
  resetsAt: 2_000_000_000_000,
  expired: false,
  exhausted: false,
  ...overrides,
});

const quota = (provider: ProviderQuota['provider'], windows: QuotaWindow[], state: ProviderQuota['state'] = 'ok'): ProviderQuota => ({
  provider,
  state,
  capturedAt: 1,
  windows,
});

function status(overrides: { claude?: ProviderQuota; codex?: ProviderQuota; diskPercent?: number; memoryPercent?: number | null } = {}) {
  return {
    system: {
      cpu: { usagePercent: 99, cores: 8, loadAverage: [9, 9, 9] as [number, number, number] },
      memory: overrides.memoryPercent == null
        ? null
        : { totalBytes: 100, availableBytes: 0, usedBytes: 100, usedPercent: overrides.memoryPercent },
      disks: [{ id: 'system' as const, totalBytes: 100, usedBytes: 0, freeBytes: 0, usedPercent: overrides.diskPercent ?? 10 }],
      network: null,
      uptimeSeconds: 1,
      environment: 'linux' as const,
    },
    quotas: {
      claude: overrides.claude ?? quota('claude', []),
      codex: overrides.codex ?? quota('codex', []),
    },
  } satisfies Pick<ServerStatusResponse, 'system' | 'quotas'>;
}

test('quota levels: 80 % warns, 100 % or a reached limit is critical, an expired window is never an alert', () => {
  assert.equal(quotaWindowLevel(window({ usedPercent: 79.9 })), 'ok');
  assert.equal(quotaWindowLevel(window({ usedPercent: 80 })), 'warning');
  assert.equal(quotaWindowLevel(window({ usedPercent: 100 })), 'critical');
  assert.equal(quotaWindowLevel(window({ usedPercent: 97, exhausted: true })), 'critical');
  assert.equal(quotaWindowLevel(window({ usedPercent: 100, exhausted: true, expired: true })), 'ok');
});

test('resource levels: 80 % warns, 90 % is critical', () => {
  assert.equal(resourceLevel(79), 'ok');
  assert.equal(resourceLevel(80), 'warning');
  assert.equal(resourceLevel(90), 'critical');
});

test('alerts are ordered by severity, quota before disk before memory, CPU never alerts', () => {
  const alerts = collectStatusAlerts(status({
    claude: quota('claude', [window({ id: 'five_hour', usedPercent: 86 }), window({ id: 'seven_day', usedPercent: 20 })]),
    codex: quota('codex', [window({ id: 'primary', usedPercent: 100, exhausted: true })]),
    diskPercent: 93,
    memoryPercent: 85,
  }));
  assert.deepEqual(alerts.map((alert) => [alert.key, alert.level]), [
    ['quota:codex:primary', 'critical'],
    ['disk:system', 'critical'],
    ['quota:claude:five_hour', 'warning'],
    ['memory', 'warning'],
  ]);
});

test('quotas that are not ok and missing memory produce no alerts', () => {
  assert.deepEqual(collectStatusAlerts(status({
    claude: quota('claude', [window({ usedPercent: 100 })], 'disabled'),
    codex: quota('codex', [window({ usedPercent: 100, expired: true })]),
  })), []);
});
