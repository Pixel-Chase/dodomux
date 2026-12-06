import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_SEND_IMAGES,
  persistValidatedImages,
  pruneExpiredUploads,
  readUserTurnImage,
  validateIncomingImages,
} from '../modules/dodo/index.js';
import { AppError } from '../shared/utils.js';

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('validateIncomingImages checks raster magic bytes and enforces the 4-image ceiling', () => {
  const valid = validateIncomingImages([{ mediaType: 'image/png', data: ONE_PIXEL_PNG }]);
  assert.equal(valid.length, 1);
  assert.equal(valid[0]?.mediaType, 'image/png');
  assert.equal(valid[0]?.extension, 'png');

  // Disguised SVG payload claiming to be PNG is rejected.
  assert.throws(
    () =>
      validateIncomingImages([
        { mediaType: 'image/png', data: Buffer.from('<svg onload=alert(1)>').toString('base64') },
      ]),
    (err) => err instanceof AppError && err.code === 'INVALID_IMAGE_PAYLOAD',
  );

  // Exceeding MAX_SEND_IMAGES is rejected.
  const five = Array.from({ length: MAX_SEND_IMAGES + 1 }, () => ({
    mediaType: 'image/png',
    data: ONE_PIXEL_PNG,
  }));
  assert.throws(
    () => validateIncomingImages(five),
    (err) => err instanceof AppError && err.code === 'TOO_MANY_IMAGES',
  );
});

test('persistValidatedImages writes 0600 files inside 0700 buckets, and readUserTurnImage blocks path escapes', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dodomux-uploads-test-'));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dodomux-outside-test-'));
  t.after(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  const validated = validateIncomingImages([{ mediaType: 'image/png', data: ONE_PIXEL_PNG }]);
  const written = await persistValidatedImages('session-alpha', validated, rootDir);
  assert.equal(written.length, 1);
  const savedPath = written[0]!;
  assert.equal(/\s/.test(savedPath), false);

  const fileStat = await fs.stat(savedPath);
  const bucketStat = await fs.stat(path.dirname(savedPath));
  assert.equal(fileStat.mode & 0o777, 0o600);
  assert.equal(bucketStat.mode & 0o777, 0o700);

  // Controlled upload path is readable.
  const loadedFromDisk = await readUserTurnImage({ path: savedPath }, rootDir);
  assert.equal(loadedFromDisk?.mediaType, 'image/png');
  assert.deepEqual(loadedFromDisk?.bytes, Buffer.from(ONE_PIXEL_PNG, 'base64'));

  // Inline base64 data URL is readable.
  const loadedInline = await readUserTurnImage({ data: `data:image/png;base64,${ONE_PIXEL_PNG}` }, rootDir);
  assert.equal(loadedInline?.mediaType, 'image/png');

  // Arbitrary host file outside `rootDir` is refused even if it is a real PNG.
  const outsidePng = path.join(outsideDir, 'secret.png');
  await fs.writeFile(outsidePng, Buffer.from(ONE_PIXEL_PNG, 'base64'));
  assert.equal(await readUserTurnImage({ path: outsidePng }, rootDir), null);

  // Symlink inside `rootDir` pointing outside `rootDir` is refused.
  const symlinkEscape = path.join(path.dirname(savedPath), 'escape.png');
  await fs.symlink(outsidePng, symlinkEscape);
  assert.equal(await readUserTurnImage({ path: symlinkEscape }, rootDir), null);

  // Expired files are pruned cleanly.
  const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await fs.utimes(savedPath, oldDate, oldDate);
  await fs.rm(symlinkEscape, { force: true });
  await pruneExpiredUploads(rootDir, Date.now());
  await assert.rejects(fs.stat(savedPath));
});
