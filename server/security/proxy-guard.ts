import { isIP, type BlockList } from 'node:net';

import type { NextFunction, Request, Response } from 'express';

import {
  createTrustedProxyList,
  isLoopbackHostname,
  readDeploymentConfig,
  type ClientIpHeader,
} from './deployment-config.js';

/**
 * Transport-agnostic edge guard.
 *
 * DodoMux may sit behind any reverse proxy or tunnel. Nothing here assumes a
 * particular one: the operator declares which peers are proxies
 * (`TRUSTED_PROXIES`, loopback always included) and which client-IP header
 * those proxies overwrite (`CLIENT_IP_HEADER`). Headers from anything else are
 * ignored, and an address that cannot be attributed falls back to a shared,
 * throttled bucket instead of being exempted.
 */

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

type HeaderBag = Record<string, string | string[] | undefined>;
type SocketLike = { remoteAddress?: string | null };
type RequestLike = { headers?: HeaderBag; socket?: SocketLike | null };

export function normalizeIpAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1);
  }
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const ipv4Candidate = trimmed.slice('::ffff:'.length);
    if (isIP(ipv4Candidate) === 4) {
      return ipv4Candidate;
    }
  }
  return isIP(trimmed) !== 0 ? trimmed : null;
}

export function isLoopbackAddress(raw: unknown): boolean {
  const normalized = normalizeIpAddress(raw);
  if (!normalized) return false;
  return normalized === '::1' || /^127\.\d+\.\d+\.\d+$/.test(normalized);
}

function firstHeaderString(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0].trim() : null;
  }
  return typeof value === 'string' ? value.trim() : null;
}

/** A header that must carry exactly one value; duplicates are ambiguous. */
function singleHeaderString(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value.length === 1 && typeof value[0] === 'string' ? value[0].trim() : null;
  }
  return typeof value === 'string' ? value.trim() : null;
}

// ---------------------------------------------------------------------------
// Proxy trust
// ---------------------------------------------------------------------------

export type ProxyTrust = {
  clientIpHeader: ClientIpHeader;
  proxyHops: number;
  trustedProxies: BlockList;
  trustedProxyEntries: string[];
};

export function createProxyTrust(options: {
  clientIpHeader?: ClientIpHeader;
  proxyHops?: number;
  trustedProxies?: string[];
} = {}): ProxyTrust {
  const entries = options.trustedProxies ?? [];
  return {
    clientIpHeader: options.clientIpHeader ?? 'none',
    proxyHops: options.proxyHops ?? 1,
    trustedProxies: createTrustedProxyList(entries),
    trustedProxyEntries: [...entries],
  };
}

let cachedTrust: { key: string; trust: ProxyTrust } | null = null;

/** Proxy trust from the environment, cached until the relevant variables change. */
export function getProxyTrust(env: Record<string, string | undefined> = process.env): ProxyTrust {
  const key = [env.CLIENT_IP_HEADER, env.TRUSTED_PROXY_HOPS, env.TRUSTED_PROXIES].join('\u0000');
  if (cachedTrust?.key === key) return cachedTrust.trust;
  const { config } = readDeploymentConfig(env);
  const trust = createProxyTrust({
    clientIpHeader: config.clientIpHeader,
    proxyHops: config.proxyHops,
    trustedProxies: config.trustedProxies,
  });
  cachedTrust = { key, trust };
  return trust;
}

/** Loopback is always a trusted proxy hop; anything else must be listed in TRUSTED_PROXIES. */
export function isTrustedPeer(remoteAddress: unknown, trust: ProxyTrust = getProxyTrust()): boolean {
  const ip = normalizeIpAddress(remoteAddress);
  if (!ip) return false;
  if (isLoopbackAddress(ip)) return true;
  return trust.trustedProxies.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}

// ---------------------------------------------------------------------------
// Client address resolution
// ---------------------------------------------------------------------------

/** Rate-limit key for requests whose real client address cannot be attributed. */
export const SHARED_CLIENT_KEY = 'shared';

