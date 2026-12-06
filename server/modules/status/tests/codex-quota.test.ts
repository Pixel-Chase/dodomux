import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  codexQuotaFromEvents,
  createCodexQuotaReader,
  latestCodexRateLimitEvent,
  parseCodexRateLimitLine,
} from '@/modules/status/index.js';

const NOW = Date.parse('2026-12-06T18:12:00Z');

/** A `token_count` line as Codex 0.174 writes it. */
function tokenCountLine(timestamp: string, rateLimits: unknown): string {
  return JSON.stringify({
    timestamp,
    ordinal: 42,
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1 } }, rate_limits: rateLimits },
  });
}

const WEEKLY = {
  limit_id: 'codex',
  limit_name: null,
  primary: { used_percent: 40.0, window_minutes: 10080, resets_at: 1796888849 },
  secondary: null,
  credits: { has_credits: true, unlimited: false, balance: '54105.9435635000' },
  plan_type: 'prolite',
  rate_limit_reached_type: null,
};

test('a Codex 0.174 token_count line yields its windows and nothing else', () => {
  const event = parseCodexRateLimitLine(tokenCountLine('2026-12-06T11:11:45.115Z', WEEKLY));
  assert.deepEqual(event, {
    capturedAt: Date.parse('2026-12-06T11:11:45.115Z'),
    rateLimits: {
      windows: [{ id: 'primary', windowMinutes: 10080, usedPercent: 40, resetsAt: 1796888849 * 1000 }],
      limitReached: false,
    },
    unreadable: false,
  });
});

test('older Codex versions reporting resets_in_seconds are placed relative to the event', () => {
  const event = parseCodexRateLimitLine(tokenCountLine('2026-12-06T10:00:00Z', {
    primary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 3600 },
    secondary: { used_percent: 30, window_minutes: 10080, resets_in_seconds: 86_400 },
  }));
  assert.deepEqual(event?.rateLimits?.windows, [
    { id: 'primary', windowMinutes: 300, usedPercent: 12.5, resetsAt: Date.parse('2026-12-06T11:00:00Z') },
    { id: 'secondary', windowMinutes: 10080, usedPercent: 30, resetsAt: Date.parse('2026-12-07T10:00:00Z') },
  ]);
});

test('lines that are not token_count events, or not JSON, are skipped', () => {
  assert.equal(parseCodexRateLimitLine('{"type":"response_item","payload":{"type":"message"}}'), null);
  assert.equal(parseCodexRateLimitLine('{"payload":{"type":"token_count"'), null);
  assert.equal(parseCodexRateLimitLine(JSON.stringify({ payload: { type: 'token_count', rate_limits: WEEKLY } })), null, 'no timestamp');
});

test('null limits mean the account reports none; an unknown shape is unreadable', () => {
  assert.deepEqual(parseCodexRateLimitLine(tokenCountLine('2026-12-06T10:00:00Z', null))?.rateLimits, null);
  assert.equal(parseCodexRateLimitLine(tokenCountLine('2026-12-06T10:00:00Z', null))?.unreadable, false);
  assert.equal(parseCodexRateLimitLine(tokenCountLine('2026-12-06T10:00:00Z', { primary: { percent: 3 } }))?.unreadable, true);
  assert.equal(parseCodexRateLimitLine(tokenCountLine('2026-12-06T10:00:00Z', { buckets: [] }))?.unreadable, true);
  assert.equal(parseCodexRateLimitLine(tokenCountLine('2026-12-06T10:00:00Z', 'full'))?.unreadable, true);
});

test('latestCodexRateLimitEvent takes the last event in the text', () => {
  const text = [
    tokenCountLine('2026-12-06T09:00:00Z', { ...WEEKLY, primary: { ...WEEKLY.primary, used_percent: 10 } }),
    '{"type":"response_item"}',
    tokenCountLine('2026-12-06T10:00:00Z', WEEKLY),
    '{"type":"response_item"}',
    '',
  ].join('\n');
  assert.equal(latestCodexRateLimitEvent(text)?.rateLimits?.windows[0].usedPercent, 40);
  assert.equal(latestCodexRateLimitEvent('{"type":"session_meta"}\n'), null);
});

test('quota states: waiting without events, ok with windows, expired after the reset', () => {
  assert.equal(codexQuotaFromEvents([], NOW).state, 'waiting');

  const event = parseCodexRateLimitLine(tokenCountLine('2026-12-06T11:11:45Z', WEEKLY))!;
  const quota = codexQuotaFromEvents([event], NOW);
  assert.equal(quota.state, 'ok');
  assert.equal(quota.capturedAt, Date.parse('2026-12-06T11:11:45Z'));
  assert.deepEqual(quota.windows[0], {
    id: 'primary',
    windowMinutes: 10080,
    usedPercent: 40,
    resetsAt: 1796888849 * 1000,
    expired: false,
    exhausted: false,
  });
  assert.equal(codexQuotaFromEvents([event], 1796888849 * 1000 + 1).windows[0].expired, true);
});

