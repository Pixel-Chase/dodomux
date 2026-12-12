import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { EXIT, visit } from 'unist-util-visit';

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

import { MAX_TASK_MESSAGE_CHARS } from '../../../shared/codex-tasks.js';

type Fields = Record<string, unknown>;
export type ImageKind = 'user' | 'tool' | 'markdown' | 'recorded';
type ImageRoots = { cwd: string; uploadRoot: string; externalRoots?: string[] };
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

// Use the same Markdown tree as the phone. A source offset identifies an img
// even in tables or reference links; plain text, code and HTML cannot name files.
const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);

function markdownImagePath(text: string, offset: number): string | null {
  if (text[offset] !== '!') return null;
  let src = '';
  const tree = markdownParser.runSync(markdownParser.parse(text));
  visit(tree, 'element', node => {
    if (node.tagName !== 'img' || node.position?.start.offset !== offset) return;
    if (typeof node.properties.src === 'string') src = node.properties.src;
    return EXIT;
  });
  try {
    const file = decodeURIComponent(src.split(/[?#]/, 1)[0]);
    if (!file || file !== file.trim() || file.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(file)
      || file.includes('\\') || file.includes('\0') || !EXTENSION_MEDIA_TYPES[path.extname(file).toLowerCase()]) return null;
    return file;
  } catch { return null; }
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

async function imageLocation(rawPath: string, options: ImageRoots, markdown: boolean) {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  const cwdTrimmed = options.cwd.trim();
  const hasSafeCwd = Boolean(
    cwdTrimmed && path.isAbsolute(cwdTrimmed) && cwdTrimmed !== path.parse(cwdTrimmed).root,
  );
  const candidatePath = path.isAbsolute(trimmed)
    ? trimmed
    : hasSafeCwd
      ? path.resolve(cwdTrimmed, trimmed)
      : null;
  if (!candidatePath) return null;

  const [targetReal, uploadRootReal, cwdReal] = await Promise.all([
    safeRealpath(candidatePath),
    options.uploadRoot ? safeRealpath(options.uploadRoot) : Promise.resolve(null),
    hasSafeCwd ? safeRealpath(cwdTrimmed) : Promise.resolve(null),
  ]);
  if (!targetReal) return null;
  if (uploadRootReal && isStrictlyInsideRoot(targetReal, uploadRootReal)) {
    return markdown ? null : { targetReal, external: false };
  }
  if (cwdReal && isStrictlyInsideRoot(targetReal, cwdReal)) return { targetReal, external: false };

  // Only an explicit canonical absolute path in the thread may cross the cwd.
  // Don't promote relative traversals, symlinks or a filesystem root to a grant.
  if (!cwdReal || cwdReal === path.parse(cwdReal).root || trimmed !== targetReal
    || !EXTENSION_MEDIA_TYPES[path.extname(targetReal).toLowerCase()]) return null;
  for (const root of options.externalRoots ?? []) {
    if (!path.isAbsolute(root)) continue;
    const real = await safeRealpath(root);
    if (real && isStrictlyInsideRoot(targetReal, real)) return { targetReal, external: true };
  }
  return null;
}

async function readRasterFile(rawPath: string, options: ImageRoots, markdown = false) {
  const location = await imageLocation(rawPath, options, markdown);
  if (!location) return null;
  const { targetReal, external } = location;

  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(targetReal, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > TOOL_IMAGE_MAX_BYTES) {
      return null;
    }
    if (external && (stat.uid !== process.geteuid?.() || stat.nlink !== 1)) return null;
    if (process.platform === 'linux' && await fs.readlink('/proc/self/fd/' + handle.fd) !== targetReal) return null;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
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
  kind: Exclude<ImageKind, 'recorded'>,
  index: number,
  options: ImageRoots,
): Promise<{ mediaType: string; bytes: Buffer } | null> {
  if (!Number.isInteger(index) || index < 0) return null;

  if (kind === 'markdown') {
    if (item.type !== 'agentMessage' && item.type !== 'plan') return null;
    const file = markdownImagePath(asString(item.text).slice(0, MAX_TASK_MESSAGE_CHARS), index);
    return file ? readRasterFile(file, options, true) : null;
  }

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
      return readRasterFile(asString(target.path), options);
    }
    return null;
  }

  if (item.type === 'imageView') {
    if (index !== 0) return null;
    return readRasterFile(asString(item.path), options);
  }

  if (item.type === 'imageGeneration') {
    if (index !== 0) return null;
    const inline = inlineGeneratedImage(item.result);
    if (inline) {
      const decoded = decodeToolImage(inline);
      if (decoded) return decoded;
    }
    const savedPath = asString(item.savedPath);
    return savedPath ? readRasterFile(savedPath, options) : null;
  }

  if (item.type === 'mcpToolCall' || item.type === 'functionCallOutput') {
    const target = toolOutputImageParts(item)[index];
    if (!target) return null;
    const inline = outputImage(target);
    return inline ? decodeToolImage(inline) : null;
  }

  return null;
}
