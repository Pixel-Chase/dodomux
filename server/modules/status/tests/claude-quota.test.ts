import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ClaudeQuotaError,
  STATUSLINE_MARKER,
  buildStatuslineWrapper,
  claudeQuotaFromSnapshot,
  createClaudeQuotaIntegration,
  shQuote,
} from '@/modules/status/index.js';

const NOW = Date.parse('2026-12-06T18:12:00Z');
const FIVE_HOUR_RESET = Math.floor(Date.parse('2026-12-06T20:00:00Z') / 1000);
const SEVEN_DAY_RESET = Math.floor(Date.parse('2026-12-10T09:00:00Z') / 1000);

/** The status-line input of a subscriber's session after a reply (Claude Code 2.1.337 shape). */
const STATUSLINE_INPUT = {
  session_id: 'b0e1c6c9-0000-4000-8000-000000000000',
  transcript_path: '/home/someone/.claude/projects/-work/b0e1c6c9.jsonl',
  cwd: '/home/someone/work',
  model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
  workspace: { current_dir: '/home/someone/work', project_dir: '/home/someone/work' },
  version: '2.1.337',
  context_window: { total_input_tokens: 1200, current_usage: { input_tokens: 10, output_tokens: 20 }, used_percentage: 3 },
  rate_limits: {
    five_hour: { used_percentage: 86, resets_at: FIVE_HOUR_RESET },
    seven_day: { used_percentage: 35, resets_at: SEVEN_DAY_RESET },
  },
};

async function withHome(run: (home: string) => Promise<void>) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dodomux-claude-quota-'));
  try {
    await run(home);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

function integrationFor(home: string, overrides: Record<string, unknown> = {}) {
  return createClaudeQuotaIntegration({
    homeDir: () => home,
    claudeConfigDir: () => null,
    nodePath: () => process.execPath,
    now: () => NOW,
    ...overrides,
  });
}

const settingsFile = (home: string) => path.join(home, '.claude', 'settings.json');

async function writeSettings(home: string, value: unknown) {
  await fs.mkdir(path.join(home, '.claude'), { recursive: true });
  await fs.writeFile(settingsFile(home), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
}

const readSettings = async (home: string) => JSON.parse(await fs.readFile(settingsFile(home), 'utf8'));

function runWrapper(wrapper: string, input: string) {
  return spawnSync('/bin/sh', [wrapper], { input, encoding: 'utf8', timeout: 10_000 });
}

async function waitForFile(file: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch {
      if (Date.now() > deadline) throw new Error(`${file} was not written`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

test('shQuote survives single quotes inside sh -c', () => {
  const result = spawnSync('/bin/sh', ['-c', `/bin/sh -c ${shQuote(`printf '%s' "it's"`)}`], { encoding: 'utf8' });
  assert.equal(result.stdout, "it's");
});

test('the wrapper only chains a previous command when there was one', () => {
  const base = { nodePath: '/n', capturePath: '/c.mjs', snapshotPath: '/s.json' };
  const without = buildStatuslineWrapper({ ...base, originalCommand: null });
  assert.ok(without.includes(STATUSLINE_MARKER));
  assert.ok(!without.includes('/bin/sh -c'));
  const withOriginal = buildStatuslineWrapper({ ...base, originalCommand: '~/bin/my-status' });
  assert.ok(withOriginal.trimEnd().endsWith(`/bin/sh -c '~/bin/my-status'`));
});

test('enabling without Claude settings creates them; disabling removes the status line again', async () => {
  await withHome(async (home) => {
    const integration = integrationFor(home);
    assert.equal((await integration.read()).state, 'disabled');

    await integration.enable();
    const files = integration.paths();
    assert.deepEqual(await readSettings(home), { statusLine: { type: 'command', command: shQuote(files.wrapper) } });
    assert.equal((await fs.stat(settingsFile(home))).mode & 0o777, 0o600);
    assert.equal((await fs.stat(files.dir)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(files.wrapper)).mode & 0o777, 0o700);
    assert.deepEqual(await integration.read(), { provider: 'claude', state: 'waiting', capture: 'on', capturedAt: null, windows: [] });

    await integration.disable();
    assert.deepEqual(await readSettings(home), {});
    await assert.rejects(fs.stat(files.dir));
    assert.equal((await integration.read()).state, 'disabled');
  });
});

test('enabling keeps every other setting and the previous status line, which disabling restores exactly', async () => {
  await withHome(async (home) => {
    const previous = { type: 'command', command: `printf 'it'"'"'s:'; wc -c | tr -d ' '`, padding: 2 };
    await writeSettings(home, { model: 'opus', permissions: { allow: ['Bash(ls:*)'] }, statusLine: previous });
    // The process umask can make a requested 0644 file more restrictive.
    const originalMode = (await fs.stat(settingsFile(home))).mode & 0o777;
    const integration = integrationFor(home);

    await integration.enable();
    const files = integration.paths();
    const enabled = await readSettings(home);
    assert.deepEqual(enabled.permissions, { allow: ['Bash(ls:*)'] });
    assert.equal(enabled.model, 'opus');
    assert.deepEqual(enabled.statusLine, { type: 'command', command: shQuote(files.wrapper), padding: 2 });
    assert.equal((await fs.stat(settingsFile(home))).mode & 0o777, originalMode, 'the settings file keeps its mode');

    // Enabling twice changes nothing and keeps the original for the restore.
    await integration.enable();
    assert.deepEqual(await readSettings(home), enabled);

    await integration.disable();
    assert.deepEqual(await readSettings(home), { model: 'opus', permissions: { allow: ['Bash(ls:*)'] }, statusLine: previous });
  });
});

test('the wrapper runs the previous command on the same input and captures only the limits', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { statusLine: { type: 'command', command: `printf 'it'"'"'s:'; wc -c | tr -d ' '` } });
    const integration = integrationFor(home);
    await integration.enable();
    const files = integration.paths();

    const input = JSON.stringify(STATUSLINE_INPUT);
    const result = runWrapper(files.wrapper, input);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), `it's:${Buffer.byteLength(input)}`);

    const snapshot = JSON.parse(await waitForFile(files.snapshot));
    assert.deepEqual(Object.keys(snapshot).sort(), ['rateLimits', 'rateLimitsAt', 'seenAt', 'version']);
    assert.deepEqual(snapshot.rateLimits, {
      five_hour: { used_percentage: 86, resets_at: FIVE_HOUR_RESET },
      seven_day: { used_percentage: 35, resets_at: SEVEN_DAY_RESET },
    });
    const text = JSON.stringify(snapshot);
    for (const secretish of ['transcript', 'someone', 'session', 'cwd', 'opus']) {
      assert.ok(!text.toLowerCase().includes(secretish), `snapshot must not keep "${secretish}"`);
    }
    assert.equal((await fs.stat(files.snapshot)).mode & 0o777, 0o600);

    const quota = await integration.read();
    assert.equal(quota.state, 'ok');
    assert.equal(quota.capture, 'on');
    assert.deepEqual(quota.windows.map((window) => [window.id, window.windowMinutes, window.usedPercent, window.expired]), [
      ['five_hour', 300, 86, false],
      ['seven_day', 10080, 35, false],
    ]);
    assert.equal(quota.windows[0].resetsAt, FIVE_HOUR_RESET * 1000);
  });
});

