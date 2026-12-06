import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createProxyTrust,
  createPublicIpRateLimiter,
  createStrictOriginGuard,
  extractRealClientIp,
  SHARED_CLIENT_KEY,
} from '../security/proxy-guard';

// The auth middleware creates its signing secret in the database on load;
// keep that in a throwaway file instead of the developer's ~/.dodomux.
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-security-')), 'db.sqlite');
const { AUTH_COOKIE_NAME, getAuthCookieOptions, TOKEN_MAX_AGE_MS } = await import('../middleware/auth.js');
const { WS_HEARTBEAT_INTERVAL_MS } = await import('../modules/websocket/services/websocket-server.service');

test('extractRealClientIp reads only the declared client-IP header, and only from trusted peers', () => {
  const realIp = createProxyTrust({ clientIpHeader: 'x-real-ip' });
  assert.equal(
    extractRealClientIp(
      { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-real-ip': '203.0.113.42' } },
      realIp,
    ),
    '203.0.113.42',
  );

  // Undeclared headers are ignored even from loopback: the request is unattributable.
  assert.equal(
    extractRealClientIp(
      { socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': '198.51.100.17' } },
      realIp,
    ),
    SHARED_CLIENT_KEY,
  );

  // With CLIENT_IP_HEADER=none nothing is read from headers.
  assert.equal(
    extractRealClientIp(
      { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-real-ip': '203.0.113.42' } },
      createProxyTrust(),
    ),
    SHARED_CLIENT_KEY,
  );

  // A non-proxy peer is taken literally; its spoofed headers are ignored.
  assert.equal(
    extractRealClientIp(
      { socket: { remoteAddress: '192.168.1.50' }, headers: { 'x-real-ip': '8.8.8.8', 'x-forwarded-for': '1.1.1.1' } },
      realIp,
    ),
    '192.168.1.50',
  );

  // A declared proxy outside loopback is trusted only when listed.
  const dockerProxy = createProxyTrust({ clientIpHeader: 'x-real-ip', trustedProxies: ['172.17.0.0/16'] });
  assert.equal(
    extractRealClientIp({ socket: { remoteAddress: '172.17.0.2' }, headers: { 'x-real-ip': '203.0.113.9' } }, dockerProxy),
    '203.0.113.9',
  );
});

test('extractRealClientIp never lets a forwarded header claim loopback', () => {
  const realIp = createProxyTrust({ clientIpHeader: 'x-real-ip' });
  for (const spoofed of ['127.0.0.1', '::1', '127.8.8.8', '::ffff:127.0.0.1']) {
    assert.equal(
      extractRealClientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-real-ip': spoofed } }, realIp),
      SHARED_CLIENT_KEY,
      spoofed,
    );
  }
  // Duplicate X-Real-IP values are ambiguous and ignored.
  assert.equal(
    extractRealClientIp(
      { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-real-ip': ['203.0.113.1', '203.0.113.2'] } },
      realIp,
    ),
    SHARED_CLIENT_KEY,
  );
});

test('X-Forwarded-For is read from the right by trusted proxy hops, never from the client-controlled left', () => {
  const oneHop = createProxyTrust({ clientIpHeader: 'x-forwarded-for', proxyHops: 1 });
  // nginx `$proxy_add_x_forwarded_for` appends the real peer after a client-supplied value.
  assert.equal(
    extractRealClientIp(
      { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.17' } },
      oneHop,
    ),
    '198.51.100.17',
  );
  const twoHops = createProxyTrust({ clientIpHeader: 'x-forwarded-for', proxyHops: 2 });
  assert.equal(
    extractRealClientIp(
      { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.17, 10.0.0.2' } },
      twoHops,
    ),
    '198.51.100.17',
  );
  assert.equal(
    extractRealClientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '10.0.0.2' } }, twoHops),
    SHARED_CLIENT_KEY,
  );
});

test('createPublicIpRateLimiter bans abusive client IPs and throttles unattributable traffic without exemptions', () => {
  let clock = 1_000_000;
  const limiter = createPublicIpRateLimiter({
    maxRequestsPerMinute: 10,
    windowMs: 60_000,
    maxFailures: 5,
    banDurationMs: 15 * 60 * 1000,
    sharedMaxRequestsPerMinute: 30,
    now: () => clock,
  });

  // 10 requests from public IP allowed
  for (let i = 0; i < 10; i += 1) {
    assert.equal(limiter.checkAndRecordRequest('203.0.113.99').allowed, true);
  }
  // 11th request triggers 15-minute ban
  const eleventh = limiter.checkAndRecordRequest('203.0.113.99');
  assert.equal(eleventh.allowed, false);
  assert.equal(eleventh.banned, true);
  assert.equal(eleventh.retryAfterSeconds, 900);

  // Loopback is no longer exempt: it is an ordinary key.
  for (let i = 0; i < 10; i += 1) {
    assert.equal(limiter.checkAndRecordRequest('127.0.0.1').allowed, true);
  }
  assert.equal(limiter.checkAndRecordRequest('127.0.0.1').allowed, false);

  // Unattributable traffic shares one throttled budget that never bans.
  for (let i = 0; i < 30; i += 1) {
    limiter.recordFailure(SHARED_CLIENT_KEY);
    assert.equal(limiter.checkAndRecordRequest(SHARED_CLIENT_KEY).allowed, true);
  }
  const throttled = limiter.checkAndRecordRequest(SHARED_CLIENT_KEY);
  assert.equal(throttled.allowed, false);
  assert.equal(throttled.banned, false);
  clock += 60_001;
  assert.equal(limiter.checkAndRecordRequest(SHARED_CLIENT_KEY).allowed, true);

  // Advance clock past 15-minute ban -> public IP recovers
  clock += 15 * 60 * 1000;
  assert.equal(limiter.checkAndRecordRequest('203.0.113.99').allowed, true);
});

test('createStrictOriginGuard enforces Origin === PUBLIC_ORIGIN on HTTP mutations and WS upgrades', () => {
  const guard = createStrictOriginGuard({
    getPublicOrigin: () => 'https://dodo.example.com',
  });

  // Matching PUBLIC_ORIGIN succeeds
  assert.deepEqual(
    guard.checkHttpRequest({
      method: 'POST',
      headers: { origin: 'https://dodo.example.com' },
    }),
    { ok: true },
  );
  assert.deepEqual(
    guard.checkWebSocketUpgrade({
      headers: { origin: 'https://dodo.example.com' },
    }),
    { ok: true },
  );

  // Mismatched or missing Origin on POST / WS upgrade is rejected (anti-CSRF & anti-CSWSH)
  assert.equal(
    guard.checkHttpRequest({
      method: 'POST',
      headers: { origin: 'https://evil.attacker.example' },
    }).ok,
    false,
  );
  assert.equal(
    guard.checkHttpRequest({
      method: 'POST',
      headers: {},
    }).ok,
    false,
  );
  assert.equal(
    guard.checkWebSocketUpgrade({
      headers: { origin: 'https://evil.attacker.example' },
    }).ok,
    false,
  );
  assert.equal(
    guard.checkWebSocketUpgrade({
      headers: {},
    }).ok,
    false,
  );
});

test('createStrictOriginGuard refuses state-changing requests without Origin even when PUBLIC_ORIGIN is unset', () => {
  const guard = createStrictOriginGuard({ getPublicOrigin: () => undefined });
  assert.equal(guard.checkHttpRequest({ method: 'POST', headers: { host: '127.0.0.1:3000' } }).ok, false);
  assert.equal(
    guard.checkHttpRequest({ method: 'POST', headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } }).ok,
    true,
  );
  assert.equal(guard.checkHttpRequest({ method: 'GET', headers: { host: '127.0.0.1:3000' } }).ok, true);
});

test('WebSocket upgrades relayed as plain HTTP by a trusted proxy are refused', () => {
  const guard = createStrictOriginGuard({ getPublicOrigin: () => 'https://dodo.example.com' });
  assert.equal(
    guard.checkWebSocketUpgrade({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { origin: 'https://dodo.example.com', 'x-forwarded-proto': 'http' },
    }).ok,
    false,
  );
  assert.equal(
    guard.checkWebSocketUpgrade({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { origin: 'https://dodo.example.com', 'x-forwarded-proto': 'https' },
    }).ok,
    true,
  );
});

test('Session cookie enforces Secure; HttpOnly; SameSite=Strict; Path=/ behind an HTTPS proxy and 30d TTL', () => {
  assert.equal(AUTH_COOKIE_NAME, 'dodomux_auth');
  assert.equal(TOKEN_MAX_AGE_MS, 30 * 24 * 60 * 60 * 1000);

  const opts = getAuthCookieOptions({
    secure: false,
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(opts.httpOnly, true);
  assert.equal(opts.secure, true);
  assert.equal(opts.sameSite, 'strict');
  assert.equal(opts.path, '/');
});

test('WebSocket heartbeat Ping interval is fixed at 25_000ms (25s)', () => {
  assert.equal(WS_HEARTBEAT_INTERVAL_MS, 25_000);
});
