#!/usr/bin/env node
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET_NODE_MAJOR = 24;
const TARGET_NODE_VERSION = [24, 23, 0];
const TARGET_GLIBC_VERSION = [2, 35, 0];
const TARGET_PLATFORM = 'linux';
const TARGET_ARCH = 'x64';
const NATIVE_MODULES = ['better-sqlite3', 'node-pty'];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const RUNTIME_ENTRY = 'scripts/dodo-runtime.mjs';
const CLI_ENTRY = 'dist-server/server/cli.js';

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/u.exec(value || '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)] : null;
}

function isAtLeastVersion(actual, minimum) {
  return actual.some((part, index) => (
    part > minimum[index] &&
    actual.slice(0, index).every((value, prior) => value === minimum[prior])
  )) || actual.every((part, index) => part === minimum[index]);
}

function assertTargetEnvironment() {
  if (process.platform !== TARGET_PLATFORM) {
    throw new Error(`Server bundles must be built on ${TARGET_PLATFORM}; received ${process.platform}.`);
  }
  if (process.arch !== TARGET_ARCH) {
    throw new Error(`Server bundles must be built for ${TARGET_ARCH}; received ${process.arch}.`);
  }

  const nodeVersion = parseVersion(process.versions.node);
  if (
    !nodeVersion ||
    nodeVersion[0] !== TARGET_NODE_MAJOR ||
    !isAtLeastVersion(nodeVersion, TARGET_NODE_VERSION)
  ) {
    throw new Error(
      `Server bundles require Node.js ${TARGET_NODE_VERSION.join('.')} or newer within the ${TARGET_NODE_MAJOR}.x line; received ${process.versions.node}.`,
    );
  }

  const glibcVersion = process.report?.getReport?.().header?.glibcVersionRuntime;
  const parsedGlibcVersion = parseVersion(glibcVersion);
  if (
    !parsedGlibcVersion ||
    parsedGlibcVersion[0] !== TARGET_GLIBC_VERSION[0] ||
    parsedGlibcVersion[1] !== TARGET_GLIBC_VERSION[1]
  ) {
    throw new Error(
      `Server bundles must be built on glibc ${TARGET_GLIBC_VERSION.slice(0, 2).join('.')} exactly; received ${glibcVersion || 'unknown'}.`,
    );
  }
}

function sourceDateEpoch() {
  const value = process.env.SOURCE_DATE_EPOCH;
  if (value === undefined) return '0';
  if (!/^\d+$/.test(value)) {
    throw new Error('SOURCE_DATE_EPOCH must be a non-negative integer number of seconds.');
  }
  return value;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: 'inherit',
      ...options,
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

function capture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'inherit'],
      ...options,
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

async function isElfFile(filePath) {
  const handle = await fs.open(filePath, 'r');
  try {
    const magic = Buffer.alloc(4);
    const { bytesRead } = await handle.read(magic, 0, magic.length, 0);
    return bytesRead === 4 && magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } finally {
    await handle.close();
  }
}

async function collectElfFiles(directory) {
  const files = [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectElfFiles(entryPath));
    } else if (entry.isFile() && await isElfFile(entryPath)) {
      files.push(entryPath);
    }
  }
  return files;
}

