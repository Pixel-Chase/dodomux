import assert from 'node:assert/strict';
import test from 'node:test';

import { formatMessage, resolveLocale } from './locale';
import { en } from './messages/en';
import { zh } from './messages/zh';

test('a saved choice wins over the browser language', () => {
  assert.equal(resolveLocale('en', ['zh-CN']), 'en');
  assert.equal(resolveLocale('zh', ['en-US']), 'zh');
});

test('an unsupported or missing saved value falls back to the browser language', () => {
  assert.equal(resolveLocale('fr', ['zh-TW', 'en']), 'zh');
  assert.equal(resolveLocale(null, ['de', 'en-GB']), 'en');
  assert.equal(resolveLocale(undefined, ['ZH-hans-CN']), 'zh');
});

test('with nothing usable the language is English', () => {
  assert.equal(resolveLocale(null, []), 'en');
  assert.equal(resolveLocale(null, ['ja-JP', 'ko']), 'en');
});

test('placeholders are filled and unknown ones stay visible', () => {
  assert.equal(formatMessage('Pane {pane} · {x}', 'en', { pane: '%3' }), 'Pane %3 · {x}');
  assert.equal(formatMessage('{count} 台设备', 'zh', { count: 2 }), '2 台设备');
});

test('one|other picks the plural form from count', () => {
  const template = '{count} device|{count} devices';
  assert.equal(formatMessage(template, 'en', { count: 1 }), '1 device');
  assert.equal(formatMessage(template, 'en', { count: 3 }), '3 devices');
  // Chinese has no plural forms: a single variant is used as is.
  assert.equal(formatMessage('{count} 张图片', 'zh', { count: 3 }), '3 张图片');
});

test('both dictionaries define the same keys with no empty text', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const [key, text] of [...Object.entries(en), ...Object.entries(zh)]) {
    assert.ok(text.trim().length > 0, `${key} is empty`);
  }
});

test('every placeholder in English exists in Chinese too', () => {
  const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    assert.deepEqual(names(zh[key]), names(en[key]).filter((name, i, all) => all.indexOf(name) === i), key);
  }
});
