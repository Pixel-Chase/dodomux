import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';

import { claudeQuestions, claudeQuotaIntegration, removeLegacyClaudeHooks } from '../modules/status/index.js';

import { dataDir, LAUNCHER_MARKER, launcherPath, resolveEnvFilePath, resolveInstallRoot } from './paths.js';
import { uninstallService } from './service.js';

type Colors = Record<'info' | 'ok' | 'warn' | 'err' | 'bright' | 'dim', (text: string) => string>;

/**
 * Removes what install.sh and `dodo service install` created. User data
 * (paired devices, settings, keys) is kept unless --purge is given.
 * tmux sessions are never touched.
 */

function isPlainDirectory(target: string): boolean {
  try {
    return fs.lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

function removePath(target: string, removed: string[]): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  fs.rmSync(target, { recursive: stat.isDirectory(), force: true });
  removed.push(target);
}

function isManagedLauncher(filePath: string): boolean {
  try {
    return fs.readFileSync(filePath, 'utf8').includes(LAUNCHER_MARKER);
  } catch {
    return false;
  }
}

export async function runUninstall(options: { purge?: boolean; yes?: boolean }, context: { colors: Colors }): Promise<number> {
  const { colors: c } = context;
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (options.purge && !options.yes) {
    if (!interactive) {
      console.error(`\n${c.err('✖')} --purge deletes paired devices, settings and keys; add --yes to confirm non-interactively.\n`);
      return 1;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(`  Delete ${dataDir()} including paired devices, settings and keys? Type "purge" to confirm: `)).trim();
    rl.close();
    if (answer !== 'purge') {
      console.log('  Aborted; nothing removed.\n');
      return 1;
    }
  }

  const removed: string[] = [];
  if (uninstallService()) {
    removed.push('dodomux.service');
  }

  try {
    if (await removeLegacyClaudeHooks()) {
      removed.push('Claude event hooks');
    }
  } catch {
    console.error(`  ${c.warn('!')} Could not remove the Claude event hooks. Check Claude Code settings.`);
  }

  // Before the runtime goes: Claude Code's status line must not point at DodoMux's scripts any more.
  try {
    const capture = claudeQuotaIntegration.paths();
    const wasOn = fs.existsSync(capture.dir);
    await claudeQuotaIntegration.disable();
    if (wasOn) removed.push('Claude usage capture (previous status line restored)');
  } catch (error) {
    console.error(`  ${c.warn('!')} Claude Code settings were left unchanged: ${(error as Error).message}`);
  }

  try {
    const wasOn = fs.existsSync(claudeQuestions.dir);
    await claudeQuestions.disable();
    if (wasOn) removed.push('Claude question hook');
  } catch (error) {
    console.error(`  ${c.warn('!')} Claude Code settings were left unchanged: ${(error as Error).message}`);
  }

  const launcher = launcherPath();
  if (isManagedLauncher(launcher)) {
    removePath(launcher, removed);
  }

  const installRoot = resolveInstallRoot();
  if (isPlainDirectory(installRoot)) {
    for (const entry of ['current', 'releases', 'runtime']) {
      removePath(path.join(installRoot, entry), removed);
    }
  }

  const root = dataDir();
  if (options.purge && isPlainDirectory(root)) {
    removePath(root, removed);
  }

  console.log('');
  if (removed.length === 0) {
    console.log(`  ${c.dim('Nothing to remove.')}`);
  }
  for (const entry of removed) {
    console.log(`  ${c.ok('✔')} removed ${entry}`);
  }
  if (!options.purge) {
    console.log(`  ${c.dim(`Kept ${root} (paired devices, settings, keys). Use --purge to delete it.`)}`);
  }
  const envFile = resolveEnvFilePath();
  if (options.purge && !envFile.startsWith(`${root}${path.sep}`) && fs.existsSync(envFile)) {
    console.log(`  ${c.dim(`Kept ${envFile}: it lives outside ${root}.`)}`);
  }
  console.log(`  ${c.dim('tmux sessions were not touched.')}\n`);
  return 0;
}
