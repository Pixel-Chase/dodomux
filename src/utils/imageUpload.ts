import type { SendImagePayload } from '../types/dodo';

export const MAX_UPLOAD_IMAGES = 4;
export const MAX_RAW_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_ENCODED_IMAGE_BYTES = 10 * 1024 * 1024;
export const PASSTHROUGH_IMAGE_BYTES = 1_500_000;
export const MAX_IMAGE_DIMENSION = 2048;

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export type DraftImageAttachment = SendImagePayload & {
  id: string;
  previewUrl: string;
  bytes: number;
  name: string;
};

export type ImagePrepareErrorCode = 'type' | 'size' | 'limit' | 'read';

export class ImagePrepareError extends Error {
  readonly code: ImagePrepareErrorCode;

  constructor(code: ImagePrepareErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export function normalizeImageMimeType(mime: string | undefined | null): AllowedImageMimeType | null {
  if (!mime) return null;
  const cleaned = mime.trim().toLowerCase();
  if (cleaned === 'image/jpg') return 'image/jpeg';
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(cleaned)
    ? (cleaned as AllowedImageMimeType)
    : null;
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxDimension = MAX_IMAGE_DIMENSION,
): { width: number; height: number; scaled: boolean } {
  if (width <= 0 || height <= 0) {
    return { width: 1, height: 1, scaled: false };
  }
  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { width, height, scaled: false };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  };
}

export function parseDataUrl(dataUrl: string): { mediaType: AllowedImageMimeType; data: string; bytes: number } | null {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!match) return null;
  const mediaType = normalizeImageMimeType(match[1]);
  const data = match[2]!.replace(/\s+/g, '');
  if (!mediaType || !data) return null;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
  return bytes > 0 ? { mediaType, data, bytes } : null;
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new ImagePrepareError('read'));
    };
    reader.onerror = () => reject(new ImagePrepareError('read'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new ImagePrepareError('read'));
    img.src = src;
  });
}

let attachmentSeq = 0;

/**
 * Validates and prepares user-selected or pasted images for upload:
 * - Animated/static GIFs and already-compact raster screenshots stay untouched.
 * - High-resolution camera photos (> 2048px or > 1.5 MB) are proportionally
 *   downscaled on a canvas so uploads over mobile tunnels stay fast.
 */
export async function prepareDraftImages(
  files: readonly File[],
  existingCount: number,
): Promise<DraftImageAttachment[]> {
  if (files.length === 0) return [];
  if (existingCount + files.length > MAX_UPLOAD_IMAGES) {
    throw new ImagePrepareError('limit');
  }

  const results: DraftImageAttachment[] = [];
  for (const file of files) {
    const mediaType = normalizeImageMimeType(file.type);
    if (!mediaType) {
      throw new ImagePrepareError('type');
    }
    if (file.size <= 0 || file.size > MAX_RAW_FILE_BYTES) {
      throw new ImagePrepareError('size');
    }

    const rawDataUrl = await readFileAsDataUrl(file);
    const parsedRaw = parseDataUrl(rawDataUrl);
    if (!parsedRaw) {
      throw new ImagePrepareError('read');
    }

    // Keep GIFs as-is (canvas flattens animation) and keep small images lossless.
    if (mediaType === 'image/gif') {
      if (parsedRaw.bytes > MAX_ENCODED_IMAGE_BYTES) {
        throw new ImagePrepareError('size');
      }
      results.push({
        id: `img-${Date.now()}-${++attachmentSeq}`,
        mediaType: parsedRaw.mediaType,
        data: parsedRaw.data,
        previewUrl: rawDataUrl,
        bytes: parsedRaw.bytes,
        name: file.name || 'image.gif',
      });
      continue;
    }

    const img = await loadImageElement(rawDataUrl);
    const dims = computeScaledDimensions(img.naturalWidth, img.naturalHeight, MAX_IMAGE_DIMENSION);

    if (!dims.scaled && parsedRaw.bytes <= PASSTHROUGH_IMAGE_BYTES) {
      results.push({
        id: `img-${Date.now()}-${++attachmentSeq}`,
        mediaType: parsedRaw.mediaType,
        data: parsedRaw.data,
        previewUrl: rawDataUrl,
        bytes: parsedRaw.bytes,
        name: file.name || 'image',
      });
      continue;
    }

    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (parsedRaw.bytes > MAX_ENCODED_IMAGE_BYTES) throw new ImagePrepareError('size');
      results.push({
        id: `img-${Date.now()}-${++attachmentSeq}`,
        mediaType: parsedRaw.mediaType,
        data: parsedRaw.data,
        previewUrl: rawDataUrl,
        bytes: parsedRaw.bytes,
        name: file.name || 'image',
      });
      continue;
    }

    ctx.drawImage(img, 0, 0, dims.width, dims.height);
    // Prefer WebP for crisp screenshots + compact photos; fall back to JPEG if the browser refuses WebP export.
    let encodedUrl = canvas.toDataURL('image/webp', 0.86);
    if (!encodedUrl.startsWith('data:image/webp')) {
      encodedUrl = canvas.toDataURL('image/jpeg', 0.86);
    }
    const parsedEncoded = parseDataUrl(encodedUrl) ?? parsedRaw;
    const chosen = parsedEncoded.bytes <= parsedRaw.bytes ? parsedEncoded : parsedRaw;
    const chosenUrl = chosen === parsedEncoded ? encodedUrl : rawDataUrl;

    if (chosen.bytes > MAX_ENCODED_IMAGE_BYTES) {
      throw new ImagePrepareError('size');
    }

    results.push({
      id: `img-${Date.now()}-${++attachmentSeq}`,
      mediaType: chosen.mediaType,
      data: chosen.data,
      previewUrl: chosenUrl,
      bytes: chosen.bytes,
      name: file.name || 'image',
    });
  }

  return results;
}
