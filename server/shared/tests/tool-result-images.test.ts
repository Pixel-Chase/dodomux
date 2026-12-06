import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodeToolImage,
  TOOL_IMAGE_MAX_BYTES,
  toolImageByteLength,
  toolImageFromBlock,
  toolImageFromDataUrl,
} from '@/shared/tool-result-images.js';

// A real 1×1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('Claude image blocks and Codex data URLs become tool images', () => {
  assert.deepEqual(
    toolImageFromBlock({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }),
    { mediaType: 'image/png', data: PNG },
  );
  assert.deepEqual(toolImageFromDataUrl(`data:image/png;base64,${PNG}`), { mediaType: 'image/png', data: PNG });
  assert.deepEqual(toolImageFromDataUrl('data:image/jpg;base64,/9j/'), { mediaType: 'image/jpeg', data: '/9j/' });
});

test('only embedded raster images are accepted: no SVG, paths, URLs or malformed data', () => {
  assert.equal(toolImageFromDataUrl('data:image/svg+xml;base64,PHN2Zz4='), null);
  assert.equal(toolImageFromDataUrl('/home/user/secret.png'), null);
  assert.equal(toolImageFromDataUrl('https://example.com/a.png'), null);
  assert.equal(toolImageFromDataUrl('data:image/png;base64,not base64!'), null);
  assert.equal(toolImageFromBlock({ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }), null);
  assert.equal(toolImageFromBlock({ type: 'image', source: { type: 'file', path: '/etc/passwd' } }), null);
  assert.equal(toolImageFromBlock({ type: 'text', text: 'hello' }), null);
});

test('an image is decoded only when its bytes match its media type and size limit', () => {
  const decoded = decodeToolImage({ mediaType: 'image/png', data: PNG });
  assert.equal(decoded?.mediaType, 'image/png');
  assert.equal(decoded?.bytes.length, toolImageByteLength({ mediaType: 'image/png', data: PNG }));
  // PNG bytes declared as JPEG, or text pretending to be PNG, are refused.
  assert.equal(decodeToolImage({ mediaType: 'image/jpeg', data: PNG }), null);
  assert.equal(decodeToolImage({ mediaType: 'image/png', data: Buffer.from('<script>').toString('base64') }), null);
  assert.equal(decodeToolImage({ mediaType: 'image/svg+xml', data: PNG }), null);
  const huge = { mediaType: 'image/png', data: 'A'.repeat(Math.ceil((TOOL_IMAGE_MAX_BYTES + 3) / 3) * 4) };
  assert.equal(decodeToolImage(huge), null);
});
