import fs from 'node:fs/promises';
import path from 'node:path';

import {
  TOOL_IMAGE_MAX_BYTES,
  TOOL_IMAGE_MEDIA_TYPES,
  decodeToolImage,
  sniffMediaType,
  toolImageByteLength,
  toolImageFromBlock,
  toolImageFromDataUrl,
} from '@/shared/tool-result-images.js';
import type { ToolResultImage } from '@/shared/types.js';

type Fields = Record<string, unknown>;
const asFields = (value: unknown): Fields => (value && typeof value === 'object' ? (value as Fields) : {});
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function normalizeMediaType(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const lowered = raw.trim().toLowerCase();
  const normalized = lowered === 'image/jpg' ? 'image/jpeg' : lowered;
  return TOOL_IMAGE_MEDIA_TYPES.includes(normalized) ? normalized : null;
}

export function inferPathMediaType(filePath: string): string {
  const ext = path.extname(filePath.trim()).toLowerCase();
  return EXTENSION_MEDIA_TYPES[ext] ?? 'image/png';
}

/**
 * Extracts an inline base64 raster image from a Codex/MCP content block:
 * - MCP `ImageContent`: `{ type: 'image', data, mimeType }` (or `mediaType` / `mime_type`)
 * - Anthropic-style block: `{ type: 'image', source: { type: 'base64', media_type, data } }`
 * - Data URL block: `{ type: 'image', url: 'data:image/png;base64,...' }`
 */
export function codexInlineImageFromPart(rawPart: unknown): ToolResultImage | null {
  const block = toolImageFromBlock(rawPart);
  if (block) return block;

  const part = asFields(rawPart);
  if (part.type !== 'image') return null;

  const fromUrl = toolImageFromDataUrl(part.url) ?? toolImageFromDataUrl(part.image_url);
  if (fromUrl) return fromUrl;

  const mediaType = normalizeMediaType(part.mimeType ?? part.mediaType ?? part.mime_type);
  const rawData = typeof part.data === 'string' ? part.data.replace(/\s+/g, '') : '';
  if (mediaType && rawData && /^[A-Za-z0-9+/]+={0,2}$/.test(rawData)) {
    return { mediaType, data: rawData };
  }
  return null;
}

function inlineGeneratedImage(rawResult: unknown): ToolResultImage | null {
  if (typeof rawResult !== 'string' || !rawResult.trim()) return null;
  if (rawResult.startsWith('data:')) return toolImageFromDataUrl(rawResult);
  const clean = rawResult.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  // Base64 magic prefixes for PNG (iVBORw0KGgo), JPEG (/9j/), GIF (R0lGOD), WebP (UklGR)
  const mediaType = clean.startsWith('iVBORw0KGgo')
    ? 'image/png'
    : clean.startsWith('/9j/')
      ? 'image/jpeg'
      : clean.startsWith('R0lGOD')
        ? 'image/gif'
        : clean.startsWith('UklGR')
          ? 'image/webp'
          : null;
  return mediaType ? { mediaType, data: clean } : null;
}

export function extractCodexUserImageRefs(item: Fields): Array<{ index: number; mediaType: string }> {
  const parts = asArray(item.content).map(asFields);
  const refs: Array<{ index: number; mediaType: string }> = [];
  let imageIdx = 0;
  for (const part of parts) {
    if (part.type !== 'image' && part.type !== 'localImage') continue;
    const currentIndex = imageIdx;
    imageIdx += 1;
    if (part.type === 'image') {
      const inline = toolImageFromDataUrl(part.url);
      if (inline && toolImageByteLength(inline) > 0 && toolImageByteLength(inline) <= TOOL_IMAGE_MAX_BYTES) {
        refs.push({ index: currentIndex, mediaType: inline.mediaType });
      }
    } else if (part.type === 'localImage') {
      const localPath = asString(part.path).trim();
      if (localPath) {
        refs.push({ index: currentIndex, mediaType: inferPathMediaType(localPath) });
      }
    }
  }
  return refs;
}

function toolOutputImageParts(item: Fields): Fields[] {
  if (item.type === 'functionCallOutput') {
    return asArray(item.output).map(asFields).filter(part => part.type === 'input_image');
  }
  return asArray(asFields(item.result).content).map(asFields).filter(part => part.type === 'image');
}

function outputImage(part: Fields) {
  return part.type === 'input_image' ? toolImageFromDataUrl(part.image_url) : codexInlineImageFromPart(part);
}

