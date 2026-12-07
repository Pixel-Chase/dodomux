import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkoutRoot = path.dirname(serverDir);
const INSTALLED_ORIGIN = 'https://installed.example.test';

/** PUBLIC_ORIGIN and DATABASE_PATH as a fresh process sees them after importing `loadEnvPath`. */
async function loadedEnv(
  loadEnvPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ origin: string | null; databasePath: string | null }> {
  const script = `await import(${JSON.stringify(path.resolve(loadEnvPath))});
process.stdout.write(JSON.stringify({ origin: process.env.PUBLIC_ORIGIN ?? null, databasePath: process.env.DATABASE_PATH ?? null }));`;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 10_000 });
  return JSON.parse(stdout) as { origin: string | null; databasePath: string | null };
}

test('a source checkout uses only its own configuration and database', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dodomux-load-env-'));
  try {
    const home = path.join(root, 'home');
    await mkdir(path.join(home, '.dodomux'), { recursive: true });
    await writeFile(path.join(home, '.dodomux', 'dodomux.env'), `PUBLIC_ORIGIN=${INSTALLED_ORIGIN}\n`, 'utf8');

    // The installed layout: <app>/dist-server/server/load-env.js.
    const compiled = path.join(root, 'app', 'dist-server', 'server');
    await mkdir(path.join(compiled, 'utils'), { recursive: true });
    await copyFile(path.join(serverDir, 'load-env.js'), path.join(compiled, 'load-env.js'));
    await copyFile(path.join(serverDir, 'utils', 'runtime-paths.js'), path.join(compiled, 'utils', 'runtime-paths.js'));

    const { PUBLIC_ORIGIN: _origin, DODOMUX_ENV_FILE: _file, DATABASE_PATH: _database, ...inherited } = process.env;
    const env = { ...inherited, HOME: home };
    const installed = path.join(compiled, 'load-env.js');
    const source = path.join(serverDir, 'load-env.js');

    assert.deepEqual(await loadedEnv(installed, env), {
      origin: INSTALLED_ORIGIN,
      databasePath: path.join(home, '.dodomux', 'dodomux.db'),
    });
    const development = await loadedEnv(source, env);
    assert.notEqual(development.origin, INSTALLED_ORIGIN, 'the installed service configuration is not read');
    assert.equal(development.databasePath, path.join(checkoutRoot, '.dodomux-dev', 'dodomux.db'));

    // The installed service names its file with DODOMUX_ENV_FILE (systemd unit);
    // a source checkout ignores that too.
    const explicit = path.join(root, 'explicit.env');
    await writeFile(explicit, 'PUBLIC_ORIGIN=https://explicit.example.test\n', 'utf8');
    assert.equal((await loadedEnv(installed, { ...env, DODOMUX_ENV_FILE: explicit })).origin, 'https://explicit.example.test');
    assert.notEqual((await loadedEnv(source, { ...env, DODOMUX_ENV_FILE: explicit })).origin, 'https://explicit.example.test');

    // An explicit DATABASE_PATH (as tests set) still wins in both layouts.
    const override = path.join(root, 'override.db');
    assert.equal((await loadedEnv(source, { ...env, DATABASE_PATH: override })).databasePath, override);
    assert.equal((await loadedEnv(installed, { ...env, DATABASE_PATH: override })).databasePath, override);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
