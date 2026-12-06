import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeScaledDimensions,
  normalizeImageMimeType,
  parseDataUrl,
} from './imageUpload';

test('normalizeImageMimeType accepts safe raster formats and rejects SVG or non-images', () => {
  assert.equal(normalizeImageMimeType('image/png'), 'image/png');
  assert.equal(normalizeImageMimeType('IMAGE/JPG '), 'image/jpeg');
  assert.equal(normalizeImageMimeType('image/webp'), 'image/webp');
  assert.equal(normalizeImageMimeType('image/gif'), 'image/gif');
  assert.equal(normalizeImageMimeType('image/svg+xml'), null);
  assert.equal(normalizeImageMimeType('text/html'), null);
  assert.equal(normalizeImageMimeType(''), null);
});

test('computeScaledDimensions preserves small dimensions and proportionally downscales large photos', () => {
  assert.deepEqual(computeScaledDimensions(1200, 800, 2048), {
    width: 1200,
    height: 800,
    scaled: false,
  });

  assert.deepEqual(computeScaledDimensions(4096, 2048, 2048), {
    width: 2048,
    height: 1024,
    scaled: true,
  });

  assert.deepEqual(computeScaledDimensions(1500, 3000, 2048), {
    width: 1024,
    height: 2048,
    scaled: true,
  });
});

test('parseDataUrl extracts raster media type, clean base64 payload and byte length', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const parsed = parseDataUrl(`data:image/png;base64,${png}`);
  assert.deepEqual(parsed, {
    mediaType: 'image/png',
    data: png,
    bytes: 70,
  });

  assert.equal(parseDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), null);
  assert.equal(parseDataUrl('not-a-data-url'), null);
});
