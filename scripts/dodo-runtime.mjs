#!/usr/bin/env node

/**
 * Entry point of a DodoMux release payload (`~/.dodomux/current/scripts/dodo-runtime.mjs`).
 *
 * The release bundles native modules (better-sqlite3, node-pty) built
 * for Linux x64 and Node.js 24, so it refuses any other runtime before loading
 * them. Configuration is read by the CLI itself from DODOMUX_ENV_FILE
 * (default ~/.dodomux/dodomux.env).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function runDodoRuntime({
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.versions.node,
  cliArgs = process.argv.slice(2),
  importCli = () => import('../dist-server/server/cli.js'),
} = {}) {
  if (platform !== 'linux' || arch !== 'x64' || nodeVersion.split('.')[0] !== '24') {
    throw new Error(
      `This DodoMux release requires Linux x64 with Node.js 24; received ${platform} ${arch} Node.js ${nodeVersion}. ` +
        'Use the `dodo` launcher created by install.sh, which runs the bundled private Node.js 24.',
    );
  }

  const cli = await importCli();
  if (typeof cli.runDodoCli !== 'function') {
    throw new Error('DodoMux CLI entrypoint is unavailable.');
  }
  await cli.runDodoCli(cliArgs);
}

function isMainEntry(argvPath) {
  if (!argvPath) return false;
  const resolvedArgv = path.resolve(argvPath);
  const modulePath = fileURLToPath(import.meta.url);
  if (resolvedArgv === modulePath) return true;
  try {
    return fs.realpathSync(resolvedArgv) === fs.realpathSync(modulePath);
  } catch {
    return false;
  }
}

if (isMainEntry(process.argv[1])) {
  runDodoRuntime().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
