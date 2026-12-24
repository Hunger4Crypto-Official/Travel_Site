import { createHmac, timingSafeEqual } from 'node:crypto';

const DEFAULT_TTL_MS = 604800000;
const RESET_TTL_MS = 30 * 60 * 1000;
export const DEVICE_TTL_MS = 365 * 86400000;

// Stateless, HMAC-signed session tokens. A token is `payloadB64.sigB64`; the
// payload carries the user id and an absolute expiry. Verification is fully
// self-contained: no server-side storage, no revocation list. The signature is
// checked in constant time before any payload byte is trusted.
export function createSessionManager({ secret, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() }) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('secret must be a non-empty string');
  }

  function issue(userId, gen = 0) {
    if (typeof userId !== 'string' || userId.length === 0) {
      throw badRequest('userId must be a non-empty string');
    }
    // gen (token generation) is bound into the payload so logout or a password
    // change can invalidate every prior token by bumping the user's generation.
    const payloadB64 = base64url(JSON.stringify({ uid: userId, gen, exp: now() + ttlMs }));
    const sigB64 = sign(payloadB64);
    return `${payloadB64}.${sigB64}`;
  }

  function verify(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;

    // Verify signature before trusting anything in the payload.
    const expected = Buffer.from(sign(payloadB64), 'utf8');
    const provided = Buffer.from(sigB64, 'utf8');
    if (expected.length !== provided.length) return null;
    if (!timingSafeEqual(expected, provided)) return null;

    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      // A malformed or truncated payload is simply not a valid session.
      return null;
    }
    if (!payload || typeof payload.uid !== 'string' || typeof payload.exp !== 'number') {
      return null;
    }
    if (payload.exp <= now()) return null;
    const gen = typeof payload.gen === 'number' ? payload.gen : 0;
    return { userId: payload.uid, gen, exp: payload.exp };
  }

  function sign(payloadB64) {
    return createHmac('sha256', secret).update(payloadB64).digest('base64url');
  }

  return { issue, verify };
}

// Tokens for the password reset link. They work like sessions but are signed with
// a key of their own, so neither can be used as the other. They carry the token
// generation, which a reset raises: each link works once, and only while no newer
// reset or sign-out has happened.
export function createResetTokens({ secret, now }) {
  return createSessionManager({ secret: purposeKey(secret, 'password-reset'), ttlMs: RESET_TTL_MS, now });
}

// Tokens for browsers that have signed in to an account. They open nothing: such a
// browser only gets password attempts of its own (see AccountService.login). They
// outlive sign-out and a new password, because that is when they are needed.
export function createDeviceTokens({ secret, now }) {
  return createSessionManager({ secret: purposeKey(secret, 'known-device'), ttlMs: DEVICE_TTL_MS, now });
}

function purposeKey(secret, purpose) {
  return createHmac('sha256', secret).update(purpose).digest('hex');
}

function base64url(str) {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}
