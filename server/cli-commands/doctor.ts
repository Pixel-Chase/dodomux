import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

import WebSocket from 'ws';

import { readDeploymentConfig, type DeploymentConfig } from '../security/deployment-config.js';

import { dataDir, resolveEnvFilePath } from './paths.js';
import { serviceIsActive, serviceIsInstalled, systemdUserAvailable } from './service.js';

/**
 * `dodo doctor`: checks a deployment from the outside in, whatever proxy or
 * tunnel publishes it. Every public check goes through PUBLIC_ORIGIN exactly as
 * a phone would, then is matched against the local server's boot id.
 */

export type CheckStatus = 'ok' | 'info' | 'warn' | 'fail' | 'skip';
export type CheckResult = { status: CheckStatus; title: string; detail?: string };

type Colors = Record<'info' | 'ok' | 'warn' | 'err' | 'bright' | 'dim', (text: string) => string>;

type Probe = {
  product?: string;
  bootId?: string;
  clientIp?: string | null;
  clientIpSource?: string;
  forwardedProto?: string | null;
};

/** TEST-NET-3 (RFC 5737): never a real client, so seeing it back proves a header was forgeable. */
export const SPOOF_PROBE_IP = '203.0.113.77';

function describeFetchError(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  if (cause?.code) return cause.code;
  if (cause?.message) return cause.message;
  if (error instanceof Error && error.name === 'TimeoutError') return 'timed out';
  return error instanceof Error ? error.message : String(error);
}

async function fetchJson(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ response: Response; body: Probe | null }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 8_000), redirect: init.redirect ?? 'manual' });
  let body: Probe | null = null;
  const text = await response.text();
  try {
    body = JSON.parse(text) as Probe;
  } catch {
    body = null;
  }
  return { response, body };
}

/** Interprets a plain `http://host/` request against the public hostname. */
export function classifyPlainHttp(
  outcome: { error: string } | { status: number; location: string | null; body: Probe | null; text?: string },
  localBootId: string | null,
): CheckResult {
  if ('error' in outcome) {
    return { status: 'ok', title: 'Plain HTTP is not served', detail: `http:// connection: ${outcome.error}` };
  }
  if (outcome.status >= 300 && outcome.status < 400 && outcome.location?.toLowerCase().startsWith('https://')) {
    return { status: 'ok', title: 'Plain HTTP redirects to HTTPS' };
  }
  if (outcome.body?.product === 'dodomux' && (!localBootId || outcome.body.bootId === localBootId)) {
    return {
      status: 'fail',
      title: 'DodoMux answers over plain HTTP',
      detail: 'Your proxy forwards http:// to DodoMux without X-Forwarded-Proto. Make it redirect HTTP to HTTPS (or not listen on port 80).',
    };
  }
  if (outcome.status === 403 && outcome.text?.includes('DodoMux only serves HTTPS')) {
    return {
      status: 'warn',
      title: 'Plain HTTP reaches DodoMux but is refused',
      detail: 'Safe, but configure the proxy to redirect HTTP to HTTPS for a friendlier first visit.',
    };
  }
  return { status: 'ok', title: 'Plain HTTP does not reach DodoMux', detail: `http:// answered ${outcome.status}` };
}

/** Interprets the client-IP attribution seen with and without forged headers. */
export function classifyClientIp(header: string, honest: Probe | null, spoofed: Probe | null): CheckResult[] {
  const results: CheckResult[] = [];
  if (spoofed && spoofed.clientIp === SPOOF_PROBE_IP) {
    results.push({
      status: 'fail',
      title: `CLIENT_IP_HEADER=${header} can be forged`,
      detail: `A request carrying a fake ${header} was attributed to ${SPOOF_PROBE_IP}. Make the proxy overwrite that header, or set CLIENT_IP_HEADER=none.`,
    });
    return results;
  }
  if (header === 'none') {
    results.push({
      status: 'info',
      title: 'Client IPs are not attributed (CLIENT_IP_HEADER=none)',
      detail: 'Login endpoints share one throttled rate-limit budget. Declare a header your proxy overwrites for per-IP bans.',
    });
    return results;
  }
  if (!honest?.clientIp) {
    results.push({
      status: 'warn',
      title: `The proxy does not deliver ${header}`,
      detail: 'Requests fall back to the shared rate-limit budget. Check the proxy configuration or set CLIENT_IP_HEADER=none.',
    });
    return results;
  }
  results.push({ status: 'ok', title: `Client IP resolved via ${header}`, detail: `this machine appears as ${honest.clientIp}` });
  return results;
}

