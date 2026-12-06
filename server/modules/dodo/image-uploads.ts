import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  TOOL_IMAGE_MAX_BYTES,
  decodeToolImage,
  sniffMediaType,
  toolImageFromDataUrl,
} from '@/shared/tool-result-images.js';
import { AppError } from '@/shared/utils.js';

export const MAX_SEND_IMAGES = 4;
export const MAX_SEND_IMAGE_BYTES = 10 * 1024 * 1024;
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const PRUNE_MIN_INTERVAL_MS = 10 * 60 * 1000;

const EXTENSION_BY_MEDIA_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const MEDIA_TYPE_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export type ValidatedUploadImage = {
  mediaType: string;
  bytes: Buffer;
  extension: string;
};

export function defaultDodoUploadRoot(): string {
  return path.join(os.tmpdir(), 'dodomux-uploads');
}

/**
 * Validates user-supplied base64 raster images purely in memory before any
 * action target check or disk write happens. SVG and mismatched magic headers
 * are rejected.
 */
export function validateIncomingImages(raw: unknown): ValidatedUploadImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new AppError('images must be an array.', {
      code: 'INVALID_IMAGE_PAYLOAD',
      statusCode: 400,
    });
  }
  if (raw.length > MAX_SEND_IMAGES) {
    throw new AppError(`At most ${MAX_SEND_IMAGES} images may be sent at once.`, {
      code: 'TOO_MANY_IMAGES',
      statusCode: 400,
    });
  }

  return raw.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new AppError('Invalid image attachment.', {
        code: 'INVALID_IMAGE_PAYLOAD',
        statusCode: 400,
      });
    }
    const { mediaType, data } = item as { mediaType?: unknown; data?: unknown };
    if (typeof mediaType !== 'string' || typeof data !== 'string') {
      throw new AppError('Each image requires mediaType and base64 data.', {
        code: 'INVALID_IMAGE_PAYLOAD',
        statusCode: 400,
      });
    }
    const decoded = decodeToolImage({ mediaType, data });
    if (!decoded || decoded.bytes.length === 0 || decoded.bytes.length > MAX_SEND_IMAGE_BYTES) {
      throw new AppError('Unsupported, corrupted, or oversized raster image.', {
        code: 'INVALID_IMAGE_PAYLOAD',
        statusCode: 400,
      });
    }
    const extension = EXTENSION_BY_MEDIA_TYPE[decoded.mediaType];
    if (!extension) {
      throw new AppError('Unsupported image media type.', {
        code: 'INVALID_IMAGE_PAYLOAD',
        statusCode: 400,
      });
    }
    return {
      mediaType: decoded.mediaType,
      bytes: decoded.bytes,
      extension,
    };
  });
}

let lastPruneAtMs = 0;

/**
 * Deletes staged upload files older than `ttlMs` and removes empty session
 * buckets so temporary mobile uploads do not accumulate on self-hosted hosts.
 */
export async function pruneExpiredUploads(
  rootDir = defaultDodoUploadRoot(),
  nowMs = Date.now(),
  ttlMs = UPLOAD_TTL_MS,
): Promise<void> {
  let buckets: import('node:fs').Dirent[];
  try {
    buckets = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const bucket of buckets) {
    if (!bucket.isDirectory() || bucket.isSymbolicLink()) continue;
    const bucketPath = path.join(rootDir, bucket.name);
    let files: import('node:fs').Dirent[];
    try {
      files = await fs.readdir(bucketPath, { withFileTypes: true });
    } catch {
      continue;
    }

    let remaining = 0;
    for (const entry of files) {
      const entryPath = path.join(bucketPath, entry.name);
      try {
        const stat = await fs.lstat(entryPath);
        if (nowMs - stat.mtimeMs > ttlMs) {
          await fs.rm(entryPath, { force: true });
        } else {
          remaining += 1;
        }
      } catch {
        // Ignore concurrent cleanup races
      }
    }

    if (remaining === 0) {
      await fs.rmdir(bucketPath).catch(() => undefined);
    }
  }
}

/**
 * Writes validated raster images into an isolated `0700` directory with `0600`
 * file permissions and returns their clean, whitespace-free absolute paths for
 * bracketed-paste injection into the verified tmux pane.
 */
export async function persistValidatedImages(
  sessionId: string,
  images: readonly ValidatedUploadImage[],
  rootDir = defaultDodoUploadRoot(),
): Promise<string[]> {
  if (images.length === 0) return [];

  await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
  await fs.chmod(rootDir, 0o700).catch(() => undefined);

  const sessionHash = createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
  const bucketDir = path.join(rootDir, sessionHash);
  await fs.mkdir(bucketDir, { recursive: true, mode: 0o700 });
  await fs.chmod(bucketDir, 0o700).catch(() => undefined);

  const now = Date.now();
  const writtenPaths: string[] = [];
  for (const image of images) {
    const fileName = `${now}-${randomUUID()}.${image.extension}`;
    const filePath = path.join(bucketDir, fileName);
    await fs.writeFile(filePath, image.bytes, { mode: 0o600 });
    writtenPaths.push(filePath);
  }

  if (now - lastPruneAtMs >= PRUNE_MIN_INTERVAL_MS) {
    lastPruneAtMs = now;
    void pruneExpiredUploads(rootDir, now).catch(() => undefined);
  }

  return writtenPaths;
}

/** Lexical check used when summarizing turns without hitting the filesystem per turn. */
export function inferRenderableUserImageMediaType(
  attachment: { data?: string; path?: string },
  rootDir = defaultDodoUploadRoot(),
): string | null {
  if (typeof attachment.data === 'string' && attachment.data.startsWith('data:')) {
    const parsed = toolImageFromDataUrl(attachment.data);
    return parsed ? parsed.mediaType : null;
  }
  if (typeof attachment.path === 'string' && attachment.path.trim()) {
    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(attachment.path);
    if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
      return null;
    }
    const ext = path.extname(resolvedTarget).toLowerCase();
    return MEDIA_TYPE_BY_EXTENSION[ext] ?? null;
  }
  return null;
}

/**
 * Decodes a user-turn image attachment for `GET /sessions/:id/message-images/:messageId/:index`.
 * Serves only:
 * 1. Inline base64 `data:` images persisted in the pane's verified transcript (Claude Code), or
 * 2. Local image files strictly contained inside `rootDir` (DodoMux uploads recorded by Codex).
 * Arbitrary host paths are never read.
 */
export async function readUserTurnImage(
  attachment: { data?: string; path?: string } | undefined,
  rootDir = defaultDodoUploadRoot(),
): Promise<{ mediaType: string; bytes: Buffer } | null> {
  if (!attachment) return null;

  if (typeof attachment.data === 'string' && attachment.data.startsWith('data:')) {
    const parsed = toolImageFromDataUrl(attachment.data);
    return parsed ? decodeToolImage(parsed) : null;
  }

  if (typeof attachment.path === 'string' && attachment.path.trim()) {
    try {
      const [rootReal, fileReal] = await Promise.all([
        fs.realpath(rootDir),
        fs.realpath(attachment.path),
      ]);
      if (!fileReal.startsWith(`${rootReal}${path.sep}`)) {
        return null;
      }
      const stat = await fs.stat(fileReal);
      if (!stat.isFile() || stat.size <= 0 || stat.size > TOOL_IMAGE_MAX_BYTES) {
        return null;
      }
      const bytes = await fs.readFile(fileReal);
      const mediaType = sniffMediaType(bytes);
      return mediaType ? { mediaType, bytes } : null;
    } catch {
      return null;
    }
  }

  return null;
}
