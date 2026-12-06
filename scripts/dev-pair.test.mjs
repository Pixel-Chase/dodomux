import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import {
  parseDevPairArgs,
  resolveDevPairOrigin,
  runDevPair,
} from './dev-pair.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEV_PAIR_SCRIPT = path.join(REPO_ROOT, 'scripts', 'dev-pair.mjs');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

test('parseDevPairArgs parses flags and options', () => {
  assert.deepEqual(parseDevPairArgs([]), {
    origin: undefined,
    port: undefined,
    qr: true,
    help: false,
  });

  assert.deepEqual(
    parseDevPairArgs(['--', '--origin', 'https://dev.example.com', '-p', '3100', '--no-qr']),
    {
      origin: 'https://dev.example.com',
      port: '3100',
      qr: false,
      help: false,
    },
  );

  assert.deepEqual(
    parseDevPairArgs(['--origin=http://localhost:4000', '--port=4000', '-h']),
    {
      origin: 'http://localhost:4000',
      port: '4000',
      qr: true,
      help: true,
    },
  );
});

test('parseDevPairArgs rejects unknown options and missing values', () => {
  assert.throws(() => parseDevPairArgs(['--unknown']), /Unknown argument/);
  assert.throws(() => parseDevPairArgs(['--origin']), /requires a URL value/);
  assert.throws(() => parseDevPairArgs(['--origin', '--no-qr']), /requires a URL value/);
  assert.throws(() => parseDevPairArgs(['--port']), /requires a port number/);
  assert.throws(() => parseDevPairArgs(['-p3000']), /Unknown argument/);
});

test('resolveDevPairOrigin resolves local dev, PUBLIC_ORIGIN, and --origin precedence', () => {
  assert.deepEqual(resolveDevPairOrigin({}, {}), {
    origin: 'http://localhost:3000',
    source: 'local-dev',
  });

  assert.deepEqual(resolveDevPairOrigin({ PORT: '3456' }, {}), {
    origin: 'http://localhost:3456',
    source: 'local-dev',
  });

  assert.deepEqual(resolveDevPairOrigin({ PORT: '3456' }, { port: '4001' }), {
    origin: 'http://localhost:4001',
    source: 'local-dev',
  });

  assert.deepEqual(
    resolveDevPairOrigin({ PUBLIC_ORIGIN: 'https://tunnel.example.com/' }, { port: '4001' }),
    {
      origin: 'https://tunnel.example.com',
      source: 'PUBLIC_ORIGIN',
    },
  );

  assert.deepEqual(
    resolveDevPairOrigin(
      { PUBLIC_ORIGIN: 'https://tunnel.example.com' },
      { origin: 'https://override.example.com:8443/' },
    ),
    {
      origin: 'https://override.example.com:8443',
      source: 'cli-option',
    },
  );
});

test('resolveDevPairOrigin rejects invalid ports and non-origin URLs', () => {
  assert.throws(() => resolveDevPairOrigin({ PORT: '0' }, {}), /between 1 and 65535/);
  assert.throws(() => resolveDevPairOrigin({}, { port: '70000' }), /between 1 and 65535/);
  assert.throws(() => resolveDevPairOrigin({}, { port: 'abc' }), /between 1 and 65535/);
  assert.throws(() => resolveDevPairOrigin({}, { origin: 'not-a-url' }), /not a valid URL/);
  assert.throws(() => resolveDevPairOrigin({}, { origin: 'ftp://localhost:3000' }), /http:\/\/ or https:\/\//);
  assert.throws(
    () => resolveDevPairOrigin({}, { origin: 'https://example.com/subpath' }),
    /must be an origin only/,
  );
  assert.throws(
    () => resolveDevPairOrigin({}, { origin: 'https://example.com?foo=bar' }),
    /must be an origin only/,
  );
});

test('runDevPair refuses NODE_ENV=production before touching env or database', async () => {
  await assert.rejects(
    runDevPair({
      args: ['--no-qr'],
      env: { NODE_ENV: 'production' },
    }),
    /local development only/i,
  );
});

test('dev-pair CLI issues a verifiable pairing token in an isolated SQLite database', () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'dodo-dev-pair-'));
  const dbPath = path.join(tempRoot, 'dodomux.db');

  try {
    const result = spawnSync(TSX_BIN, [DEV_PAIR_SCRIPT, '--no-qr'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        HOME: tempRoot,
        DODOMUX_ENV_FILE: '',
        PUBLIC_ORIGIN: '',
        RP_ID: '',
        PORT: '3456',
        DATABASE_PATH: dbPath,
      },
      encoding: 'utf8',
      timeout: 15_000,
    });

    assert.equal(result.status, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
    assert.match(result.stdout, /DEV ONLY/);
    assert.match(result.stdout, /Pair URL:\s+http:\/\/localhost:3456\/pair\?code=/);
    assert.match(result.stdout, new RegExp(`Database:\\s+${dbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

    const codeMatch = /Pair Code:\s+(\S+)/.exec(result.stdout);
    assert.ok(codeMatch, `expected Pair Code line in stdout:\n${result.stdout}`);
    const issuedCode = codeMatch[1];

    const urlMatch = /Pair URL:\s+(http:\/\/localhost:3456\/pair\?code=\S+)/.exec(result.stdout);
    assert.ok(urlMatch, `expected Pair URL line in stdout:\n${result.stdout}`);
    assert.equal(new URL(urlMatch[1]).searchParams.get('code'), issuedCode);

    const expectedHash = createHash('sha256').update(issuedCode, 'utf8').digest('hex');
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db
        .prepare('SELECT token_hash, expires_at, used FROM pairing_tokens WHERE token_hash = ?')
        .get(expectedHash);
      assert.ok(row, 'pairing token hash should exist in isolated SQLite database');
      assert.equal(row.used, 0);
      assert.ok(Number(row.expires_at) > Date.now());
    } finally {
      db.close();
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('dev-pair CLI refuses to run in NODE_ENV=production without creating a database', () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'dodo-dev-pair-prod-'));
  const dbPath = path.join(tempRoot, 'should-not-exist.db');

  try {
    const result = spawnSync(TSX_BIN, [DEV_PAIR_SCRIPT, '--no-qr'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOME: tempRoot,
        DODOMUX_ENV_FILE: '',
        DATABASE_PATH: dbPath,
      },
      encoding: 'utf8',
      timeout: 15_000,
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /local development only/i);
    assert.equal(existsSync(dbPath), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
