import assert from 'node:assert/strict';
import test from 'node:test';

import { toImageAttachments } from '@/shared/image-attachments.js';

test('image attachments keep their paths with forward slashes', () => {
  assert.deepEqual(toImageAttachments(['/tmp/a.png', 'C:\\shots\\b.png']), [
    { path: '/tmp/a.png' },
    { path: 'C:/shots/b.png' },
  ]);
});
