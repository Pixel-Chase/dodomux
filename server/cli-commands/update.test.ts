import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  compareSemver,
  isAllowedBaseUrl,
  normalizeVersion,
  runUpdate,
  verifyChecksumText,
} from './update.js';

const plainColors = {
  info: (t: string) => t,
  ok: (t: string) => t,
  warn: (t: string) => t,
  err: (t: string) => t,
  bright: (t: string) => t,
  dim: (t: string) => t,
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dodo-update-test-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

function createManagedInstall(name: string, version: string): string {
  const root = path.join(tempRoot, name);
  const runtimeDir = path.join(root, 'releases', version, 'scripts');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, 'dodo-runtime.mjs'), `// version ${version}\n`);
  fs.symlinkSync(path.join('releases', version), path.join(root, 'current'));
  return root;
}

function buildReleaseArchive(mirrorDir: string, version: string, tamperChecksum = false): { archivePath: string; checksumPath: string } {
  const srcDir = path.join(tempRoot, `archive-src-${version}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(path.join(srcDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'dodomux', version }));
  fs.writeFileSync(path.join(srcDir, 'scripts', 'dodo-runtime.mjs'), `// version ${version}\n`);

  const versionDir = path.join(mirrorDir, `v${version}`);
  fs.mkdirSync(versionDir, { recursive: true });
  const artifact = `dodomux-server-${version}-linux-x64-node24.tar.gz`;
  const archivePath = path.join(versionDir, artifact);
  const tar = spawnSync('tar', ['-czf', archivePath, '-C', srcDir, '.'], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);

  const digest = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  const finalDigest = tamperChecksum ? `${digest.slice(0, 63)}${digest.endsWith('0') ? '1' : '0'}` : digest;
  const checksumPath = `${archivePath}.sha256`;
  fs.writeFileSync(checksumPath, `${finalDigest}  ${artifact}\n`);
  return { archivePath, checksumPath };
}

async function startMirrorServer(latestTag: string, mirrorDir: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/releases/latest') {
      res.writeHead(302, { location: `/releases/tag/${latestTag}` });
      res.end();
      return;
    }
    if (reqUrl.pathname.startsWith('/releases/tag/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (reqUrl.pathname.startsWith('/releases/download/')) {
      const relPath = reqUrl.pathname.slice('/releases/download/'.length);
      const filePath = path.join(mirrorDir, relPath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        res.writeHead(200);
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('semver parsing, normalization, and URL allowlist enforce safe inputs', () => {
  assert.equal(normalizeVersion('v2.0.1'), '2.0.1');
  assert.equal(normalizeVersion('2.0.0'), '2.0.0');
  assert.equal(normalizeVersion('2.0.0-beta.1'), null);
  assert.equal(normalizeVersion('not-a-version'), null);
  assert.equal(compareSemver('2.0.1', '2.0.0'), 1);
  assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
  assert.equal(compareSemver('1.9.9', '2.0.0'), -1);

  assert.equal(isAllowedBaseUrl('https://github.com/Pixel-Chase/dodomux'), true);
  assert.equal(isAllowedBaseUrl('http://127.0.0.1:8080/mirror'), true);
  assert.equal(isAllowedBaseUrl('file:///tmp/mirror'), true);
  assert.equal(isAllowedBaseUrl('http://example.com/mirror'), false);
  assert.equal(isAllowedBaseUrl('ftp://example.com/mirror'), false);
});

test('dodo update refuses non-managed source checkouts', async () => {
  const code = await runUpdate(
    {},
    {
      currentVersion: '2.0.0',
      colors: plainColors,
      env: {},
      platform: 'linux',
      arch: 'x64',
    },
  );
  assert.equal(code, 1);
});

test('dodo update downloads, verifies sha256, atomically switches current, and restarts service', async () => {
  const installRoot = createManagedInstall('managed-upgrade', '2.0.0');
  const mirrorDir = path.join(tempRoot, 'mirror-upgrade');
  buildReleaseArchive(mirrorDir, '2.0.1');

  const mirror = await startMirrorServer('v2.0.1', mirrorDir);
  let restartedRoot: string | null = null;
  try {
    // --check should not touch releases or current
    const checkCode = await runUpdate(
      { check: true },
      {
        currentVersion: '2.0.0',
        colors: plainColors,
        env: { DODOMUX_INSTALL_ROOT: installRoot, DODOMUX_REPOSITORY: mirror.baseUrl },
        platform: 'linux',
        arch: 'x64',
        restartService: (root) => {
          restartedRoot = root;
          return { ok: true, detail: 'restarted' };
        },
      },
    );
    assert.equal(checkCode, 0);
    assert.equal(fs.readlinkSync(path.join(installRoot, 'current')), path.join('releases', '2.0.0'));
    assert.equal(restartedRoot, null);

    // Full update should install 2.0.1, switch current, and trigger restart
    const updateCode = await runUpdate(
      {},
      {
        currentVersion: '2.0.0',
        colors: plainColors,
        env: { DODOMUX_INSTALL_ROOT: installRoot, DODOMUX_REPOSITORY: mirror.baseUrl },
        platform: 'linux',
        arch: 'x64',
        restartService: (root) => {
          restartedRoot = root;
          return { ok: true, detail: 'restarted' };
        },
      },
    );
    assert.equal(updateCode, 0);
    assert.equal(fs.readlinkSync(path.join(installRoot, 'current')), path.join('releases', '2.0.1'));
    assert.equal(restartedRoot, installRoot);
    assert.match(
      fs.readFileSync(path.join(installRoot, 'current', 'scripts', 'dodo-runtime.mjs'), 'utf8'),
      /version 2\.0\.1/,
    );

    // Rollback to existing 2.0.0 reuses cached payload without hitting mirror download
    const rollbackCode = await runUpdate(
      { targetVersion: 'v2.0.0' },
      {
        currentVersion: '2.0.1',
        colors: plainColors,
        env: { DODOMUX_INSTALL_ROOT: installRoot, DODOMUX_REPOSITORY: mirror.baseUrl },
        platform: 'linux',
        arch: 'x64',
        restartService: () => ({ ok: true, detail: 'restarted' }),
      },
    );
    assert.equal(rollbackCode, 0);
    assert.equal(fs.readlinkSync(path.join(installRoot, 'current')), path.join('releases', '2.0.0'));
  } finally {
    await mirror.close();
  }
});

test('dodo update aborts cleanly on checksum mismatch without touching current', async () => {
  const installRoot = createManagedInstall('managed-bad-sha', '2.0.0');
  const mirrorDir = path.join(tempRoot, 'mirror-bad-sha');
  buildReleaseArchive(mirrorDir, '2.0.2', true);

  const mirror = await startMirrorServer('v2.0.2', mirrorDir);
  try {
    const code = await runUpdate(
      {},
      {
        currentVersion: '2.0.0',
        colors: plainColors,
        env: { DODOMUX_INSTALL_ROOT: installRoot, DODOMUX_REPOSITORY: mirror.baseUrl },
        platform: 'linux',
        arch: 'x64',
        restartService: () => ({ ok: true, detail: 'restarted' }),
      },
    );
    assert.equal(code, 1);
    assert.equal(fs.readlinkSync(path.join(installRoot, 'current')), path.join('releases', '2.0.0'));
    assert.equal(fs.existsSync(path.join(installRoot, 'releases', '2.0.2')), false);
  } finally {
    await mirror.close();
  }
});

test('verifyChecksumText rejects missing or mismatched digests', () => {
  const payload = path.join(tempRoot, 'sample.tar.gz');
  fs.writeFileSync(payload, 'hello dodomux');
  const validDigest = crypto.createHash('sha256').update('hello dodomux').digest('hex');

  assert.doesNotThrow(() => verifyChecksumText(`${validDigest}  sample.tar.gz\n`, payload));
  assert.throws(() => verifyChecksumText(`${'0'.repeat(64)}  sample.tar.gz\n`, payload), /Checksum verification failed/);
  assert.throws(() => verifyChecksumText(`${validDigest}  other.tar.gz\n`, payload), /Invalid checksum file/);
});
