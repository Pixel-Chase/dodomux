import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { removeLegacyClaudeHooks, shQuote } from '../index.js';

async function fixture(context: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dodo-legacy-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'custom');
  const dir = join(root, '.dodomux', 'claude-events');
  const wrapper = join(dir, 'observe.sh');
  const script = join(dir, 'bridge.mjs');
  await mkdir(config);
  await mkdir(dir, { recursive: true });
  await writeFile(wrapper, 'wrapper');
  await writeFile(script, 'script');
  return { file: join(config, 'settings.json'), wrapper, script, command: shQuote(wrapper), clean: () => removeLegacyClaudeHooks(root, config) };
}

for (const suffix of ['', ' --respond']) {
  test('upgrade retires only DodoMux commands: ' + (suffix || 'read only'), async context => {
    const { file, wrapper, script, command, clean } = await fixture(context);
    const own = { type: 'command', command, timeout: 2 };
    const other = { type: 'command', command: 'my-hook' };
    const statusLine = { type: 'command', command: 'my-status' };
    const original = {
      statusLine,
      hooks: {
        Stop: [{ matcher: '*', hooks: [other, own] }],
        UserPromptSubmit: [{ hooks: [own] }],
        SessionEnd: [{ hooks: [own] }],
        PermissionRequest: [{ hooks: [{ ...own, command: command + suffix }] }],
        PreToolUse: [{ hooks: [other] }],
      },
    };
    await writeFile(file, JSON.stringify(original));
    assert.equal(await clean(), true);
    const result = await readFile(file, 'utf8');
    assert.deepEqual(JSON.parse(result), {
      statusLine, hooks: { Stop: [{ matcher: '*', hooks: [other] }], PreToolUse: [{ hooks: [other] }] },
    });
    for (const path of [wrapper, script]) await assert.rejects(readFile(path), { code: 'ENOENT' });
    assert.equal(await clean(), false);
    assert.equal(await readFile(file, 'utf8'), result);
  });
}

test('failed settings updates leave the old scripts and settings intact', async context => {
  const { file, wrapper, command, clean } = await fixture(context);
  await writeFile(file, '{invalid');
  await assert.rejects(clean(), { code: 'CLAUDE_SETTINGS_UNREADABLE' });
  assert.equal(await readFile(file, 'utf8'), '{invalid');
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } });
  await writeFile(file + '.real', original);
  await rm(file);
  await symlink(file + '.real', file);
  await assert.rejects(clean(), { code: 'CLAUDE_SETTINGS_WRITE_FAILED' });
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(await readFile(wrapper, 'utf8'), 'wrapper');
});
