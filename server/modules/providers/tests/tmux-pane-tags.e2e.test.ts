import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { ALL_PANE_TAG_OPTIONS, PANE_TAGS, paneTagFormat } from '../services/tmux-pane-tags.js';

const run = promisify(execFile);

test('pane tags are written under the DodoMux name and read back from either name', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dodomux-pane-tags-'));
  const socket = path.join(root, 'tmux.sock');
  const tmux = (...args: string[]) => run('tmux', ['-S', socket, '-f', '/dev/null', ...args], { env: { ...process.env, TMUX: '' } });
  t.after(async () => {
    await tmux('kill-server').catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  for (const name of ['current', 'legacy', 'both', 'untagged']) await tmux('new-session', '-d', '-s', name, 'sleep 60');
  await tmux('set-option', '-t', 'current', PANE_TAGS.cli_kind, 'claude');
  await tmux('set-option', '-t', 'legacy', '@chatmux_cli_kind', 'codex');
  await tmux('set-option', '-t', 'both', PANE_TAGS.cli_kind, 'claude');
  await tmux('set-option', '-t', 'both', '@chatmux_cli_kind', 'codex');

  const read = async () => Object.fromEntries(
    (await tmux('list-panes', '-a', '-F', `#{session_name}\t${paneTagFormat('cli_kind')}\t#{pane_id}`)).stdout
      .trim().split('\n').map((line) => line.split('\t').slice(0, 2)),
  );
  assert.deepEqual(await read(), { current: 'claude', legacy: 'codex', both: 'claude', untagged: '' });

  // Clearing a pane's tags removes both names, so no legacy value resurfaces.
  for (const session of ['legacy', 'both']) {
    for (const option of ALL_PANE_TAG_OPTIONS) await tmux('set-option', '-t', session, option, '');
  }
  assert.deepEqual(await read(), { current: 'claude', legacy: '', both: '', untagged: '' });
});
