import fs from 'node:fs/promises';
import path from 'node:path';

// generateDisplayName falls back to reading package.json from disk, so results
// are cached briefly: a package.json rename still lands within a minute,
// without re-reading files on every transcript index pass.
const DISPLAY_NAME_CACHE_TTL_MS = 60_000;
const DISPLAY_NAME_CACHE_MAX_ENTRIES = 20_000;
const displayNameCache = new Map<string, { name: string; expiresAtMs: number }>();

/**
 * Generate better display name from path.
 */
export async function generateDisplayName(projectName: string, actualProjectDir: string | null = null): Promise<string> {
  const cacheKey = `${projectName}\u0000${actualProjectDir ?? ''}`;
  const nowMs = Date.now();
  const cached = displayNameCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.name;
  }

  const name = await resolveDisplayNameUncached(projectName, actualProjectDir);
  if (displayNameCache.size >= DISPLAY_NAME_CACHE_MAX_ENTRIES) {
    displayNameCache.clear();
  }
  displayNameCache.set(cacheKey, { name, expiresAtMs: nowMs + DISPLAY_NAME_CACHE_TTL_MS });
  return name;
}

async function resolveDisplayNameUncached(projectName: string, actualProjectDir: string | null): Promise<string> {
  // Use actual project directory if provided, otherwise decode from project name.
  const projectPath = actualProjectDir || projectName.replace(/-/g, '/');

  // Try to read package.json from the project path.
  try {
    const packageJsonPath = path.join(projectPath, 'package.json');
    const packageData = await fs.readFile(packageJsonPath, 'utf8');
    const packageJson = JSON.parse(packageData) as { name?: string };

    // Return the name from package.json if it exists.
    if (packageJson.name) {
      return packageJson.name;
    }
  } catch {
    // Fall back to path-based naming if package.json doesn't exist or can't be read.
  }

  // If it starts with /, it's an absolute path.
  if (projectPath.startsWith('/')) {
    const parts = projectPath.split('/').filter(Boolean);
    // Return only the last folder name.
    return parts[parts.length - 1] || projectPath;
  }

  return projectPath;
}
