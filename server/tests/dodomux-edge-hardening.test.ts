import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  DeploymentConfigError,
  parseCidr,
  readDeploymentConfig,
  requireProductionConfig,
} from '../security/deployment-config';
import {
  checkTransport,
  createProxyTrust,
  createTransportGuard,
  HSTS_HEADER_VALUE,
  isTrustedPeer,
} from '../security/proxy-guard';

const VALID_ENV = {
  PUBLIC_ORIGIN: 'https://dodo.example.com',
  RP_ID: 'dodo.example.com',
};

// ---------------------------------------------------------------------------
// Production configuration contract
// ---------------------------------------------------------------------------

test('a minimal HTTPS deployment is accepted with loopback defaults', () => {
  const { config, errors } = readDeploymentConfig(VALID_ENV);
  assert.deepEqual(errors, []);
  assert.equal(config.publicOrigin, 'https://dodo.example.com');
  assert.equal(config.bindHost, '127.0.0.1');
  assert.equal(config.port, 3001);
  assert.equal(config.clientIpHeader, 'none');
  assert.equal(config.proxyHops, 1);
});

test('dodo start refuses a missing or non-HTTPS PUBLIC_ORIGIN', () => {
  assert.match(readDeploymentConfig({ RP_ID: 'dodo.example.com' }).errors.join('\n'), /PUBLIC_ORIGIN is not set/);
  assert.match(
    readDeploymentConfig({ ...VALID_ENV, PUBLIC_ORIGIN: 'http://dodo.example.com' }).errors.join('\n'),
    /must use https/,
  );
  assert.match(
    readDeploymentConfig({ ...VALID_ENV, PUBLIC_ORIGIN: 'https://dodo.example.com/app' }).errors.join('\n'),
    /origin only/,
  );
  assert.match(
    readDeploymentConfig({ PUBLIC_ORIGIN: 'https://203.0.113.5', RP_ID: '203.0.113.5' }).errors.join('\n'),
    /domain name/,
  );
  assert.throws(() => requireProductionConfig({}), DeploymentConfigError);
});

test('RP_ID must be the public host or one of its parent domains', () => {
  assert.deepEqual(readDeploymentConfig({ ...VALID_ENV, RP_ID: 'example.com' }).errors, []);
  assert.match(readDeploymentConfig({ ...VALID_ENV, RP_ID: 'other.example.com' }).errors.join('\n'), /does not match/);
  assert.match(readDeploymentConfig({ ...VALID_ENV, RP_ID: 'ample.com' }).errors.join('\n'), /does not match/);
  assert.match(readDeploymentConfig({ PUBLIC_ORIGIN: VALID_ENV.PUBLIC_ORIGIN }).errors.join('\n'), /RP_ID is not set/);
});

test('a non-loopback bind requires an explicit TRUSTED_PROXIES allowlist', () => {
  assert.match(readDeploymentConfig({ ...VALID_ENV, HOST: '0.0.0.0' }).errors.join('\n'), /TRUSTED_PROXIES must list/);
  assert.deepEqual(readDeploymentConfig({ ...VALID_ENV, HOST: '0.0.0.0', TRUSTED_PROXIES: '172.17.0.0/16' }).errors, []);
  assert.deepEqual(readDeploymentConfig({ ...VALID_ENV, HOST: '127.0.0.2' }).errors, []);
  assert.match(
    readDeploymentConfig({ ...VALID_ENV, HOST: '0.0.0.0', TRUSTED_PROXIES: '172.17.0.0/99' }).errors.join('\n'),
    /invalid entries/,
  );
  assert.match(readDeploymentConfig({ ...VALID_ENV, HOST: 'my-host' }).errors.join('\n'), /must be an IP address/);
});

test('CLIENT_IP_HEADER, TRUSTED_PROXY_HOPS and SERVER_PORT are validated', () => {
  assert.match(readDeploymentConfig({ ...VALID_ENV, CLIENT_IP_HEADER: 'x-client-ip' }).errors.join('\n'), /CLIENT_IP_HEADER/);
  assert.match(readDeploymentConfig({ ...VALID_ENV, TRUSTED_PROXY_HOPS: '0' }).errors.join('\n'), /TRUSTED_PROXY_HOPS/);
  assert.match(readDeploymentConfig({ ...VALID_ENV, SERVER_PORT: '70000' }).errors.join('\n'), /SERVER_PORT/);
  assert.equal(readDeploymentConfig({ ...VALID_ENV, CLIENT_IP_HEADER: 'X-Real-IP' }).config.clientIpHeader, 'x-real-ip');
});

test('parseCidr accepts single addresses and prefixes for both families', () => {
  assert.deepEqual(parseCidr('172.17.0.1'), { address: '172.17.0.1', prefix: 32, family: 'ipv4' });
  assert.deepEqual(parseCidr('fd00::/8'), { address: 'fd00::', prefix: 8, family: 'ipv6' });
  assert.equal(parseCidr('10.0.0.0/33'), null);
  assert.equal(parseCidr('example.com'), null);
});

// ---------------------------------------------------------------------------
// Trusted peers
// ---------------------------------------------------------------------------

