import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseArgs } from '../cli.js';
import { applyEnvUpdates, parseEnvText, writeEnvFile } from '../cli-commands/env-file';
import { buildSetupEnv, normalizeOriginInput, validateSetupAnswers, type SetupAnswers } from '../cli-commands/setup';
import { buildServicePath, quoteSystemdWord, renderServiceUnit } from '../cli-commands/service';
import { classifyClientIp, classifyPlainHttp, SPOOF_PROBE_IP } from '../cli-commands/doctor';

test('parseArgs understands setup flags, inline values and service actions', () => {
  const setup = parseArgs([
    'setup',
    '--origin=https://dodo.example.com',
    '--client-ip-header',
    'x-real-ip',
    '--host',
    '0.0.0.0',
    '--trusted-proxies=172.17.0.0/16',
    '--no-service',
    '--yes',
  ]);
  assert.equal(setup.command, 'setup');
  assert.equal(setup.options.origin, 'https://dodo.example.com');
  assert.equal(setup.options.clientIpHeader, 'x-real-ip');
  assert.equal(setup.options.host, '0.0.0.0');
  assert.equal(setup.options.trustedProxies, '172.17.0.0/16');
  assert.equal(setup.options.service, false);
  assert.equal(setup.options.yes, true);

  const logs = parseArgs(['service', 'logs', '-f']);
  assert.equal(logs.command, 'service');
  assert.equal(logs.subcommand, 'logs');
  assert.equal(logs.options.follow, true);

  assert.equal(parseArgs(['--port', '3005']).command, 'start');
  assert.equal(parseArgs(['--port', '3005']).options.serverPort, '3005');
  assert.equal(parseArgs(['uninstall', '--purge']).options.purge, true);
});

test('env file updates keep comments and unrelated keys, and remove defaults', () => {
  const before = '# my settings\nVAPID_SUBJECT=mailto:me@example.com\nHOST=0.0.0.0\nPUBLIC_ORIGIN=https://old.example.com\n';
  const after = applyEnvUpdates(before, { PUBLIC_ORIGIN: 'https://dodo.example.com', HOST: null, RP_ID: 'dodo.example.com' });
  assert.equal(
    after,
    '# my settings\nVAPID_SUBJECT=mailto:me@example.com\nPUBLIC_ORIGIN=https://dodo.example.com\nRP_ID=dodo.example.com\n',
  );
  assert.deepEqual([...parseEnvText(after).keys()], ['VAPID_SUBJECT', 'PUBLIC_ORIGIN', 'RP_ID']);
  assert.throws(() => applyEnvUpdates('', { PUBLIC_ORIGIN: 'https://x\nHOST=0.0.0.0' }), /line breaks/);
});

test('writeEnvFile creates a 0600 file inside a 0700 directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-env-'));
  try {
    const file = path.join(root, 'conf', 'dodomux.env');
    writeEnvFile(file, { PUBLIC_ORIGIN: 'https://dodo.example.com' });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    writeEnvFile(file, { RP_ID: 'dodo.example.com' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'PUBLIC_ORIGIN=https://dodo.example.com\nRP_ID=dodo.example.com\n');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['dodomux.env']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setup normalizes the origin and only writes non-default settings', () => {
  assert.equal(normalizeOriginInput('dodo.example.com/'), 'https://dodo.example.com');
  assert.equal(normalizeOriginInput('http://dodo.example.com'), 'http://dodo.example.com');

  const answers: SetupAnswers = {
    origin: 'https://dodo.example.com',
    rpId: 'dodo.example.com',
    port: '3001',
    host: '127.0.0.1',
    trustedProxies: '',
    clientIpHeader: 'none',
    proxyHops: '1',
  };
  assert.deepEqual(buildSetupEnv(answers), {
    PUBLIC_ORIGIN: 'https://dodo.example.com',
    RP_ID: 'dodo.example.com',
    SERVER_PORT: '3001',
    HOST: null,
    TRUSTED_PROXIES: null,
    CLIENT_IP_HEADER: 'none',
    TRUSTED_PROXY_HOPS: null,
  });
  assert.deepEqual(validateSetupAnswers(answers), []);

  // Unsafe answers are rejected before anything is written.
  assert.match(validateSetupAnswers({ ...answers, origin: 'http://dodo.example.com' }).join('\n'), /https/);
  assert.match(validateSetupAnswers({ ...answers, host: '0.0.0.0' }).join('\n'), /TRUSTED_PROXIES/);
  assert.deepEqual(
    buildSetupEnv({ ...answers, clientIpHeader: 'x-forwarded-for', proxyHops: '2', host: '0.0.0.0', trustedProxies: ' 172.17.0.0/16 , 10.0.0.5 ' }),
    {
      PUBLIC_ORIGIN: 'https://dodo.example.com',
      RP_ID: 'dodo.example.com',
      SERVER_PORT: '3001',
      HOST: '0.0.0.0',
      TRUSTED_PROXIES: '172.17.0.0/16,10.0.0.5',
      CLIENT_IP_HEADER: 'x-forwarded-for',
      TRUSTED_PROXY_HOPS: '2',
    },
  );
});

