import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Request } from 'express';

import {
  hashPairingCode,
  passkeyAuthDb,
  type PasskeyCredentialRecord,
} from '@/modules/database/index.js';
import { isForwardedHttps, normalizeOriginString } from '@/security/proxy-guard.js';

type WebAuthnTransports = NonNullable<
  NonNullable<Parameters<typeof generateRegistrationOptions>[0]['excludeCredentials']>[number]['transports']
>;

export type RelyingPartyContext = {
  rpID: string;
  rpName: string;
  expectedOrigin: string;
  envConfigured: boolean;
};

export function resolveRelyingPartyContext(req: Request): RelyingPartyContext {
  const configuredRpId = process.env.RP_ID?.trim();
  const configuredOrigin = normalizeOriginString(process.env.PUBLIC_ORIGIN);

  if (configuredRpId && configuredOrigin) {
    return {
      rpID: configuredRpId,
      rpName: 'DodoMux',
      expectedOrigin: configuredOrigin,
      envConfigured: true,
    };
  }

  // Fallback for local preview / development when RP_ID and PUBLIC_ORIGIN are unset
  const rawHost =
    (typeof req.headers['x-forwarded-host'] === 'string' && req.headers['x-forwarded-host'].split(',')[0]?.trim()) ||
    req.headers.host ||
    'localhost:3000';

  const parsedHostUrl = new URL(`http://${rawHost}`);
  const rpID = configuredRpId || parsedHostUrl.hostname;
  const originFromHeader = normalizeOriginString(req.headers.origin);
  const scheme = isForwardedHttps(req) ? 'https' : 'http';
  const expectedOrigin = configuredOrigin || originFromHeader || `${scheme}://${parsedHostUrl.host}`;

  return {
    rpID,
    rpName: 'DodoMux',
    expectedOrigin,
    envConfigured: false,
  };
}

function extractChallengeFromClientDataJSON(clientDataJSON: unknown): string | null {
  if (typeof clientDataJSON !== 'string' || !clientDataJSON) {
    return null;
  }
  try {
    const decoded = Buffer.from(clientDataJSON, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as { challenge?: unknown };
    return typeof parsed.challenge === 'string' && parsed.challenge ? parsed.challenge : null;
  } catch {
    return null;
  }
}

export function inferDeviceNameFromUserAgent(userAgentHeader: unknown): string {
  if (typeof userAgentHeader !== 'string' || !userAgentHeader.trim()) {
    return 'Mobile Passkey';
  }
  const ua = userAgentHeader;
  if (/iPhone/i.test(ua)) return 'iPhone Passkey';
  if (/iPad/i.test(ua)) return 'iPad Passkey';
  if (/Android/i.test(ua)) return 'Android Passkey';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac Passkey';
  if (/Windows/i.test(ua)) return 'Windows Passkey';
  if (/Linux/i.test(ua)) return 'Linux Passkey';
  return 'Browser Passkey';
}

export async function createPasskeyRegistrationOptions(params: {
  code: string;
  req: Request;
  ownerUserId: number;
}) {
  const check = passkeyAuthDb.verifyPairingCode(params.code);
  if (!check.valid || !check.tokenHash) {
    const err = new Error('Invalid, expired, or already-used pairing code.');
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }

  const { rpID, rpName } = resolveRelyingPartyContext(params.req);
  const existingCredentials = passkeyAuthDb.listCredentials();

  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userID: new Uint8Array(Buffer.from(`dodomux-owner-${params.ownerUserId}`, 'utf8')),
    userName: 'owner@dodomux',
    userDisplayName: 'DodoMux Owner',
    attestationType: 'none',
    timeout: 120_000,
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
    },
    excludeCredentials: existingCredentials.map((cred) => ({
      id: cred.id,
      transports: cred.transports as WebAuthnTransports,
    })),
  });

  passkeyAuthDb.saveChallenge({
    challenge: options.challenge,
    flow: 'register',
    pairingTokenHash: check.tokenHash,
    ttlMs: 120_000,
  });

  return options;
}

