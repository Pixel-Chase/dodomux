import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const installerPath = path.join(process.cwd(), 'install.sh');

/** A release payload whose runtime records how the launcher invoked it. */
async function createReleaseFixture(root: string, version: string, checksum: 'valid' | 'invalid' = 'valid') {
  const payload = path.join(root, `payload-${version}`);
  const releases = path.join(root, 'releases');
  const release = path.join(releases, `v${version}`);
  const artifact = `dodomux-server-${version}-linux-x64-node24.tar.gz`;
  await fs.mkdir(path.join(payload, 'scripts'), { recursive: true });
  await fs.mkdir(release, { recursive: true });
  await fs.writeFile(path.join(payload, 'scripts', 'dodo-runtime.mjs'), [
    "import fs from 'node:fs';",
    'fs.appendFileSync(process.env.DODOMUX_TEST_CAPTURE, JSON.stringify({',
    `  version: ${JSON.stringify(version)},`,
    '  args: process.argv.slice(2),',
    '  installRoot: process.env.DODOMUX_INSTALL_ROOT,',
    "}) + '\\n');",
  ].join('\n'));

  const archivePath = path.join(release, artifact);
  const tar = spawnSync('tar', ['-czf', archivePath, '-C', payload, '.'], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const digest = createHash('sha256').update(await fs.readFile(archivePath)).digest('hex');
  await fs.writeFile(`${archivePath}.sha256`, `${checksum === 'valid' ? digest : '0'.repeat(64)}  ${artifact}\n`);
  return releases;
}

/** A Node.js "binary" that reports 24.23.0 and otherwise runs the test runner's Node. */
async function createFakeNode(directory: string): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  const nodePath = path.join(directory, 'node');
  await fs.writeFile(nodePath, [
    '#!/bin/sh',
    'if [ "${1:-}" = "-p" ]; then printf "%s\\n" "24.23.0"; exit 0; fi',
    `exec ${JSON.stringify(process.execPath)} "$@"`,
  ].join('\n'), { mode: 0o755 });
  return nodePath;
}

async function createNodeDistFixture(root: string) {
  const version = '24.23.0';
  const directoryName = `node-v${version}-linux-x64`;
  const payloadParent = path.join(root, 'node-payload');
  const base = path.join(root, 'node-release');
  const archive = `${directoryName}.tar.xz`;
  await createFakeNode(path.join(payloadParent, directoryName, 'bin'));
  await fs.mkdir(base, { recursive: true });
  const archivePath = path.join(base, archive);
  const tar = spawnSync('tar', ['-cJf', archivePath, '-C', payloadParent, directoryName], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const digest = createHash('sha256').update(await fs.readFile(archivePath)).digest('hex');
  await fs.writeFile(path.join(base, 'SHASUMS256.txt'), `${digest}  ${archive}\n`);
  return base;
}

type Fixture = { root: string; home: string; capture: string; env: NodeJS.ProcessEnv };

async function createFixture(prefix: string): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  await fs.mkdir(home, { recursive: true });
  const capture = path.join(root, 'capture.jsonl');
  return {
    root,
    home,
    capture,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      DODOMUX_TEST_CAPTURE: capture,
    },
  };
}

function install(env: NodeJS.ProcessEnv, args: string[] = []): SpawnSyncReturns<string> {
  return spawnSync('sh', [installerPath, ...args], { encoding: 'utf8', env });
}

