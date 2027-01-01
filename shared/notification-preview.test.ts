import assert from 'node:assert/strict';
import test from 'node:test';

import { maskSecrets, previewQuestion, previewText } from './notification-preview.js';

test('credentials never reach a notification', () => {
  const secrets = [
    'sk-ant-api03-' + 'a'.repeat(30), 'ghp_' + 'A1b2'.repeat(9), 'glpat-abcdefgh12345', 'AKIAABCDEFGHIJKLMNOP',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc_DEF', '0123456789abcdef'.repeat(3),
  ];
  for (const secret of secrets) assert.doesNotMatch(previewText(`完成，值是 ${secret} 。`)!, new RegExp(secret.slice(0, 12)), secret);
  for (const text of ['password=hunter2', 'DB_PASSWORD: "hunter2 x"', '密码是 hunter2', 'api_key = `hunter2`',
    'postgres://me:hunter2@db/app', 'Authorization: Bearer hunter2hunter2', '{"token":"hunter2"}']) {
    assert.doesNotMatch(maskSecrets(text), /hunter2/, text);
  }
  assert.doesNotMatch(maskSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIabc'), /MII/);
  // Masked before it is cut: half a key must not survive at the end.
  assert.doesNotMatch(previewText('x'.repeat(150) + ' ghp_' + 'A1b2'.repeat(9))!, /ghp_/);
});

test('ordinary replies stay readable, as one plain line', () => {
  assert.equal(previewText('## 完成\n\n- **845** 个测试通过，见 [PR #62](https://x.test/62)\n- 提交 `c581109`'), '完成 845 个测试通过，见 PR #62 提交 c581109');
  assert.equal(previewText('| a | b |\n|---|---|\n| 1 | 2 |'), 'a b 1 2');
  assert.equal(previewText('snake_case_name costs $5'), 'snake_case_name costs $5');
  assert.equal(previewText('好'.repeat(200))!.length, 160);
  for (const empty of ['', ' \n ', null, 5]) assert.equal(previewText(empty), null);
});

test('a question shows its options and counts the rest', () => {
  const ask = (question: string, ...labels: string[]) => ({ question, options: labels.map((label) => ({ label })) });
  assert.equal(previewQuestion([ask('哪种部署方式？', '蓝绿部署', '滚动更新')]), '哪种部署方式？ ① 蓝绿部署 ② 滚动更新');
  assert.equal(previewQuestion([ask('A?', 'x'), ask('B?', 'y')]), 'A? ① x (+1)');
  assert.equal(previewQuestion([]), null);
});
