import jwt from 'jsonwebtoken';

import { userDb, appConfigDb } from '../modules/database/index.js';
import { isForwardedHttps } from '../security/proxy-guard.js';
import { readProductEnv } from '../../shared/product-env.js';

const JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();
const AUTH_COOKIE_NAME = 'dodomux_auth';
const AUTH_MODE = 'passkey';

// DodoMux persistent Passkey session length defaults to 30 days with sliding renewal.
const DEFAULT_SESSION_DAYS = 30;
const MAX_SESSION_DAYS = 365;

const resolveSessionDays = (value) => {
  const days = Number(value);
  if (!Number.isFinite(days)) return DEFAULT_SESSION_DAYS;
  const floored = Math.floor(days);
  return floored >= 1 && floored <= MAX_SESSION_DAYS ? floored : DEFAULT_SESSION_DAYS;
};

const TOKEN_MAX_AGE_SECONDS =
  resolveSessionDays(readProductEnv('SESSION_DAYS')) * 24 * 60 * 60;
const TOKEN_MAX_AGE_MS = TOKEN_MAX_AGE_SECONDS * 1000;

// Password and Tailscale modes are permanently removed in DodoMux.
const isAuthDisabled = () => false;
const isTailscaleAuth = () => false;
const resolveAuthMode = () => 'passkey';

let cachedOwnerId = null;

/**
 * Ensures the single local owner row exists in `users` so notification
 * preferences, outbox targets, and Web Push subscriptions attach cleanly.
 */
const ensureSingleOwnerUser = () => {
  if (cachedOwnerId !== null) {
    const cached = userDb.getUserById(cachedOwnerId);
    if (cached) return cached;
    cachedOwnerId = null;
  }
  let owner = userDb.getFirstUser();
  if (!owner) {
    const created = userDb.createUser('owner', 'disabled:passkey-only');
    owner = userDb.getUserById(Number(created.id)) ?? {
      id: Number(created.id),
      username: created.username,
    };
  }
  cachedOwnerId = owner.id;
  return owner;
};

const tokenVersionKey = (userId) => `auth_token_version:${userId}`;
const TOKEN_VERSION_SCHEMA_KEY = 'auth_token_version_schema';

const parseStoredTokenVersion = (value) => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

/**
 * @param {unknown} cookieHeader
 * @returns {Record<string, string>}
 */
const parseCookieHeader = (cookieHeader) => {
  if (typeof cookieHeader !== 'string') {
    return {};
  }

  return cookieHeader.split(';').reduce((/** @type {Record<string, string>} */ cookies, entry) => {
    const separator = entry.indexOf('=');
    if (separator < 0) {
      return cookies;
    }

    const name = entry.slice(0, separator).trim();
    if (!name) {
      return cookies;
    }

    const value = entry.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
    return cookies;
  }, /** @type {Record<string, string>} */ ({}));
};

const getBearerToken = (authorization) => {
  if (typeof authorization !== 'string') {
    return null;
  }

  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() || null : null;
};

const getRequestToken = (req) => {
  const bearerToken = getBearerToken(req.headers?.authorization);
  if (bearerToken) {
    return bearerToken;
  }

  return parseCookieHeader(req.headers?.cookie)[AUTH_COOKIE_NAME] || null;
};

const getTokenVersion = (userId) => {
  const key = tokenVersionKey(userId);
  const storedValue = appConfigDb.get(key);
  const parsedVersion = parseStoredTokenVersion(storedValue);
  if (parsedVersion !== null) {
    return parsedVersion;
  }

  if (storedValue !== null || appConfigDb.get(TOKEN_VERSION_SCHEMA_KEY) === '1') {
    appConfigDb.set(key, '0');
    return 0;
  }

  appConfigDb.set(key, '0');
  appConfigDb.set(TOKEN_VERSION_SCHEMA_KEY, '1');
  return 0;
};

const tokenRevocationListeners = new Set();
const onTokenRevocation = (listener) => {
  tokenRevocationListeners.add(listener);
  return () => tokenRevocationListeners.delete(listener);
};

