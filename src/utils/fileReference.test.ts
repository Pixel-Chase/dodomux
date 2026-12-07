import assert from 'node:assert/strict';
import test from 'node:test';

import { insertFileReference } from './fileReference';

test('insert at the saved caret or selection without changing the rest of the draft', () => {
  const reference = '@src/App.tsx';
  assert.deepEqual(insertFileReference('请看，重点检查', 2, 2, 'src/App.tsx'),
    { text: '请看 ' + reference + '，重点检查', caret: 3 + reference.length });
  assert.deepEqual(insertFileReference('read OLD now', 5, 8, 'a b.ts'), { text: 'read @"a b.ts" now', caret: 14 });
  assert.deepEqual(insertFileReference('', 0, 0, '源.ts'), { text: '@源.ts', caret: 5 });
});