test('without a previous command the status line stays empty; without Node.js the capture is skipped', async () => {
  await withHome(async (home) => {
    const integration = integrationFor(home, { nodePath: () => path.join(home, 'no-such-node') });
    await integration.enable();
    const files = integration.paths();
    const result = runWrapper(files.wrapper, JSON.stringify(STATUSLINE_INPUT));
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await assert.rejects(fs.stat(files.snapshot));
  });
});

test('the capture rewrites its snapshot only when the limits change or a minute has passed', async () => {
  await withHome(async (home) => {
    const integration = integrationFor(home);
    await integration.enable();
    const files = integration.paths();
    const capture = (input: unknown) => spawnSync(process.execPath, [files.capture, files.snapshot], {
      input: JSON.stringify(input),
      encoding: 'utf8',
    });

    capture(STATUSLINE_INPUT);
    const first = JSON.parse(await fs.readFile(files.snapshot, 'utf8'));
    capture(STATUSLINE_INPUT);
    assert.deepEqual(JSON.parse(await fs.readFile(files.snapshot, 'utf8')), first, 'unchanged limits are not rewritten');

    capture({ ...STATUSLINE_INPUT, rate_limits: { five_hour: { used_percentage: 100, resets_at: FIVE_HOUR_RESET } } });
    const changed = JSON.parse(await fs.readFile(files.snapshot, 'utf8'));
    assert.deepEqual(changed.rateLimits, { five_hour: { used_percentage: 100, resets_at: FIVE_HOUR_RESET } });

    capture('not json');
    capture({ rate_limits: 'odd' });
    assert.deepEqual(JSON.parse(await fs.readFile(files.snapshot, 'utf8')), changed, 'unusable input leaves the snapshot alone');
  });
});