function probeWebSocket(publicOrigin: string): Promise<CheckResult> {
  const url = `${publicOrigin.replace(/^https:/, 'wss:')}/ws`;
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { origin: publicOrigin, handshakeTimeout: 8_000 });
    const finish = (result: CheckResult) => {
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.terminate();
      resolve(result);
    };
    socket.on('unexpected-response', (_request, response) => {
      if (response.statusCode === 401) {
        finish({ status: 'ok', title: 'WebSocket upgrades reach DodoMux', detail: 'unauthenticated upgrade refused with 401 as expected' });
      } else {
        finish({
          status: 'fail',
          title: 'WebSocket upgrade did not reach DodoMux',
          detail: `got HTTP ${response.statusCode}; the proxy must forward Upgrade/Connection headers and keep idle connections open > 25s`,
        });
      }
    });
    socket.on('open', () => finish({ status: 'warn', title: 'WebSocket opened without authentication', detail: 'unexpected; check that /ws is served by DodoMux' }));
    socket.on('error', (error) => finish({ status: 'fail', title: 'WebSocket upgrade failed', detail: describeFetchError(error) }));
  });
}

function modeOf(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return null;
  }
}

function localHealthUrl(config: DeploymentConfig): string {
  const host = ['0.0.0.0', '::', ''].includes(config.bindHost) ? '127.0.0.1' : config.bindHost;
  return `http://${host.includes(':') ? `[${host}]` : host}:${config.port}`;
}

