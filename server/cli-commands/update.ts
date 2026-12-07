import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isReleaseInstall, resolveInstallRoot } from './paths.js';
import { installService, serviceIsInstalled } from './service.js';

type Colors = Record<'info' | 'ok' | 'warn' | 'err' | 'bright' | 'dim', (text: string) => string>;
type Env = Record<string, string | undefined>;

export const DEFAULT_REPOSITORY = 'https://github.com/Pixel-Chase/dodomux';
const STABLE_SEMVER = /^(?:v)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const MAX_REDIRECTS = 10;

export interface UpdateOptions {
  check?: boolean;
  force?: boolean;
  targetVersion?: string | null;
}

export interface UpdateContext {
  currentVersion: string;
  colors: Colors;
  env?: Env;
  platform?: NodeJS.Platform;
  arch?: string;
  restartService?: (installRoot: string) => { ok: boolean; detail?: string };
}

export function parseSemver(value: string): [number, number, number] | null {
  const match = STABLE_SEMVER.exec(value.trim());
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? (parts as [number, number, number]) : null;
}

export function normalizeVersion(value: string): string | null {
  const parts = parseSemver(value);
  return parts ? parts.join('.') : null;
}

export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) {
    throw new Error(`Invalid SemVer comparison: ${left} vs ${right}`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

export function isAllowedBaseUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'file:') return rawUrl.startsWith('file:///');
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  }
  return false;
}

function assertAllowedUrl(rawUrl: string, label: string): URL {
  if (!isAllowedBaseUrl(rawUrl)) {
    throw new Error(`${label} must be an https:// URL (loopback http:// and file:/// are accepted for local mirrors).`);
  }
  return new URL(rawUrl);
}

/**
 * Fetches a URL while enforcing that HTTPS sources never downgrade to HTTP on redirect
 * and loopback HTTP mirrors cannot redirect to arbitrary plaintext hosts.
 */
