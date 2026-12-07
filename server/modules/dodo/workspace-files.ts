import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import { AppError } from '@/shared/utils.js';

import type { WorkspaceEntry, WorkspaceFilePage } from '../../../shared/workspace-files.js';

const pageSize = 80;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function validName(name: string) {
  return name !== '' && name !== '.' && name !== '..' && !/\p{Cc}/u.test(name);
}

export async function listWorkspaceFiles(root: string | null, expectedRoot: unknown, directory: unknown, page: unknown = 0): Promise<WorkspaceFilePage> {
  if (!root || !isAbsolute(root) || root !== expectedRoot) {
    throw new AppError('Workspace changed or unavailable.', { statusCode: 409, code: 'WORKSPACE_UNAVAILABLE' });
  }
  if (typeof directory !== 'string' || directory.length > 4096 || typeof page !== 'number' ||
      !Number.isSafeInteger(page) || page < 0) {
    throw new AppError('Invalid directory request.', { statusCode: 400, code: 'INVALID_DIRECTORY' });
  }
  const parts = directory ? directory.split('/') : [];
  if (!parts.every(validName)) {
    throw new AppError('Invalid directory.', { statusCode: 400, code: 'INVALID_DIRECTORY' });
  }
  try {
    // Pin each parent while opening its child on Linux. A renamed entry or a
    // symlink substitution cannot redirect a later lookup outside this tree.
    let handle = await open(root, directoryFlags);
    try {
      for (const part of parts) {
        const child = await open(`/proc/self/fd/${handle.fd}/${part}`, directoryFlags);
        await handle.close();
        handle = child;
      }
      const path = `/proc/self/fd/${handle.fd}`;
      const items = (await readdir(path, { withFileTypes: true }))
        .filter(item => validName(item.name) && (item.isDirectory() || item.isFile()))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const start = page * pageSize;
      const entries = await Promise.all(items.slice(start, start + pageSize).map(async (item): Promise<WorkspaceEntry | null> => {
        if (item.isDirectory()) return { name: item.name, kind: 'directory' };
        const stat = await lstat(`${path}/${item.name}`).catch(() => null);
        return stat?.isFile() ? { name: item.name, kind: 'file', size: stat.size } : null;
      }));
      return { entries: entries.filter(entry => entry !== null), hasMore: start + pageSize < items.length };
    } finally {
      await handle.close();
    }
  } catch {
    // Filesystem errors include private absolute paths.
    throw new AppError('Directory unavailable.', { statusCode: 404, code: 'DIRECTORY_UNAVAILABLE' });
  }
}
