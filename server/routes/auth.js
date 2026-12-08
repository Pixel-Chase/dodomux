import express from 'express';

import { passkeyAuthDb, userDb } from '../modules/database/index.js';
import {
  AUTH_COOKIE_NAME,
  authenticateToken,
  ensureSingleOwnerUser,
  generateToken,
  getAuthCookieOptions,
  getAuthenticatedSession,
  getRequestToken,
  incrementTokenVersion,
  setAuthCookie,
} from '../middleware/auth.js';
import {
  createPublicIpRateLimiter,
  extractRealClientIp,
} from '../security/proxy-guard.js';
import {
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  resolveRelyingPartyContext,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistrationAndBind,
} from '../security/passkey-service.js';

const router = express.Router();

// Rate-limits Passkey challenge & pairing endpoints: 10 req/min and a 15-minute
// ban per attributable client IP; unattributable traffic shares a throttled budget.
const authRateLimiter = createPublicIpRateLimiter({
  maxRequestsPerMinute: 10,
  windowMs: 60_000,
  maxFailures: 8,
  banDurationMs: 15 * 60 * 1000,
});

const clearAuthCookie = (req, res) => {
  const { maxAge: _maxAge, ...options } = getAuthCookieOptions(req);
  res.clearCookie(AUTH_COOKIE_NAME, options);
};

