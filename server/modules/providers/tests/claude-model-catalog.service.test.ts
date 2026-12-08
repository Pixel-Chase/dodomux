import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  allowedClaudeModelValues,
  CLAUDE_MODEL_CATALOG_TTL_MS,
  CLAUDE_MODEL_PROBE_ARGS,
  claudeBinaryFingerprint,
  createClaudeModelCatalogService,
  parseClaudeModelList,
  probeClaudeModels,
  type ClaudeModelProbeResult,
} from '@/modules/providers/services/claude-model-catalog.service.js';

const fable = { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'Hardest tasks', overflow: false };
const opus = { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Everyday', overflow: false };

function tempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the model list keeps only plain values and the fields the phone shows', () => {
  const models = parseClaudeModelList([
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5', supportsEffort: true },
    { ...fable, supportedEffortLevels: ['low', 'max'] },
    { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', overflow: true },
    { value: 'sonnet[1m]', resolvedModel: '$(whoami)' },
    { value: 'fable', displayName: 'Duplicate' },
    { value: 'opus; rm -rf /', displayName: 'Injected' },
    { value: '/model opus' },
    { value: '' },
    'opus',
    null,
  ]);
  assert.deepEqual(models, [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5', overflow: false },
    fable,
    { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', description: '', overflow: true },
    { value: 'sonnet[1m]', resolvedModel: '', displayName: 'sonnet[1m]', description: '', overflow: false },
  ]);
  assert.deepEqual(parseClaudeModelList({ models: [] }), []);
});

// A stand-in for `claude` that speaks the stream-json control protocol.
const FAKE_CLAUDE = `
const fs = require('node:fs');
const [mode, argsFile, ...args] = process.argv.slice(2);
fs.writeFileSync(argsFile, JSON.stringify(args));
let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  const newline = buffered.indexOf('\\n');
  if (newline === -1) return;
  const request = JSON.parse(buffered.slice(0, newline));
  if (mode === 'silent') return;
  if (mode === 'exit') process.exit(0);
  const response = mode === 'error'
    ? { subtype: 'error', request_id: request.request_id, error: 'nope' }
    : {
        subtype: 'success',
        request_id: request.request_id,
        response: {
          claude_code_version: '2.1.339',
          account: { email: 'someone@example.com', subscriptionType: 'max' },
          commands: [{ name: 'model' }],
          models: ${JSON.stringify([fable, opus])},
        },
      };
  process.stdout.write('not json\\n');
  process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'someone-else', response: {} } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n');
  if (mode === 'answer-and-exit') process.exit(0);
});
`;

function fakeClaude(t: test.TestContext, mode: string) {
  const dir = tempDir(t, 'dodo-fake-claude-');
  const script = path.join(dir, 'claude.cjs');
  const argsFile = path.join(dir, 'args.json');
  fs.writeFileSync(script, FAKE_CLAUDE);
  return {
    options: { command: process.execPath, args: [script, mode, argsFile, ...CLAUDE_MODEL_PROBE_ARGS], cwd: dir },
    args: () => JSON.parse(fs.readFileSync(argsFile, 'utf8')) as string[],
  };
}

test('the probe asks Claude Code for its models without a session file, hooks or MCP servers', async (t) => {
  const fake = fakeClaude(t, 'answer');
  const result = await probeClaudeModels(fake.options);
  assert.deepEqual(result, { claudeVersion: '2.1.339', models: [fable, opus] });
  assert.equal(JSON.stringify(result).includes('example.com'), false, 'the account is never kept');
  const args = fake.args();
  for (const flag of ['-p', '--no-session-persistence', '--strict-mcp-config']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--settings') + 1], '{"disableAllHooks":true}');
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
});

test('an answer written just before Claude Code exits is still read', async (t) => {
  const result = await probeClaudeModels(fakeClaude(t, 'answer-and-exit').options);
  assert.deepEqual(result.models.map((model) => model.value), ['fable', 'opus']);
});

test('the probe fails on an error answer, an early exit, silence and a missing binary', async (t) => {
  await assert.rejects(probeClaudeModels(fakeClaude(t, 'error').options), /refused/);
  await assert.rejects(probeClaudeModels(fakeClaude(t, 'exit').options), /exited/);
  await assert.rejects(probeClaudeModels({ ...fakeClaude(t, 'silent').options, timeoutMs: 300 }), /in time/);
  await assert.rejects(probeClaudeModels({ command: path.join(tempDir(t, 'dodo-no-claude-'), 'claude') }), { code: 'ENOENT' });
});

test('the binary fingerprint follows the claude executable on PATH and changes on upgrade', (t) => {
  const dir = tempDir(t, 'dodo-claude-bin-');
  const versions = path.join(dir, 'versions');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(versions);
  fs.mkdirSync(bin);
  const empty = path.join(dir, 'empty');
  fs.mkdirSync(empty);
  assert.equal(claudeBinaryFingerprint([empty, 'relative/dir'].join(path.delimiter)), null);

  fs.writeFileSync(path.join(versions, '1.0.0'), 'one', { mode: 0o755 });
  fs.symlinkSync(path.join(versions, '1.0.0'), path.join(bin, 'claude'));
  const first = claudeBinaryFingerprint([empty, bin].join(path.delimiter));
  assert.ok(first?.startsWith(fs.realpathSync(path.join(versions, '1.0.0'))));

  fs.writeFileSync(path.join(versions, '1.0.1'), 'two!', { mode: 0o755 });
  fs.rmSync(path.join(bin, 'claude'));
  fs.symlinkSync(path.join(versions, '1.0.1'), path.join(bin, 'claude'));
  const upgraded = claudeBinaryFingerprint(bin);
  assert.ok(upgraded);
  assert.notEqual(upgraded, first);

  fs.chmodSync(path.join(versions, '1.0.1'), 0o644);
  assert.equal(claudeBinaryFingerprint(bin), null, 'a file that cannot run is not claude');
});

function catalogHarness(results: Array<ClaudeModelProbeResult | Error>) {
  const state = { clock: 1_000_000, fingerprint: 'claude-a' as string | null, probes: 0 };
  const service = createClaudeModelCatalogService({
    now: () => state.clock,
    fingerprint: () => state.fingerprint,
    probe: async () => {
      const next = results[Math.min(state.probes, results.length - 1)];
      state.probes += 1;
      if (next instanceof Error) throw next;
      return next as ClaudeModelProbeResult;
    },
  });
  return { state, service };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the list is read once, cached, and shared by concurrent requests', async () => {
  const { state, service } = catalogHarness([{ claudeVersion: '2.1.339', models: [fable, opus] }]);
  const [first, second] = await Promise.all([service.get(), service.get()]);
  assert.equal(state.probes, 1);
  assert.deepEqual(first, second);
  assert.equal(first.source, 'claude');
  assert.equal(first.claudeVersion, '2.1.339');
  assert.equal(first.fetchedAt, new Date(1_000_000).toISOString());
  assert.deepEqual(first.models, [fable, opus]);
  await service.get();
  assert.equal(state.probes, 1);
});

test('a failed read offers the fallback aliases and waits before asking again', async () => {
  const { state, service } = catalogHarness([new Error('no claude'), { claudeVersion: null, models: [fable] }]);
  const fallback = await service.get();
  assert.deepEqual(fallback, { source: 'fallback', claudeVersion: null, fetchedAt: null, models: [] });
  assert.deepEqual([...allowedClaudeModelValues(fallback)], ['default', 'sonnet', 'opus', 'haiku', 'opusplan']);
  await service.get();
  assert.equal(state.probes, 1, 'no retry within the backoff');
  state.clock += 5 * 60 * 1000;
  const recovered = await service.get();
  assert.equal(state.probes, 2);
  assert.deepEqual([...allowedClaudeModelValues(recovered)], ['fable']);
});

test('a stale or upgraded list is served while it is read again; a failed refresh keeps it', async () => {
  const { state, service } = catalogHarness([
    { claudeVersion: '1', models: [opus] },
    { claudeVersion: '2', models: [opus, fable] },
    new Error('logged out'),
  ]);
  assert.equal((await service.get()).claudeVersion, '1');

  state.clock += CLAUDE_MODEL_CATALOG_TTL_MS - 1;
  await service.get();
  assert.equal(state.probes, 1, 'still fresh');

  state.clock += 1;
  assert.equal((await service.get()).claudeVersion, '1', 'the stale list is served');
  await settle();
  assert.equal(state.probes, 2);
  assert.equal((await service.get()).claudeVersion, '2');

  state.fingerprint = 'claude-b';
  assert.equal((await service.get()).claudeVersion, '2');
  await settle();
  assert.equal(state.probes, 3, 'an upgraded binary is read again');
  const kept = await service.get();
  assert.equal(kept.source, 'claude');
  assert.equal(kept.claudeVersion, '2', 'a failed refresh keeps the last good list');
  assert.equal(state.probes, 3, 'and waits before retrying');
});

test('only an unknown full model id a pane runs reads the list again, at most every ten minutes', async () => {
  const { state, service } = catalogHarness([{ claudeVersion: '1', models: [opus, fable] }]);
  service.noteObservedModel('claude-unknown-9');
  await settle();
  assert.equal(state.probes, 0, 'a transcript read never starts Claude Code before the list is asked for');

  await service.get();
  for (const known of ['claude-fable-5-2', 'fable', 'opus', 'default', 'not-a-claude-id', 'claude-x; rm -rf /']) {
    service.noteObservedModel(known);
  }
  await settle();
  assert.equal(state.probes, 1);

  service.noteObservedModel('claude-fable-5-3');
  await settle();
  assert.equal(state.probes, 2);
  service.noteObservedModel('claude-fable-5-3');
  await settle();
  assert.equal(state.probes, 2, 'throttled');
  state.clock += 10 * 60 * 1000;
  service.noteObservedModel('claude-fable-5-3');
  await settle();
  assert.equal(state.probes, 3);
});
