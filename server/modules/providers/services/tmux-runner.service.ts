import { spawn } from 'node:child_process';

import { recordHostCommand } from './host-command-metrics.service.js';

/** Runs one tmux command and collects its output (stdout and stderr, at most 64 KiB). */

const TMUX_TIMEOUT_MS = 5_000;

export interface TmuxRunResult {
  code: number;
  output: string;
}

export type TmuxRunner = (args: string[], stdin?: string) => Promise<TmuxRunResult>;

function tmuxSubcommand(args: readonly string[]): string {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '-S') { index += 1; continue; }
    if (!args[index].startsWith('-')) return args[index];
  }
  return 'unknown';
}

export function runTmux(args: string[], stdin?: string): Promise<TmuxRunResult> {
  recordHostCommand('tmux', [tmuxSubcommand(args)]);
  return new Promise((resolve, reject) => {
    const child = spawn('tmux', args, { stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('tmux timed out'));
    }, TMUX_TIMEOUT_MS);
    const collect = (chunk: Buffer) => {
      if (output.length < 64 * 1024) {
        output += chunk.toString('utf8');
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output: output.trim() });
    });
    if (stdin !== undefined && child.stdin) {
      // A child that exits before draining stdin (tmux gone, or a rejected
      // command) surfaces EPIPE on this stream. Without a handler that is an
      // uncaughtException that can crash the whole server; the exit code from
      // 'close' already reports the failure, so swallow the stream error.
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
    }
  });
}
