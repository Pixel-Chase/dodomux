/**
 * Helpers for the new-session form. The server takes a tmux session name that
 * is a simple token (`[A-Za-z0-9][A-Za-z0-9_-]{0,63}`, never `company`) and an
 * existing working directory under `$HOME` (`~/…`, home-relative, or absolute).
 */

const MAX_NAME_LENGTH = 64;

function trimTrailingSlashes(value: string): string {
  if (value === '/') return '/';
  return value.replace(/\/+$/, '');
}

/** `claude-my-project-k3f9`: readable in `tmux ls`, unique enough to avoid collisions. */
export function spawnSessionName(cli: string, cwd: string, nonce: string): string {
  const folder = cwd
    .trim()
    .replace(/\/+$/, '')
    .split('/')
    .pop()
    ?.replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const suffix = nonce.replace(/[^A-Za-z0-9]/g, '').slice(0, 6);
  const parts = [cli, folder, suffix].filter(Boolean) as string[];
  const name = parts.join('-');
  if (name.length <= MAX_NAME_LENGTH) return name;
  // Keep the unique suffix when a long folder name has to be cut.
  const head = parts.slice(0, -1).join('-').slice(0, MAX_NAME_LENGTH - suffix.length - 1);
  return `${head}-${suffix}`;
}

/**
 * Computes the home-relative prefix to query `/fs/dir-suggestions` for, or
 * `null` when the input points outside `$HOME`.
 */
export function dirSuggestionPrefix(input: string, homeDir?: string | null): string | null {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed === '~') return '';
  if (trimmed.startsWith('~/')) return trimmed.slice(2);
  if (trimmed.startsWith('/')) {
    if (!homeDir) return null;
    const normalizedHome = trimTrailingSlashes(homeDir);
    if (!normalizedHome || normalizedHome === '/') return null;
    if (trimmed === normalizedHome || trimmed === `${normalizedHome}/`) return '';
    if (trimmed.startsWith(`${normalizedHome}/`)) {
      return trimmed.slice(normalizedHome.length + 1);
    }
    return null;
  }
  return trimmed;
}

/**
 * Formats either a home-relative suggestion (`playground/dodomux`) or an
 * absolute recent project path (`/home/user/playground/dodomux`) as `~/…`
 * without ever producing `~//…`.
 */
export function displayHomePath(pathOrRelative: string, homeDir?: string | null): string {
  const cleaned = trimTrailingSlashes(pathOrRelative.trim());
  if (!cleaned || cleaned === '~') return '~';
  if (cleaned.startsWith('~/')) return cleaned;
  if (cleaned.startsWith('/')) {
    if (homeDir) {
      const normalizedHome = trimTrailingSlashes(homeDir);
      if (cleaned === normalizedHome) return '~';
      if (normalizedHome && normalizedHome !== '/' && cleaned.startsWith(`${normalizedHome}/`)) {
        return `~/${cleaned.slice(normalizedHome.length + 1)}`;
      }
    }
    return cleaned;
  }
  return `~/${cleaned}`;
}

/**
 * Returns the parent directory (`~/` or `~/parent/`) when browsing deeper than
 * `$HOME`, or `null` at the top level.
 */
export function parentBrowsePath(input: string, homeDir?: string | null): string | null {
  const prefix = dirSuggestionPrefix(input, homeDir);
  if (!prefix) return null;
  const withoutTrailing = prefix.replace(/\/+$/, '');
  if (!withoutTrailing) return null;
  const slash = withoutTrailing.lastIndexOf('/');
  if (slash < 0) return '~/';
  return `~/${withoutTrailing.slice(0, slash + 1)}`;
}

/** Current directory label shown above the folder browser chips. */
export function currentBrowseDirLabel(input: string, homeDir?: string | null): string {
  const prefix = dirSuggestionPrefix(input, homeDir);
  if (!prefix) return '~';
  const slash = prefix.lastIndexOf('/');
  if (slash < 0) return '~';
  const dirPart = prefix.slice(0, slash);
  return dirPart ? `~/${dirPart}` : '~';
}

export type SpawnErrorTranslationKey =
  | 'new.err.invalidCwd'
  | 'new.err.invalidPrompt'
  | 'new.err.fullAccessDisabled'
  | 'new.err.spawnFailed';

export function mapSpawnErrorKey(code: string | undefined): SpawnErrorTranslationKey | null {
  switch (code) {
    case 'EMPTY_CWD':
    case 'INVALID_CWD':
      return 'new.err.invalidCwd';
    case 'INVALID_PROMPT':
      return 'new.err.invalidPrompt';
    case 'FULL_ACCESS_DISABLED':
    case 'UNSUPPORTED_FULL_ACCESS':
      return 'new.err.fullAccessDisabled';
    case 'EXTERNAL_CLI_SPAWN_FAILED':
      return 'new.err.spawnFailed';
    default:
      return null;
  }
}