async function readCaptures(capture: string): Promise<Array<{ version: string; args: string[]; installRoot: string }>> {
  try {
    return (await fs.readFile(capture, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('install.sh verifies a pinned release, activates it, and creates a working dodo launcher', async (t) => {
  const fx = await createFixture('dodomux-install-');
  t.after(() => fs.rm(fx.root, { recursive: true, force: true }));
  const releases = await createReleaseFixture(fx.root, '9.9.9');
  const env = {
    ...fx.env,
    DODOMUX_VERSION: '9.9.9',
    DODOMUX_RELEASE_BASE_URL: `file://${releases}`,
    DODOMUX_NODE: await createFakeNode(path.join(fx.root, 'node-bin')),
  };

  const first = install(env);
  assert.equal(first.status, 0, first.stderr);
  const installRoot = path.join(fx.home, '.dodomux');
  assert.equal((await fs.stat(installRoot)).mode & 0o777, 0o700);
  assert.equal(await fs.readlink(path.join(installRoot, 'current')), 'releases/9.9.9');
  assert.match(first.stdout, /dodo setup/);

  const launcher = path.join(fx.home, '.local', 'bin', 'dodo');
  assert.match(await fs.readFile(launcher, 'utf8'), /^# dodomux-launcher/m);
  const run = spawnSync(launcher, ['status', '--yes'], { encoding: 'utf8', env: fx.env });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(await readCaptures(fx.capture), [{ version: '9.9.9', args: ['status', '--yes'], installRoot }]);

  // Re-running reuses the verified payload without downloading.
  await fs.rm(path.join(releases, 'v9.9.9'), { recursive: true, force: true });
  const second = install(env);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /Reusing verified DodoMux 9\.9\.9 payload/);
});

test('install.sh upgrades by switching current and restarts an installed service through the launcher', async (t) => {
  const fx = await createFixture('dodomux-upgrade-');
  t.after(() => fs.rm(fx.root, { recursive: true, force: true }));
  const nodeBin = await createFakeNode(path.join(fx.root, 'node-bin'));
  await createReleaseFixture(fx.root, '1.0.0');
  const releases = await createReleaseFixture(fx.root, '1.1.0');
  const base = { ...fx.env, DODOMUX_RELEASE_BASE_URL: `file://${releases}`, DODOMUX_NODE: nodeBin };

  assert.equal(install({ ...base, DODOMUX_VERSION: '1.0.0' }).status, 0);
  const unit = path.join(fx.home, '.config', 'systemd', 'user', 'dodomux.service');
  await fs.mkdir(path.dirname(unit), { recursive: true });
  await fs.writeFile(unit, '[Service]\n');

  const upgrade = install({ ...base, DODOMUX_VERSION: '1.1.0' });
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(await fs.readlink(path.join(fx.home, '.dodomux', 'current')), 'releases/1.1.0');
  // The previous release stays available for a manual rollback.
  await fs.access(path.join(fx.home, '.dodomux', 'releases', '1.0.0', 'scripts', 'dodo-runtime.mjs'));
  const calls = await readCaptures(fx.capture);
  assert.deepEqual(calls.at(-1)?.args, ['service', 'install']);
  assert.equal(calls.at(-1)?.version, '1.1.0');
});

test('install.sh installs a private Node.js 24 runtime instead of using the system Node.js', async (t) => {
  const fx = await createFixture('dodomux-node-');
  t.after(() => fs.rm(fx.root, { recursive: true, force: true }));
  const releases = await createReleaseFixture(fx.root, '9.9.7');
  const nodeBase = await createNodeDistFixture(fx.root);

  const result = install({
    ...fx.env,
    DODOMUX_VERSION: '9.9.7',
    DODOMUX_RELEASE_BASE_URL: `file://${releases}`,
    DODOMUX_NODE_BASE_URL: `file://${nodeBase}`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /private Node\.js 24\.23\.0 runtime/);
  const privateNode = path.join(fx.home, '.dodomux', 'runtime', 'node-v24.23.0', 'bin', 'node');
  await fs.access(privateNode);
  assert.match(await fs.readFile(path.join(fx.home, '.local', 'bin', 'dodo'), 'utf8'), new RegExp(privateNode.replaceAll('/', '\\/')));
});

test('install.sh rejects a checksum mismatch, foreign launchers, arguments and unsafe roots', async (t) => {
  const fx = await createFixture('dodomux-reject-');
  t.after(() => fs.rm(fx.root, { recursive: true, force: true }));
  const nodeBin = await createFakeNode(path.join(fx.root, 'node-bin'));

  const bad = await createReleaseFixture(path.join(fx.root, 'bad'), '9.9.8', 'invalid');
  const mismatch = install({ ...fx.env, DODOMUX_VERSION: '9.9.8', DODOMUX_RELEASE_BASE_URL: `file://${bad}`, DODOMUX_NODE: nodeBin });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /checksum verification failed/);
  await assert.rejects(fs.access(path.join(fx.home, '.dodomux', 'releases', '9.9.8')));

  const releases = await createReleaseFixture(fx.root, '9.9.6');
  const env = { ...fx.env, DODOMUX_VERSION: '9.9.6', DODOMUX_RELEASE_BASE_URL: `file://${releases}`, DODOMUX_NODE: nodeBin };

  const withArgs = install(env, ['--port', '3010']);
  assert.notEqual(withArgs.status, 0);
  assert.match(withArgs.stderr, /takes no arguments/);

  const foreign = path.join(fx.home, '.local', 'bin', 'dodo');
  await fs.mkdir(path.dirname(foreign), { recursive: true });
  await fs.writeFile(foreign, '#!/bin/sh\necho somebody else\n', { mode: 0o755 });
  const clash = install(env);
  assert.notEqual(clash.status, 0);
  assert.match(clash.stderr, /was not created by DodoMux/);
  assert.equal(await fs.readFile(foreign, 'utf8'), '#!/bin/sh\necho somebody else\n');
  await fs.rm(foreign);

  for (const [name, setup, suffix] of [
    ['symlink', (target: string) => fs.symlink(path.join(fx.root, 'missing'), target), ''],
    ['file', (target: string) => fs.writeFile(target, 'not a directory'), ''],
    ['symlink-trailing-slash', async (target: string) => {
      await fs.mkdir(`${target}-target`);
      await fs.symlink(`${target}-target`, target);
    }, '/'],
  ] as const) {
    const unsafeRoot = path.join(fx.root, name);
    await setup(unsafeRoot);
    const result = install({ ...env, DODOMUX_INSTALL_ROOT: `${unsafeRoot}${suffix}` });
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /ordinary directory/, name);
  }
});
