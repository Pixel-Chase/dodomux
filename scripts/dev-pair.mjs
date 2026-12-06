#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import QRCode from 'qrcode';

function printUsage(log = console.log) {
  log(`
DodoMux — Development Passkey Pairing (DEV ONLY)

Usage:
  npm run dev:pair [-- [options]]

Options:
  --origin <url>       Override origin (e.g. https://dev.example.com)
  -p, --port <port>    Local dev port when PUBLIC_ORIGIN is unset (default: PORT or 3000)
  --no-qr              Skip terminal QR code rendering
  -h, --help           Show this help message
`);
}

/**
 * Parse CLI arguments for `npm run dev:pair`.
 *
 * @param {string[]} args
 */
export function parseDevPairArgs(args = []) {
  const parsed = {
    origin: undefined,
    port: undefined,
    qr: true,
    help: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') continue;

    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      continue;
    }

    if (arg === '--no-qr') {
      parsed.qr = false;
      continue;
    }

    const eqIndex = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eqIndex !== -1 ? arg.slice(0, eqIndex) : arg;
    const inlineValue = eqIndex !== -1 ? arg.slice(eqIndex + 1) : undefined;

    if (flag === '--origin') {
      const value = inlineValue ?? args[++i];
      if (!value || (inlineValue === undefined && value.startsWith('-'))) {
        throw new Error('Option --origin requires a URL value.');
      }
      parsed.origin = value;
      continue;
    }

    if (flag === '--port' || flag === '-p') {
      const value = inlineValue ?? args[++i];
      if (!value || (inlineValue === undefined && value.startsWith('-'))) {
        throw new Error(`Option ${flag} requires a port number.`);
      }
      parsed.port = value;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
  }

  return parsed;
}

function validateOriginUrl(raw, label) {
  const value = raw.trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} "${value}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https:// (got ${parsed.protocol}//).`);
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== '/')
  ) {
    throw new Error(
      `${label} must be an origin only (scheme + host[:port]) without path, query, or credentials (got "${value}").`,
    );
  }
  return parsed.origin;
}

function validatePort(rawPort, sourceLabel) {
  const trimmed = String(rawPort).trim();
  if (!/^\d{1,5}$/.test(trimmed)) {
    throw new Error(`${sourceLabel} "${rawPort}" must be an integer between 1 and 65535.`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${sourceLabel} "${rawPort}" must be an integer between 1 and 65535.`);
  }
  return port;
}

/**
 * Resolve the pairing URL origin for local development.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ origin?: string; port?: string }} options
 */
export function resolveDevPairOrigin(env = process.env, options = {}) {
  if (options.origin !== undefined) {
    return {
      origin: validateOriginUrl(options.origin, '--origin'),
      source: 'cli-option',
    };
  }

  const configuredPublicOrigin = env.PUBLIC_ORIGIN?.trim();
  if (configuredPublicOrigin) {
    return {
      origin: validateOriginUrl(configuredPublicOrigin, 'PUBLIC_ORIGIN'),
      source: 'PUBLIC_ORIGIN',
    };
  }

  const portSource = options.port !== undefined ? '--port' : env.PORT ? 'PORT' : 'default';
  const rawPort = options.port ?? (env.PORT?.trim() || '3000');
  const port = validatePort(rawPort, portSource);

  // Use localhost rather than 127.0.0.1 so browser WebAuthn treats the origin as a valid rpID.
  return {
    origin: `http://localhost:${port}`,
    source: 'local-dev',
  };
}

/**
 * Issue a one-time Passkey pairing token in the local development database.
 *
 * @param {{
 *   args?: string[];
 *   env?: Record<string, string | undefined>;
 *   log?: (msg?: unknown) => void;
 *   errorLog?: (msg?: unknown) => void;
 * }} [params]
 */
export async function runDevPair({
  args = process.argv.slice(2),
  env = process.env,
  log = console.log,
  errorLog: _errorLog = console.error,
} = {}) {
  if ((env.NODE_ENV ?? '').trim() === 'production') {
    throw new Error('dev:pair is for local development only. Use `dodo pair` for production.');
  }

  const parsed = parseDevPairArgs(args);
  if (parsed.help) {
    printUsage(log);
    return { help: true };
  }

  if (env === process.env) {
    await import('../server/load-env.js');
  }

  const { origin, source: originSource } = resolveDevPairOrigin(env, parsed);

  const { initializeDatabase, passkeyAuthDb, closeConnection, getDatabasePath } = await import(
    '../server/modules/database/index.js'
  );

  let code;
  let expiresAt;
  let databasePath;

  await initializeDatabase();
  try {
    databasePath = getDatabasePath();
    ({ code, expiresAt } = passkeyAuthDb.createPairingToken());
  } finally {
    closeConnection();
  }

  const pairUrl = `${origin}/pair?code=${encodeURIComponent(code)}`;
  const expiresInSec = Math.max(1, Math.round((expiresAt - Date.now()) / 1000));

  log('');
  log('='.repeat(64));
  log('  DodoMux — Development Passkey Pairing (DEV ONLY)');
  log('='.repeat(64));
  log('');
  if (parsed.qr) {
    const qrAscii = await QRCode.toString(pairUrl, { type: 'terminal', small: true });
    log(qrAscii);
  }
  log(`  Pair URL:   ${pairUrl}`);
  log(`  Pair Code:  ${code}`);
  log(`  Expires:    ${expiresInSec}s (single-use)`);
  log(`  Database:   ${databasePath}`);
  if (originSource === 'local-dev') {
    log('  Hint:       Open the localhost URL (not 127.0.0.1) so browser WebAuthn / DevTools Virtual Authenticator can register a Passkey.');
  }
  log('');

  return {
    code,
    expiresAt,
    origin,
    originSource,
    pairUrl,
    databasePath,
  };
}

function isMainEntry(argvPath) {
  if (!argvPath) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(path.resolve(argvPath)) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(argvPath) === modulePath;
  }
}

if (isMainEntry(process.argv[1])) {
  runDevPair().catch((error) => {
    console.error(`\n[dev:pair] Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
