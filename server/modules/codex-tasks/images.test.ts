import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { decodeCodexItemImage } from './images.js';
import { taskMessage } from './presentation.js';

// Minimal valid 1x1 PNG & GIF headers/payloads
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');

test('decodeCodexItemImage decodes inline user and MCP tool images and rejects mismatched magic bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dodo-codex-img-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const pngBase64 = PNG_BYTES.toString('base64');
  const userItem = {
    id: 'u1',
    type: 'userMessage',
    content: [
      { type: 'text', text: 'check screenshot' },
      { type: 'image', url: `data:image/png;base64,${pngBase64}` },
    ],
  };

  const presentedUser = taskMessage('turn1', userItem);
  assert.deepEqual(presentedUser?.userImages, [{ index: 0, mediaType: 'image/png' }]);

  const decodedUser = await decodeCodexItemImage(userItem, 'user', 0, { cwd: root, uploadRoot: root });
  assert.equal(decodedUser?.mediaType, 'image/png');
  assert.deepEqual(decodedUser?.bytes, PNG_BYTES);

  const mcpItem = {
    id: 'm1',
    type: 'mcpToolCall',
    tool: 'screenshot',
    status: 'completed',
    result: {
      content: [
        { type: 'image', mimeType: 'image/gif', data: GIF_BYTES.toString('base64') },
      ],
    },
  };
  const presentedMcp = taskMessage('turn1', mcpItem);
  assert.equal(presentedMcp?.toolId, 'turn1/m1');
  assert.equal(presentedMcp?.toolImages?.length, 1);

  const decodedMcp = await decodeCodexItemImage(mcpItem, 'tool', 0, { cwd: root, uploadRoot: root });
  assert.equal(decodedMcp?.mediaType, 'image/gif');
  assert.deepEqual(decodedMcp?.bytes, GIF_BYTES);

  // Spoofed PNG media type over plain text must fail closed.
  const spoofed = {
    id: 'u2',
    type: 'userMessage',
    content: [{ type: 'image', url: `data:image/png;base64,${Buffer.from('<svg></svg>').toString('base64')}` }],
  };
  assert.equal(await decodeCodexItemImage(spoofed, 'user', 0, { cwd: root, uploadRoot: root }), null);
});

test('decodeCodexItemImage serves localImage and imageView inside cwd or uploadRoot and blocks escapes', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dodo-codex-paths-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const cwd = join(base, 'workspace');
  const uploadRoot = join(base, 'uploads');
  const outside = join(base, 'outside');
  await mkdir(cwd);
  await mkdir(uploadRoot);
  await mkdir(outside);

  const inWorkspace = join(cwd, 'shot.png');
  const inUploads = join(uploadRoot, 'staged.gif');
  const secretPng = join(outside, 'secret.png');
  const textDisguised = join(cwd, 'fake.png');
  const escapedLink = join(cwd, 'escape.png');

  await writeFile(inWorkspace, PNG_BYTES);
  await writeFile(inUploads, GIF_BYTES);
  await writeFile(secretPng, PNG_BYTES);
  await writeFile(textDisguised, 'not an image');
  await symlink(secretPng, escapedLink);

  // Relative path inside workspace succeeds.
  const viewRel = { id: 'v1', type: 'imageView', path: 'shot.png' };
  assert.equal(taskMessage('turn1', viewRel)?.toolName, 'view_image');
  const decodedRel = await decodeCodexItemImage(viewRel, 'tool', 0, { cwd, uploadRoot });
  assert.equal(decodedRel?.mediaType, 'image/png');
  assert.deepEqual(decodedRel?.bytes, PNG_BYTES);

  // Staged DodoMux upload path succeeds.
  const localStaged = {
    id: 'u3',
    type: 'userMessage',
    content: [{ type: 'localImage', path: inUploads }],
  };
  const decodedStaged = await decodeCodexItemImage(localStaged, 'user', 0, { cwd, uploadRoot });
  assert.equal(decodedStaged?.mediaType, 'image/gif');

  // Outside path, symlink escaping cwd, text file disguised as .png, and root cwd `/` all fail closed.
  assert.equal(
    await decodeCodexItemImage({ id: 'v2', type: 'imageView', path: secretPng }, 'tool', 0, { cwd, uploadRoot }),
    null,
  );
  assert.equal(
    await decodeCodexItemImage({ id: 'v3', type: 'imageView', path: escapedLink }, 'tool', 0, { cwd, uploadRoot }),
    null,
  );
  assert.equal(
    await decodeCodexItemImage({ id: 'v4', type: 'imageView', path: textDisguised }, 'tool', 0, { cwd, uploadRoot }),
    null,
  );
  assert.equal(
    await decodeCodexItemImage({ id: 'v5', type: 'imageView', path: secretPng }, 'tool', 0, { cwd: '/', uploadRoot }),
    null,
  );

  const roots = { cwd, uploadRoot, externalRoots: [outside] };
  const read = (text: string) => decodeCodexItemImage({ type: 'agentMessage', text }, 'markdown', text.indexOf('!'), roots);
  assert.deepEqual((await read('![截图](shot.png)'))?.bytes, PNG_BYTES);
  const markdown = '![截图](' + secretPng + ')';
  assert.deepEqual((await read(markdown))?.bytes, PNG_BYTES);
  assert.deepEqual((await read('![截图][img]\n\n[img]: ' + secretPng))?.bytes, PNG_BYTES);
  assert.deepEqual((await decodeCodexItemImage({ type: 'imageGeneration', savedPath: secretPng }, 'tool', 0, roots))?.bytes, PNG_BYTES);
  assert.deepEqual((await decodeCodexItemImage({ type: 'userMessage', content: [{ type: 'localImage', path: secretPng }] },
    'user', 0, roots))?.bytes, PNG_BYTES);
  assert.equal(await read('`' + markdown + '`'), null);
  assert.equal(await read('~~~md\n' + markdown + '\n~~~'), null);
  assert.equal(await read('![图](../outside/secret.png)'), null);
  assert.equal(await read('![图](escape.png)'), null);
  assert.equal(await read('![图](fake.png)'), null);
  assert.equal(await read('![图](' + inUploads + ')'), null);
  assert.equal(await read('![图](file://' + secretPng + ')'), null);
  assert.equal(await read('![图](https://example.org/shot.png)'), null);
  assert.equal(await read('![图](%ZZ.png)'), null);
  await link(secretPng, join(outside, 'second.png'));
  assert.equal(await read(markdown), null);
});
