import { BlockList, isIP } from 'node:net';

/**
 * Deployment contract for a production `dodo start`.
 *
 * DodoMux does not care HOW it is published (a public VPS with Caddy, frpc,
 * nginx, Cloudflare Tunnel, Tailscale Serve, ...). It only requires that:
 *   1. the browser-facing origin is HTTPS (`PUBLIC_ORIGIN`),
 *   2. the WebAuthn relying party (`RP_ID`) matches that origin,
 *   3. its own plain-HTTP socket is reachable only by loopback or by the
 *      reverse proxies explicitly listed in `TRUSTED_PROXIES`,
 *   4. the client-IP header it reads is one the proxy is declared to overwrite.
 *
 * Anything else is a misconfiguration and `dodo start` refuses to run.
 */

export const CLIENT_IP_HEADERS = ['none', 'x-real-ip', 'x-forwarded-for', 'cf-connecting-ip'] as const;
export type ClientIpHeader = (typeof CLIENT_IP_HEADERS)[number];

export const DEFAULT_BIND_HOST = '127.0.0.1';
export const DEFAULT_SERVER_PORT = 3001;
export const MAX_PROXY_HOPS = 8;

export type DeploymentConfig = {
  /** Normalized `https://host[:port]`, or null when unset/invalid. */
  publicOrigin: string | null;
  /** `host[:port]` of the public origin, lower-cased. */
  publicHost: string | null;
  /** Hostname of the public origin without port. */
  publicHostname: string | null;
  rpId: string | null;
  bindHost: string;
  port: number;
  trustedProxies: string[];
  clientIpHeader: ClientIpHeader;
  proxyHops: number;
};

export type DeploymentConfigResult = {
  config: DeploymentConfig;
  errors: string[];
};

type Env = Record<string, string | undefined>;

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.trim().toLowerCase());
}

export function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === 'localhost' || normalized === '::1' || /^127\.\d+\.\d+\.\d+$/.test(normalized);
}

function stripIpv6Brackets(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

/** Parses `10.0.0.0/8`, `172.17.0.1`, `fd00::/8` style entries. */
export function parseCidr(entry: string): { address: string; prefix: number; family: 'ipv4' | 'ipv6' } | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  const [rawAddress, rawPrefix, ...rest] = trimmed.split('/');
  if (rest.length > 0 || !rawAddress) return null;
  const address = stripIpv6Brackets(rawAddress);
  const version = isIP(address);
  if (version === 0) return null;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const maxPrefix = version === 4 ? 32 : 128;
  if (rawPrefix === undefined) {
    return { address, prefix: maxPrefix, family };
  }
  if (!/^\d{1,3}$/.test(rawPrefix)) return null;
  const prefix = Number(rawPrefix);
  if (prefix < 0 || prefix > maxPrefix) return null;
  return { address, prefix, family };
}

export function createTrustedProxyList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const parsed = parseCidr(entry);
    if (parsed) list.addSubnet(parsed.address, parsed.prefix, parsed.family);
  }
  return list;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parsePublicOrigin(raw: string | undefined, errors: string[]): URL | null {
  const value = raw?.trim();
  if (!value) {
    errors.push('PUBLIC_ORIGIN is not set. Set it to the HTTPS address your phone opens, e.g. PUBLIC_ORIGIN=https://dodo.example.com');
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    errors.push(`PUBLIC_ORIGIN "${value}" is not a valid URL.`);
    return null;
  }
  if (parsed.protocol !== 'https:') {
    errors.push(`PUBLIC_ORIGIN must use https:// (got ${parsed.protocol}//). DodoMux does not support plain-HTTP deployments.`);
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
    errors.push(`PUBLIC_ORIGIN must be an origin only (scheme + host[:port]) without path, query, or credentials (got "${value}").`);
    return null;
  }
  if (isIP(stripIpv6Brackets(parsed.hostname)) !== 0) {
    errors.push('PUBLIC_ORIGIN must use a domain name: WebAuthn Passkeys cannot be bound to a bare IP address.');
    return null;
  }
  return parsed;
}

/**
 * Reads the deployment settings from the environment and reports every
 * violation of the production contract. `errors` is empty only when
 * `dodo start` may serve the public internet safely.
 */