export async function collectDoctorResults(options: { countDevices?: () => Promise<number> } = {}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const { config, errors } = readDeploymentConfig(process.env);

  // Configuration
  if (errors.length === 0) {
    results.push({ status: 'ok', title: 'Configuration is valid', detail: `${config.publicOrigin} (RP_ID ${config.rpId})` });
  } else {
    for (const error of errors) results.push({ status: 'fail', title: 'Configuration', detail: error });
  }

  // Files
  const envFile = resolveEnvFilePath();
  const envMode = modeOf(envFile);
  if (envMode === null) {
    results.push({ status: 'warn', title: `No config file at ${envFile}`, detail: 'run `dodo setup`' });
  } else if (envMode & 0o077) {
    results.push({ status: 'warn', title: `${envFile} is readable by other users`, detail: `chmod 600 ${envFile}` });
  }
  const dirMode = modeOf(dataDir());
  if (dirMode !== null && dirMode & 0o077) {
    results.push({ status: 'warn', title: `${dataDir()} is accessible by other users`, detail: `chmod 700 ${dataDir()}` });
  }

  // tmux
  const tmux = spawnSync('tmux', ['-V'], { encoding: 'utf8' });
  results.push(
    tmux.status === 0
      ? { status: 'ok', title: 'tmux available', detail: tmux.stdout.trim() }
      : { status: 'fail', title: 'tmux not found', detail: 'install tmux (e.g. sudo apt install tmux)' },
  );

  // Service
  if (systemdUserAvailable()) {
    if (!serviceIsInstalled()) {
      results.push({ status: 'info', title: 'dodomux.service is not installed', detail: 'optional: `dodo service install`' });
    } else if (!serviceIsActive()) {
      results.push({ status: 'warn', title: 'dodomux.service is installed but not running', detail: '`dodo service start`, logs: `dodo service logs`' });
    } else {
      results.push({ status: 'ok', title: 'dodomux.service is running' });
    }
  }

  // Local server
  let localBootId: string | null = null;
  try {
    const { response, body } = await fetchJson(`${localHealthUrl(config)}/health`, { timeoutMs: 3_000 });
    if (response.ok && body?.product === 'dodomux') {
      localBootId = body.bootId ?? null;
      results.push({ status: 'ok', title: 'Local server answers', detail: localHealthUrl(config) });
    } else {
      results.push({ status: 'fail', title: 'Something else answers on the DodoMux port', detail: `${localHealthUrl(config)} -> HTTP ${response.status}` });
    }
  } catch (error) {
    results.push({
      status: 'fail',
      title: 'Local server is not running',
      detail: `${localHealthUrl(config)}: ${describeFetchError(error)}; start it with \`dodo service start\` or \`dodo start\``,
    });
  }

  if (!config.publicOrigin) {
    results.push({ status: 'skip', title: 'Public checks skipped', detail: 'PUBLIC_ORIGIN is not a valid https:// origin' });
    return results;
  }

  // Public HTTPS
  let honest: Probe | null = null;
  try {
    const { response, body } = await fetchJson(`${config.publicOrigin}/health/probe`);
    if (body?.product !== 'dodomux') {
      results.push({
        status: 'fail',
        title: `${config.publicOrigin} does not reach DodoMux`,
        detail: `HTTP ${response.status}${response.status === 421 ? ' (Host header rejected: forward the original Host)' : ''}`,
      });
    } else if (localBootId && body.bootId !== localBootId) {
      results.push({ status: 'fail', title: `${config.publicOrigin} reaches a different DodoMux instance`, detail: 'the proxy points at another machine or port' });
    } else {
      honest = body;
      results.push({ status: 'ok', title: 'Public HTTPS reaches this DodoMux', detail: `${config.publicOrigin} (certificate valid)` });
      results.push(
        response.headers.get('strict-transport-security')
          ? { status: 'ok', title: 'HSTS header delivered' }
          : { status: 'warn', title: 'HSTS header missing', detail: 'the proxy strips Strict-Transport-Security' },
      );
      if (!body.forwardedProto) {
        results.push({
          status: 'info',
          title: 'Proxy does not send X-Forwarded-Proto',
          detail: 'DodoMux cannot tell proxied HTTP from HTTPS; the plain-HTTP check below covers port 80',
        });
      }
    }
  } catch (error) {
    results.push({ status: 'fail', title: `${config.publicOrigin} is unreachable over HTTPS`, detail: describeFetchError(error) });
  }

  if (honest) {
    // Plain HTTP on the public hostname
    let plain: Parameters<typeof classifyPlainHttp>[0];
    try {
      const response = await fetch(`http://${config.publicHostname}/health/probe`, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
      const text = await response.text();
      let body: Probe | null = null;
      try {
        body = JSON.parse(text) as Probe;
      } catch {
        body = null;
      }
      plain = { status: response.status, location: response.headers.get('location'), body, text };
    } catch (error) {
      plain = { error: describeFetchError(error) };
    }
    results.push(classifyPlainHttp(plain, localBootId));

    // Forged client-IP headers
    let spoofed: Probe | null = null;
    try {
      spoofed = (
        await fetchJson(`${config.publicOrigin}/health/probe`, {
          headers: { 'X-Real-IP': SPOOF_PROBE_IP, 'X-Forwarded-For': SPOOF_PROBE_IP, 'CF-Connecting-IP': SPOOF_PROBE_IP },
        })
      ).body;
    } catch {
      spoofed = null;
    }
    results.push(...classifyClientIp(config.clientIpHeader, honest, spoofed));

    // WebSocket
    results.push(await probeWebSocket(config.publicOrigin));
  }

  // Devices
  if (options.countDevices) {
    try {
      const count = await options.countDevices();
      results.push(
        count > 0
          ? { status: 'ok', title: `${count} paired Passkey device(s)` }
          : { status: 'info', title: 'No phone paired yet', detail: 'run `dodo pair`' },
      );
    } catch {
      // The database is optional for the network checks.
    }
  }

  return results;
}

export async function runDoctor(context: { colors: Colors; countDevices?: () => Promise<number> }): Promise<number> {
  const { colors: c } = context;
  console.log(`\n${c.bright('DodoMux doctor')}\n`);
  const results = await collectDoctorResults({ countDevices: context.countDevices });
  const icon: Record<CheckStatus, string> = {
    ok: c.ok('✔'),
    info: c.info('i'),
    warn: c.warn('!'),
    fail: c.err('✖'),
    skip: c.dim('-'),
  };
  for (const result of results) {
    console.log(`  ${icon[result.status]} ${result.title}`);
    if (result.detail) console.log(`      ${c.dim(result.detail)}`);
  }
  const failures = results.filter((result) => result.status === 'fail').length;
  const warnings = results.filter((result) => result.status === 'warn').length;
  console.log(
    `\n  ${failures > 0 ? c.err(`${failures} problem(s)`) : c.ok('No problems found')}${warnings > 0 ? c.warn(`, ${warnings} warning(s)`) : ''}\n`,
  );
  return failures > 0 ? 1 : 0;
}