test('only loopback and TRUSTED_PROXIES entries are trusted peers', () => {
  const trust = createProxyTrust({ trustedProxies: ['172.17.0.0/16', 'fd00::/8'] });
  assert.equal(isTrustedPeer('127.0.0.1', trust), true);
  assert.equal(isTrustedPeer('::ffff:127.0.0.1', trust), true);
  assert.equal(isTrustedPeer('172.17.3.4', trust), true);
  assert.equal(isTrustedPeer('fd00::1', trust), true);
  assert.equal(isTrustedPeer('203.0.113.7', trust), false);
  assert.equal(isTrustedPeer('192.168.1.10', trust), false);
  assert.equal(isTrustedPeer(undefined, trust), false);
});

// ---------------------------------------------------------------------------
// HTTPS-only transport guard
// ---------------------------------------------------------------------------

test('checkTransport refuses proxied plain HTTP and foreign Host headers', () => {
  const origin = 'https://dodo.example.com';
  const trust = createProxyTrust();
  const fromProxy = (headers: Record<string, string>) => ({ socket: { remoteAddress: '127.0.0.1' }, headers });

  assert.deepEqual(checkTransport(fromProxy({ host: 'dodo.example.com', 'x-forwarded-proto': 'https' }), origin, trust), { ok: true });
  assert.deepEqual(checkTransport(fromProxy({ host: 'dodo.example.com:443' }), origin, trust), { ok: true });
  // Proxies that rewrite Host to the upstream address are accepted (loopback name)...
  assert.deepEqual(checkTransport(fromProxy({ host: '127.0.0.1:3001' }), origin, trust), { ok: true });
  // ...or identified by X-Forwarded-Host.
  assert.deepEqual(
    checkTransport(fromProxy({ host: 'upstream.internal', 'x-forwarded-host': 'dodo.example.com' }), origin, trust),
    { ok: true },
  );

  const plain = checkTransport(fromProxy({ host: 'dodo.example.com', 'x-forwarded-proto': 'http' }), origin, trust);
  assert.equal(plain.ok, false);
  assert.equal(!plain.ok && plain.status, 403);

  const rawIp = checkTransport(fromProxy({ host: '203.0.113.5:3001' }), origin, trust);
  assert.equal(!rawIp.ok && rawIp.status, 421);
  const rebinding = checkTransport(fromProxy({ host: 'attacker.example' }), origin, trust);
  assert.equal(!rebinding.ok && rebinding.status, 421);

  // X-Forwarded-Host from a peer that is not a trusted proxy is ignored.
  const direct = checkTransport(
    { socket: { remoteAddress: '192.168.1.9' }, headers: { host: '192.168.1.5:3001', 'x-forwarded-host': 'dodo.example.com' } },
    origin,
    trust,
  );
  assert.equal(direct.ok, false);
});

test('createTransportGuard sets HSTS in production and stays out of local development', () => {
  const run = (publicOrigin: string | undefined, req: Record<string, unknown>) => {
    const headers: Record<string, string> = {};
    let status = 0;
    let nextCalled = false;
    const res = {
      setHeader: (name: string, value: string) => {
        headers[name.toLowerCase()] = value;
      },
      status(code: number) {
        status = code;
        return this;
      },
      type() {
        return this;
      },
      send() {
        return this;
      },
    };
    createTransportGuard({ getPublicOrigin: () => publicOrigin })(req as never, res as never, () => {
      nextCalled = true;
    });
    return { headers, status, nextCalled };
  };

  const ok = run('https://dodo.example.com', { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'dodo.example.com' } });
  assert.equal(ok.nextCalled, true);
  assert.equal(ok.headers['strict-transport-security'], HSTS_HEADER_VALUE);

  const refused = run('https://dodo.example.com', {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'dodo.example.com', 'x-forwarded-proto': 'http' },
  });
  assert.equal(refused.nextCalled, false);
  assert.equal(refused.status, 403);

  const dev = run(undefined, { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'anything' } });
  assert.equal(dev.nextCalled, true);
  assert.equal(dev.headers['strict-transport-security'], undefined);
});

// ---------------------------------------------------------------------------
// Regression: removed preview pairing endpoint stays unreachable
// ---------------------------------------------------------------------------

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-auth-surface-'));
process.env.DATABASE_PATH = path.join(tempRoot, 'dodomux.db');
delete process.env.PUBLIC_ORIGIN;
delete process.env.RP_ID;
process.env.DODOMUX_DEV_PREVIEW = '1';
process.env.DODOMUX_PREVIEW = '1';

const { closeConnection, initializeDatabase } = await import('../modules/database/index.js');
await initializeDatabase();
const express = (await import('express')).default;
const { default: authRoutes } = await import('../routes/auth.js');
const { createStrictOriginGuard } = await import('../security/proxy-guard');

after(() => {
  closeConnection();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function startAuthApp(): Promise<{ base: string; server: Server }> {
  const app = express();
  app.use('/api', createStrictOriginGuard().httpMiddleware);
  app.use('/api/auth', express.json());
  app.use('/api/auth', authRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

test('removed preview pairing route stays unavailable even when legacy env flags are set', async () => {
  const { base, server } = await startAuthApp();
  try {
    const noOrigin = await fetch(`${base}/api/auth/preview/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'issue-code' }),
    });
    assert.equal(noOrigin.status, 403);

    const sameOrigin = await fetch(`${base}/api/auth/preview/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ action: 'issue-code' }),
    });
    assert.equal(sameOrigin.status, 404);

    const statusResponse = await fetch(`${base}/api/auth/status`);
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal('previewMode' in status, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