export function extractCodexToolImageRefs(item: Fields): Array<{ index: number; mediaType: string; bytes: number }> {
  if (item.type === 'imageView') {
    const viewPath = asString(item.path).trim();
    return viewPath ? [{ index: 0, mediaType: inferPathMediaType(viewPath), bytes: 0 }] : [];
  }
  if (item.type === 'imageGeneration') {
    const inline = inlineGeneratedImage(item.result);
    if (inline) {
      const bytes = toolImageByteLength(inline);
      if (bytes > 0 && bytes <= TOOL_IMAGE_MAX_BYTES) {
        return [{ index: 0, mediaType: inline.mediaType, bytes }];
      }
    }
    const savedPath = asString(item.savedPath).trim();
    if (savedPath) {
      return [{ index: 0, mediaType: inferPathMediaType(savedPath), bytes: 0 }];
    }
    return [];
  }
  if (item.type === 'mcpToolCall' || item.type === 'functionCallOutput') {
    const parts = toolOutputImageParts(item);
    const refs: Array<{ index: number; mediaType: string; bytes: number }> = [];
    for (const [index, part] of parts.entries()) {
      const inline = outputImage(part);
      if (inline) {
        const bytes = toolImageByteLength(inline);
        if (bytes > 0 && bytes <= TOOL_IMAGE_MAX_BYTES) {
          refs.push({ index, mediaType: inline.mediaType, bytes });
        }
      }
    }
    return refs;
  }
  return [];
}

async function safeRealpath(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

function isStrictlyInsideRoot(targetReal: string, rootReal: string): boolean {
  return targetReal !== rootReal && targetReal.startsWith(`${rootReal}${path.sep}`);
}

export async function containedImagePath(rawPath: string, options: { cwd: string; uploadRoot: string }) {
  const trimmed = rawPath.trim();
  if (!trimmed) return { path: null, outside: false };

  const cwdTrimmed = options.cwd.trim();
  const hasSafeCwd = Boolean(
    cwdTrimmed && path.isAbsolute(cwdTrimmed) && cwdTrimmed !== path.parse(cwdTrimmed).root,
  );
  const candidatePath = path.isAbsolute(trimmed)
    ? trimmed
    : hasSafeCwd
      ? path.resolve(cwdTrimmed, trimmed)
      : null;
  if (!candidatePath) return { path: null, outside: false };

  const [targetReal, uploadRootReal, cwdReal] = await Promise.all([
    safeRealpath(candidatePath),
    options.uploadRoot ? safeRealpath(options.uploadRoot) : Promise.resolve(null),
    hasSafeCwd ? safeRealpath(cwdTrimmed) : Promise.resolve(null),
  ]);
  const candidate = targetReal ?? path.resolve(candidatePath);
  const allowed =
    (uploadRootReal !== null && isStrictlyInsideRoot(candidate, uploadRootReal))
    || (cwdReal !== null && isStrictlyInsideRoot(candidate, cwdReal));
  return { path: allowed ? targetReal : null, outside: !allowed };
}

async function readContainedRasterFile(rawPath: string, options: { cwd: string; uploadRoot: string }) {
  const { path: targetReal } = await containedImagePath(rawPath, options);
  if (!targetReal) return null;

  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(targetReal, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > TOOL_IMAGE_MAX_BYTES) {
      return null;
    }
    const bytes = await handle.readFile();
    if (bytes.length === 0 || bytes.length > TOOL_IMAGE_MAX_BYTES) return null;
    const mediaType = sniffMediaType(bytes);
    return mediaType ? { mediaType, bytes } : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function decodeCodexItemImage(
  item: Fields,
  kind: 'user' | 'tool',
  index: number,
  options: { cwd: string; uploadRoot: string },
): Promise<{ mediaType: string; bytes: Buffer } | null> {
  if (!Number.isInteger(index) || index < 0) return null;

  if (kind === 'user') {
    if (item.type !== 'userMessage') return null;
    const imageParts = asArray(item.content)
      .map(asFields)
      .filter((part) => part.type === 'image' || part.type === 'localImage');
    const target = imageParts[index];
    if (!target) return null;
    if (target.type === 'image') {
      const inline = toolImageFromDataUrl(target.url);
      return inline ? decodeToolImage(inline) : null;
    }
    if (target.type === 'localImage') {
      return readContainedRasterFile(asString(target.path), options);
    }
    return null;
  }

  if (item.type === 'imageView') {
    if (index !== 0) return null;
    return readContainedRasterFile(asString(item.path), options);
  }

  if (item.type === 'imageGeneration') {
    if (index !== 0) return null;
    const inline = inlineGeneratedImage(item.result);
    if (inline) {
      const decoded = decodeToolImage(inline);
      if (decoded) return decoded;
    }
    const savedPath = asString(item.savedPath);
    return savedPath ? readContainedRasterFile(savedPath, options) : null;
  }

  if (item.type === 'mcpToolCall' || item.type === 'functionCallOutput') {
    const target = toolOutputImageParts(item)[index];
    if (!target) return null;
    const inline = outputImage(target);
    return inline ? decodeToolImage(inline) : null;
  }

  return null;
}
