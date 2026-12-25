import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

import express from 'express';

test('real hook + MCP stdio replay: only an exact outstanding command can be answered, never via tmux', { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dodo-channel-'));
  const config = join(home, '.claude');
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = config;
  process.env.DATABASE_PATH = join(home, 'db');
  const { claudeHooks: hooks } = await import('../modules/status/index.js');
  const { createDodoTakeoverRouter } = await import('../routes/dodo-takeover.js');
  const { dodoSessionId } = await import('../modules/dodo/index.js');
  const { processStartMs, parseProcStatStartTicks } = await import('../modules/providers/services/process-start-time.service.js');
  const { createVerifiedTmuxActionTarget } = await import('../modules/providers/services/tmux-fresh-verifier.service.js');
  const pid = process.pid;
  const sessionId = 'c2831144-1234-4567-9234-c2831144a123';
  const tmux = { socketPath: join(home, 'test'), sessionId: '$0', windowId: '@0', paneId: '%1' };
  const generation = { pid, startedAtMs: (await processStartMs(pid))! };
  const procStart = String(parseProcStatStartTicks(await readFile('/proc/self/stat', 'utf8')));
  const receipt = { pid, kind: 'interactive', cwd: home, sessionId, procStart, tmux: 'demo:@0.%1',
    status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: 104 };
  await mkdir(join(config, 'sessions'), { recursive: true });
  const save = () => writeFile(join(config, 'sessions', pid + '.json'), JSON.stringify(receipt));
  await save();
  await hooks.setEnabled(true);
  t.after(async () => { hooks.close(); await rm(home, { force: true, recursive: true }); });
  const env = { HOME: home, PATH: process.env.PATH, TMUX: tmux.socketPath + ',5,0', TMUX_PANE: '%1' };
  const wrapper = join(home, '.dodomux', 'claude-events', 'observe.sh');
  const channel = spawn(wrapper, ['--channel'], { env });
  t.after(() => channel.stdin.end());
  const lines = createInterface({ input: channel.stdout })[Symbol.asyncIterator]();
  const write = (method: string, params: object, id?: number) =>
    channel.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  write('initialize', {}, 1);
  const intro = JSON.parse((await lines.next()).value!);
  assert.ok(intro.result.capabilities.experimental['claude/channel/permission']);
  let events = 0;
  hooks.store.subscribe(() => { events++; });
  const waitEvent = async (previous: number) => {
    for (let i = 0; i < 200 && previous === events; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(events > previous, 'local packet reached the service');
  };
  const observe = async () => {
    const before = events;
    const child = spawn(wrapper, [], { env });
    child.stdin.end(JSON.stringify({ session_id: sessionId, hook_event_name: 'PermissionRequest',
      tool_name: 'Bash', tool_input: { command: 'echo demo' } }));
    assert.deepEqual(await once(child, 'close'), [0, null]);
    await waitEvent(before);
  };
  const request = async (request_id: string, command = 'echo demo') => {
    const before = events;
    write('notifications/claude/channel/permission_request', {
      request_id, tool_name: 'Bash', input_preview: JSON.stringify({ command }),
    });
    await waitEvent(before);
  };
  const app = express();
  app.use(express.json());
  let keys = 0;
  app.use(createDodoTakeoverRouter({
    isHostTmuxAvailable: async () => true,
    assertFreshTarget: async () => createVerifiedTmuxActionTarget(tmux, generation, 'claude', 'demo', sessionId, 'observed'),
    discover: async () => ({ ok: true, sessions: [{ kind: 'claude', tmuxName: 'demo', agentPid: pid,
      startedAtMs: generation.startedAtMs, tmux, providerSessionId: sessionId, binding: 'observed' }] }),
    capturePane: async () => { keys++; return ''; },
    readWindowSize: async () => null,
    readGitBranch: async () => '',
    resolveActivity: async () => { throw new Error('no transcript yet'); },
    sendText: async () => { keys++; },
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = 'http://127.0.0.1:' + addr.port + '/sessions/' + dodoSessionId(tmux);
  const detail = async () => (await (await fetch(url + '/detail')).json()).session;
  const answer = async (promptId: string, behavior: string, answers?: unknown) => (await fetch(url + '/prompt', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tmux, generation, promptId, behavior, answers }),
  })).status;
  await observe();
  assert.equal((await detail()).hookPreview, 'echo demo');
  await request('abcde', 'echo masked');
  assert.equal((await detail()).pendingPrompt, null);
  receipt.statusUpdatedAt++;
  await save();
  await request('bcdef');
  await observe();
  const prompt = (await detail()).pendingPrompt;
  assert.equal(prompt.toolDetail, 'echo demo');
  const list = await (await fetch(url.slice(0, url.lastIndexOf('/')))).json();
  assert.equal(list.sessions[0].pendingPrompt, null);
  assert.equal(list.sessions[0].pendingPromptId, prompt.id);
  assert.ok(!JSON.stringify(list).includes('echo demo'));
  assert.match(prompt.id, /^channel\./);
  assert.equal(await answer(prompt.id, 'invalid'), 400);
  assert.equal(await answer(prompt.id, 'allow'), 200);
  assert.equal(await answer(prompt.id, 'allow'), 409);
  assert.deepEqual(JSON.parse((await lines.next()).value!).params, { request_id: 'bcdef', behavior: 'allow' });

  receipt.statusUpdatedAt++;
  await save();
  await observe();
  await request('cdefg');
  const old = (await detail()).pendingPrompt;
  receipt.statusUpdatedAt++;
  await save();
  assert.equal(await answer(old.id, 'allow'), 409, 'local answer or new waiting period invalidates old request');
  await observe();
  await request('defgh');
  const next = (await detail()).pendingPrompt;
  assert.equal(await answer(next.id, 'deny'), 200);
  assert.deepEqual(JSON.parse((await lines.next()).value!).params, { request_id: 'defgh', behavior: 'deny' });
  // Real command hook over its own live socket. No Channels or terminal output needed.
  const cached = spawn(wrapper, ['--respond'], { env });
  let cachedOutput = '';
  cached.stdout.on('data', chunk => { cachedOutput += chunk; });
  cached.stdin.end(JSON.stringify({ session_id: sessionId, hook_event_name: 'PermissionRequest',
    tool_name: 'Bash', tool_input: { command: 'echo demo' } }));
  await once(cached, 'close');
  assert.equal(cachedOutput, '', 'a stale registration cannot enable interactive replies');
  assert.equal((await detail()).pendingPrompt, null);
  await hooks.setEnabled(true, true);
  const ask = async (question = 'Which?', label = 'SQLite') => {
    const before = events;
    const child = spawn(wrapper, ['--respond'], { env });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const finished = once(child, 'close').then(() => output);
    child.stdin.end(JSON.stringify({ session_id: sessionId, hook_event_name: 'PermissionRequest',
      tool_name: 'AskUserQuestion', tool_input: { questions: [{ question, options: [{ label }, { label: 'Other' }] }] } }));
    await waitEvent(before);
    return { child, finished };
  };
  receipt.waitingFor = 'input needed';
  receipt.statusUpdatedAt++;
  await save();
  // Claude may start the hook before the busy receipt becomes waiting.
  receipt.status = 'busy';
  await save();
  const pending = ask();
  await new Promise(resolve => setTimeout(resolve, 160));
  receipt.status = 'waiting';
  receipt.statusUpdatedAt++;
  await save();
  const first = await pending;
  const form = (await detail()).pendingPrompt;
  assert.equal(form.questions[0].question, 'Which?');
  assert.equal(await answer(form.id, 'allow', [[9]]), 400);
  assert.equal(await answer(form.id, 'allow', [[0]]), 200);
  assert.equal(await answer(form.id, 'allow', [[1]]), 409);
  const output = JSON.parse(await first.finished).hookSpecificOutput;
  assert.equal(output.hookEventName, 'PermissionRequest');
  assert.deepEqual(output.decision.updatedInput.answers, { 'Which?': 'SQLite' });
  assert.equal(output.decision.updatedInput.questions[0].options.length, 2);
  receipt.statusUpdatedAt++;
  await save();
  const second = await ask();
  const stale = (await detail()).pendingPrompt;
  receipt.statusUpdatedAt++;
  await save();
  assert.equal(await answer(stale.id, 'allow', [[0]]), 409);
  second.child.kill();
  await second.finished;
  const abandoned = await ask();
  const disconnected = (await detail()).pendingPrompt;
  abandoned.child.kill();
  await abandoned.finished;
  assert.equal(await answer(disconnected.id, 'allow', [[0]]), 409);
  receipt.statusUpdatedAt++;
  await save();
  const oversized = await ask('x'.repeat(1300));
  assert.equal((await detail()).pendingPrompt, null);
  hooks.close();
  assert.equal(await oversized.finished, '');
  assert.equal((await detail()).attention, 'unrecognized-prompt');
  assert.equal(keys, 0);
});
