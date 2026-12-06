import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isReleaseInstall,
  releaseRuntimeEntry,
  resolveEnvFilePath,
  resolveInstallRoot,
  SERVICE_NAME,
  serviceUnitPath,
} from './paths.js';

/**
 * Per-user systemd service management for `dodo start`.
 *
 * Stopping or restarting this unit never touches tmux work: tmux sessions that
 * DodoMux launches are placed in their own transient scope
 * (see tmux-spawn-scope.service.ts), outside this unit's cgroup.
 */

export type ServiceCommand = {
  executable: string;
  args: string[];
  environment: Record<string, string>;
};

function run(command: string, args: string[], inherit = false): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

export function systemdUserAvailable(): boolean {
  if (process.platform !== 'linux') return false;
  const result = run('systemctl', ['--user', 'show-environment']);
  return !result.error && result.status === 0;
}

/** `true`/`false` when loginctl can tell, `null` when unknown. */
export function lingerEnabled(): boolean | null {
  const user = os.userInfo().username;
  const result = run('loginctl', ['show-user', user, '--property=Linger', '--value']);
  if (result.error || result.status !== 0) return null;
  const value = result.stdout.trim();
  return value === 'yes' ? true : value === 'no' ? false : null;
}

export function serviceIsActive(): boolean {
  const result = run('systemctl', ['--user', 'is-active', '--quiet', SERVICE_NAME]);
  return !result.error && result.status === 0;
}

export function serviceIsInstalled(): boolean {
  return fs.existsSync(serviceUnitPath());
}

/**
 * The command systemd should run. A release install launches through the
 * `current` link so an upgrade only needs a restart; a source checkout runs its
 * compiled CLI directly.
 */
export function resolveServiceCommand(appRoot: string, env = process.env): ServiceCommand {
  const environment: Record<string, string> = {
    DODOMUX_ENV_FILE: resolveEnvFilePath(env),
  };
  const pathValue = buildServicePath(env.PATH ?? '');
  if (pathValue) environment.PATH = pathValue;

  if (isReleaseInstall(env)) {
    const installRoot = resolveInstallRoot(env);
    environment.DODOMUX_INSTALL_ROOT = installRoot;
    return {
      executable: process.execPath,
      args: [releaseRuntimeEntry(installRoot), 'start'],
      environment,
    };
  }

  const compiledCli = path.join(appRoot, 'dist-server', 'server', 'cli.js');
  if (!fs.existsSync(compiledCli)) {
    throw new Error(`Compiled CLI not found at ${compiledCli}. Run \`npm run build\` first, or install a release with install.sh.`);
  }
  return {
    executable: process.execPath,
    args: [compiledCli, 'start'],
    environment,
  };
}

/** The caller's PATH minus project-local and missing directories, so agent CLIs resolve under systemd. */
export function buildServicePath(pathValue: string): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const entry of pathValue.split(path.delimiter)) {
    const trimmed = entry.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || seen.has(trimmed)) continue;
    if (trimmed.split(path.sep).includes('node_modules')) continue;
    if (!fs.existsSync(trimmed)) continue;
    seen.add(trimmed);
    entries.push(trimmed);
  }
  return entries.join(path.delimiter);
}

/**
 * Quotes one word for a systemd unit. `%` specifiers are always escaped; `$`
 * is escaped only on command lines, where systemd expands variables.
 */
export function quoteSystemdWord(value: string, commandLine = false): string {
  let escaped = value.replaceAll('%', '%%');
  if (commandLine) escaped = escaped.replaceAll('$', '$$$$');
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(escaped)) return escaped;
  return `"${escaped.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function renderServiceUnit(command: ServiceCommand): string {
  const environmentLines = Object.entries(command.environment)
    .map(([key, value]) => `Environment=${quoteSystemdWord(`${key}=${value}`)}`)
    .join('\n');
  const execStart = [command.executable, ...command.args].map((word) => quoteSystemdWord(word, true)).join(' ');
  return `# Managed by \`dodo service install\`; re-run it after moving DodoMux.
[Unit]
Description=DodoMux mobile console for tmux AI agent sessions
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${environmentLines}
ExecStart=${execStart}
Restart=on-failure
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=30
SyslogIdentifier=dodomux

[Install]
WantedBy=default.target
`;
}

function systemctl(args: string[]): void {
  const result = run('systemctl', ['--user', ...args]);
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.error?.message || '').trim();
    throw new Error(`systemctl --user ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
}

export function installService(appRoot: string, options: { start?: boolean } = {}): { unitPath: string; restarted: boolean } {
  if (!systemdUserAvailable()) {
    throw new Error('systemd user services are not available on this machine (on WSL2, enable systemd in /etc/wsl.conf).');
  }
  const unitPath = serviceUnitPath();
  const unit = renderServiceUnit(resolveServiceCommand(appRoot));
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  const tempPath = `${unitPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, unit, { mode: 0o644 });
  fs.renameSync(tempPath, unitPath);

  systemctl(['daemon-reload']);
  systemctl(['enable', SERVICE_NAME]);
  let restarted = false;
  if (options.start !== false) {
    restarted = serviceIsActive();
    systemctl([restarted ? 'restart' : 'start', SERVICE_NAME]);
  }
  return { unitPath, restarted };
}

export function uninstallService(): boolean {
  const unitPath = serviceUnitPath();
  if (!fs.existsSync(unitPath)) return false;
  if (systemdUserAvailable()) {
    run('systemctl', ['--user', 'disable', '--now', SERVICE_NAME]);
  }
  fs.rmSync(unitPath, { force: true });
  if (systemdUserAvailable()) {
    run('systemctl', ['--user', 'daemon-reload']);
  }
  return true;
}

export function runServiceAction(action: 'start' | 'stop' | 'restart' | 'status' | 'logs', follow = false): number {
  if (action === 'logs') {
    const result = run('journalctl', ['--user', '-u', SERVICE_NAME, '-n', '200', '--no-pager', ...(follow ? ['-f'] : [])], true);
    return result.status ?? 1;
  }
  const args = action === 'status' ? ['status', '--no-pager', SERVICE_NAME] : [action, SERVICE_NAME];
  const result = run('systemctl', ['--user', ...args], true);
  return result.status ?? 1;
}
