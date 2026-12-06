import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const CACHE_TTL_MS = 12_000;
const MAX_ASCENT_DEPTH = 16;
const MAX_CACHE_ENTRIES = 256;

type CacheEntry = {
  branch: string;
  expiresAtMs: number;
};

const branchCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string>>();

function parseGitHead(raw: string): string {
  const head = raw.trim();
  if (!head) return '';
  const refPrefix = 'ref: ';
  if (head.startsWith(refPrefix)) {
    const ref = head.slice(refPrefix.length).trim();
    const headsPrefix = 'refs/heads/';
    if (ref.startsWith(headsPrefix)) {
      return ref.slice(headsPrefix.length);
    }
    return ref.split('/').pop() ?? ref;
  }
  if (/^[0-9a-f]{7,40}$/i.test(head)) {
    return `@${head.slice(0, 7)}`;
  }
  return '';
}

async function resolveGitDir(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < MAX_ASCENT_DEPTH; depth += 1) {
    const candidate = path.join(current, '.git');
    try {
      const info = await stat(candidate);
      if (info.isDirectory()) return candidate;
      if (info.isFile()) {
        const content = await readFile(candidate, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (match?.[1]) {
          return path.resolve(current, match[1].trim());
        }
      }
    } catch {
      // Not at this directory level; ascend.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

async function readGitBranchUncached(cwd: string): Promise<string> {
  const gitDir = await resolveGitDir(cwd);
  if (!gitDir) return '';
  try {
    const head = await readFile(path.join(gitDir, 'HEAD'), 'utf8');
    return parseGitHead(head);
  } catch {
    return '';
  }
}

function rememberBranch(cwd: string, branch: string, expiresAtMs: number): void {
  if (branchCache.has(cwd)) {
    branchCache.delete(cwd);
  } else if (branchCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = branchCache.keys().next().value;
    if (oldestKey !== undefined) branchCache.delete(oldestKey);
  }
  branchCache.set(cwd, { branch, expiresAtMs });
}

export function clearGitBranchCache(): void {
  branchCache.clear();
  inFlight.clear();
}

/**
 * Lightweight, cached Git branch reader for a tmux pane's working directory.
 * Reads `.git/HEAD` (including git worktrees) without spawning `git`, and
 * returns `''` when the directory is not inside a Git repository.
 */
export async function readGitBranch(cwd: string | undefined, nowMs = Date.now()): Promise<string> {
  if (!cwd || !path.isAbsolute(cwd)) return '';
  const cached = branchCache.get(cwd);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.branch;
  }
  const existing = inFlight.get(cwd);
  if (existing) return existing;

  const pending = readGitBranchUncached(cwd)
    .then((branch) => {
      rememberBranch(cwd, branch, Date.now() + CACHE_TTL_MS);
      return branch;
    })
    .catch(() => '')
    .finally(() => {
      inFlight.delete(cwd);
    });
  inFlight.set(cwd, pending);
  return pending;
}