export type ClientAddress = {
  ip: string | null;
  source: 'socket' | 'header' | 'unresolved';
};

function readDeclaredHeaderIp(headers: HeaderBag, trust: ProxyTrust): string | null {
  switch (trust.clientIpHeader) {
    case 'x-real-ip':
      return normalizeIpAddress(singleHeaderString(headers['x-real-ip']));
    case 'cf-connecting-ip':
      return normalizeIpAddress(singleHeaderString(headers['cf-connecting-ip']));
    case 'x-forwarded-for': {
      const raw = headers['x-forwarded-for'];
      const joined = Array.isArray(raw) ? raw.join(',') : raw;
      if (typeof joined !== 'string') return null;
      // Every trusted proxy appends the address it received the request from,
      // so only the last `proxyHops` entries are proxy-written; anything further
      // left was supplied by the client and is never trusted.
      const hops = joined.split(',').map((entry) => entry.trim()).filter(Boolean);
      if (hops.length < trust.proxyHops) return null;
      return normalizeIpAddress(hops[hops.length - trust.proxyHops]);
    }
    default:
      return null;
  }
}

export function resolveClientAddress(req: RequestLike, trust: ProxyTrust = getProxyTrust()): ClientAddress {
  const socketIp = normalizeIpAddress(req.socket?.remoteAddress);
  if (!socketIp) {
    return { ip: null, source: 'unresolved' };
  }
  if (!isTrustedPeer(socketIp, trust)) {
    // A direct peer: its socket address is authoritative and its headers are ignored.
    return { ip: socketIp, source: 'socket' };
  }
  if (trust.clientIpHeader === 'none') {
    return { ip: null, source: 'unresolved' };
  }
  const headerIp = readDeclaredHeaderIp(req.headers ?? {}, trust);
  // A forwarded header claiming loopback is either spoofed or a proxy loop:
  // it must never turn into the local-machine identity.
  if (!headerIp || isLoopbackAddress(headerIp)) {
    return { ip: null, source: 'unresolved' };
  }
  return { ip: headerIp, source: 'header' };
}

/**
 * Rate-limit key for a request: the attributable client IP, or
 * {@link SHARED_CLIENT_KEY} when the deployment cannot attribute it.
 */
export function extractRealClientIp(req: RequestLike, trust: ProxyTrust = getProxyTrust()): string {
  return resolveClientAddress(req, trust).ip ?? SHARED_CLIENT_KEY;
}

