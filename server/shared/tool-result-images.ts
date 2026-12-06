import type { ToolResultImage } from './types.js';

/**
 * Images a tool returned to the agent and the transcript embedded: Claude
 * Code's Read of an image file or an MCP screenshot (`image` blocks with
 * base64 data), Codex's `view_image` (`input_image` data URLs).
 *
 * Only embedded raster images are kept. A path or remote URL is never turned
 * into an image here: DodoMux shows what the agent saw, from the transcript,
 * and does not read the named file or fetch the URL itself. SVG is excluded
 * because it can carry script.
 */

export const TOOL_IMAGE_MEDIA_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Decoded images above this size are not served to the phone. */
export const TOOL_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function normalizedMediaType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const mediaType = value.trim().toLowerCase() === 'image/jpg' ? 'image/jpeg' : value.trim().toLowerCase();
  return TOOL_IMAGE_MEDIA_TYPES.includes(mediaType) ? mediaType : null;
}

function cleanBase64(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const data = value.replace(/\s+/g, '');
  return data && BASE64_RE.test(data) ? data : null;
}

/** A Claude content block `{ type: 'image', source: { type: 'base64', media_type, data } }`. */
export function toolImageFromBlock(block: unknown): ToolResultImage | null {
  if (!block || typeof block !== 'object') return null;
  const record = block as { type?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } };
  if (record.type !== 'image' || record.source?.type !== 'base64') return null;
  const mediaType = normalizedMediaType(record.source.media_type);
  const data = cleanBase64(record.source.data);
  return mediaType && data ? { mediaType, data } : null;
}

/** A `data:image/png;base64,…` URL, as Codex records `input_image`. */
export function toolImageFromDataUrl(url: unknown): ToolResultImage | null {
  if (typeof url !== 'string') return null;
  const match = url.match(/^data:([^;,]+);base64,(.*)$/s);
  if (!match) return null;
  const mediaType = normalizedMediaType(match[1]);
  const data = cleanBase64(match[2]);
  return mediaType && data ? { mediaType, data } : null;
}

/** Decoded size of a base64 payload, without decoding it. */
export function toolImageByteLength(image: ToolResultImage): number {
  const padding = image.data.endsWith('==') ? 2 : image.data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((image.data.length * 3) / 4) - padding);
}

export function sniffMediaType(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (
    bytes.length >= 12
    && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
    && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * The bytes to serve for an image, or null when it is too large or its bytes
 * are not the raster format its media type claims.
 */
export function decodeToolImage(image: ToolResultImage): { mediaType: string; bytes: Buffer } | null {
  const mediaType = normalizedMediaType(image.mediaType);
  if (!mediaType || toolImageByteLength(image) > TOOL_IMAGE_MAX_BYTES) return null;
  const bytes = Buffer.from(image.data, 'base64');
  return sniffMediaType(bytes) === mediaType ? { mediaType, bytes } : null;
}