async function auditGlibcRequirements(stageDir) {
  const elfFiles = await collectElfFiles(path.join(stageDir, 'node_modules', NATIVE_MODULES[0]));
  for (const moduleName of NATIVE_MODULES.slice(1)) {
    elfFiles.push(...await collectElfFiles(path.join(stageDir, 'node_modules', moduleName)));
  }
  for (const filePath of elfFiles) {
    const versionInfo = await capture('readelf', ['--version-info', '--wide', filePath]);
    for (const match of versionInfo.matchAll(/\bGLIBC_(\d+)\.(\d+)(?:\.(\d+))?\b/gu)) {
      const required = [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
      if (!isAtLeastVersion(TARGET_GLIBC_VERSION, required)) {
        throw new Error(
          `${path.relative(stageDir, filePath)} requires GLIBC_${required.join('.')}, newer than the supported ${TARGET_GLIBC_VERSION.slice(0, 2).join('.')} floor.`,
        );
      }
    }
  }
  console.log(`Audited glibc symbol requirements for ${elfFiles.length} produced native files.`);
}

// Release targets are glibc-only (install.sh refuses musl systems), so optional
// platform packages built for musl are never loadable and only inflate the archive.
const MUSL_ONLY_PACKAGE = /-(?:linux-x64-musl|linuxmusl-x64)$/u;

async function pruneMuslOnlyPackages(stageDir) {
  const nodeModules = path.join(stageDir, 'node_modules');
  const removed = [];
  for (const entry of await fs.readdir(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidates = entry.name.startsWith('@')
      ? (await fs.readdir(path.join(nodeModules, entry.name))).map((name) => `${entry.name}/${name}`)
      : [entry.name];
    for (const name of candidates) {
      if (MUSL_ONLY_PACKAGE.test(name)) {
        await fs.rm(path.join(nodeModules, name), { recursive: true, force: true });
        removed.push(name);
      }
    }
  }
  console.log(`Pruned musl-only packages: ${removed.length > 0 ? removed.join(', ') : '(none)'}`);
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function assertNoImagePng(directory, label) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  if (entries.some((entry) => entry.name === 'image.png')) {
    throw new Error(`image.png must not appear in ${label}.`);
  }
}

async function assertArchiveLayout(archivePath, bundleName) {
  const [stdout, verbose] = await Promise.all([
    capture('tar', ['-tzf', archivePath]),
    capture('tar', ['-tvzf', archivePath]),
  ]);
  const entries = stdout.trim().split('\n').filter(Boolean);
  const required = [
    './package.json',
    `./${RUNTIME_ENTRY}`,
    `./${CLI_ENTRY}`,
  ];
  const unsafeEntry = entries.some((entry) => (
    entry.includes('image.png') ||
    entry.startsWith('/') ||
    entry.split('/').includes('..') ||
    !entry.startsWith('./')
  ));
  const unsafeMetadata = verbose.trim().split('\n').filter(Boolean).some((line) => {
    const mode = line.split(/\s+/u, 1)[0] || '';
    return !['-', 'd', 'l', 'h'].includes(mode[0]) || mode[5] === 'w' || mode[8] === 'w';
  });
  if (unsafeEntry || unsafeMetadata || required.some((entry) => !entries.includes(entry))) {
    throw new Error('Server archive has an unsafe or incomplete layout.');
  }

  const checksum = await fs.readFile(`${archivePath}.sha256`, 'utf8');
  if (!new RegExp(`^[a-f0-9]{64}  ${bundleName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\n$`, 'u').test(checksum)) {
    throw new Error('Server archive checksum has an invalid canonical shape.');
  }
}

async function validateRequiredInputs(relativePaths) {
  const missing = [];
  for (const relativePath of relativePaths) {
    if (!(await pathExists(path.join(rootDir, relativePath)))) {
      missing.push(relativePath);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Required server bundle inputs are missing: ${missing.join(', ')}`);
  }
}

async function copyRequired(stageDir, relativePath) {
  await fs.cp(
    path.join(rootDir, relativePath),
    path.join(stageDir, relativePath),
    { recursive: true },
  );
}

async function writeInstallPackageJson(stageDir, packageJson) {
  const stagedPackageJson = {
    ...packageJson,
    scripts: {},
  };
  await fs.writeFile(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify(stagedPackageJson, null, 2)}\n`,
    'utf8',
  );
}

async function writeRuntimePackageJson(stageDir, packageJson) {
  const runtimePackageJson = {
    name: 'dodomux-server',
    version: packageJson.version,
    private: true,
    description: 'DodoMux server runtime',
    type: 'module',
    main: 'dist-server/server/index.js',
    bin: {
      dodo: RUNTIME_ENTRY,
    },
    engines: {
      node: '>=24.23.0 <25',
    },
    scripts: {
      start: `node ${RUNTIME_ENTRY} start`,
    },
    dependencies: packageJson.dependencies,
    license: packageJson.license,
  };
  await fs.writeFile(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify(runtimePackageJson, null, 2)}\n`,
    'utf8',
  );
}


function sha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function smokeNativeRuntime(stageDir) {
  const smokeSource = `
    import { createRequire } from 'node:module';

    const require = createRequire(import.meta.url);
    const Database = require('better-sqlite3');
    const pty = require('node-pty');

    const database = new Database(':memory:');
    const result = database.prepare('SELECT 22 AS value').get();
    database.close();
    if (result.value !== 22) throw new Error('better-sqlite3 query failed.');

    await new Promise((resolve, reject) => {
      const terminal = pty.spawn(process.execPath, ['-e', 'process.exit(0)'], {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: process.cwd(),
        env: process.env,
      });
      const timeout = setTimeout(() => {
        terminal.kill();
        reject(new Error('node-pty child timed out.'));
      }, 5_000);
      terminal.onExit(({ exitCode }) => {
        clearTimeout(timeout);
        if (exitCode === 0) resolve();
        else reject(new Error(\`node-pty child exited with code \${exitCode}.\`));
      });
    });
  `;
  await run(process.execPath, ['--input-type=module', '--eval', smokeSource], { cwd: stageDir });
}

async function createDeterministicArchive(stageDir, archivePath, epoch) {
  const tarPath = archivePath.slice(0, -3);
  await fs.rm(tarPath, { force: true });
  await fs.rm(archivePath, { force: true });

  await run('tar', [
    '--format=gnu',
    '--sort=name',
    `--mtime=@${epoch}`,
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '--mode=ugo+rwX,go-w',
    '-cf',
    tarPath,
    '-C',
    stageDir,
    '.',
  ]);
  await run('gzip', ['--no-name', '--force', tarPath]);
}

assertTargetEnvironment();

const packageJson = JSON.parse(
  await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'),
);
const version = packageJson.version;
const bundleName = `dodomux-server-${version}-linux-x64-node24.tar.gz`;
const bundleRoot = path.join(rootDir, 'release', 'server');
const stageDir = path.join(bundleRoot, `.stage-${version}`);
const archivePath = path.join(bundleRoot, bundleName);
const checksumPath = `${archivePath}.sha256`;
const buildInputs = [
  'install.sh',
  'dist',
  'dist-server',
  'public',
  'shared',
  'package-lock.json',
  'scripts/fix-node-pty.js',
  RUNTIME_ENTRY,
  'README.md',
  'docs/INSTALL.md',
  'docs/DEPLOY.md',
  'docs/SELF-HOST.md',
  'LICENSE',
  'NOTICE',
];

await validateRequiredInputs(buildInputs);
if (buildInputs.includes('image.png')) {
  throw new Error('image.png must not be a server bundle input.');
}
await fs.mkdir(bundleRoot, { recursive: true });
await fs.rm(stageDir, { recursive: true, force: true });
await fs.rm(archivePath, { force: true });
await fs.rm(checksumPath, { force: true });
await fs.mkdir(stageDir, { recursive: true });

try {
  for (const relativePath of buildInputs) {
    await copyRequired(stageDir, relativePath);
  }
  await assertNoImagePng(stageDir, 'the server bundle stage');
  await fs.access(path.join(stageDir, CLI_ENTRY));
  await writeInstallPackageJson(stageDir, packageJson);


  console.log('Installing production server dependencies into bundle stage...');
  await run('npm', ['ci', '--omit=dev'], {
    cwd: stageDir,
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
    },
  });

  console.log(`Rebuilding ${NATIVE_MODULES.join(', ')} from source for Node.js ${TARGET_NODE_MAJOR}...`);
  await run('npm', ['rebuild', '--omit=dev', '--build-from-source', ...NATIVE_MODULES], {
    cwd: stageDir,
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      npm_config_build_from_source: 'true',
    },
  });

  await run(process.execPath, ['scripts/fix-node-pty.js'], { cwd: stageDir });
  await pruneMuslOnlyPackages(stageDir);
  await auditGlibcRequirements(stageDir);
  await smokeNativeRuntime(stageDir);

  await fs.rm(path.join(stageDir, 'package-lock.json'), { force: true });
  await fs.rm(path.join(stageDir, 'scripts', 'fix-node-pty.js'), { force: true });
  await fs.chmod(path.join(stageDir, 'install.sh'), 0o755);
  await fs.chmod(path.join(stageDir, RUNTIME_ENTRY), 0o755);
  await writeRuntimePackageJson(stageDir, packageJson);
  // The staged payload must answer through the same entry point install.sh launches.
  const reportedVersion = (await capture(process.execPath, [RUNTIME_ENTRY, 'version'], { cwd: stageDir })).trim();
  if (reportedVersion !== version) {
    throw new Error(`Staged runtime reports version ${reportedVersion || '(none)'}, expected ${version}.`);
  }

  await createDeterministicArchive(stageDir, archivePath, sourceDateEpoch());
  const digest = await sha256(archivePath);
  await fs.writeFile(checksumPath, `${digest}  ${bundleName}\n`, 'utf8');
  await assertArchiveLayout(archivePath, bundleName);
} catch (error) {
  await fs.rm(archivePath, { force: true });
  await fs.rm(checksumPath, { force: true });
  throw error;
} finally {
  await fs.rm(stageDir, { recursive: true, force: true });
}

const size = (await fs.stat(archivePath)).size / 1024 / 1024;
console.log(`Wrote ${path.relative(rootDir, archivePath)} (${size.toFixed(1)} MB)`);
console.log(`Wrote ${path.relative(rootDir, checksumPath)}`);