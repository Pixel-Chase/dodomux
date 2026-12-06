import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Well-known locations of a DodoMux installation. Computed lazily so HOME overrides apply. */

export const SERVICE_NAME = 'dodomux.service';
export const LAUNCHER_MARKER = '# dodomux-launcher';

type Env = Record<string, string | undefined>;

export function dataDir(): string {
  return path.join(os.homedir(), '.dodomux');
}

export function resolveEnvFilePath(env: Env = process.env): string {
  return env.DODOMUX_ENV_FILE?.trim() || path.join(dataDir(), 'dodomux.env');
}

/** Root of a release installation made by install.sh (releases/, current, runtime/). */
export function resolveInstallRoot(env: Env = process.env): string {
  return env.DODOMUX_INSTALL_ROOT?.trim() || dataDir();
}

export function releaseRuntimeEntry(installRoot: string): string {
  return path.join(installRoot, 'current', 'scripts', 'dodo-runtime.mjs');
}

/** True when this process was launched through the install.sh launcher. */
export function isReleaseInstall(env: Env = process.env): boolean {
  const root = env.DODOMUX_INSTALL_ROOT?.trim();
  return Boolean(root) && fs.existsSync(releaseRuntimeEntry(root as string));
}

export function serviceUnitPath(env: Env = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(configHome, 'systemd', 'user', SERVICE_NAME);
}

export function launcherPath(): string {
  return path.join(os.homedir(), '.local', 'bin', 'dodo');
}