test('a window is exhausted at 100 % or when Codex reports the limit as reached', () => {
  const full = parseCodexRateLimitLine(tokenCountLine('2026-12-06T11:00:00Z', {
    ...WEEKLY,
    primary: { ...WEEKLY.primary, used_percent: 100 },
  }))!;
  assert.equal(codexQuotaFromEvents([full], NOW).windows[0].exhausted, true);

  const reached = parseCodexRateLimitLine(tokenCountLine('2026-12-06T11:00:00Z', {
    primary: { used_percent: 99.6, window_minutes: 300, resets_at: 1796800000 },
    secondary: { used_percent: 55, window_minutes: 10080, resets_at: 1796888849 },
    rate_limit_reached_type: 'primary',
  }))!;
  assert.deepEqual(codexQuotaFromEvents([reached], NOW).windows.map((window) => window.exhausted), [true, false]);
});

test('the newest event wins; limits disappearing later mean unsupported', () => {
  const older = parseCodexRateLimitLine(tokenCountLine('2026-12-06T09:00:00Z', WEEKLY))!;
  const newer = parseCodexRateLimitLine(tokenCountLine('2026-12-06T11:00:00Z', {
    ...WEEKLY,
    primary: { ...WEEKLY.primary, used_percent: 70 },
  }))!;
  assert.equal(codexQuotaFromEvents([older, newer], NOW).windows[0].usedPercent, 70);
  assert.equal(codexQuotaFromEvents([newer, older], NOW).windows[0].usedPercent, 70);

  const none = parseCodexRateLimitLine(tokenCountLine('2026-12-06T12:00:00Z', null))!;
  assert.equal(codexQuotaFromEvents([older, none], NOW).state, 'unsupported');
  assert.equal(codexQuotaFromEvents([none], NOW).state, 'unsupported');
  const odd = parseCodexRateLimitLine(tokenCountLine('2026-12-06T12:00:00Z', { primary: 'x' }))!;
  assert.equal(codexQuotaFromEvents([odd], NOW).state, 'unreadable');
});

async function withCodexHome(run: (home: string) => Promise<void>) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dodomux-codex-quota-'));
  try {
    await run(home);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function writeRollout(home: string, day: string, name: string, lines: string[], mtime: Date) {
  const dir = path.join(home, 'sessions', ...day.split('-'));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `rollout-${name}.jsonl`);
  await fs.writeFile(file, `${lines.join('\n')}\n`);
  await fs.utimes(file, mtime, mtime);
  return file;
}

test('the reader finds the newest event across sessions and days', async () => {
  await withCodexHome(async (home) => {
    await writeRollout(home, '2026-12-05', 'a', [
      tokenCountLine('2026-12-05T20:00:00Z', { ...WEEKLY, primary: { ...WEEKLY.primary, used_percent: 20 } }),
    ], new Date('2026-12-05T20:00:00Z'));
    await writeRollout(home, '2026-12-06', 'b', [
      '{"type":"session_meta"}',
      tokenCountLine('2026-12-06T11:11:45Z', WEEKLY),
      '{"type":"response_item"}',
    ], new Date('2026-12-06T11:12:00Z'));
    await writeRollout(home, '2026-12-06', 'c', ['{"type":"session_meta"}'], new Date('2026-12-06T11:30:00Z'));
    await fs.writeFile(path.join(home, 'sessions', '2026', '12', '06', 'notes.txt'), 'not a rollout');

    const reader = createCodexQuotaReader({ codexHome: () => home, now: () => NOW });
    const quota = await reader.read();
    assert.equal(quota.state, 'ok');
    assert.equal(quota.windows[0].usedPercent, 40);
    assert.equal(quota.capturedAt, Date.parse('2026-12-06T11:11:45Z'));
  });
});

test('the reader re-reads a file only after it changes', async () => {
  await withCodexHome(async (home) => {
    const file = await writeRollout(home, '2026-12-06', 'a', [tokenCountLine('2026-12-06T11:00:00Z', WEEKLY)], new Date('2026-12-06T11:00:00Z'));
    const reader = createCodexQuotaReader({ codexHome: () => home, now: () => NOW });
    assert.equal((await reader.read()).windows[0].usedPercent, 40);

    await fs.appendFile(file, `${tokenCountLine('2026-12-06T12:00:00Z', { ...WEEKLY, primary: { ...WEEKLY.primary, used_percent: 41 } })}\n`);
    await fs.utimes(file, new Date('2026-12-06T12:00:00Z'), new Date('2026-12-06T12:00:00Z'));
    assert.equal((await reader.read()).windows[0].usedPercent, 41);
  });
});

test('without a Codex home the quota is waiting, not an error', async () => {
  const reader = createCodexQuotaReader({ codexHome: () => path.join(os.tmpdir(), 'dodomux-no-such-codex-home'), now: () => NOW });
  assert.deepEqual(await reader.read(), { provider: 'codex', state: 'waiting', capturedAt: null, windows: [] });
});
