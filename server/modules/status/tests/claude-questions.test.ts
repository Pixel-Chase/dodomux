import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClaudeQuestions, matchClaudeQuestion, shQuote } from '../index.js';

const questions = [{ question: 'Which colour?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] }];
const sessionId = 'a0056c7b-3789-44ed-9a99-adaa08c3e4ce';

async function fixture(context: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "dodo questions'"));
  const config = join(root, 'config');
  await mkdir(join(config, 'sessions'), { recursive: true });
  const hook = createClaudeQuestions({ homeDir: root, configDir: config });
  context.after(async () => {
    hook.close();
    await rm(root, { recursive: true, force: true });
  });
  const settingsFile = join(config, 'settings.json');
  const settings = async () => JSON.parse(await readFile(settingsFile, 'utf8'));
  const stats = await readFile('/proc/self/stat', 'utf8');
  const procStart = stats.slice(stats.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
  // This test process stands in for Claude Code: it owns the receipt and starts the hook.
  const receipt = (overrides = {}) => writeFile(join(config, 'sessions', process.pid + '.json'),
    JSON.stringify({ pid: process.pid, procStart, sessionId, ...overrides }));
  const run = (event: unknown) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', shQuote(join(hook.dir, 'observe.sh'))], { env: { ...process.env, CLAUDE_CONFIG_DIR: config } });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
    child.stdin.on('error', () => {});
    child.stdin.end(typeof event === 'string' ? event : JSON.stringify(event));
  });
  const event = {
    hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', session_id: sessionId, tool_use_id: 'toolu_1',
    transcript_path: '/private/transcript.jsonl', cwd: '/private', tool_input: { questions },
  };
  return { hook, config, settingsFile, settings, receipt, run, event, procStart, pending: join(hook.dir, 'pending') };
}

test('turning it on and off changes only DodoMux\'s own hook', async (context) => {
  const { hook, settingsFile, settings } = await fixture(context);
  const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-hook' }] };
  const original = { model: 'opus', hooks: { Stop: [other], PreToolUse: [other] } };
  await writeFile(settingsFile, JSON.stringify(original));
  assert.equal(await hook.capture(), 'off');
  assert.equal(await hook.repair(), false);

  await hook.enable();
  const enabled = await settings();
  await hook.enable();
  assert.deepEqual(await settings(), enabled);
  assert.equal(await hook.capture(), 'on');
  assert.equal(await hook.repair(), true);
  assert.deepEqual(enabled.hooks.Stop, [other]);
  assert.equal(enabled.hooks.PreToolUse.length, 2);
  assert.equal(enabled.hooks.PreToolUse[1].matcher, 'AskUserQuestion');
  assert.equal((await stat(hook.dir)).mode & 0o777, 0o700);

  await hook.disable();
  assert.deepEqual(await settings(), original);
  assert.equal(await hook.capture(), 'off');
  await assert.rejects(access(hook.dir));
});

test('settings without hooks come back unchanged, and unreadable ones are left alone', async (context) => {
  const { hook, settingsFile, settings } = await fixture(context);
  await writeFile(settingsFile, '{"model":"opus"}');
  await hook.enable();
  await hook.disable();
  assert.deepEqual(await settings(), { model: 'opus' });
  for (const text of ['{broken', '{"hooks":[]}', '{"hooks":{"PreToolUse":{}}}']) {
    await writeFile(settingsFile, text);
    await assert.rejects(hook.enable(), { code: 'CLAUDE_SETTINGS_UNREADABLE' });
    assert.equal(await hook.capture(), 'unknown');
    assert.equal(await readFile(settingsFile, 'utf8'), text);
  }
});

test('the hook records the question of its own Claude process, silently', async (context) => {
  const { hook, receipt, run, event, procStart, pending } = await fixture(context);
  await hook.enable();
  await receipt();
  await writeFile(join(pending, '999999999.json'), '{}');
  const recorded = new Promise<void>((resolve) => { hook.subscribe(resolve); });
  const before = Date.now();
  assert.deepEqual(await run(event), { code: 0, output: '' });
  await recorded;

  const target = { pid: process.pid, procStart, sessionId, waitingSince: Date.now() };
  assert.deepEqual(await hook.read(target), { toolUseId: 'toolu_1', questions });
  // The file of an ended process is gone, and no path was saved.
  assert.deepEqual(await readdir(pending), [process.pid + '.json']);
  const text = await readFile(join(pending, process.pid + '.json'), 'utf8');
  assert.doesNotMatch(text, /private/);
  assert.equal((await stat(join(pending, process.pid + '.json'))).mode & 0o777, 0o600);
  assert.ok(JSON.parse(text).askedAt >= before);
  assert.equal(await hook.read({ ...target, pid: 1 }), null);
});

test('the hook stays silent and records nothing when it cannot prove who asked', async (context) => {
  const { hook, receipt, run, event, pending } = await fixture(context);
  await hook.enable();
  const silent = { code: 0, output: '' };
  assert.deepEqual(await run(event), silent);
  await receipt({ sessionId: 'another' });
  assert.deepEqual(await run(event), silent);
  await receipt({ procStart: '1' });
  assert.deepEqual(await run(event), silent);
  await receipt();
  for (const bad of ['not json', '', { ...event, tool_name: 'Bash' }, { ...event, agent_id: 'sub' },
    { ...event, tool_input: {} }, { ...event, tool_use_id: undefined }, 'x'.repeat(300 * 1024)]) {
    assert.deepEqual(await run(bad), silent);
  }
  assert.deepEqual(await readdir(pending), []);
  // Files removed behind Claude's back must not turn into an error either.
  await rm(join(hook.dir, 'hook.mjs'));
  assert.deepEqual(await run(event), silent);
});

test('a question matches only its process, session and wait', () => {
  const raw = { version: 1, pid: 5, procStart: '7', sessionId: 's', toolUseId: 't', askedAt: 100_000, questions };
  const target = { pid: 5, procStart: '7', sessionId: 's', waitingSince: 100_050 };
  assert.deepEqual(matchClaudeQuestion(raw, target), { toolUseId: 't', questions });
  for (const change of [{ pid: 6 }, { procStart: '8' }, { sessionId: 'x' }, { waitingSince: 98_000 }, { waitingSince: 111_000 }]) {
    assert.equal(matchClaudeQuestion(raw, { ...target, ...change }), null);
  }
  for (const change of [{ version: 2 }, { toolUseId: '' }, { askedAt: '1' }, { questions: {} }]) {
    assert.equal(matchClaudeQuestion({ ...raw, ...change }, target), null);
  }
  assert.equal(matchClaudeQuestion(null, target), null);
});