test('replies without limits mark the account unsupported; unknown limits are unreadable', async () => {
  await withHome(async (home) => {
    const integration = integrationFor(home);
    await integration.enable();
    const files = integration.paths();
    const capture = (input: unknown) => spawnSync(process.execPath, [files.capture, files.snapshot], { input: JSON.stringify(input) });

    // Before the first reply (no current usage) nothing is learned.
    capture({ ...STATUSLINE_INPUT, rate_limits: undefined, context_window: { current_usage: null } });
    assert.equal((await integration.read()).state, 'waiting');

    capture({ ...STATUSLINE_INPUT, rate_limits: undefined });
    assert.equal((await integration.read()).state, 'unsupported');

    capture({ ...STATUSLINE_INPUT, rate_limits: { five_hour: { percent: 3 } } });
    assert.equal((await integration.read()).state, 'unreadable');
  });
});

test('snapshot windows expire at their reset time and exhaust at 100 %', () => {
  const snapshot = {
    version: 1,
    seenAt: NOW,
    rateLimitsAt: NOW - 180_000,
    rateLimits: {
      five_hour: { used_percentage: 100, resets_at: Math.floor(NOW / 1000) - 1 },
      seven_day: { used_percentage: 100, resets_at: SEVEN_DAY_RESET },
      spend_limit: { used_percentage: 40, resets_at: SEVEN_DAY_RESET, period: 'weekly' },
    },
  };
  const quota = claudeQuotaFromSnapshot(snapshot, NOW);
  assert.equal(quota.capturedAt, NOW - 180_000);
  assert.deepEqual(quota.windows.map((window) => [window.id, window.expired, window.exhausted, window.period ?? null]), [
    ['five_hour', true, true, null],
    ['seven_day', false, true, null],
    ['spend_limit', false, false, 'weekly'],
  ]);
  assert.equal(claudeQuotaFromSnapshot({ version: 2 }, NOW).state, 'unreadable');
  assert.equal(claudeQuotaFromSnapshot(null, NOW).state, 'unreadable');
});

test('invalid Claude settings are never overwritten', async () => {
  await withHome(async (home) => {
    await writeSettings(home, '{ "model": "opus", // a comment\n}');
    const integration = integrationFor(home);
    await assert.rejects(integration.enable(), (error: unknown) =>
      error instanceof ClaudeQuotaError && error.code === 'CLAUDE_SETTINGS_UNREADABLE' && error.statusCode === 409);
    assert.equal(await fs.readFile(settingsFile(home), 'utf8'), '{ "model": "opus", // a comment\n}');
    await assert.rejects(fs.stat(integration.paths().dir));
    assert.deepEqual(await integration.read(), { provider: 'claude', state: 'unreadable', capture: 'unknown', capturedAt: null, windows: [] });

    await writeSettings(home, '[]');
    await assert.rejects(integration.enable(), ClaudeQuotaError);
  });
});

test('a status line the user changed afterwards is left alone when the capture is turned off', async () => {
  await withHome(async (home) => {
    const integration = integrationFor(home);
    await integration.enable();
    const mine = { type: 'command', command: 'echo mine' };
    await writeSettings(home, { statusLine: mine });
    assert.equal((await integration.read()).state, 'disabled');

    await integration.disable();
    assert.deepEqual(await readSettings(home), { statusLine: mine });
    await assert.rejects(fs.stat(integration.paths().dir));
  });
});

test('repair rewrites the scripts for a moved Node.js only while the capture is on', async () => {
  await withHome(async (home) => {
    assert.equal(await integrationFor(home).repair(), false);

    await writeSettings(home, { statusLine: { type: 'command', command: 'echo before' } });
    await integrationFor(home, { nodePath: () => '/old/node' }).enable();
    const moved = integrationFor(home, { nodePath: () => '/new/runtime/node' });
    assert.equal(await moved.repair(), true);
    const wrapper = await fs.readFile(moved.paths().wrapper, 'utf8');
    assert.ok(wrapper.includes(`node='/new/runtime/node'`));
    assert.ok(wrapper.includes(`/bin/sh -c 'echo before'`), 'the previous command is still chained');

    await writeSettings(home, { statusLine: { type: 'command', command: 'echo mine' } });
    assert.equal(await moved.repair(), false);
  });
});

test('CLAUDE_CONFIG_DIR moves the settings file', async () => {
  await withHome(async (home) => {
    const configDir = path.join(home, 'claude-config');
    const integration = integrationFor(home, { claudeConfigDir: () => configDir });
    await integration.enable();
    const settings = JSON.parse(await fs.readFile(path.join(configDir, 'settings.json'), 'utf8'));
    assert.equal(settings.statusLine.command, shQuote(integration.paths().wrapper));
    await assert.rejects(fs.stat(settingsFile(home)));
  });
});