export function isForwardedHttps(
  req: { secure?: boolean } & RequestLike,
  trust: ProxyTrust = getProxyTrust(),
): boolean {
  if (req.secure === true) return true;
  if (process.env.PUBLIC_ORIGIN?.trim().toLowerCase().startsWith('https://')) {
    return true;
  }
  if (isTrustedPeer(req.socket?.remoteAddress, trust)) {
    const proto = firstHeaderString(req.headers?.['x-forwarded-proto']);
    if (proto && proto.split(',')[0]?.trim().toLowerCase() === 'https') {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

export type PublicIpRateLimiterOptions = {
  maxRequestsPerMinute?: number;
  windowMs?: number;
  maxFailures?: number;
  banDurationMs?: number;
  /** Window budget shared by every request whose client IP cannot be attributed. */
  sharedMaxRequestsPerMinute?: number;
  now?: () => number;
};

type IpBucket = {
  timestamps: number[];
  failures: number;
  bannedUntil: number;
};

type RateVerdict = {
  allowed: boolean;
  retryAfterSeconds: number;
  banned: boolean;
};

/**
 * Sliding-window rate limiter & temporary IP ban for `/api/auth/*` and `/pair`.
 *
 * Attributable client IPs get a per-IP budget and a temporary ban after
 * repeated failures. Requests that cannot be attributed (no declared client-IP
 * header, or a TCP-passthrough tunnel) share one larger budget that throttles
 * but never bans, so a flood cannot lock the owner out for 15 minutes. No
 * address is exempt.
 */
export function createPublicIpRateLimiter(options: PublicIpRateLimiterOptions = {}) {
  const maxRequests = options.maxRequestsPerMinute ?? 10;
  const windowMs = options.windowMs ?? 60_000;
  const maxFailures = options.maxFailures ?? 8;
  const banDurationMs = options.banDurationMs ?? 15 * 60 * 1000;
  const sharedMaxRequests = options.sharedMaxRequestsPerMinute ?? 60;
  const getNow = options.now ?? (() => Date.now());
  const buckets = new Map<string, IpBucket>();
  let sharedTimestamps: number[] = [];

  const prune = (now: number): void => {
    if (buckets.size < 512) return;
    for (const [ip, bucket] of buckets.entries()) {
      const freshTimestamps = bucket.timestamps.filter((t) => now - t < windowMs);
      if (freshTimestamps.length === 0 && bucket.bannedUntil <= now && bucket.failures === 0) {
        buckets.delete(ip);
      }
    }
  };

  const isShared = (key: string): boolean => key === SHARED_CLIENT_KEY || key === 'unknown';

  const checkShared = (now: number): RateVerdict => {
    sharedTimestamps = sharedTimestamps.filter((ts) => now - ts < windowMs);
    if (sharedTimestamps.length >= sharedMaxRequests) {
      const oldest = sharedTimestamps[0] ?? now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
        banned: false,
      };
    }
    sharedTimestamps.push(now);
    return { allowed: true, retryAfterSeconds: 0, banned: false };
  };

  const checkAndRecordRequest = (rawIp: string): RateVerdict => {
    const now = getNow();
    if (isShared(rawIp)) {
      return checkShared(now);
    }

    prune(now);
    const bucket = buckets.get(rawIp) ?? { timestamps: [], failures: 0, bannedUntil: 0 };

    if (bucket.bannedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.bannedUntil - now) / 1000)),
        banned: true,
      };
    }

    bucket.timestamps = bucket.timestamps.filter((ts) => now - ts < windowMs);
    if (bucket.timestamps.length >= maxRequests) {
      bucket.bannedUntil = now + banDurationMs;
      buckets.set(rawIp, bucket);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(banDurationMs / 1000)),
        banned: true,
      };
    }

    bucket.timestamps.push(now);
    buckets.set(rawIp, bucket);
    return { allowed: true, retryAfterSeconds: 0, banned: false };
  };

  const recordFailure = (rawIp: string): void => {
    if (isShared(rawIp)) return;
    const now = getNow();
    const bucket = buckets.get(rawIp) ?? { timestamps: [], failures: 0, bannedUntil: 0 };
    bucket.failures += 1;
    if (bucket.failures >= maxFailures) {
      bucket.bannedUntil = now + banDurationMs;
    }
    buckets.set(rawIp, bucket);
  };

  const clearFailures = (rawIp: string): void => {
    if (isShared(rawIp)) return;
    const bucket = buckets.get(rawIp);
    if (bucket) {
      bucket.failures = 0;
      bucket.bannedUntil = 0;
    }
  };

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const clientIp = extractRealClientIp(req);
    const verdict = checkAndRecordRequest(clientIp);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({
        error: 'Too many authentication requests. Temporarily blocked.',
        retryAfterSeconds: verdict.retryAfterSeconds,
      });
      return;
    }
    next();
  };

  return {
    checkAndRecordRequest,
    recordFailure,
    clearFailures,
    middleware,
  };
}

// ---------------------------------------------------------------------------
// HTTPS-only transport guard
// ---------------------------------------------------------------------------

export const HSTS_HEADER_VALUE = 'max-age=31536000';

function readForwardedProto(headers: HeaderBag | undefined): string | null {
  const proto = firstHeaderString(headers?.['x-forwarded-proto']);
  return proto ? proto.split(',')[0]?.trim().toLowerCase() || null : null;
}

