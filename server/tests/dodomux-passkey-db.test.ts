import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

// Importing the repository opens the default database; keep it out of ~/.dodomux.
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-passkey-')), 'db.sqlite');
const { PasskeyAuthRepository } = await import('../modules/database/repositories/passkey-auth');
const { parseArgs } = await import('../cli.js');

test('PasskeyAuthRepository enforces 5-min pairing TTL and atomic single-use burn', () => {
  const db = new Database(':memory:');
  const repo = new PasskeyAuthRepository(db);

  const now = 1_700_000_000_000;
  const issued = repo.createPairingToken({ now });
  assert.equal(issued.expiresAt, now + 5 * 60 * 1000);
  assert.equal(repo.verifyPairingCode(issued.code, now + 10_000).valid, true);

  // Expired after 5 minutes
  const expiredCheck = repo.verifyPairingCode(issued.code, now + 5 * 60 * 1000 + 1);
  assert.equal(expiredCheck.valid, false);
  assert.equal(expiredCheck.reason, 'expired');

  // Bind credential consumes token atomically
  const created = repo.consumePairingTokenAndCreateCredential({
    code: issued.code,
    id: 'cred-iphone-16-pro',
    publicKey: new Uint8Array([1, 2, 3, 4, 5]),
    counter: 0,
    deviceName: 'iPhone 16 Pro',
    transports: ['internal', 'hybrid'],
    now: now + 30_000,
  });
  assert.equal(created.deviceName, 'iPhone 16 Pro');
  assert.equal(repo.hasCredentials(), true);

  // Second attempt with the same pairing QR token MUST fail (single-use burn)
  assert.throws(
    () =>
      repo.consumePairingTokenAndCreateCredential({
        code: issued.code,
        id: 'cred-replay',
        publicKey: new Uint8Array([9, 9, 9]),
        counter: 0,
        deviceName: 'Attacker Clone',
        now: now + 31_000,
      }),
    /already been consumed|invalid/,
  );

  // Monotonic counter update & device revoke
  repo.updateCredentialCounter('cred-iphone-16-pro', 7, now + 60_000);
  assert.equal(repo.getCredentialById('cred-iphone-16-pro')?.counter, 7);

  const revoked = repo.revokeCredential('cred-iphone');
  assert.equal(revoked?.id, 'cred-iphone-16-pro');
  assert.equal(repo.hasCredentials(), false);
  db.close();
});

test('PasskeyAuthRepository auth_challenges enforces 120s TTL and single-use burn on verify', () => {
  const db = new Database(':memory:');
  const repo = new PasskeyAuthRepository(db);
  const now = 1_700_000_000_000;

  repo.saveChallenge({
    challenge: 'chal-abc-123',
    flow: 'login',
    now,
  });

  // Wrong flow burns the challenge and returns null
  assert.equal(repo.consumeChallenge('chal-abc-123', 'register', now + 1_000), null);
  assert.equal(repo.consumeChallenge('chal-abc-123', 'login', now + 1_000), null);

  // Valid single-use consumption within 120s
  repo.saveChallenge({
    challenge: 'chal-valid-456',
    flow: 'login',
    now,
  });
  const first = repo.consumeChallenge('chal-valid-456', 'login', now + 50_000);
  assert.equal(first?.challenge, 'chal-valid-456');
  // Immediate replay returns null
  assert.equal(repo.consumeChallenge('chal-valid-456', 'login', now + 50_001), null);

  // Expired (>120s) returns null
  repo.saveChallenge({
    challenge: 'chal-expired-789',
    flow: 'login',
    now,
  });
  assert.equal(repo.consumeChallenge('chal-expired-789', 'login', now + 120_001), null);
  db.close();
});

test('dodo CLI parseArgs parses pair, devices list, and devices revoke commands', () => {
  assert.equal(parseArgs(['pair']).command, 'pair');
  const listCmd = parseArgs(['devices', 'list']);
  assert.equal(listCmd.command, 'devices');
  assert.equal(listCmd.subcommand, 'list');

  const revokeCmd = parseArgs(['devices', 'revoke', 'cred-123']);
  assert.equal(revokeCmd.command, 'devices');
  assert.equal(revokeCmd.subcommand, 'revoke');
  assert.equal(revokeCmd.target, 'cred-123');
});