test('systemd unit rendering escapes specifiers, variables and spaces', () => {
  assert.equal(quoteSystemdWord('/home/me/.dodomux/runtime/bin/node', true), '/home/me/.dodomux/runtime/bin/node');
  assert.equal(quoteSystemdWord('/home/me/my apps/node', true), '"/home/me/my apps/node"');
  assert.equal(quoteSystemdWord('/opt/100%/$HOME', true), '"/opt/100%%/$$HOME"');
  assert.equal(quoteSystemdWord('PATH=/a b:/c'), '"PATH=/a b:/c"');

  const unit = renderServiceUnit({
    executable: '/home/me/.dodomux/runtime/node-v24.23.0/bin/node',
    args: ['/home/me/.dodomux/current/scripts/dodo-runtime.mjs', 'start'],
    environment: { DODOMUX_ENV_FILE: '/home/me/.dodomux/dodomux.env' },
  });
  assert.match(unit, /^ExecStart=\/home\/me\/\.dodomux\/runtime\/node-v24\.23\.0\/bin\/node \/home\/me\/\.dodomux\/current\/scripts\/dodo-runtime\.mjs start$/m);
  assert.match(unit, /^Environment=DODOMUX_ENV_FILE=\/home\/me\/\.dodomux\/dodomux\.env$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test('the service PATH drops project-local, relative and missing directories', () => {
  const existing = os.tmpdir();
  const value = [existing, 'relative/bin', path.join(existing, 'node_modules', '.bin'), '/definitely/missing/dir', existing].join(path.delimiter);
  assert.equal(buildServicePath(value), existing);
});

test('doctor flags plain HTTP that reaches DodoMux and forgeable client-IP headers', () => {
  assert.equal(classifyPlainHttp({ error: 'ECONNREFUSED' }, 'boot').status, 'ok');
  assert.equal(classifyPlainHttp({ status: 308, location: 'https://dodo.example.com/', body: null }, 'boot').status, 'ok');
  assert.equal(classifyPlainHttp({ status: 200, location: null, body: { product: 'dodomux', bootId: 'boot' } }, 'boot').status, 'fail');
  assert.equal(
    classifyPlainHttp({ status: 403, location: null, body: null, text: 'DodoMux only serves HTTPS. ...' }, 'boot').status,
    'warn',
  );

  const forged = classifyClientIp('x-real-ip', { clientIp: '198.51.100.4' }, { clientIp: SPOOF_PROBE_IP });
  assert.equal(forged[0]?.status, 'fail');
  assert.equal(classifyClientIp('x-real-ip', { clientIp: '198.51.100.4' }, { clientIp: '198.51.100.4' })[0]?.status, 'ok');
  assert.equal(classifyClientIp('x-real-ip', { clientIp: null }, { clientIp: null })[0]?.status, 'warn');
  assert.equal(classifyClientIp('none', { clientIp: null }, { clientIp: null })[0]?.status, 'info');
});
