import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClaudeHooks, createClaudeQuotaIntegration } from '../index.js';

test('opt-in hooks coexist with usage and unrelated hooks, upgrade and remove only owned entries', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dodo-home-'));
  const dir = join(home, '.claude');
  const file = join(dir, 'settings.json');
  await mkdir(dir);
  const hooks = createClaudeHooks(home, dir);
  t.after(async () => { hooks.close(); await rm(home, { recursive: true, force: true }); });
  const quota = createClaudeQuotaIntegration({ homeDir: () => home, claudeConfigDir: () => dir });
  const original = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'existing' }] }] }, model: 'keep' };
  const settings = async () => JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify(original));
  assert.equal(await hooks.enabled(), false);
  await Promise.all([hooks.setEnabled(true), quota.enable()]);
  await hooks.setEnabled(true);
  const installed = await settings();
  assert.equal(installed.hooks.Stop.length, 2);
  assert.ok(installed.statusLine);
  assert.equal(await hooks.enabled(), true);
  hooks.close();
  const offline = spawnSync('/bin/sh', ['-c', installed.hooks.Stop[1].hooks[0].command], { input: '{}', timeout: 2000 });
  assert.equal(offline.status, 0);
  assert.equal(offline.stdout.length, 0);
  await hooks.repair();
  assert.equal((await hooks.registration()).respond, false, 'repair keeps existing read-only consent');
  await hooks.setEnabled(true, true);
  assert.equal((await hooks.registration()).respond, true);
  const upgraded = await settings();
  assert.equal(upgraded.hooks.PermissionRequest.length, 1);
  assert.match(upgraded.hooks.PermissionRequest[0].hooks[0].command, / --respond$/);
  assert.ok(upgraded.hooks.PermissionRequest[0].hooks[0].timeout > 600);
  assert.deepEqual(upgraded.hooks.Stop, installed.hooks.Stop);
  await hooks.repair();
  assert.equal((await hooks.registration()).respond, true);
  await Promise.all([hooks.setEnabled(false), quota.disable()]);
  assert.deepEqual(await settings(), original);
  await writeFile(file, '{unreadable');
  await assert.rejects(hooks.setEnabled(true), { code: 'CLAUDE_SETTINGS_UNREADABLE' });
  assert.equal(await readFile(file, 'utf8'), '{unreadable');
});

test('hook observations are scoped to one process and wait, and discarded on stop', t => {
  const { store } = createClaudeHooks('/not-used');
  t.after(() => store.clear());
  const target = { pid: 42, ticks: '30', socket: 'socket', session: 'dfa45b17-1dd1-47cc-8b06-73e817ec1e44', pane: '%2', stamp: 10 };
  store.receive({ ...target, event: 'PermissionRequest', status: 'waiting', tool: 'Bash', command: 'echo ok' });
  assert.deepEqual(store.read(target), { tool: 'Bash', command: 'echo ok' });
  for (const other of [{ ticks: '31' }, { pid: 43 }, { socket: 'other' }, { session: 'other' },
    { pane: '%3' }, { stamp: 11 }]) assert.equal(store.read({ ...target, ...other }), null);
  store.receive({ ...target, stamp: 20, event: 'Stop' });
  assert.equal(store.read(target), null);
});
