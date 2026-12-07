import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  decodeToolImage,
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
    // Buffer.from tolerates non-base64 characters and silently discards trailing
    // garbage. Reject those payloads before staging bytes for either agent.
    const compact = data.replace(/\s+/g, '');
    if (compact.length > 4 * Math.ceil(MAX_SEND_IMAGE_BYTES / 3) || compact.length % 4 === 1 ||
        (compact.includes('=') && compact.length % 4 !== 0) || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
      throw new AppError('Invalid or oversized image data.', { code: 'INVALID_IMAGE_PAYLOAD', statusCode: 400 });
    }
    const decoded = decodeToolImage({ mediaType, data: compact });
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
  try {
    for (const image of images) {
      const filePath = path.join(bucketDir, `${now}-${randomUUID()}.${image.extension}`);
      const file = await fs.open(filePath, 'wx', 0o600);
      writtenPaths.push(filePath);
      try {
        await file.writeFile(image.bytes);
      } finally {
        await file.close();
      }
    }
  } catch (error) {
    await Promise.all(writtenPaths.map(file => fs.rm(file, { force: true })));
    throw error;
  }

  if (now - lastPruneAtMs >= PRUNE_MIN_INTERVAL_MS) {
    lastPruneAtMs = now;
    void pruneExpiredUploads(rootDir, now).catch(() => undefined);
  }

  return writtenPaths;
}

/** The media type of a user-turn image the phone can be shown, without decoding it. */
export function inferRenderableUserImageMediaType(attachment: { data?: string }): string | null {
  if (typeof attachment.data !== 'string' || !attachment.data.startsWith('data:')) return null;
  return toolImageFromDataUrl(attachment.data)?.mediaType ?? null;
}

/**
 * Decodes a user-turn image attachment for `GET /sessions/:id/message-images/:messageId/:index`.
 * Serves only inline base64 `data:` images persisted in the pane's verified
 * transcript. A file path is never read: no host file is opened on the
 * strength of what a transcript says.
 */
export function readUserTurnImage(
  attachment: { data?: string } | undefined,
): { mediaType: string; bytes: Buffer } | null {
  if (typeof attachment?.data !== 'string' || !attachment.data.startsWith('data:')) return null;
  const parsed = toolImageFromDataUrl(attachment.data);
  return parsed ? decodeToolImage(parsed) : null;
}
