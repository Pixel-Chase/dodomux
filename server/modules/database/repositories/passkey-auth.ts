import { createHash, randomBytes } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
import { PASSKEY_AUTH_SCHEMA_SQL } from '@/modules/database/schema-parts/passkeys.js';

export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_CHALLENGE_TTL_MS = 120 * 1000;

export type PasskeyCredentialRecord = {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  deviceName: string;
  transports: string[];
  createdAt: number;
  lastUsedAt: number;
};

export type PublicPasskeyDevice = {
  id: string;
  deviceName: string;
  counter: number;
  transports: string[];
  createdAt: number;
  lastUsedAt: number;
};

export type ChallengeFlow = 'register' | 'login';

export type ConsumedChallenge = {
  challenge: string;
  flow: ChallengeFlow;
  pairingTokenHash: string | null;
  expiresAt: number;
  createdAt: number;
};

export function hashPairingCode(code: string): string {
  return createHash('sha256').update(code.trim(), 'utf8').digest('hex');
}

function parseTransports(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

type RawCredentialRow = {
  id: string;
  public_key: Buffer;
  counter: number;
  device_name: string;
  transports: string;
  created_at: number;
  last_used_at: number;
};

function mapCredentialRow(row: RawCredentialRow): PasskeyCredentialRecord {
  return {
    id: row.id,
    publicKey: new Uint8Array(row.public_key),
    counter: Number(row.counter),
    deviceName: row.device_name,
    transports: parseTransports(row.transports),
    createdAt: Number(row.created_at),
    lastUsedAt: Number(row.last_used_at),
  };
}

export class PasskeyAuthRepository {
  private readonly db: Database;
  private schemaEnsured = false;

  constructor(database: Database = getConnection()) {
    this.db = database;
  }

  private ensureTables(): void {
    if (this.schemaEnsured) return;
    this.db.exec(PASSKEY_AUTH_SCHEMA_SQL);
    this.schemaEnsured = true;
  }

  purgeExpired(now = Date.now()): void {
    this.ensureTables();
    this.db.prepare('DELETE FROM auth_challenges WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM pairing_tokens WHERE expires_at <= ? AND used = 1').run(now - 60 * 60 * 1000);
  }

  createPairingToken(options: { ttlMs?: number; now?: number } = {}): {
    code: string;
    tokenHash: string;
    expiresAt: number;
  } {
    this.ensureTables();
    const now = options.now ?? Date.now();
    const ttlMs = options.ttlMs ?? DEFAULT_PAIRING_TTL_MS;
    this.purgeExpired(now);

    // 256-bit (32-byte) CSPRNG one-time pairing token
    const code = randomBytes(32).toString('base64url');
    const tokenHash = hashPairingCode(code);
    const expiresAt = now + ttlMs;

    this.db
      .prepare(
        `INSERT INTO pairing_tokens (token_hash, expires_at, used, created_at)
         VALUES (?, ?, 0, ?)`,
      )
      .run(tokenHash, expiresAt, now);

    return { code, tokenHash, expiresAt };
  }

  verifyPairingCode(code: string, now = Date.now()): {
    valid: boolean;
    tokenHash: string | null;
    expiresAt: number | null;
    reason?: 'missing_or_invalid' | 'already_used' | 'expired';
  } {
    this.ensureTables();
    if (typeof code !== 'string' || code.trim().length < 16 || code.trim().length > 256) {
      return { valid: false, tokenHash: null, expiresAt: null, reason: 'missing_or_invalid' };
    }
    const tokenHash = hashPairingCode(code);
    const row = this.db
      .prepare('SELECT token_hash, expires_at, used FROM pairing_tokens WHERE token_hash = ?')
      .get(tokenHash) as { token_hash: string; expires_at: number; used: number } | undefined;

    if (!row) {
      return { valid: false, tokenHash: null, expiresAt: null, reason: 'missing_or_invalid' };
    }
    if (Number(row.used) !== 0) {
      return { valid: false, tokenHash, expiresAt: Number(row.expires_at), reason: 'already_used' };
    }
    if (Number(row.expires_at) <= now) {
      return { valid: false, tokenHash, expiresAt: Number(row.expires_at), reason: 'expired' };
    }
    return { valid: true, tokenHash, expiresAt: Number(row.expires_at) };
  }

  saveChallenge(input: {
    challenge: string;
    flow: ChallengeFlow;
    pairingTokenHash?: string | null;
    ttlMs?: number;
    now?: number;
  }): { challenge: string; expiresAt: number } {
    this.ensureTables();
    const now = input.now ?? Date.now();
    const ttlMs = input.ttlMs ?? DEFAULT_CHALLENGE_TTL_MS;
    const expiresAt = now + ttlMs;
    this.purgeExpired(now);

    this.db
      .prepare(
        `INSERT OR REPLACE INTO auth_challenges (challenge, flow, pairing_token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.challenge, input.flow, input.pairingTokenHash ?? null, expiresAt, now);

    return { challenge: input.challenge, expiresAt };
  }

  consumeChallenge(
    challenge: string,
    expectedFlow: ChallengeFlow,
    now = Date.now(),
  ): ConsumedChallenge | null {
    this.ensureTables();
    if (typeof challenge !== 'string' || !challenge.trim()) {
      return null;
    }

    const txn = this.db.transaction((targetChallenge: string): ConsumedChallenge | null => {
      const row = this.db
        .prepare(
          `SELECT challenge, flow, pairing_token_hash, expires_at, created_at
           FROM auth_challenges
           WHERE challenge = ?`,
        )
        .get(targetChallenge) as
        | {
            challenge: string;
            flow: ChallengeFlow;
            pairing_token_hash: string | null;
            expires_at: number;
            created_at: number;
          }
        | undefined;

      // Burn on first touch regardless of expiry or flow mismatch (anti-replay)
      this.db.prepare('DELETE FROM auth_challenges WHERE challenge = ?').run(targetChallenge);
      this.db.prepare('DELETE FROM auth_challenges WHERE expires_at <= ?').run(now);

      if (!row) return null;
      if (row.flow !== expectedFlow) return null;
      if (Number(row.expires_at) <= now) return null;

      return {
        challenge: row.challenge,
        flow: row.flow,
        pairingTokenHash: row.pairing_token_hash,
        expiresAt: Number(row.expires_at),
        createdAt: Number(row.created_at),
      };
    });

    return txn(challenge.trim());
  }

  consumePairingTokenAndCreateCredential(input: {
    code: string;
    id: string;
    publicKey: Uint8Array;
    counter: number;
    deviceName: string;
    transports?: readonly string[];
    now?: number;
  }): PasskeyCredentialRecord {
    this.ensureTables();
    const now = input.now ?? Date.now();
    const tokenHash = hashPairingCode(input.code);
    const safeDeviceName = (input.deviceName || 'Mobile Device').trim().slice(0, 120) || 'Mobile Device';
    const transportsJson = JSON.stringify([...(input.transports ?? [])]);

    const txn = this.db.transaction((): PasskeyCredentialRecord => {
      const tokenRow = this.db
        .prepare('SELECT token_hash, expires_at, used FROM pairing_tokens WHERE token_hash = ?')
        .get(tokenHash) as { token_hash: string; expires_at: number; used: number } | undefined;

      if (!tokenRow || Number(tokenRow.used) !== 0 || Number(tokenRow.expires_at) <= now) {
        const error = new Error('Pairing code is invalid, expired, or has already been consumed.');
        (error as Error & { code?: string }).code = 'PAIRING_TOKEN_INVALID';
        throw error;
      }

      const burnResult = this.db
        .prepare('UPDATE pairing_tokens SET used = 1 WHERE token_hash = ? AND used = 0')
        .run(tokenHash);

      if (burnResult.changes !== 1) {
        const error = new Error('Pairing code has already been consumed.');
        (error as Error & { code?: string }).code = 'PAIRING_TOKEN_INVALID';
        throw error;
      }

      this.db
        .prepare(
          `INSERT INTO passkey_credentials
             (id, public_key, counter, device_name, transports, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          Buffer.from(input.publicKey),
          input.counter,
          safeDeviceName,
          transportsJson,
          now,
          now,
        );

      return {
        id: input.id,
        publicKey: new Uint8Array(input.publicKey),
        counter: input.counter,
        deviceName: safeDeviceName,
        transports: [...(input.transports ?? [])],
        createdAt: now,
        lastUsedAt: now,
      };
    });

    return txn();
  }

  hasCredentials(): boolean {
    this.ensureTables();
    const row = this.db.prepare('SELECT 1 AS ok FROM passkey_credentials LIMIT 1').get() as
      | { ok: number }
      | undefined;
    return Boolean(row);
  }

  listCredentials(): PasskeyCredentialRecord[] {
    this.ensureTables();
    const rows = this.db
      .prepare(
        `SELECT id, public_key, counter, device_name, transports, created_at, last_used_at
         FROM passkey_credentials
         ORDER BY created_at DESC`,
      )
      .all() as RawCredentialRow[];
    return rows.map(mapCredentialRow);
  }

  listPublicDevices(): PublicPasskeyDevice[] {
    return this.listCredentials().map(({ publicKey: _pk, ...device }) => device);
  }

  getCredentialById(id: string): PasskeyCredentialRecord | null {
    this.ensureTables();
    const row = this.db
      .prepare(
        `SELECT id, public_key, counter, device_name, transports, created_at, last_used_at
         FROM passkey_credentials
         WHERE id = ?`,
      )
      .get(id) as RawCredentialRow | undefined;
    return row ? mapCredentialRow(row) : null;
  }

  updateCredentialCounter(id: string, newCounter: number, now = Date.now()): void {
    this.ensureTables();
    this.db
      .prepare(
        `UPDATE passkey_credentials
         SET counter = ?, last_used_at = ?
         WHERE id = ?`,
      )
      .run(newCounter, now, id);
  }

  revokeCredential(idOrPrefix: string): PublicPasskeyDevice | null {
    this.ensureTables();
    const trimmed = idOrPrefix.trim();
    if (!trimmed) return null;

    const all = this.listPublicDevices();
    const exact = all.find((item) => item.id === trimmed);
    const target = exact ?? (() => {
      const matches = all.filter((item) => item.id.startsWith(trimmed));
      if (matches.length > 1) {
        const err = new Error(`Ambiguous credential ID prefix "${trimmed}" (${matches.length} matches).`);
        (err as Error & { code?: string }).code = 'AMBIGUOUS_CREDENTIAL_ID';
        throw err;
      }
      return matches[0] ?? null;
    })();

    if (!target) return null;
    this.db.prepare('DELETE FROM passkey_credentials WHERE id = ?').run(target.id);
    return target;
  }
}

export const passkeyAuthDb = new PasskeyAuthRepository();