export async function verifyPasskeyRegistrationAndBind(params: {
  code: string;
  response: RegistrationResponseJSON;
  deviceName?: string;
  req: Request;
}): Promise<PasskeyCredentialRecord> {
  const clientChallenge = extractChallengeFromClientDataJSON(
    params.response?.response?.clientDataJSON,
  );
  if (!clientChallenge) {
    const err = new Error('Malformed WebAuthn registration response.');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const consumed = passkeyAuthDb.consumeChallenge(clientChallenge, 'register');
  if (!consumed) {
    const err = new Error('Registration challenge expired or already used.');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const expectedTokenHash = hashPairingCode(params.code);
  if (!consumed.pairingTokenHash || consumed.pairingTokenHash !== expectedTokenHash) {
    const err = new Error('Challenge does not match the active pairing code.');
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }

  const { rpID, expectedOrigin } = resolveRelyingPartyContext(params.req);

  const verification = await verifyRegistrationResponse({
    response: params.response,
    expectedChallenge: consumed.challenge,
    expectedOrigin,
    expectedRPID: rpID,
    requireUserVerification: true,
  });

  if (!verification.verified || !verification.registrationInfo) {
    const err = new Error('Passkey signature verification failed.');
    (err as Error & { statusCode?: number }).statusCode = 401;
    throw err;
  }

  const { credential } = verification.registrationInfo;
  const resolvedDeviceName =
    params.deviceName?.trim() || inferDeviceNameFromUserAgent(params.req.headers['user-agent']);

  return passkeyAuthDb.consumePairingTokenAndCreateCredential({
    code: params.code,
    id: credential.id,
    publicKey: credential.publicKey,
    counter: credential.counter,
    deviceName: resolvedDeviceName,
    transports: credential.transports ?? params.response.response.transports ?? [],
  });
}

export async function createPasskeyAuthenticationOptions(req: Request) {
  const credentials = passkeyAuthDb.listCredentials();
  if (credentials.length === 0) {
    const err = new Error('No Passkey device is paired yet. Run `dodo pair` on your host terminal.');
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const { rpID } = resolveRelyingPartyContext(req);
  const options = await generateAuthenticationOptions({
    rpID,
    timeout: 120_000,
    userVerification: 'required',
    allowCredentials: credentials.map((cred) => ({
      id: cred.id,
      transports: cred.transports as WebAuthnTransports,
    })),
  });

  passkeyAuthDb.saveChallenge({
    challenge: options.challenge,
    flow: 'login',
    ttlMs: 120_000,
  });

  return options;
}

export async function verifyPasskeyAuthentication(params: {
  response: AuthenticationResponseJSON;
  req: Request;
}): Promise<PasskeyCredentialRecord> {
  const clientChallenge = extractChallengeFromClientDataJSON(
    params.response?.response?.clientDataJSON,
  );
  if (!clientChallenge) {
    const err = new Error('Malformed WebAuthn authentication response.');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const consumed = passkeyAuthDb.consumeChallenge(clientChallenge, 'login');
  if (!consumed) {
    const err = new Error('Authentication challenge expired or already used.');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const credentialId = typeof params.response?.id === 'string' ? params.response.id : '';
  const storedCredential = passkeyAuthDb.getCredentialById(credentialId);
  if (!storedCredential) {
    const err = new Error('Passkey credential is unknown or has been revoked.');
    (err as Error & { statusCode?: number }).statusCode = 401;
    throw err;
  }

  const { rpID, expectedOrigin } = resolveRelyingPartyContext(params.req);
  const verification = await verifyAuthenticationResponse({
    response: params.response,
    expectedChallenge: consumed.challenge,
    expectedOrigin,
    expectedRPID: rpID,
    credential: {
      id: storedCredential.id,
      publicKey: new Uint8Array(storedCredential.publicKey),
      counter: storedCredential.counter,
      transports: storedCredential.transports as WebAuthnTransports,
    },
    requireUserVerification: true,
  });

  if (!verification.verified || !verification.authenticationInfo) {
    const err = new Error('Passkey authentication failed.');
    (err as Error & { statusCode?: number }).statusCode = 401;
    throw err;
  }

  passkeyAuthDb.updateCredentialCounter(
    storedCredential.id,
    verification.authenticationInfo.newCounter,
  );

  return {
    ...storedCredential,
    counter: verification.authenticationInfo.newCounter,
    lastUsedAt: Date.now(),
  };
}
