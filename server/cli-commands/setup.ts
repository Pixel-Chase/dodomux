import { spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';

import { REPOSITORY_URL } from '../../shared/productIdentity.js';
import {
  CLIENT_IP_HEADERS,
  DEFAULT_BIND_HOST,
  DEFAULT_SERVER_PORT,
  readDeploymentConfig,
  type ClientIpHeader,
} from '../security/deployment-config.js';

import { readEnvFile, writeEnvFile } from './env-file.js';
import { resolveEnvFilePath } from './paths.js';
import { installService, lingerEnabled, systemdUserAvailable } from './service.js';

export type SetupOptions = {
  origin?: string;
  rpId?: string;
  port?: string;
  host?: string;
  trustedProxies?: string;
  clientIpHeader?: string;
  proxyHops?: string;
  service?: boolean;
  yes?: boolean;
};

export type SetupAnswers = {
  origin: string;
  rpId: string;
  port: string;
  host: string;
  trustedProxies: string;
  clientIpHeader: ClientIpHeader;
  proxyHops: string;
};

type Colors = Record<'info' | 'ok' | 'warn' | 'err' | 'bright' | 'dim', (text: string) => string>;

export const DEPLOY_GUIDE_URL = `${REPOSITORY_URL}/blob/main/docs/DEPLOY.md`;

/** Accepts `dodo.example.com`, `https://dodo.example.com/` or a full origin. */
export function normalizeOriginInput(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function hostnameOfOrigin(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** The environment updates for the answers; defaults are removed so the file stays minimal. */
export function buildSetupEnv(answers: SetupAnswers): Record<string, string | null> {
  const trustedProxies = answers.trustedProxies
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .join(',');
  return {
    PUBLIC_ORIGIN: answers.origin,
    RP_ID: answers.rpId,
    SERVER_PORT: answers.port,
    HOST: answers.host === DEFAULT_BIND_HOST ? null : answers.host,
    TRUSTED_PROXIES: trustedProxies || null,
    CLIENT_IP_HEADER: answers.clientIpHeader,
    TRUSTED_PROXY_HOPS: answers.clientIpHeader === 'x-forwarded-for' && answers.proxyHops !== '1' ? answers.proxyHops : null,
  };
}

export function validateSetupAnswers(answers: SetupAnswers): string[] {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(buildSetupEnv(answers))) {
    if (value !== null) env[key] = value;
  }
  return readDeploymentConfig(env).errors;
}

function commandExists(command: string): boolean {
  const result = spawnSync('sh', ['-c', `command -v "$1" >/dev/null 2>&1`, 'sh', command], { stdio: 'ignore' });
  return result.status === 0;
}

const CLIENT_IP_CHOICES: Array<{ value: ClientIpHeader; label: string }> = [
  { value: 'none', label: 'none             - unsure, or a TCP-passthrough tunnel (safe default: one shared login rate limit)' },
  { value: 'x-real-ip', label: 'x-real-ip        - the proxy OVERWRITES X-Real-IP with the client address (nginx, frp + nginx)' },
  { value: 'x-forwarded-for', label: 'x-forwarded-for  - the proxy APPENDS the client address to X-Forwarded-For (Caddy, nginx, Traefik)' },
  { value: 'cf-connecting-ip', label: 'cf-connecting-ip - Cloudflare (Tunnel or proxied DNS) sets CF-Connecting-IP' },
];

class Prompter {
  private readonly rl: readline.Interface | null;

  constructor(interactive: boolean) {
    this.rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  }

  async ask(question: string, fallback: string): Promise<string> {
    if (!this.rl) return fallback;
    const suffix = fallback ? ` [${fallback}]` : '';
    const answer = (await this.rl.question(`  ${question}${suffix}: `)).trim();
    return answer || fallback;
  }

  async choose<T extends string>(question: string, choices: Array<{ value: T; label: string }>, fallback: T): Promise<T> {
    if (!this.rl) return fallback;
    console.log(`  ${question}`);
    choices.forEach((choice, index) => console.log(`    ${index + 1}) ${choice.label}`));
    const defaultIndex = Math.max(0, choices.findIndex((choice) => choice.value === fallback)) + 1;
    for (;;) {
      const answer = (await this.rl.question(`  Choose 1-${choices.length} [${defaultIndex}]: `)).trim();
      if (!answer) return fallback;
      const index = Number(answer);
      if (Number.isInteger(index) && index >= 1 && index <= choices.length) return choices[index - 1]!.value;
      const byValue = choices.find((choice) => choice.value === answer.toLowerCase());
      if (byValue) return byValue.value;
    }
  }

  async confirm(question: string, fallback: boolean): Promise<boolean> {
    if (!this.rl) return fallback;
    const answer = (await this.rl.question(`  ${question} [${fallback ? 'Y/n' : 'y/N'}]: `)).trim().toLowerCase();
    if (!answer) return fallback;
    return answer === 'y' || answer === 'yes';
  }

  close(): void {
    this.rl?.close();
  }
}

export async function runSetup(options: SetupOptions, context: { appRoot: string; colors: Colors }): Promise<number> {
  const { colors: c } = context;
  const envFilePath = resolveEnvFilePath();
  const existing = readEnvFile(envFilePath);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !options.yes;
  const prompt = new Prompter(interactive);

  try {
    console.log(`\n${c.bright('DodoMux setup')}  ${c.dim(`(writes ${envFilePath})`)}\n`);

    // 1. Environment check (informational, never blocking except for tmux).
    const tmuxOk = commandExists('tmux');
    console.log(`  ${tmuxOk ? c.ok('✔') : c.err('✖')} tmux ${tmuxOk ? 'found' : 'not found: install tmux first (e.g. sudo apt install tmux)'}`);
    const agents = ['claude', 'codex'].filter(commandExists);
    console.log(
      `  ${agents.length > 0 ? c.ok('✔') : c.warn('!')} agent CLIs: ${agents.length > 0 ? agents.join(', ') : 'none found on PATH (install Claude Code or Codex to take over their sessions)'}`,
    );
    const systemd = systemdUserAvailable();
    console.log(`  ${systemd ? c.ok('✔') : c.warn('!')} systemd user services ${systemd ? 'available' : 'unavailable (DodoMux can still run inside tmux)'}`);
    console.log('');

    // 2. Public origin and relying party.
    console.log(c.dim('  The phone opens DodoMux at an HTTPS address served by your own reverse proxy or tunnel'));
    console.log(c.dim('  (a VPS with Caddy/nginx, frp, Cloudflare Tunnel, Tailscale Serve, ...). DodoMux never serves plain HTTP publicly.'));
    let origin = normalizeOriginInput(options.origin ?? '');
    if (!origin) {
      origin = normalizeOriginInput(await prompt.ask('Public HTTPS address (e.g. dodo.example.com)', existing.get('PUBLIC_ORIGIN') ?? ''));
    }
    if (!origin) {
      console.error(`\n${c.err('✖')} A public HTTPS address is required (--origin https://dodo.example.com).\n`);
      return 1;
    }
    const rpId = (options.rpId ?? '').trim().toLowerCase() || hostnameOfOrigin(origin);
    const previousRpId = existing.get('RP_ID');
    if (previousRpId && previousRpId !== rpId) {
      console.log(`  ${c.warn('!')} RP_ID changes from ${previousRpId} to ${rpId}: phones paired before must be paired again.`);
    }

    const port = options.port ?? (await prompt.ask('Local port for DodoMux', existing.get('SERVER_PORT') ?? String(DEFAULT_SERVER_PORT)));

    // 3. Where the proxy runs decides the bind address.
    let host = options.host ?? existing.get('HOST') ?? DEFAULT_BIND_HOST;
    let trustedProxies = options.trustedProxies ?? existing.get('TRUSTED_PROXIES') ?? '';
    if (options.host === undefined && interactive) {
      const location = await prompt.choose(
        'Where does your HTTPS reverse proxy / tunnel client run?',
        [
          { value: 'local', label: 'On this machine (Caddy, nginx, frpc, cloudflared, tailscale serve) - recommended' },
          { value: 'remote', label: 'In a container or on another machine of the local network' },
        ],
        host === DEFAULT_BIND_HOST ? 'local' : 'remote',
      );
      if (location === 'local') {
        host = DEFAULT_BIND_HOST;
        trustedProxies = '';
      } else {
        host = await prompt.ask('Bind address (an address of this machine the proxy can reach)', host === DEFAULT_BIND_HOST ? '0.0.0.0' : host);
        console.log(c.dim('  Only the proxy addresses listed next may connect; every other peer is dropped.'));
        trustedProxies = await prompt.ask('Proxy addresses or CIDRs, comma separated (e.g. 172.17.0.0/16)', trustedProxies);
      }
    }

    // 4. Client IP attribution.
    const currentHeader = (options.clientIpHeader ?? existing.get('CLIENT_IP_HEADER') ?? 'none').toLowerCase();
    let clientIpHeader: ClientIpHeader = CLIENT_IP_HEADERS.includes(currentHeader as ClientIpHeader)
      ? (currentHeader as ClientIpHeader)
      : 'none';
    if (options.clientIpHeader === undefined && interactive) {
      console.log(c.dim('  Pick a header only if your proxy always writes it; a header the proxy passes through can be forged.'));
      clientIpHeader = await prompt.choose('Which header carries the real client IP?', CLIENT_IP_CHOICES, clientIpHeader);
    }
    let proxyHops = options.proxyHops ?? existing.get('TRUSTED_PROXY_HOPS') ?? '1';
    if (clientIpHeader === 'x-forwarded-for' && options.proxyHops === undefined && interactive) {
      proxyHops = await prompt.ask('How many proxies append to X-Forwarded-For before DodoMux', proxyHops);
    }

    const answers: SetupAnswers = { origin, rpId, port, host, trustedProxies, clientIpHeader, proxyHops };
    const problems = validateSetupAnswers(answers);
    if (problems.length > 0) {
      console.error(`\n${c.err('✖')} The configuration is not safe to run:`);
      for (const problem of problems) console.error(`    - ${problem}`);
      console.error('');
      return 1;
    }

    const updates = buildSetupEnv(answers);
    console.log(`\n  ${c.bright('Configuration')}`);
    for (const [key, value] of Object.entries(updates)) {
      if (value !== null) console.log(`    ${key}=${value}`);
    }
    console.log('');
    if (!(await prompt.confirm(`Write ${envFilePath}?`, true))) {
      console.log('  Nothing written.\n');
      return 1;
    }
    writeEnvFile(envFilePath, updates);
    console.log(`  ${c.ok('✔')} Wrote ${envFilePath} (mode 600)`);

    // 5. Background service.
    const wantsService = options.service ?? (systemd ? await prompt.confirm('Install and start DodoMux as a systemd user service?', true) : false);
    if (wantsService) {
      try {
        const { unitPath, restarted } = installService(context.appRoot);
        console.log(`  ${c.ok('✔')} ${restarted ? 'Restarted' : 'Started'} dodomux.service (${unitPath})`);
        if (lingerEnabled() === false) {
          console.log(`  ${c.warn('!')} To keep DodoMux running after you log out: ${c.bright('sudo loginctl enable-linger $USER')}`);
        }
      } catch (error) {
        console.error(`  ${c.err('✖')} ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    } else {
      console.log(`  ${c.dim('Run it yourself, e.g. inside tmux:')} ${c.bright("tmux new-session -d -s dodomux 'dodo start'")}`);
    }

    const target = `http://${host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '<this-machine>' : host}:${port}`;
    console.log(`
  ${c.bright('Next steps')}
    1. Point your HTTPS reverse proxy or tunnel at ${c.bright(target)} for ${c.bright(origin)}
       Recipes (Caddy, nginx, frp, Cloudflare Tunnel, Tailscale Serve): ${DEPLOY_GUIDE_URL}
    2. ${c.bright('dodo doctor')}  verify HTTPS, Host, WebSocket and client-IP handling from the public side
    3. ${c.bright('dodo pair')}    scan the one-time QR code with your phone (FaceID / fingerprint)
`);
    return 0;
  } finally {
    prompt.close();
  }
}