function normalizeHostHeader(value: string | null): { host: string; hostname: string } | null {
  if (!value) return null;
  try {
    // `https://` drops an explicit default :443 so "host:443" equals "host".
    const parsed = new URL(`https://${value.trim()}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search) return null;
    return { host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

export type TransportVerdict =
  | { ok: true }
  | { ok: false; status: 403 | 421; error: string };

/**
 * Production edge rules, evaluated before any route:
 *  - a trusted proxy that reports `X-Forwarded-Proto` other than `https` is refused;
 *  - the Host (or a trusted `X-Forwarded-Host`) must be the public origin's host,
 *    or a loopback name for local health checks. Raw-IP and foreign hosts
 *    (port exposed by mistake, DNS rebinding) are refused.
 */
export function checkTransport(
  req: RequestLike,
  publicOrigin: string,
  trust: ProxyTrust = getProxyTrust(),
): TransportVerdict {
  const trustedPeer = isTrustedPeer(req.socket?.remoteAddress, trust);
  const headers = req.headers ?? {};

  if (trustedPeer) {
    const proto = readForwardedProto(headers);
    if (proto && proto !== 'https') {
      return {
        ok: false,
        status: 403,
        error: `DodoMux only serves HTTPS. The reverse proxy forwarded a ${proto} request; open ${publicOrigin} instead (or make the proxy redirect HTTP to HTTPS).`,
      };
    }
  }

  const publicHost = new URL(publicOrigin).host.toLowerCase();
  const host = normalizeHostHeader(singleHeaderString(headers.host));
  if (host && (host.host === publicHost || isLoopbackHostname(host.hostname))) {
    return { ok: true };
  }
  if (trustedPeer) {
    const forwardedHost = normalizeHostHeader(
      firstHeaderString(headers['x-forwarded-host'])?.split(',')[0]?.trim() ?? null,
    );
    if (forwardedHost && forwardedHost.host === publicHost) {
      return { ok: true };
    }
  }
  return {
    ok: false,
    status: 421,
    error: `This DodoMux server only answers for ${publicOrigin}. If you use a reverse proxy, forward the original Host header (or X-Forwarded-Host).`,
  };
}

export function createTransportGuard(options: {
  getPublicOrigin?: () => string | undefined;
} = {}) {
  const readPublicOrigin = options.getPublicOrigin ?? (() => process.env.PUBLIC_ORIGIN);

  return (req: Request, res: Response, next: NextFunction): void => {
    const configured = normalizeOriginString(readPublicOrigin());
    if (!configured || !configured.startsWith('https://')) {
      // Local development only: production `dodo start` refuses to boot without an HTTPS origin.
      next();
      return;
    }
    res.setHeader('Strict-Transport-Security', HSTS_HEADER_VALUE);
    const verdict = checkTransport(req, configured);
    if (!verdict.ok) {
      res.status(verdict.status).type('text/plain').send(verdict.error);
      return;
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// Origin guard (CSRF / CSWSH)
// ---------------------------------------------------------------------------

export function normalizeOriginString(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() === 'null') {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function originMatchesFallbackHost(
  originHeader: string,
  hostHeader: string | undefined,
  forwardedHostHeader: string | undefined,
): boolean {
  const normalizedOrigin = normalizeOriginString(originHeader);
  if (!normalizedOrigin) return false;
  const parsedOrigin = new URL(normalizedOrigin);
  const originHost = parsedOrigin.host.toLowerCase();

  const candidates = [hostHeader, forwardedHostHeader]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.split(',')[0]!.trim().toLowerCase());

  if (candidates.includes(originHost)) {
    return true;
  }

  const loopbackNames = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  const reqHostOnly = hostHeader ? hostHeader.split(',')[0]!.trim().split(':')[0]!.toLowerCase() : '';
  return loopbackNames.has(parsedOrigin.hostname.toLowerCase()) && loopbackNames.has(reqHostOnly);
}

/**
 * Enforces `Origin === PUBLIC_ORIGIN` on all state-changing HTTP requests
 * (`POST`, `PUT`, `PATCH`, `DELETE`) and every WebSocket `upgrade` handshake
 * to prevent CSRF and Cross-Site WebSocket Hijacking (CSWSH). Browsers send
 * `Origin` on every state-changing request, so a missing header is refused.
 */
export function createStrictOriginGuard(options: {
  getPublicOrigin?: () => string | undefined;
} = {}) {
  const readPublicOrigin = options.getPublicOrigin ?? (() => process.env.PUBLIC_ORIGIN);

  const checkWebSocketUpgrade = (
    req: RequestLike & { headers: HeaderBag },
  ): { ok: true } | { ok: false; error: string } => {
    const configuredOrigin = normalizeOriginString(readPublicOrigin());
    const requestOrigin = firstHeaderString(req.headers.origin);

    if (configuredOrigin) {
      if (!requestOrigin || normalizeOriginString(requestOrigin) !== configuredOrigin) {
        return {
          ok: false,
          error: 'WebSocket upgrade Origin does not match PUBLIC_ORIGIN.',
        };
      }
      if (configuredOrigin.startsWith('https://') && isTrustedPeer(req.socket?.remoteAddress)) {
        const proto = readForwardedProto(req.headers);
        if (proto && proto !== 'https') {
          return {
            ok: false,
            error: 'WebSocket upgrade arrived over plain HTTP; DodoMux only accepts wss://.',
          };
        }
      }
      return { ok: true };
    }

    // Local development fallback when PUBLIC_ORIGIN is unset: require same-origin
    if (!requestOrigin) {
      return { ok: true };
    }
    const host = firstHeaderString(req.headers.host) ?? undefined;
    const forwardedHost = firstHeaderString(req.headers['x-forwarded-host']) ?? undefined;
    if (!originMatchesFallbackHost(requestOrigin, host, forwardedHost)) {
      return {
        ok: false,
        error: 'Cross-site WebSocket upgrade rejected.',
      };
    }
    return { ok: true };
  };

  const checkHttpRequest = (req: {
    method?: string;
    headers?: HeaderBag;
  }): { ok: true } | { ok: false; error: string } => {
    const method = (req.method ?? 'GET').toUpperCase();
    const headers = req.headers ?? {};
    const configuredOrigin = normalizeOriginString(readPublicOrigin());
    const requestOrigin = firstHeaderString(headers.origin);

    if (STATE_CHANGING_METHODS.has(method)) {
      if (!requestOrigin) {
        return {
          ok: false,
          error: 'Forbidden: state-changing requests must carry an Origin header.',
        };
      }
      if (configuredOrigin) {
        if (normalizeOriginString(requestOrigin) !== configuredOrigin) {
          return {
            ok: false,
            error: 'Forbidden: Origin header must strictly match PUBLIC_ORIGIN.',
          };
        }
        return { ok: true };
      }

      const host = firstHeaderString(headers.host) ?? undefined;
      const forwardedHost = firstHeaderString(headers['x-forwarded-host']) ?? undefined;
      if (!originMatchesFallbackHost(requestOrigin, host, forwardedHost)) {
        return {
          ok: false,
          error: 'Forbidden: Cross-site state-changing request rejected.',
        };
      }
      return { ok: true };
    }

    // Safe read methods (GET/HEAD): if Origin is sent, still verify it matches
    if (requestOrigin) {
      if (configuredOrigin) {
        if (normalizeOriginString(requestOrigin) !== configuredOrigin) {
          return {
            ok: false,
            error: 'Forbidden: Cross-origin API read rejected.',
          };
        }
      } else {
        const host = firstHeaderString(headers.host) ?? undefined;
        const forwardedHost = firstHeaderString(headers['x-forwarded-host']) ?? undefined;
        if (!originMatchesFallbackHost(requestOrigin, host, forwardedHost)) {
          return {
            ok: false,
            error: 'Forbidden: Cross-origin API read rejected.',
          };
        }
      }
    }

    return { ok: true };
  };

  const httpMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const verdict = checkHttpRequest(req);
    if (!verdict.ok) {
      res.status(403).json({ error: verdict.error });
      return;
    }
    next();
  };

  return {
    checkWebSocketUpgrade,
    checkHttpRequest,
    httpMiddleware,
  };
}