async function fetchSafely(initialUrl: string, timeoutMs: number): Promise<{ finalUrl: string; response: Response }> {
  let current = assertAllowedUrl(initialUrl, 'Download URL');
  const startedWithHttps = current.protocol === 'https:';

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'dodomux-updater' },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response from ${current.origin} is missing a Location header.`);
      }
      const next = new URL(location, current);
      if (startedWithHttps && next.protocol !== 'https:') {
        throw new Error(`Refusing insecure redirect from HTTPS to ${next.protocol}`);
      }
      if (!startedWithHttps && next.protocol !== 'https:' && !isAllowedBaseUrl(next.toString())) {
        throw new Error(`Refusing redirect to disallowed URL: ${next.origin}`);
      }
      current = next;
      continue;
    }

    if (!response.ok) {
      throw new Error(`Request to ${current.toString()} failed with HTTP ${response.status}`);
    }
    return { finalUrl: current.toString(), response };
  }

  throw new Error(`Too many redirects while fetching ${initialUrl}`);
}

async function readResourceBytes(rawUrl: string, timeoutMs: number): Promise<Buffer> {
  const parsed = assertAllowedUrl(rawUrl, 'Release URL');
  if (parsed.protocol === 'file:') {
    return fs.readFileSync(fileURLToPath(parsed));
  }
  const { response } = await fetchSafely(parsed.toString(), timeoutMs);
  return Buffer.from(await response.arrayBuffer());
}

export async function resolveLatestReleaseVersion(repository: string): Promise<string> {
  const repoUrl = assertAllowedUrl(repository.replace(/\/+$/u, ''), 'DODOMUX_REPOSITORY');
  if (repoUrl.protocol === 'file:') {
    throw new Error('Cannot resolve the latest release from a file:// repository; specify a version explicitly.');
  }
  const latestEndpoint = `${repoUrl.toString().replace(/\/+$/u, '')}/releases/latest`;
  const { finalUrl } = await fetchSafely(latestEndpoint, 30_000);
  const trimmed = finalUrl.replace(/\/+$/u, '');
  const tag = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  const version = normalizeVersion(tag);
  if (!version) {
    throw new Error(`Could not resolve a valid DodoMux release version from ${finalUrl}`);
  }
  return version;
}

export function verifyChecksumText(checksumText: string, payloadPath: string): void {
  const filename = path.basename(payloadPath);
  let expected = '';
  for (const rawLine of checksumText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line);
    if (match && match[2].trim() === filename) {
      expected = match[1].toLowerCase();
      break;
    }
  }
  if (!expected) {
    throw new Error(`Invalid checksum file for ${filename}`);
  }
  const actual = crypto.createHash('sha256').update(fs.readFileSync(payloadPath)).digest('hex');
  if (actual !== expected) {
    throw new Error(`Checksum verification failed for ${filename}`);
  }
}

function activateReleaseLink(installRoot: string, version: string): void {
  const tmpLink = path.join(installRoot, `.current.${process.pid}.${Date.now()}`);
  const currentLink = path.join(installRoot, 'current');
  fs.rmSync(tmpLink, { force: true });
  fs.symlinkSync(path.join('releases', version), tmpLink);
  try {
    fs.renameSync(tmpLink, currentLink);
  } catch (error) {
    fs.rmSync(tmpLink, { force: true });
    throw error;
  }
}

function defaultRestartService(installRoot: string): { ok: boolean; detail?: string } {
  if (!serviceIsInstalled()) {
    return { ok: true, detail: 'not-installed' };
  }
  try {
    installService(installRoot, { start: true });
    return { ok: true, detail: 'restarted' };
  } catch (error) {
    return { ok: false, detail: (error as Error).message };
  }
}

export async function runUpdate(options: UpdateOptions, context: UpdateContext): Promise<number> {
  const { colors: c, currentVersion } = context;
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const arch = context.arch ?? process.arch;

  if (platform !== 'linux' || arch !== 'x64') {
    console.error(`\n${c.err('✖')} dodo update is only supported on Linux x86_64.\n`);
    return 1;
  }

  if (!isReleaseInstall(env)) {
    console.error(`\n${c.err('✖')} dodo update only applies to installations managed by install.sh.`);
    console.error(`  ${c.dim('For a source checkout, update with: git pull && npm ci && npm run build')}\n`);
    return 1;
  }

  const installRoot = resolveInstallRoot(env);
  const repository = (env.DODOMUX_REPOSITORY?.trim() || DEFAULT_REPOSITORY).replace(/\/+$/u, '');
  const explicitTarget = Boolean(options.targetVersion);

  let targetVersion: string;
  if (options.targetVersion) {
    const normalized = normalizeVersion(options.targetVersion);
    if (!normalized) {
      console.error(`\n${c.err('✖')} Invalid version "${options.targetVersion}". Expected a SemVer release like 2.0.1.\n`);
      return 1;
    }
    targetVersion = normalized;
  } else {
    console.log(`\n  ${c.dim('Checking latest DodoMux release...')}`);
    try {
      targetVersion = await resolveLatestReleaseVersion(repository);
    } catch (error) {
      console.error(`\n${c.err('✖')} ${(error as Error).message}\n`);
      return 1;
    }
  }

  const currentNormalized = normalizeVersion(currentVersion);
  const cmp = currentNormalized ? compareSemver(targetVersion, currentNormalized) : 1;

  if (options.check) {
    console.log(`  ${c.info('Current:')}  ${currentVersion}`);
    console.log(`  ${c.info('Latest:')}   ${targetVersion}`);
    if (cmp > 0) {
      console.log(`\n  ${c.ok('↑')} Update available. Run ${c.bright('dodo update')} to install v${targetVersion}.\n`);
    } else if (cmp === 0) {
      console.log(`\n  ${c.ok('✔')} Already up to date.\n`);
    } else {
      console.log(`\n  ${c.dim(`Current version (${currentVersion}) is newer than latest release (${targetVersion}).`)}\n`);
    }
    return 0;
  }

  if (!options.force) {
    if (!explicitTarget && cmp <= 0) {
      console.log(`  ${c.ok('✔')} DodoMux ${currentVersion} is already up to date.\n`);
      return 0;
    }
    if (explicitTarget && cmp === 0) {
      console.log(`  ${c.ok('✔')} DodoMux is already on ${targetVersion}. Pass ${c.bright('--force')} to reinstall.\n`);
      return 0;
    }
  }

  const releaseDir = path.join(installRoot, 'releases', targetVersion);
  const releaseEntry = path.join(releaseDir, 'scripts', 'dodo-runtime.mjs');

  if (!options.force && fs.existsSync(releaseEntry)) {
    console.log(`  ${c.dim(`Reusing verified DodoMux ${targetVersion} payload`)}`);
  } else {
    if (fs.existsSync(releaseDir)) {
      if (options.force) {
        fs.rmSync(releaseDir, { recursive: true, force: true });
      } else {
        console.error(`\n${c.err('✖')} ${releaseDir} exists but is not a complete release.\n`);
        return 1;
      }
    }

    const artifact = `dodomux-server-${targetVersion}-linux-x64-node24.tar.gz`;
    const baseRoot = (env.DODOMUX_RELEASE_BASE_URL?.trim() || `${repository}/releases/download`).replace(/\/+$/u, '');
    const releaseBase = `${baseRoot}/v${targetVersion}`;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-update-'));
    const stageDir = path.join(installRoot, 'releases', `.install-${targetVersion}-${process.pid}`);

    try {
      assertAllowedUrl(releaseBase, 'DODOMUX_RELEASE_BASE_URL');
      const archivePath = path.join(tempDir, artifact);

      console.log(`  ${c.info('Downloading:')} DodoMux v${targetVersion}`);
      const [archiveBytes, checksumBytes] = await Promise.all([
        readResourceBytes(`${releaseBase}/${artifact}`, 900_000),
        readResourceBytes(`${releaseBase}/${artifact}.sha256`, 60_000),
      ]);
      fs.writeFileSync(archivePath, archiveBytes);
      verifyChecksumText(checksumBytes.toString('utf8'), archivePath);

      fs.mkdirSync(path.join(installRoot, 'releases'), { recursive: true });
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.mkdirSync(stageDir, { recursive: true });

      const extract = spawnSync('tar', ['-xzf', archivePath, '-C', stageDir, '--no-same-owner', '--no-same-permissions'], {
        encoding: 'utf8',
      });
      if (extract.error) {
        throw new Error(`Failed to run tar: ${extract.error.message}`);
      }
      if (extract.status !== 0) {
        throw new Error(`Failed to extract release archive: ${(extract.stderr || '').trim() || `exit ${extract.status}`}`);
      }
      if (!fs.existsSync(path.join(stageDir, 'scripts', 'dodo-runtime.mjs'))) {
        throw new Error('Release archive is missing the runtime entry point.');
      }

      fs.renameSync(stageDir, releaseDir);
    } catch (error) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      console.error(`\n${c.err('✖')} Update failed: ${(error as Error).message}\n`);
      return 1;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  try {
    activateReleaseLink(installRoot, targetVersion);
  } catch (error) {
    console.error(`\n${c.err('✖')} Could not switch ${path.join(installRoot, 'current')} to ${targetVersion}: ${(error as Error).message}\n`);
    return 1;
  }

  const verb = cmp < 0 ? 'Rolled back' : 'Updated';
  console.log(`  ${c.ok('✔')} ${verb} DodoMux: ${currentVersion} → ${c.bright(targetVersion)}`);

  const restartFn = context.restartService ?? defaultRestartService;
  const restartResult = restartFn(installRoot);
  if (restartResult.detail === 'restarted') {
    console.log(`  ${c.ok('✔')} Restarted dodomux.service`);
  } else if (!restartResult.ok) {
    console.log(`  ${c.warn('!')} Could not restart dodomux.service (${restartResult.detail ?? 'unknown error'}). Run ${c.bright('dodo service restart')}.`);
  } else {
    console.log(`  ${c.dim('If DodoMux is running in the foreground, restart it to load the new version.')}`);
  }
  console.log(`  ${c.dim('tmux sessions were not touched.')}\n`);
  return 0;
}