const incrementTokenVersion = (userId) => {
  const nextVersion = getTokenVersion(userId) + 1;
  appConfigDb.set(tokenVersionKey(userId), String(nextVersion));
  for (const listener of tokenRevocationListeners) {
    try {
      listener(userId);
    } catch {
      console.error('WebSocket revocation notification failed');
    }
  }
  return nextVersion;
};

const isTokenVersionValid = (tokenVersion, currentVersion) => {
  const normalizedTokenVersion = tokenVersion === undefined ? 0 : tokenVersion;
  return (
    Number.isSafeInteger(normalizedTokenVersion) &&
    normalizedTokenVersion >= 0 &&
    normalizedTokenVersion === currentVersion
  );
};

const getAuthenticatedSession = (token) => {
  const decoded = jwt.verify(token, JWT_SECRET);
  const user = userDb.getUserById(decoded.userId);
  if (!user || !isTokenVersionValid(decoded.tokenVersion, getTokenVersion(user.id))) {
    return null;
  }

  return {
    user,
    credentialId: decoded.credentialId ?? null,
    expiresAtSeconds: decoded.exp,
  };
};

const getAuthenticatedUser = (token) => getAuthenticatedSession(token)?.user ?? null;

/**
 * Hardened proxy-aware cookie options: `Secure; HttpOnly; SameSite=Strict; Path=/`.
 * `Secure` is unconditional in production, because `dodo start` refuses to run
 * without an https:// PUBLIC_ORIGIN; local development relies on a trusted
 * proxy's `X-Forwarded-Proto: https` or a direct TLS socket.
 */
const getAuthCookieOptions = (req) => ({
  httpOnly: true,
  sameSite: 'strict',
  secure: isForwardedHttps(req),
  path: '/',
  maxAge: TOKEN_MAX_AGE_MS,
});

const setAuthCookie = (req, res, token) => {
  res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions(req));
};

const shouldSlideSession = (expiresAtSeconds, nowMs = Date.now()) => {
  if (!Number.isFinite(expiresAtSeconds)) {
    return false;
  }
  const remainingMs = expiresAtSeconds * 1000 - nowMs;
  return remainingMs > 0 && remainingMs < TOKEN_MAX_AGE_MS / 2;
};

const generateToken = (user, credentialId = null) => {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username,
      credentialId,
      tokenVersion: getTokenVersion(user.id),
    },
    JWT_SECRET,
    { expiresIn: TOKEN_MAX_AGE_SECONDS },
  );
};

const authenticateToken = async (req, res, next) => {
  const token = getRequestToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Sign in with Passkey.' });
  }

  try {
    const session = getAuthenticatedSession(token);
    if (!session) {
      return res.status(401).json({ error: 'Session expired or revoked. Sign in with Passkey.' });
    }

    req.user = session.user;
    req.credentialId = session.credentialId;
    const cookieToken = parseCookieHeader(req.headers.cookie)[AUTH_COOKIE_NAME] || null;
    if (cookieToken === token && shouldSlideSession(session.expiresAtSeconds)) {
      setAuthCookie(req, res, generateToken(session.user, session.credentialId));
    }
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired Passkey session.' });
  }
};

const authenticateWebSocket = (token) => {
  if (!token) {
    return null;
  }

  try {
    const session = getAuthenticatedSession(token);
    if (!session) return null;
    return {
      id: session.user.id,
      userId: session.user.id,
      username: session.user.username,
      credentialId: session.credentialId,
    };
  } catch {
    return null;
  }
};

export {
  authenticateToken,
  generateToken,
  authenticateWebSocket,
  getAuthenticatedSession,
  ensureSingleOwnerUser,
  parseCookieHeader,
  getAuthCookieOptions,
  setAuthCookie,
  shouldSlideSession,
  getBearerToken,
  getRequestToken,
  isTokenVersionValid,
  parseStoredTokenVersion,
  incrementTokenVersion,
  onTokenRevocation,
  AUTH_COOKIE_NAME,
  AUTH_MODE,
  resolveAuthMode,
  resolveSessionDays,
  isAuthDisabled,
  isTailscaleAuth,
  TOKEN_MAX_AGE_MS,
  JWT_SECRET,
};