export function readDeploymentConfig(env: Env = process.env): DeploymentConfigResult {
  const errors: string[] = [];

  const originUrl = parsePublicOrigin(env.PUBLIC_ORIGIN, errors);
  const publicOrigin = originUrl ? originUrl.origin : null;
  const publicHost = originUrl ? originUrl.host.toLowerCase() : null;
  const publicHostname = originUrl ? originUrl.hostname.toLowerCase() : null;

  const rpId = env.RP_ID?.trim().toLowerCase() || null;
  if (!rpId) {
    errors.push('RP_ID is not set. Set it to the domain of PUBLIC_ORIGIN, e.g. RP_ID=dodo.example.com');
  } else if (publicHostname && publicHostname !== rpId && !publicHostname.endsWith(`.${rpId}`)) {
    errors.push(`RP_ID "${rpId}" does not match PUBLIC_ORIGIN host "${publicHostname}". RP_ID must equal that host or one of its parent domains.`);
  }

  const bindHost = env.HOST?.trim() || DEFAULT_BIND_HOST;
  if (bindHost !== 'localhost' && isIP(stripIpv6Brackets(bindHost)) === 0) {
    errors.push(`HOST "${bindHost}" must be an IP address (default ${DEFAULT_BIND_HOST}).`);
  }

  const rawPort = env.SERVER_PORT?.trim() || String(DEFAULT_SERVER_PORT);
  const port = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`SERVER_PORT "${rawPort}" must be an integer between 1 and 65535.`);
  }

  const trustedProxies = splitList(env.TRUSTED_PROXIES);
  const invalidProxies = trustedProxies.filter((entry) => !parseCidr(entry));
  if (invalidProxies.length > 0) {
    errors.push(`TRUSTED_PROXIES contains invalid entries: ${invalidProxies.join(', ')} (use IPs or CIDRs such as 172.17.0.0/16).`);
  }
  if (!isLoopbackBindHost(bindHost) && trustedProxies.length === 0) {
    errors.push(
      `HOST=${bindHost} exposes DodoMux beyond loopback, so TRUSTED_PROXIES must list the reverse proxy addresses allowed to connect (all other peers are dropped).`,
    );
  }

  const rawHeader = (env.CLIENT_IP_HEADER?.trim().toLowerCase() || 'none') as ClientIpHeader;
  const clientIpHeader: ClientIpHeader = CLIENT_IP_HEADERS.includes(rawHeader) ? rawHeader : 'none';
  if (!CLIENT_IP_HEADERS.includes(rawHeader)) {
    errors.push(`CLIENT_IP_HEADER "${env.CLIENT_IP_HEADER}" must be one of: ${CLIENT_IP_HEADERS.join(', ')}.`);
  }

  const rawHops = env.TRUSTED_PROXY_HOPS?.trim() || '1';
  const proxyHops = /^\d+$/.test(rawHops) ? Number(rawHops) : Number.NaN;
  if (!Number.isInteger(proxyHops) || proxyHops < 1 || proxyHops > MAX_PROXY_HOPS) {
    errors.push(`TRUSTED_PROXY_HOPS "${rawHops}" must be an integer between 1 and ${MAX_PROXY_HOPS}.`);
  }

  return {
    config: {
      publicOrigin,
      publicHost,
      publicHostname,
      rpId,
      bindHost,
      port: Number.isInteger(port) ? port : DEFAULT_SERVER_PORT,
      trustedProxies: trustedProxies.filter((entry) => parseCidr(entry)),
      clientIpHeader,
      proxyHops: Number.isInteger(proxyHops) && proxyHops >= 1 ? Math.min(proxyHops, MAX_PROXY_HOPS) : 1,
    },
    errors,
  };
}

export class DeploymentConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`DodoMux refused to start: ${problems.length} configuration problem(s).\n  - ${problems.join('\n  - ')}`);
    this.name = 'DeploymentConfigError';
    this.problems = problems;
  }
}

/** Throws a {@link DeploymentConfigError} unless the production contract holds. */
export function requireProductionConfig(env: Env = process.env): DeploymentConfig {
  const { config, errors } = readDeploymentConfig(env);
  if (errors.length > 0) {
    throw new DeploymentConfigError(errors);
  }
  return config;
}