// Public status endpoint for PWA boot
router.get('/status', (req, res) => {
  try {
    const rp = resolveRelyingPartyContext(req);
    const devices = passkeyAuthDb.listPublicDevices();
    const token = getRequestToken(req);
    let session = null;
    if (token) {
      try {
        session = getAuthenticatedSession(token);
      } catch {
        session = null;
      }
    }

    const storedLocale = session ? userDb.getStoredLocale(session.user.id) : null;
    res.json({
      authMode: 'passkey',
      rpId: rp.rpID,
      publicOrigin: rp.expectedOrigin,
      envConfigured: rp.envConfigured,
      hasBoundDevices: devices.length > 0,
      deviceCount: devices.length,
      isAuthenticated: Boolean(session),
      user: session ? { id: session.user.id, username: session.user.username } : null,
      locale: session ? userDb.getLocale(session.user.id) : null,
      localeConfigured: storedLocale !== null,
    });
  } catch (error) {
    console.error('Auth status error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Verify whether a one-time `dodo pair` code is currently valid (non-destructive)
router.get('/pair/verify', authRateLimiter.middleware, (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  const result = passkeyAuthDb.verifyPairingCode(code);
  if (!result.valid) {
    authRateLimiter.recordFailure(extractRealClientIp(req));
    return res.status(403).json({
      valid: false,
      reason: result.reason ?? 'invalid',
      error: 'This pairing QR code is invalid, expired, or has already been used.',
    });
  }
  res.json({
    valid: true,
    expiresAt: result.expiresAt,
  });
});

// Step 1 of closed-loop Passkey device registration (requires valid `dodo pair` code)
router.post('/passkey/register/options', authRateLimiter.middleware, async (req, res) => {
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code) {
      authRateLimiter.recordFailure(extractRealClientIp(req));
      return res.status(403).json({
        error: 'Public registration is disabled. Scan a `dodo pair` QR code first.',
        code: 'REGISTRATION_DISABLED',
      });
    }
    const owner = ensureSingleOwnerUser();
    const options = await createPasskeyRegistrationOptions({
      code,
      req,
      ownerUserId: owner.id,
    });
    res.json({ options });
  } catch (error) {
    authRateLimiter.recordFailure(extractRealClientIp(req));
    const status = Number(error?.statusCode) || 400;
    res.status(status).json({ error: error instanceof Error ? error.message : 'Could not create Passkey challenge.' });
  }
});

// Step 2 of closed-loop Passkey device registration: verifies attestation, stores credential, burns pairing code
router.post('/passkey/register/verify', authRateLimiter.middleware, async (req, res) => {
  const clientIp = extractRealClientIp(req);
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const response = req.body?.response;
    const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : undefined;
    if (!code || !response || typeof response !== 'object') {
      authRateLimiter.recordFailure(clientIp);
      return res.status(400).json({ error: 'Pairing code and WebAuthn attestation response are required.' });
    }

    const credential = await verifyPasskeyRegistrationAndBind({
      code,
      response,
      deviceName,
      req,
    });

    authRateLimiter.clearFailures(clientIp);
    const owner = ensureSingleOwnerUser();
    userDb.updateLastLogin(owner.id);
    const token = generateToken(owner, credential.id);
    setAuthCookie(req, res, token);

    res.json({
      success: true,
      user: { id: owner.id, username: owner.username },
      device: {
        id: credential.id,
        deviceName: credential.deviceName,
        createdAt: credential.createdAt,
      },
    });
  } catch (error) {
    authRateLimiter.recordFailure(clientIp);
    const status = Number(error?.statusCode) || 400;
    res.status(status).json({ error: error instanceof Error ? error.message : 'Passkey registration failed.' });
  }
});

// Step 1 of daily passwordless FaceID / TouchID login
router.post('/passkey/login/options', authRateLimiter.middleware, async (req, res) => {
  try {
    const options = await createPasskeyAuthenticationOptions(req);
    res.json({ options });
  } catch (error) {
    authRateLimiter.recordFailure(extractRealClientIp(req));
    const status = Number(error?.statusCode) || 400;
    res.status(status).json({ error: error instanceof Error ? error.message : 'Could not create Passkey login challenge.' });
  }
});

// Step 2 of daily passwordless FaceID / TouchID login
router.post('/passkey/login/verify', authRateLimiter.middleware, async (req, res) => {
  const clientIp = extractRealClientIp(req);
  try {
    const response = req.body?.response;
    if (!response || typeof response !== 'object') {
      authRateLimiter.recordFailure(clientIp);
      return res.status(400).json({ error: 'WebAuthn assertion response is required.' });
    }

    const credential = await verifyPasskeyAuthentication({ response, req });
    authRateLimiter.clearFailures(clientIp);

    const owner = ensureSingleOwnerUser();
    userDb.updateLastLogin(owner.id);
    const token = generateToken(owner, credential.id);
    setAuthCookie(req, res, token);

    res.json({
      success: true,
      user: { id: owner.id, username: owner.username },
      device: {
        id: credential.id,
        deviceName: credential.deviceName,
        counter: credential.counter,
      },
    });
  } catch (error) {
    authRateLimiter.recordFailure(clientIp);
    const status = Number(error?.statusCode) || 401;
    res.status(status).json({ error: error instanceof Error ? error.message : 'Passkey authentication failed.' });
  }
});

// Explicitly reject removed legacy password routes
router.all(['/login', '/register'], (_req, res) => {
  res.status(410).json({
    error: 'Password authentication has been permanently removed in DodoMux. Use WebAuthn Passkey (`dodo pair`).',
  });
});

// Authenticated Passkey device list & revocation
router.get('/devices', authenticateToken, (_req, res) => {
  res.json({
    devices: passkeyAuthDb.listPublicDevices(),
  });
});

router.delete('/devices/:id', authenticateToken, (req, res) => {
  try {
    const revoked = passkeyAuthDb.revokeCredential(String(req.params.id || ''));
    if (!revoked) {
      return res.status(404).json({ error: 'Passkey credential not found.', code: 'PASSKEY_NOT_FOUND' });
    }
    const remaining = passkeyAuthDb.listPublicDevices();
    if (remaining.length === 0 || req.credentialId === revoked.id) {
      incrementTokenVersion(req.user.id);
      clearAuthCookie(req, res);
    }
    res.json({
      success: true,
      revoked,
      remainingCount: remaining.length,
      sessionRevoked: remaining.length === 0 || req.credentialId === revoked.id,
    });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not revoke device.' });
  }
});

router.get('/user', authenticateToken, (req, res) => {
  res.json({
    user: req.user,
    credentialId: req.credentialId ?? null,
  });
});

router.post('/logout', authenticateToken, (req, res) => {
  incrementTokenVersion(req.user.id);
  clearAuthCookie(req, res);
  res.json({ success: true, message: 'Logged out successfully' });
});

export default router;
