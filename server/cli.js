#!/usr/bin/env node
/**
 * DodoMux (`dodo`) Command Line Interface
 *
 * Commands:
 *   dodo setup                  Interactive first-time configuration (writes ~/.dodomux/dodomux.env)
 *   dodo [start]                Start the server (refuses to run without an HTTPS deployment contract)
 *   dodo doctor                 Check the deployment from the public side
 *   dodo pair                   Issue a 5-minute single-use Passkey pairing QR code
 *   dodo devices list           List bound WebAuthn Passkey devices
 *   dodo devices revoke <id>    Revoke a Passkey device & invalidate sessions
 *   dodo service <action>       Manage the systemd user service
 *   dodo status                 Display configuration, storage, and device status
 *   dodo update [version]       Update to the latest release (or switch/rollback to a version)
 *   dodo uninstall [--purge]    Remove the installation (keeps data unless --purge)
 *   dodo help | version
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import QRCode from 'qrcode';

import { findAppRoot, getModuleDir } from './utils/runtime-paths.js';

const __dirname = getModuleDir(import.meta.url);
const APP_ROOT = findAppRoot(__dirname);

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

const c = {
  info: (t) => `${colors.cyan}${t}${colors.reset}`,
  ok: (t) => `${colors.green}${t}${colors.reset}`,
  warn: (t) => `${colors.yellow}${t}${colors.reset}`,
  err: (t) => `${colors.red}${t}${colors.reset}`,
  bright: (t) => `${colors.bright}${t}${colors.reset}`,
  dim: (t) => `${colors.dim}${t}${colors.reset}`,
};

const packageJson = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));

const VALUE_OPTIONS = new Map([
  ['--since', 'since'],
  ['--port', 'serverPort'],
  ['-p', 'serverPort'],
  ['--database-path', 'databasePath'],
  ['--origin', 'origin'],
  ['--rp-id', 'rpId'],
  ['--host', 'host'],
  ['--trusted-proxies', 'trustedProxies'],
  ['--client-ip-header', 'clientIpHeader'],
  ['--proxy-hops', 'proxyHops'],
  ['--to', 'targetVersion'],
]);

const FLAG_OPTIONS = new Map([
  ['--yes', ['yes', true]],
  ['-y', ['yes', true]],
  ['--purge', ['purge', true]],
  ['--check', ['check', true]],
  ['--force', ['force', true]],
  ['--follow', ['follow', true]],
  ['-f', ['follow', true]],
  ['--service', ['service', true]],
  ['--no-service', ['service', false]],
]);

export function parseArgs(args) {
  const parsed = { command: 'start', subcommand: null, target: null, options: {} };
  let sawCommand = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const [flag, inlineValue] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];

    if (VALUE_OPTIONS.has(flag)) {
      parsed.options[VALUE_OPTIONS.get(flag)] = inlineValue ?? args[++i];
    } else if (FLAG_OPTIONS.has(flag)) {
      const [key, value] = FLAG_OPTIONS.get(flag);
      parsed.options[key] = value;
    } else if (arg === '--help' || arg === '-h') {
      parsed.command = 'help';
      sawCommand = true;
    } else if (arg === '--version' || arg === '-v') {
      parsed.command = 'version';
      sawCommand = true;
    } else if (!arg.startsWith('-')) {
      if (!sawCommand) {
        parsed.command = arg;
        sawCommand = true;
      } else if (!parsed.subcommand) {
        parsed.subcommand = arg;
      } else if (!parsed.target) {
        parsed.target = arg;
      }
    }
  }

  return parsed;
}

function printConfigProblems(problems) {
  console.error(`\n${c.err('✖')} DodoMux is not configured for a safe public deployment:`);
  for (const problem of problems) {
    console.error(`    - ${problem}`);
  }
  console.error(`\n  Run ${c.bright('dodo setup')} to fix the configuration.\n`);
}

async function countPairedDevices() {
  const { initializeDatabase, passkeyAuthDb } = await import('./modules/database/index.js');
  await initializeDatabase();
  return passkeyAuthDb.listPublicDevices().length;
}

async function runPairCommand() {
  const { readDeploymentConfig } = await import('./security/deployment-config.js');
  const { config, errors } = readDeploymentConfig(process.env);
  if (errors.length > 0) {
    // A pairing code carried over plain HTTP or to the wrong origin can be intercepted.
    printConfigProblems(errors);
    process.exitCode = 1;
    return;
  }

  const { initializeDatabase, passkeyAuthDb } = await import('./modules/database/index.js');
  await initializeDatabase();

  const { code, expiresAt } = passkeyAuthDb.createPairingToken();
  const pairUrl = `${config.publicOrigin}/pair?code=${encodeURIComponent(code)}`;
  const qrAscii = await QRCode.toString(pairUrl, { type: 'terminal', small: true });
  const expiresInSec = Math.max(1, Math.round((expiresAt - Date.now()) / 1000));

  console.log('');
  console.log(c.dim('═'.repeat(64)));
  console.log(`  ${c.bright('DodoMux — One-Time Passkey Device Pairing')}`);
  console.log(c.dim('═'.repeat(64)));
  console.log('');
  console.log(qrAscii);
  console.log(`  ${c.info('Pair URL:')}   ${c.bright(pairUrl)}`);
  console.log(`  ${c.info('Expires:')}    ${expiresInSec}s (single-use; burned immediately after FaceID/TouchID registration)`);
  console.log(`  ${c.dim('Treat this QR code like a password: whoever opens it first can bind a device.')}`);
  console.log('');
}

async function runDevicesCommand(subcommand, targetId) {
  const { initializeDatabase, passkeyAuthDb } = await import('./modules/database/index.js');
  const { ensureSingleOwnerUser, incrementTokenVersion } = await import('./middleware/auth.js');
  await initializeDatabase();

  const action = subcommand || 'list';

  if (action === 'list' || action === 'ls') {
    const devices = passkeyAuthDb.listPublicDevices();
    console.log(`\n${c.bright('DodoMux — Bound Passkey Devices')} (${devices.length})\n`);
    if (devices.length === 0) {
      console.log(`  ${c.dim('No Passkey devices paired. Run `dodo pair` to bind your phone.')}\n`);
      return;
    }
    for (const dev of devices) {
      const created = new Date(dev.createdAt).toISOString();
      const lastUsed = new Date(dev.lastUsedAt).toISOString();
      console.log(`  • ${c.bright(dev.deviceName)}`);
      console.log(`    ID:        ${dev.id}`);
      console.log(`    Counter:   ${dev.counter}  |  Transports: ${dev.transports.join(', ') || 'internal'}`);
      console.log(`    Bound:     ${c.dim(created)}  |  Last Used: ${c.dim(lastUsed)}\n`);
    }
    return;
  }

  if (action === 'revoke' || action === 'rm' || action === 'remove') {
    if (!targetId) {
      console.error(`\n${c.err('✖')} Credential ID required: ${c.bright('dodo devices revoke <credential-id>')}\n`);
      process.exitCode = 1;
      return;
    }
    const revoked = passkeyAuthDb.revokeCredential(targetId);
    if (!revoked) {
      console.error(`\n${c.err('✖')} No Passkey credential matching "${targetId}" was found.\n`);
      process.exitCode = 1;
      return;
    }
    const owner = ensureSingleOwnerUser();
    incrementTokenVersion(owner.id);
    console.log(
      `\n${c.ok('✔')} Revoked Passkey device ${c.bright(revoked.deviceName)} (${revoked.id}) and invalidated active cookies.\n`,
    );
    return;
  }

  console.error(`\n${c.err('✖')} Unknown devices subcommand "${action}". Use \`dodo devices list\` or \`dodo devices revoke <id>\`.\n`);
  process.exitCode = 1;
}

async function runStatusCommand() {
  const { readDeploymentConfig } = await import('./security/deployment-config.js');
  const { resolveEnvFilePath, dataDir } = await import('./cli-commands/paths.js');
  const { systemdUserAvailable, serviceIsInstalled, serviceIsActive } = await import('./cli-commands/service.js');
  const { config, errors } = readDeploymentConfig(process.env);
  const devices = await countPairedDevices();

  let service = 'not available (no systemd user session)';
  if (systemdUserAvailable()) {
    service = !serviceIsInstalled() ? 'not installed' : serviceIsActive() ? 'running' : 'installed, stopped';
  }

  const show = (value) => c.bright(value ?? '(unset)');
  console.log(`\n${c.bright('DodoMux (`dodo`) — Status')}`);
  console.log(c.dim('═'.repeat(60)));
  console.log(`  Version:          ${c.bright(packageJson.version)}`);
  console.log(`  PUBLIC_ORIGIN:    ${show(config.publicOrigin ?? process.env.PUBLIC_ORIGIN)}`);
  console.log(`  RP_ID:            ${show(config.rpId)}`);
  console.log(`  Listen:           ${c.bright(`http://${config.bindHost}:${config.port}`)}`);
  console.log(`  Trusted proxies:  ${c.bright(['loopback', ...config.trustedProxies].join(', '))}`);
  console.log(`  Client IP header: ${c.bright(config.clientIpHeader)}${config.clientIpHeader === 'x-forwarded-for' ? c.dim(` (${config.proxyHops} hop(s))`) : ''}`);
  console.log(`  Config file:      ${c.dim(resolveEnvFilePath())}`);
  console.log(`  Data directory:   ${c.dim(dataDir())}`);
  console.log(`  SQLite DB:        ${c.dim(process.env.DATABASE_PATH)}`);
  console.log(`  Service:          ${c.bright(service)}`);
  console.log(`  Bound Passkeys:   ${c.bright(String(devices))} device(s)`);
  console.log(`  Configuration:    ${errors.length === 0 ? c.ok('valid') : c.err(`${errors.length} problem(s) — run \`dodo doctor\``)}`);
  console.log(c.dim('═'.repeat(60)) + '\n');
}

async function runServiceCommand(action, options) {
  const service = await import('./cli-commands/service.js');
  const selected = action || 'status';
  if (selected === 'install') {
    const { readDeploymentConfig } = await import('./security/deployment-config.js');
    const { errors } = readDeploymentConfig(process.env);
    if (errors.length > 0) {
      printConfigProblems(errors);
      process.exitCode = 1;
      return;
    }
    const { unitPath, restarted } = service.installService(APP_ROOT);
    console.log(`\n${c.ok('✔')} ${restarted ? 'Restarted' : 'Started'} dodomux.service (${unitPath})`);
    if (service.lingerEnabled() === false) {
      console.log(`  ${c.warn('!')} To keep DodoMux running after you log out: ${c.bright('sudo loginctl enable-linger $USER')}`);
    }
    console.log('');
    return;
  }
  if (selected === 'uninstall' || selected === 'remove') {
    const removed = service.uninstallService();
    console.log(`\n${removed ? `${c.ok('✔')} Removed dodomux.service` : c.dim('dodomux.service is not installed')} ${c.dim('(tmux sessions untouched)')}\n`);
    return;
  }
  if (['start', 'stop', 'restart', 'status', 'logs'].includes(selected)) {
    if (!service.serviceIsInstalled()) {
      console.error(`\n${c.err('✖')} dodomux.service is not installed. Run ${c.bright('dodo service install')} first.\n`);
      process.exitCode = 1;
      return;
    }
    process.exitCode = service.runServiceAction(selected, options.follow === true);
    return;
  }
  console.error(`\n${c.err('✖')} Unknown service action "${selected}". Use install, uninstall, start, stop, restart, status or logs.\n`);
  process.exitCode = 1;
}

function showHelp() {
  console.log(`
${c.bright('DodoMux (`dodo`)')} — Mobile-first, Passkey-secured console for tmux AI agent sessions

Usage:
  dodo <command> [options]

Getting started:
  setup                     Configure the public HTTPS address, proxy trust and service
  doctor                    Check HTTPS, Host, WebSocket and client-IP handling end to end
  pair                      Generate a 5-minute one-time Passkey pairing QR code

Running:
  start                     Start the server in the foreground (default command)
  service <action>          install | uninstall | start | stop | restart | status | logs [-f]
  status                    Show configuration, service and device status

Devices:
  devices list              List bound Passkey devices
  devices revoke <id>       Revoke a Passkey device and sign out every session

Diagnostics:
  diagnostics summary [--since 24h]   Show counts and recent event ids
  diagnostics list [--since 30m]      List individual events by event time
  diagnostics inspect <id>            Show two minutes before and 15 seconds after an event
  diagnostics clear --yes             Delete all stored diagnostic events

Maintenance:
  update [version]          Update to the latest release (--check to check only, --force to reinstall)
  uninstall [--purge]       Remove the service and installed releases (--purge also deletes data)
  help | version

Setup options (non-interactive with --yes):
  --origin <https-url>      Public HTTPS origin, e.g. https://dodo.example.com
  --port <port>             Local port DodoMux listens on (default 3001)
  --host <ip>               Bind address (default 127.0.0.1)
  --trusted-proxies <list>  Proxy IPs/CIDRs allowed to connect when --host is not loopback
  --client-ip-header <h>    none | x-real-ip | x-forwarded-for | cf-connecting-ip
  --proxy-hops <n>          Proxies appending to X-Forwarded-For (default 1)
  --service | --no-service  Install (or skip) the systemd user service

Configuration lives in ~/.dodomux/dodomux.env (override with DODOMUX_ENV_FILE).
`);
}

export async function runDodoCli(args = process.argv.slice(2)) {
  const { command, subcommand, target, options } = parseArgs(args);

  if (options.serverPort) process.env.SERVER_PORT = options.serverPort;
  if (options.databasePath) process.env.DATABASE_PATH = options.databasePath;
  // Environment files are loaded only after explicit overrides are applied.
  await import('./load-env.js');

  switch (command) {
    case 'start': {
      // Validate before loading the server so a misconfiguration touches nothing on disk.
      const { readDeploymentConfig } = await import('./security/deployment-config.js');
      const { errors } = readDeploymentConfig(process.env);
      if (errors.length > 0) {
        printConfigProblems(errors);
        process.exit(1);
      }
      const { startStandaloneDodoServer } = await import('./index.js');
      try {
        await startStandaloneDodoServer();
      } catch (error) {
        if (error?.name === 'DeploymentConfigError') {
          printConfigProblems(error.problems);
          process.exit(1);
        }
        throw error;
      }
      break;
    }
    case 'setup': {
      const { runSetup } = await import('./cli-commands/setup.js');
      process.exitCode = await runSetup(
        {
          origin: options.origin,
          rpId: options.rpId,
          port: options.serverPort,
          host: options.host,
          trustedProxies: options.trustedProxies,
          clientIpHeader: options.clientIpHeader,
          proxyHops: options.proxyHops,
          service: options.service,
          yes: options.yes === true,
        },
        { appRoot: APP_ROOT, colors: c },
      );
      break;
    }
    case 'doctor': {
      const { runDoctor } = await import('./cli-commands/doctor.js');
      process.exitCode = await runDoctor({ colors: c, countDevices: countPairedDevices });
      break;
    }
    case 'pair':
      await runPairCommand();
      break;
    case 'diagnostics': {
      const { runDiagnostics } = await import('./cli-commands/diagnostics.js');
      await runDiagnostics(subcommand, target, options);
      break;
    }
    case 'devices':
      await runDevicesCommand(subcommand, target);
      break;
    case 'service':
      await runServiceCommand(subcommand, options);
      break;
    case 'status':
    case 'info':
      await runStatusCommand();
      break;
    case 'update': {
      const { runUpdate } = await import('./cli-commands/update.js');
      process.exitCode = await runUpdate(
        {
          check: options.check === true,
          force: options.force === true,
          targetVersion: options.targetVersion ?? subcommand,
        },
        { currentVersion: packageJson.version, colors: c },
      );
      break;
    }
    case 'uninstall': {
      const { runUninstall } = await import('./cli-commands/uninstall.js');
      process.exitCode = await runUninstall({ purge: options.purge === true, yes: options.yes === true }, { colors: c });
      break;
    }
    case 'help':
      showHelp();
      break;
    case 'version':
      console.log(packageJson.version);
      break;
    default:
      console.error(`\n${c.err('✖')} Unknown command: ${command}. Run ${c.bright('dodo help')}.\n`);
      process.exitCode = 1;
  }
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
  runDodoCli().catch((error) => {
    console.error(`\n${c.err('✖')} Error:`, error.message);
    process.exit(1);
  });
}
