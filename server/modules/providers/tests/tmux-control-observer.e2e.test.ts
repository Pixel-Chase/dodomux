import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';

import {
  PARENT_DEATH_TMUX_CONTROL_LAUNCH,
  probeTmuxControlLaunch,
  tmuxControlCommand,
} from '../services/tmux-output-activity-monitor.service.js';

const execFileAsync = promisify(execFile);

// Stands in for the DodoMux process: starts the observer command and reads it.
const PARENT = `
const { spawn } = require('node:child_process');
const [command, ...args] = JSON.parse(process.argv[1]);
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
child.stdout.on('data', () => {});
process.stdout.write(child.pid + '\\n');
setInterval(() => {}, 1000);
`;

async function until(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(25);
  }
  return predicate();
}

function firstLine(parent: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    parent.stdout!.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      if (text.includes('\n')) resolve(text.split('\n')[0]);
    });
    parent.once('exit', () => reject(new Error('observer parent exited early')));
  });
}

test('an observer exits with a DodoMux process that dies while tmux still holds output for it', { timeout: 20_000 }, async (t) => {
  const launch = await probeTmuxControlLaunch();
  if (launch !== PARENT_DEATH_TMUX_CONTROL_LAUNCH) {
    t.skip('setpriv --pdeathsig is unavailable');
    return;
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dodomux-observer-'));
  const socket = join(root, 'tmux.sock');
  const { DODOMUX_TMUX_SOCKETS: _dodomux, CHATMUX_TMUX_SOCKETS: _chatmux, ...inherited } = process.env;
  const env = { ...inherited, TMUX: '' };
  const tmux = (args: string[]) => execFileAsync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { env, timeout: 4000 });
  const clientPids = async () => (await tmux(['list-clients', '-F', '#{client_pid}']).then(
    ({ stdout }) => stdout,
    () => '',
  )).split('\n').filter(Boolean).map(Number);
  let parent: ChildProcess | null = null;
  let observerPid = 0;
  try {
    await tmux(['new-session', '-d', '-s', 'busy', '-x', '200', '-y', '50', 'while :; do seq 1 2000; done']);
    const sessionId = (await tmux(['display-message', '-p', '-t', '=busy', '#{session_id}'])).stdout.trim();
    const { command, args } = tmuxControlCommand({ socketPath: socket, sessionId }, launch);
    parent = spawn(process.execPath, ['-e', PARENT, JSON.stringify([command, ...args])], {
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    observerPid = Number(await firstLine(parent));
    assert.ok(await until(async () => (await clientPids()).includes(observerPid), 4000), 'the observer attaches');

    // Stop reading so tmux holds pane output for the observer, then die
    // without detaching it, as a crash or SIGKILL does.
    parent.kill('SIGSTOP');
    await delay(1500);
    parent.kill('SIGKILL');
    assert.ok(await until(async () => !(await clientPids()).includes(observerPid), 4000), 'the observer is gone');

    // Nothing is left holding the server open once its last session closes.
    await tmux(['kill-session', '-t', '=busy']);
    const stopped = await until(async () => {
      const stderr = await tmux(['list-sessions']).then(() => '', (error: { stderr?: string }) => error.stderr ?? '');
      return stderr.startsWith('no server running on ');
    }, 4000);
    assert.ok(stopped, 'the tmux server exits');
  } finally {
    parent?.kill('SIGKILL');
    if (observerPid) {
      try { process.kill(observerPid, 'SIGKILL'); } catch { /* already gone */ }
    }
    await tmux(['kill-server']).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
